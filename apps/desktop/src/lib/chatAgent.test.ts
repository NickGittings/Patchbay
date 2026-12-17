import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('./sessions', () => ({ startTerminal: vi.fn(), reconcileFreshSessions: vi.fn() }))
vi.mock('./chatTeams', () => ({
  ChatConnectionError: class ChatConnectionError extends Error {
    kind: string
    constructor(kind: string, message: string) {
      super(message)
      this.kind = kind
    }
  },
  initializeTeam: vi.fn(),
  newLead: vi.fn(),
  requireTeamPreset: vi.fn(),
  teamFor: vi.fn(),
  leadNotes: () => ({ text: '', ids: [] }),
  settleLeadNotes: async () => {},
}))
vi.mock('./terminals', () => ({ hasVisibleTerminal: () => false }))
vi.mock('./ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ipc')>()),
  terminalAttach: vi.fn(),
  terminalDetach: vi.fn(),
  terminalPrompt: vi.fn(),
}))
import { useStore, workspaceOf } from '../store'
import { setModel } from './agentModels'
import { useSimpleUi, simpleKey } from './simpleUi'
import { startTerminal, reconcileFreshSessions } from './sessions'
import {
  ChatConnectionError,
  initializeTeam,
  newLead,
  requireTeamPreset,
  teamFor,
} from './chatTeams'
import { ProviderSetupRequired } from './providerAuth'
import { defaultChatPreset, pickerAgent, startChatAgent, switchChatAgent } from './chatAgent'
import { sendToSession, waitForPrompt } from './simpleComposer'
import { terminalPrompt } from './ipc'
import {
  sessionId,
  TASK_ROOT_SCOPE,
  type DeviceManifest,
  type SessionRecord,
  type SessionState,
} from '../types'
const agents: DeviceManifest[] = ['claude', 'codex'].map((id) => ({
  id,
  name: id,
  command: id,
  kind: 'agent',
  category: 'agent',
  source: 'builtin',
}))
beforeEach(() => {
  vi.resetAllMocks()
  useStore.setState(useStore.getInitialState())
  useSimpleUi.setState({ worktrees: {} })
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({ devices: agents, workspaceSettings: { chatAgent: 'codex' } })
})
test('chat default overrides workflow roles and missing explicit presets require replacement', () => {
  expect(defaultChatPreset(agents, { implement: ['claude'] }, 'codex')?.id).toBe('codex')
  expect(defaultChatPreset(agents, { implement: ['codex'] }, undefined)?.id).toBe('codex')
  expect(defaultChatPreset(agents, {}, undefined)?.id).toBe('claude')
  expect(defaultChatPreset(agents, {}, 'removed')).toBeUndefined()
})
function mockAgentStartup() {
  vi.mocked(startTerminal).mockImplementation(async (_component, terminalId) => {
    const id = sessionId(TASK_ROOT_SCOPE, terminalId, null, 'p')
    useStore.setState({
      sessionRecords: [
        {
          id,
          metadata: { name: 'claude', kind: 'agent', terminalId, componentId: TASK_ROOT_SCOPE },
          spec: { command: 'claude', cwd: '/p' },
          history: [],
        } as unknown as SessionRecord,
      ],
      sessions: {
        [id]: {
          running: true,
          generation: 1,
          status: {
            agent: { state: 'idle', authoritative: true, provider: 'codex', sinceMs: 1 },
          } as SessionState['status'],
        },
      },
    })
    return id
  })
}
test('startup is lazy and concurrent calls share one session without consuming the draft', async () => {
  const key = simpleKey('p', null)
  useSimpleUi.getState().patch(key, { draft: 'Build this', chatPreset: 'claude' })
  expect(startTerminal).not.toHaveBeenCalled()
  mockAgentStartup()
  const first = startChatAgent('p', null)
  const second = startChatAgent('p', null)
  expect(second).toBe(first)
  const record = await first
  expect(startTerminal).toHaveBeenCalledTimes(1)
  expect(vi.mocked(startTerminal).mock.calls[0][4]).toEqual({ purpose: 'chat' })
  expect(reconcileFreshSessions).toHaveBeenCalledTimes(1)
  expect(initializeTeam).toHaveBeenCalledWith('p', null, record)
  expect(useStore.getState().simple?.selectedAgent).toBe(record.id)
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('Build this')
})
test('failed startup retains draft and allows retry', async () => {
  const key = simpleKey('p', null)
  useSimpleUi.getState().patch(key, { draft: 'Keep me' })
  await expect(startChatAgent('p', null)).rejects.toThrow('did not start')
  await expect(startChatAgent('p', null)).rejects.toThrow('did not start')
  expect(startTerminal).toHaveBeenCalledTimes(2)
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('Keep me')
})
test('switching uses a new preset conversation through the context handoff', async () => {
  const team = { id: 'team', projectId: 'p', task: null } as NonNullable<ReturnType<typeof teamFor>>
  vi.mocked(teamFor).mockReturnValue(team)
  const roots = useStore.getState().rootTerminals
  vi.mocked(newLead).mockImplementation(async (_team, terminal) => {
    expect(useStore.getState().rootTerminals).toContainEqual(terminal)
    return team
  })
  await switchChatAgent('p', null, 'claude')
  expect(useStore.getState().rootTerminals).toHaveLength(roots.length + 1)
  expect(newLead).toHaveBeenCalledWith(team, expect.objectContaining({ command: 'claude' }))
  await expect(switchChatAgent('p', null, 'arbitrary-session')).rejects.toThrow(
    'no longer available',
  )
  expect(newLead).toHaveBeenCalledTimes(1)
})

test('switching before a team exists starts a fresh agent of the chosen preset', async () => {
  mockAgentStartup()
  await switchChatAgent('p', null, 'claude')
  expect(newLead).not.toHaveBeenCalled()
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)].chatPreset).toBe('claude')
  expect(startTerminal).toHaveBeenCalledOnce()
  expect(useStore.getState().rootTerminals).toContainEqual(
    expect.objectContaining({ command: 'claude' }),
  )
  expect(useStore.getState().simple?.selectedAgent).toBe(useStore.getState().sessionRecords[0].id)
})

test('a team with a forgotten lead requires continuation before launching another session', async () => {
  const team = { id: 'team', projectId: 'p', task: null } as NonNullable<ReturnType<typeof teamFor>>
  vi.mocked(teamFor).mockReturnValue(team)
  useSimpleUi.getState().patch(simpleKey('p', null), { draft: 'Keep my request' })
  await expect(startChatAgent('p', null)).rejects.toThrow('Reconnect the existing lead')
  expect(startTerminal).not.toHaveBeenCalled()
  expect(initializeTeam).not.toHaveBeenCalled()
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)].draft).toBe('Keep my request')
  await switchChatAgent('p', null, 'claude')
  expect(newLead).toHaveBeenCalledWith(team, expect.objectContaining({ command: 'claude' }))
})

test('switching registers its terminal in the owning background worktree', async () => {
  const team = { id: 'team', projectId: 'p', task: 'feature' } as NonNullable<
    ReturnType<typeof teamFor>
  >
  vi.mocked(teamFor).mockReturnValue(team)
  const roots = useStore.getState().rootTerminals
  await switchChatAgent('p', 'feature', 'codex')
  const terminal = vi.mocked(newLead).mock.calls[0][1]
  expect(workspaceOf(useStore.getState(), 'feature').rootTerminals).toContainEqual(terminal)
  expect(useStore.getState().rootTerminals).toBe(roots)
})

test('coordination failure still delivers the first message to the running agent', async () => {
  mockAgentStartup()
  vi.mocked(initializeTeam).mockRejectedValue(new Error('Not a Git repository'))
  const record = await startChatAgent('p', null)
  const context = { projectId: 'p', task: null, recipient: record.id, generation: 1 }
  await waitForPrompt(context, {
    current: () => context,
    session: () => useStore.getState().sessions[record.id],
  })
  await sendToSession({
    projectId: 'p',
    task: null,
    sid: record.id,
    generation: 1,
    text: 'Build this on the first send',
    mentions: [],
    stage: 'build',
  })
  expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(
    record.id,
    1,
    'Build this on the first send',
    false,
  )
  expect(useStore.getState().simple?.selectedAgent).toBe(record.id)
  expect(useStore.getState().simple?.log).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('Continuing locally') }),
  )
  expect(useStore.getState().simple?.log.at(-1)).toMatchObject({
    kind: 'prompt',
    text: 'Build this on the first send',
  })
})

test('starting and switching the lead use Chat’s own model for each preset', async () => {
  setModel('chat', 'codex', 'gpt-5')
  setModel('implement', 'claude', 'haiku')
  mockAgentStartup()
  await startChatAgent('p', null)
  expect(useStore.getState().rootTerminals.at(-1)).toMatchObject({ model: 'gpt-5' })
  const team = { id: 'team', projectId: 'p', task: null } as NonNullable<ReturnType<typeof teamFor>>
  vi.mocked(teamFor).mockReturnValue(team)
  vi.mocked(newLead).mockResolvedValue(team)
  await switchChatAgent('p', null, 'claude')
  expect(vi.mocked(newLead).mock.lastCall![1]).not.toHaveProperty('model')
  setModel('chat', 'claude', 'opus')
  await switchChatAgent('p', null, 'claude')
  expect(vi.mocked(newLead).mock.lastCall![1]).toMatchObject({ device: 'claude', model: 'opus' })
})

test('the picker names a forgotten lead by its team preset, not the default agent', () => {
  const team = {
    lead: { sessionId: 'gone', preset: { id: 'lead', name: 'claude', device: 'claude' } },
  } as NonNullable<ReturnType<typeof teamFor>>
  const picked = pickerAgent(undefined, team, agents, agents[1])
  expect(picked).toMatchObject({ presetId: 'claude', label: 'claude' })
  expect(pickerAgent(undefined, undefined, agents, agents[1]).presetId).toBe('codex')
})

test('first-message launch enforces preset hooks/auth and rolls back rootTerminals on failure', async () => {
  const initial = useStore.getState().rootTerminals
  vi.mocked(requireTeamPreset).mockRejectedValueOnce(new Error('Set up hooks'))
  await expect(startChatAgent('p', null)).rejects.toMatchObject({
    kind: 'configuration',
    message: expect.stringContaining('Set up hooks'),
  })
  expect(startTerminal).not.toHaveBeenCalled()
  expect(useStore.getState().rootTerminals).toEqual(initial)

  vi.mocked(requireTeamPreset).mockRejectedValueOnce(new ProviderSetupRequired())
  await expect(startChatAgent('p', null)).rejects.toBeInstanceOf(ChatConnectionError)
  vi.mocked(requireTeamPreset).mockRejectedValueOnce(new ProviderSetupRequired())
  await expect(startChatAgent('p', null)).rejects.toMatchObject({ kind: 'authentication' })
  expect(startTerminal).not.toHaveBeenCalled()
  expect(useStore.getState().rootTerminals).toEqual(initial)

  vi.mocked(startTerminal).mockRejectedValueOnce(new Error('spawn failed'))
  await expect(startChatAgent('p', null)).rejects.toThrow('spawn failed')
  expect(useStore.getState().rootTerminals).toEqual(initial)

  const team = { id: 'team', projectId: 'p', task: null } as NonNullable<ReturnType<typeof teamFor>>
  vi.mocked(teamFor).mockReturnValue(team)
  vi.mocked(newLead).mockRejectedValueOnce(new Error('hooks missing'))
  await expect(switchChatAgent('p', null, 'claude')).rejects.toThrow('hooks missing')
  expect(useStore.getState().rootTerminals).toEqual(initial)
})

test('a lost refresh after spawn preserves the launched terminal and selection', async () => {
  mockAgentStartup()
  vi.mocked(reconcileFreshSessions).mockRejectedValueOnce(new Error('connection lost'))
  await expect(startChatAgent('p', null)).rejects.toThrow('connection lost')
  const record = useStore.getState().sessionRecords[0]
  expect(useStore.getState().rootTerminals.at(-1)?.id).toBe(record.metadata.terminalId)
  expect(useStore.getState().simple?.selectedAgent).toBe(record.id)
  expect(initializeTeam).not.toHaveBeenCalled()
})
