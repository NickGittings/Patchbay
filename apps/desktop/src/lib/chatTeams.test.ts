import { useLeadConfirm } from './leadConfirm'
import { answerLeadMerge } from './chatTeams'
import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./sessions', () => ({ reconcileFreshSessions: vi.fn(async () => {}) }))
vi.mock('./ipc', () => ({
  sessionsList: vi.fn(),
  taskList: vi.fn(async () => []),
  gitBranches: vi.fn(async () => ['main', 'import']),
  gitWorktrees: vi.fn(async () => []),
  agentProvider: vi.fn(async () => 'codex'),
  providerAuthCheck: vi.fn(async () => ({
    provider: 'codex',
    state: 'signedIn',
    message: 'Signed in',
  })),
  agentHooksCheck: vi.fn(async () => ({
    provider: 'codex',
    installed: true,
    disabled: false,
    reporterAvailable: true,
    configPath: '/tmp/config',
    detail: 'Installed',
  })),
}))
vi.mock('./auto', () => ({
  startAuto: vi.fn(),
  pauseAuto: vi.fn(),
  resumeAuto: vi.fn(),
  stopAuto: vi.fn(),
}))
vi.mock('./chatWork', () => ({ leadAutoControl: vi.fn(async () => 'Auto paused.') }))
vi.mock('./leadClose', () => ({ closeLeadAgent: vi.fn() }))
vi.mock('./leadStages', () => ({
  mergeConsentLabel: () => 'Merging',
  preflightLeadMerge: vi.fn(async () => ({ source: { branch: 'feature' }, destination: 'main' })),
  leadMergeBranches: async () => ({ source: { branch: 'feature' }, destination: 'main' }),
  startLeadStage: vi.fn(),
  settleLeadStage: vi.fn(),
}))
vi.mock('./stories', () => ({
  findStory: vi.fn(async (_project: string, id: string) => ({
    id,
    title: 'Import',
    components: [],
  })),
  findStoryWithBoard: vi.fn(async (_project: string, id: string) => {
    const story = { id, title: 'Import', components: [] }
    return { story, board: [story] }
  }),
  storyGoal: vi.fn(() => 'Import\n\n- [ ] Works'),
  importedSource: vi.fn((story: { source?: unknown }) => story.source),
  autoSelection: (items: unknown[]) => ({ items, goal: 'Import\n\n- [ ] Works', components: [] }),
  assertAvailable: vi.fn(),
  claimStories: vi.fn(async () => ({ components: [], rollback: async () => [] })),
  restoreStories: vi.fn(async () => {}),
  updateStory: vi.fn(async () => {}),
  descendants: vi.fn(() => []),
}))
// The real module loads the board's own code; only the default merge destination is needed.
vi.mock('./reviewAgents', () => ({
  defaultMergeDestination: vi.fn((_source: unknown, _worktrees: unknown, branches?: string[]) =>
    branches?.includes('main') ? 'main' : '',
  ),
}))
vi.mock('./tasks', () => ({
  branchFor: vi.fn((title: string) => title.toLowerCase()),
  createBackgroundTask: vi.fn(async () => ({ id: 'wt', worktree: '/p-import-2' })),
}))
import { startAuto } from './auto'
import { leadAutoControl } from './chatWork'
import { setModel } from './agentModels'
import { closeLeadAgent } from './leadClose'
import { settleLeadStage, startLeadStage } from './leadStages'
import { invoke } from '@tauri-apps/api/core'
import { taskList } from './ipc'
import type { ProviderRun } from './orchestration'
import { useStore, workspaceOf } from '../store'
import { historyError, useChatHistory } from './chatHistory'
import { useSimpleUi, simpleKey } from './simpleUi'
import { restoredSimple } from './simple'
import {
  applyTeamHandoff,
  continueChat,
  continuationContext,
  cacheTeam,
  completeTeamTask,
  initializeTeam,
  leadPreset,
  leadDeliveryPending,
  openSavedChat,
  leadNotes,
  settleLeadNotes,
  refreshChatTeams,
  resetLead,
  retryOnAgent,
  routeCompletedTaskResults,
  saveProjectChat,
  sendWorkerMessage,
  updateTeamSettings,
  useChatTeams,
  type ChatTeam,
  type TeamControl,
} from './chatTeams'
import {
  WORKTREE_BUSY,
  type AutoRun,
  type SessionRecord,
  type Story,
  type Task,
  type TerminalSpec,
  type WorkflowAction,
  type WorkflowState,
} from '../types'
const preset = {
  id: 'codex',
  name: 'Codex',
  command: 'codex',
  kind: 'agent' as const,
  adapter: 'codex' as const,
}
const team = (patch: Partial<ChatTeam> = {}): ChatTeam => ({
  id: 'team',
  projectId: 'p',
  task: null,
  target: '/p',
  lead: { sessionId: 'lead', generation: 1, conversation: 'conversation', preset },
  state: 'running',
  workers: [preset],
  limit: 2,
  rounds: [],
  checkpoint: {
    goal: 'Goal',
    constraints: 'Keep edits',
    decisions: '',
    remaining: 'Verify',
    validation: 'Pending',
  },
  messages: [],
  reset: null,
  handoff: null,
  error: null,
  ...patch,
})
const record: SessionRecord = {
  id: 'lead',
  metadata: {
    projectId: 'p',
    projectRoot: '/p',
    projectName: 'P',
    componentId: '@task',
    terminalId: 'lead',
    name: 'Codex',
    kind: 'agent',
    adapter: 'codex',
    conversationId: 'conversation',
    command: 'codex',
  },
  spec: { cwd: '/p', command: 'codex' },
  snapshot: null,
  history: [],
  interrupted: false,
}
beforeEach(() => {
  vi.resetAllMocks()
  useChatHistory.setState({ chats: {}, errors: {} })
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      selectedAgent: 'lead',
      log: [
        {
          id: 'user',
          atMs: 2,
          stage: 'build',
          kind: 'prompt',
          sessionId: 'lead',
          text: 'Retain my changes',
          mentions: [],
        },
      ],
    },
  })
  useSimpleUi.setState({ worktrees: {} })
  useLeadConfirm.setState({ entries: {} })
  useChatTeams.setState({ teams: {}, runs: {} })
})
test('migration keeps the selected lead and visible history and initializes paused', async () => {
  useStore.setState({ sessionRecords: [record] })
  vi.mocked(invoke).mockImplementation(
    async (cmd) =>
      (cmd === 'chat_teams'
        ? { revision: '1', teams: [], runs: [] }
        : team({ state: 'paused' })) as never,
  )
  await refreshChatTeams('p')
  const initialize = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'chat_team_initialize')
  expect(initialize?.[1]).toMatchObject({
    projectId: 'p',
    seed: { sessionId: 'lead', paused: true, checkpoint: { goal: 'Retain my changes' } },
  })
  expect(useStore.getState().simple?.log[0].text).toBe('Retain my changes')
  expect(useStore.getState().simple?.selectedAgent).toBe('lead')
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'provider_job_start')).toBe(false)
})
test('fresh conversation queues a durable reset and keeps history until confirmation', async () => {
  const reset = team({
    reset: { id: 'reset', nextSession: 'lead', phase: 'queued', clearHistory: true, error: null },
  })
  vi.mocked(invoke).mockResolvedValue(reset)
  await resetLead(team())
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_control',
    expect.objectContaining({
      control: expect.objectContaining({ kind: 'reset', session: 'lead', clearHistory: true }),
    }),
  )
  expect(useStore.getState().simple?.log[0].text).toBe('Retain my changes')
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)].coordinationReset).toBe(true)
})
const answerTeams = (teams: ChatTeam[]) =>
  vi
    .mocked(invoke)
    .mockImplementation(async (command) =>
      command === 'chat_teams' ? { revision: '1', teams: teams, runs: [] } : teams[0],
    )
test('a completed task reads durable teams, so an unloaded cache cannot skip it', async () => {
  useChatTeams.setState({ teams: {}, runs: {} })
  vi.mocked(invoke).mockClear()
  answerTeams([team()])
  await completeTeamTask('p', null, 'task-done-merge', 42)
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_control',
    expect.objectContaining({
      control: { kind: 'completeTask', id: 'task-done-merge', sinceMs: 42 },
    }),
  )
})
test('a completed task leaves stopped teams alone', async () => {
  vi.mocked(invoke).mockClear()
  answerTeams([team({ state: 'stopped' })])
  await completeTeamTask('p', null, 'task-done-merge')
  expect(invoke).not.toHaveBeenCalledWith('chat_team_control', expect.anything())
})
test('a completed worktree task marks settled work finished on the project team', async () => {
  vi.mocked(invoke).mockClear()
  const project = team({ id: 'project-lead', task: null })
  answerTeams([project])
  await completeTeamTask('p', 'wt-1', 'task-done-wt1', 42)
  expect(invoke).toHaveBeenCalledWith('chat_team_control', {
    projectId: 'p',
    id: 'project-lead',
    control: { kind: 'completeTask', id: 'task-done-wt1', sinceMs: 42, worktree: 'wt-1' },
  })
})
test('a completed worktree task preserves older per-worktree teams and skips stopped ones', async () => {
  vi.mocked(invoke).mockClear()
  const project = team({ id: 'project-lead', task: null })
  const legacy = team({ id: 'legacy-wt1', task: 'wt-1', state: 'running' })
  answerTeams([legacy, project])
  await completeTeamTask('p', 'wt-1', 'task-done-wt1', 42)
  expect(invoke).toHaveBeenCalledWith('chat_team_control', {
    projectId: 'p',
    id: 'legacy-wt1',
    control: { kind: 'completeTask', id: 'task-done-wt1', sinceMs: 42 },
  })
  expect(invoke).toHaveBeenCalledWith('chat_team_control', {
    projectId: 'p',
    id: 'project-lead',
    control: { kind: 'completeTask', id: 'task-done-wt1', sinceMs: 42, worktree: 'wt-1' },
  })

  // A retired legacy team is skipped while the running project team still marks worktree work finished.
  vi.mocked(invoke).mockClear()
  answerTeams([{ ...legacy, state: 'stopped' }, project])
  await completeTeamTask('p', 'wt-1', 'task-done-wt1')
  const calls = vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === 'chat_team_control')
    .map(([, args]) => args)
  expect(calls).toEqual([
    {
      projectId: 'p',
      id: 'project-lead',
      control: { kind: 'completeTask', id: 'task-done-wt1', sinceMs: undefined, worktree: 'wt-1' },
    },
  ])
})
test('a rejected reset releases the composer', async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error('Auto or another owner controls'))
  await expect(resetLead(team())).rejects.toThrow('another owner')
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)].coordinationReset).toBe(false)
})
test('resetLead and openSavedChat return any queued message to the composer draft', async () => {
  const key = simpleKey('p', null)
  const queued = {
    sessionId: 'lead',
    generation: 1,
    text: 'queued text',
    draft: 'queued text',
    mentions: [],
    stage: 'build' as const,
    atMs: 1,
  }
  const reset = team({
    state: 'paused',
    reset: { id: 'reset', nextSession: 'lead', phase: 'queued', clearHistory: true, error: null },
  })
  useSimpleUi.getState().patch(key, { draft: 'new draft', mentions: [], queued })
  vi.mocked(invoke).mockResolvedValueOnce(reset)
  await resetLead(team({ state: 'paused' }))
  expect(useSimpleUi.getState().worktrees[key].queued).toBeUndefined()
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('new draft\n\nqueued text')

  useSimpleUi.getState().patch(key, { draft: '', mentions: [], queued })
  vi.mocked(invoke).mockResolvedValueOnce(reset)
  await openSavedChat(team({ state: 'paused' }), {
    id: 'saved-1',
    createdMs: 1,
    updatedMs: 2,
    entries: [],
    archivedFor: [],
  })
  expect(useSimpleUi.getState().worktrees[key].queued).toBeUndefined()
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('queued text')

  // A rejected change keeps the queued message intact.
  useSimpleUi.getState().patch(key, { draft: '', mentions: [], queued })
  vi.mocked(invoke).mockRejectedValueOnce(new Error('replacement pending'))
  await expect(resetLead(team({ state: 'paused' }))).rejects.toThrow('replacement pending')
  expect(useSimpleUi.getState().worktrees[key].queued).toEqual(queued)
})
test('a completed task hands off without repeating the finished work', async () => {
  useChatTeams.setState({ teams: { p: [] }, runs: {} })
  vi.mocked(invoke).mockResolvedValue(team())
  await applyTeamHandoff(
    team({
      handoff: {
        id: 'task-done-merge',
        sessionId: 'lead',
        generation: 2,
        text: 'Goal: old work',
        clearHistory: true,
        completeTask: true,
      },
    }),
  )
  const texts = useStore.getState().simple?.log.map((e) => e.text)
  expect(texts).toContain('Task complete. New lead conversation.')
  expect(texts?.join('\n')).not.toContain('old work')
})
test('failed fresh reset retains the saved conversation and workers', async () => {
  const current = team()
  useChatTeams.setState({ teams: { p: [current] }, runs: {} })
  const history = useStore.getState().simple
  vi.mocked(invoke).mockRejectedValue(new Error('Reset could not be saved'))
  await expect(resetLead(current)).rejects.toThrow('Reset could not be saved')
  expect(useStore.getState().simple).toEqual(history)
  expect(useChatTeams.getState().teams.p[0].workers).toEqual(current.workers)
})
test('a confirmed replacement clears once, retains a handoff and keeps clear reply boundaries after restore', async () => {
  const confirmed = team({
    lead: { ...team().lead, generation: 2 },
    handoff: {
      id: 'reset',
      sessionId: 'lead',
      generation: 2,
      text: 'Goal and validation retained',
      clearHistory: true,
    },
  })
  useStore.getState().setSession('lead', {
    generation: 1,
    running: true,
    replies: [{ sequence: 8, atMs: 4, text: 'old reply', turn: null }],
  })
  vi.mocked(invoke).mockResolvedValue(team({ lead: confirmed.lead }))
  await applyTeamHandoff(confirmed)
  const simple = useStore.getState().simple!
  expect(simple.log).toHaveLength(1)
  expect(simple.log[0].text).toContain('Goal and validation retained')
  expect(simple.coordinationHandoff).toBe('reset')
  expect(simple.clearBoundary?.runs).toContainEqual({
    sessionId: 'lead',
    generation: 1,
    sequence: 8,
  })
  useStore.getState().patchTask('p', null, { simple: restoredSimple(simple) })
  await applyTeamHandoff(confirmed)
  expect(useStore.getState().simple?.log).toEqual(simple.log)
})
test('handoffs apply to their own background worktree without clearing another worktree', async () => {
  useStore.getState().patchTask('p', 'worker-task', {
    simple: {
      startedMs: 1,
      log: [
        {
          id: 'background',
          atMs: 2,
          kind: 'prompt',
          stage: 'build',
          text: 'Background goal',
          mentions: [],
        },
      ],
    },
  })
  const main = useStore.getState().simple
  const background = team({
    task: 'worker-task',
    handoff: {
      id: 'reset',
      sessionId: 'other-lead',
      generation: 3,
      text: 'Background handoff',
      clearHistory: true,
    },
  })
  vi.mocked(invoke).mockResolvedValue({ ...background, handoff: null })
  await applyTeamHandoff(background)
  expect(useStore.getState().simple).toEqual(main)
  expect(workspaceOf(useStore.getState(), 'worker-task').simple?.selectedAgent).toBe('other-lead')
  expect(workspaceOf(useStore.getState(), 'worker-task').simple?.log[0].text).toContain(
    'Background handoff',
  )
})
test('failed handoff acknowledgement does not clear newly arrived visible history on retry', async () => {
  const confirmed = team({
    handoff: {
      id: 'reset',
      sessionId: 'lead',
      generation: 2,
      text: 'Retained goal',
      clearHistory: true,
    },
  })
  let acknowledged = 0
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'chat_team_control' && !acknowledged++) throw new Error('lost reply')
    return cmd.startsWith('chat_history') ? null : team()
  })
  await expect(applyTeamHandoff(confirmed)).rejects.toThrow('lost reply')
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', null, {
    simple: {
      ...simple,
      log: [
        ...simple.log,
        {
          id: 'new',
          atMs: Date.now() + 1,
          kind: 'prompt',
          stage: 'build',
          text: 'new user message',
          mentions: [],
        },
      ],
    },
  })
  await applyTeamHandoff(confirmed)
  expect(useStore.getState().simple?.log.at(-1)?.text).toBe('new user message')
})
test('a waiting note rides the user’s prompt to the lead and never holds it', async () => {
  const message = { sequence: 1, sender: 'patchbay', recipient: 'lead', assignment: null }
  const note = { ...message, id: 'note-1', text: 'The user started a merge.', generation: null }
  cacheTeam(team({ messages: [{ ...note, state: 'pending', passive: true }] }))
  expect(leadDeliveryPending('p', null, 'lead', 1)).toBe(false)
  // Another session is not the lead, so it carries nothing.
  expect(leadNotes('p', null, 'worker').text).toBe('')
  const notes = leadNotes('p', null, 'lead')
  expect(notes.text).toBe('[Patchbay note, no reply needed]\nThe user started a merge.')
  vi.mocked(invoke).mockResolvedValue(team())
  await settleLeadNotes('p', null, notes.ids)
  expect(invoke).toHaveBeenCalledWith('chat_team_control', {
    projectId: 'p',
    id: 'team',
    control: { kind: 'notesDelivered', ids: ['note-1'] },
  })
  // An ordinary undelivered message still holds the prompt.
  cacheTeam(team({ messages: [{ ...note, state: 'pending' }] }))
  expect(leadDeliveryPending('p', null, 'lead', 1)).toBe(true)
})
test('messages held for a limit-stopped lead never hold the user’s prompt', () => {
  const message = {
    id: 'held',
    sequence: 1,
    sender: 'worker',
    recipient: 'lead',
    assignment: null,
    text: 'Done',
    generation: null,
  }
  cacheTeam(team({ recovery: true, messages: [{ ...message, state: 'pending' }] }))
  expect(leadDeliveryPending('p', null, 'lead', 1)).toBe(true)
  useStore.setState({
    sessions: {
      lead: { status: { agent: { state: 'idle', sinceMs: 5, limitStoppedMs: 5 } } },
    } as never,
  })
  expect(leadDeliveryPending('p', null, 'lead', 1)).toBe(false)
  // A write already under way still owns the prompt.
  cacheTeam(team({ messages: [{ ...message, state: 'sending' }] }))
  expect(leadDeliveryPending('p', null, 'lead', 1)).toBe(true)
})
test('side messages address the stored team and assignment and preserve their text', async () => {
  vi.mocked(invoke).mockResolvedValue(team())
  await sendWorkerMessage(team(), 'assignment-a', 'Check this constraint')
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_message',
    expect.objectContaining({
      projectId: 'p',
      id: 'team',
      assignment: 'assignment-a',
      text: 'Check this constraint',
      messageId: expect.any(String),
    }),
  )
})
test('initializing the selected lead uses its authenticated preset rather than injected briefing arguments', async () => {
  vi.mocked(invoke).mockResolvedValue(team())
  await initializeTeam('p', null, {
    ...record,
    spec: { cwd: '/p', command: 'codex --injected-briefing' },
  })
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_initialize',
    expect.objectContaining({
      seed: expect.objectContaining({ preset: expect.objectContaining({ command: 'codex' }) }),
    }),
  )
})

test('initializing a lead syncs the enabled sub-builder role before returning', async () => {
  useStore.getState().setAgentRoles({ worker: [preset.id] })
  const initialized = team()
  const synced = team({ agentRoles: { worker: [preset.id] } })
  vi.mocked(invoke).mockResolvedValueOnce(initialized).mockResolvedValueOnce(synced)

  await expect(initializeTeam('p', null, record)).resolves.toEqual(synced)
  expect(invoke).toHaveBeenNthCalledWith(
    2,
    'chat_team_control',
    expect.objectContaining({
      control: expect.objectContaining({ kind: 'catalog', roles: { worker: [preset.id] } }),
    }),
  )
})

const claude = {
  id: 'claude',
  name: 'Claude',
  category: 'Agents',
  command: 'claude',
  kind: 'agent' as const,
  adapter: 'claude' as const,
  source: 'builtin' as const,
}
const controls = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'chat_team_control')
    .map(([, args]) => (args as { control: TeamControl }).control)

test('the team’s sub-builder presets follow the Sub-builders role', async () => {
  useStore.setState({ devices: [claude] })
  useStore.getState().setAgentRoles({ worker: ['claude'] })
  vi.mocked(invoke).mockResolvedValue(team())

  await initializeTeam('p', null, record)
  expect(controls()).toContainEqual({
    kind: 'settings',
    workers: [expect.objectContaining({ id: 'claude', command: 'claude' })],
    limit: 2,
  })
})

test('an edited Sub-builders preset is resent although its id is unchanged', async () => {
  useStore.setState({ devices: [{ ...claude, command: 'claude --model new' }] })
  useStore.getState().setAgentRoles({ worker: ['claude'] })
  vi.mocked(invoke).mockResolvedValue(
    team({ workers: [{ ...claude, command: 'claude --model old' }] }),
  )

  await initializeTeam('p', null, record)
  expect(controls()).toContainEqual(
    expect.objectContaining({
      kind: 'settings',
      workers: [expect.objectContaining({ command: 'claude --model new' })],
    }),
  )
})

test('settings updates keep the other field from the latest team', async () => {
  const saved = team({ limit: 2 })
  cacheTeam(saved)
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    const { control } = args as { control: Extract<TeamControl, { kind: 'settings' }> }
    return team({ workers: control.workers, limit: control.limit })
  })

  await Promise.all([
    updateTeamSettings(saved, { limit: 4 }),
    updateTeamSettings(saved, { workers: [claude] }),
  ])
  expect(controls()).toEqual([
    { kind: 'settings', workers: [preset], limit: 4 },
    { kind: 'settings', workers: [claude], limit: 4 },
  ])
})

test('an empty Sub-builders role leaves the team’s presets alone', async () => {
  useStore.setState({ devices: [claude] })
  useStore.getState().setAgentRoles({})
  vi.mocked(invoke).mockResolvedValue(team())

  await initializeTeam('p', null, record)
  expect(controls().map((c) => c.kind)).not.toContain('settings')
})

test('a reply from the replacement that arrives before handoff acknowledgement stays visible', async () => {
  const original = useStore.getState().simple!
  useStore.getState().patchTask('p', null, {
    simple: {
      ...original,
      log: [
        ...original.log,
        {
          id: 'new-reply',
          atMs: 110,
          kind: 'reply',
          stage: 'build',
          sessionId: 'lead',
          generation: 2,
          sequence: 1,
          text: 'Fresh conversation reply',
        },
      ],
    },
  })
  useStore.getState().setSession('lead', {
    generation: 2,
    running: true,
    replies: [{ sequence: 1, atMs: 110, text: 'Fresh conversation reply', turn: null }],
  })
  const confirmed = team({
    handoff: {
      id: 'reset',
      sessionId: 'lead',
      generation: 2,
      startedMs: 100,
      text: 'Retained handoff',
      clearHistory: true,
    },
  })
  vi.mocked(invoke).mockResolvedValue({ ...confirmed, handoff: null })
  await applyTeamHandoff(confirmed)
  const simple = useStore.getState().simple!
  expect(simple.log.map((entry) => entry.text)).toEqual([
    expect.stringContaining('Retained handoff'),
    'Fresh conversation reply',
  ])
  expect(simple.clearBoundary?.runs.some((r) => r.sessionId === 'lead' && r.generation === 2)).toBe(
    false,
  )
})

test('a side-message RPC with an uncertain reply retries the same durable identity', async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error('reply lost')).mockResolvedValue(team())
  await expect(
    sendWorkerMessage(team(), 'unique-retry-worker', 'Keep this message once'),
  ).rejects.toThrow('reply lost')
  await sendWorkerMessage(team(), 'unique-retry-worker', 'Keep this message once')
  const messages = vi
    .mocked(invoke)
    .mock.calls.filter(([command]) => command === 'chat_team_message')
  expect(messages[0][1]).toEqual(messages[1][1])
})

function mockRequestDriver(action: WorkflowAction, settings = {}) {
  const saved = team({
    requests: [{ id: 'request', action, settings, state: 'queued', result: null }],
  })
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'chat_teams') return { revision: '1', teams: [saved], runs: [] } as never
    if (cmd === 'chat_team_control') {
      const { control } = args as { control: TeamControl }
      if (control.kind === 'requestState') {
        const request = saved.requests!.find((r) => r.id === control.id)!
        if (control.state === 'starting' && !['queued', 'waiting'].includes(request.state))
          throw new Error('Already claimed')
        request.state = control.state
        request.result = control.result
        request.follow = control.follow
      }
    }
    return saved as never
  })
  return saved
}
/** The run id the lead's request allocated for its latest Auto start. */
const startedRunId = () => {
  const runId = vi.mocked(startAuto).mock.calls.at(-1)?.[2].runId
  expect(runId).toEqual(expect.any(String))
  return runId!
}
/** The mocked Auto start records a run under the id it was given, as the real one does. */
function startsRun() {
  vi.mocked(startAuto).mockImplementation(async (projectId, task, settings) => {
    useStore.getState().patchTask(projectId, task, {
      auto: { runId: settings.runId ?? 'run', status: 'running', stage: 'plan' } as AutoRun,
    })
  })
}
test('lead workflow controls claim requests once before applying the existing Auto handler', async () => {
  const saved = mockRequestDriver('pauseAuto')
  await Promise.all([refreshChatTeams('p'), refreshChatTeams('p')])
  expect(leadAutoControl).toHaveBeenCalledExactlyOnceWith('p', null, 'pause')
  expect(saved.requests![0].state).toBe('completed')
})
test('merge confirmation leaves other controls runnable and approval launches once', async () => {
  const saved = mockRequestDriver('startMerge', {
    mergeAnyway: true,
    instruction: 'Retain my changes',
  })
  saved.requests!.push({
    id: 'other',
    action: 'pauseAuto',
    state: 'queued',
    settings: {},
    result: null,
  })
  await refreshChatTeams('p')
  expect(saved.requests!.map((r) => r.state)).toEqual(['queued', 'completed'])
  expect(startLeadStage).not.toHaveBeenCalled()
  await answerLeadMerge(saved, 'request', true)
  await refreshChatTeams('p')
  expect(startLeadStage).toHaveBeenCalledOnce()
})
test('declining a source commit fails the merge', async () => {
  const saved = mockRequestDriver('startMerge', {
    commitSource: [' M file'],
    instruction: 'Retain my changes',
  })
  await refreshChatTeams('p')
  await answerLeadMerge(saved, 'request', false)
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('declined'),
  })
  expect(startLeadStage).not.toHaveBeenCalled()
})
test('an invented citation fails before confirmation', async () => {
  const saved = mockRequestDriver('startMerge', { mergeAnyway: true, instruction: 'invented' })
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('failed')
  expect(useLeadConfirm.getState().entries).toEqual({})
})
test('a failed merge preflight fails the request without asking for confirmation', async () => {
  const { preflightLeadMerge } = await import('./leadStages')
  vi.mocked(preflightLeadMerge).mockRejectedValueOnce(
    new Error('Review blocked\nUncommitted files'),
  )
  const saved = mockRequestDriver('startMerge', {
    mergeAnyway: true,
    instruction: 'Retain my changes',
  })
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('Uncommitted files'),
  })
  expect(useLeadConfirm.getState().entries).toEqual({})
})
test('a racing failure transition in merge confirmation does not abort later requests', async () => {
  const saved = mockRequestDriver('startMerge', { mergeAnyway: true, instruction: 'invented' })
  saved.requests!.push({
    id: 'other',
    action: 'pauseAuto',
    state: 'queued',
    settings: {},
    result: null,
  })
  const baseInvoke = vi.mocked(invoke).getMockImplementation()!
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    const control = (args as { control?: TeamControl } | undefined)?.control
    if (cmd === 'chat_team_control' && control?.kind === 'requestState' && control.id === 'request')
      throw new Error('Request already claimed or finished')
    return baseInvoke(cmd, args)
  })
  await expect(refreshChatTeams('p')).resolves.toBeUndefined()
  expect(saved.requests![1].state).toBe('completed')
})
test('merge confirmation loads saved chat history after restart and leaves the request pending if that read fails', async () => {
  const { useChatHistory } = await import('./chatHistory')
  useChatHistory.setState({ chats: {}, errors: {} })
  useStore.getState().patchTask('p', null, {
    simple: { startedMs: 1, chatId: 'chat-a', log: [] } as never,
  })
  const saved = mockRequestDriver('startMerge', {
    mergeAnyway: true,
    instruction: 'Saved approval',
  })
  saved.requests!.push({
    id: 'other',
    action: 'pauseAuto',
    state: 'queued',
    settings: {},
    result: null,
  })
  const baseInvoke = vi.mocked(invoke).getMockImplementation()!
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'chat_history_read') throw new Error('Disk temporarily unavailable')
    return baseInvoke(cmd, args)
  })
  await refreshChatTeams('p')
  expect(saved.requests!.map((r) => r.state)).toEqual(['queued', 'completed'])
  expect(useLeadConfirm.getState().entries).toEqual({})

  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'chat_history_read') {
      return {
        revision: '1',
        document: {
          version: 1,
          chats: [
            {
              id: 'chat-a',
              createdMs: 1,
              updatedMs: 2,
              archivedFor: [],
              entries: [
                {
                  id: 'p1',
                  kind: 'prompt',
                  stage: 'plan',
                  atMs: 5,
                  text: 'Saved approval',
                  mentions: [],
                },
              ],
            },
          ],
        },
      } as never
    }
    return baseInvoke(cmd, args)
  })
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('queued')
  expect(
    useLeadConfirm.getState().entries[JSON.stringify(['p', saved.id, 'request'])],
  ).toMatchObject({
    cited: 'Saved approval',
    confirmed: false,
  })
})
test.each(['setWorktreeCleanup', 'startMerge'] satisfies WorkflowAction[])(
  '%s loads saved chat history after restart before verifying consent',
  async (action) => {
    const { useChatHistory } = await import('./chatHistory')
    useChatHistory.setState({ chats: {}, errors: {} })
    useStore.getState().patchTask('p', null, {
      simple: { startedMs: 1, chatId: 'chat-a', log: [] } as never,
    })
    const saved = mockRequestDriver(action, {
      ...(action === 'setWorktreeCleanup' ? { enabled: true } : {}),
      instruction: 'Saved permission',
    })
    const baseInvoke = vi.mocked(invoke).getMockImplementation()!
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'chat_history_read') throw new Error('Disk temporarily unavailable')
      return baseInvoke(cmd, args)
    })
    await refreshChatTeams('p')
    expect(saved.requests![0].state).toBe('queued')
    if (action === 'startMerge') expect(startLeadStage).not.toHaveBeenCalled()

    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === 'chat_history_read') {
        return {
          revision: '1',
          document: {
            version: 1,
            chats: [
              {
                id: 'chat-a',
                createdMs: 1,
                updatedMs: 2,
                archivedFor: [],
                entries: [
                  {
                    id: 'p1',
                    kind: 'prompt',
                    stage: 'plan',
                    atMs: 5,
                    text: 'Saved permission',
                    mentions: [],
                  },
                ],
              },
            ],
          },
        } as never
      }
      return baseInvoke(cmd, args)
    })
    await refreshChatTeams('p')
    expect(saved.requests![0].state).toBe(
      action === 'setWorktreeCleanup' ? 'completed' : 'starting',
    )
    if (action === 'startMerge') expect(startLeadStage).toHaveBeenCalledOnce()
  },
)
test('merge confirmation uses the live log even when saved chat history cannot be read, and notifies once on a miss', async () => {
  const { useChatHistory } = await import('./chatHistory')
  useChatHistory.setState({ chats: {}, errors: {} })
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      chatId: 'chat-a',
      log: [
        {
          id: 'live-1',
          kind: 'prompt',
          stage: 'plan',
          atMs: 5,
          text: 'Merge anyway now',
          mentions: [],
        },
      ],
    } as never,
  })
  const saved = mockRequestDriver('startMerge', {
    mergeAnyway: true,
    instruction: 'Merge anyway now',
  })
  const baseInvoke = vi.mocked(invoke).getMockImplementation()!
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd === 'chat_history_read') throw new Error('Corrupt history')
    return baseInvoke(cmd, args)
  })
  await refreshChatTeams('p')
  expect(
    useLeadConfirm.getState().entries[JSON.stringify(['p', saved.id, 'request'])],
  ).toMatchObject({ cited: 'Merge anyway now', confirmed: false })
  expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'chat_history_read')).toHaveLength(
    0,
  )

  // Missing from the live log: history read fails, request stays pending, user is notified once.
  useLeadConfirm.setState({ entries: {} })
  const notify = vi.spyOn(useStore.getState(), 'setNotificationToast')
  saved.requests![0] = {
    ...saved.requests![0],
    id: 'miss-req',
    settings: { mergeAnyway: true, instruction: 'Saved only quote' },
  }
  await refreshChatTeams('p')
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('queued')
  const historyNotices = notify.mock.calls.filter(
    (call) => call[0]?.heading === 'Chat history unavailable',
  )
  expect(historyNotices).toHaveLength(1)
  notify.mockRestore()
})
test('an existing merge confirmation is not re-verified when the open chat changes', async () => {
  const saved = mockRequestDriver('startMerge', {
    mergeAnyway: true,
    instruction: 'Old chat quote',
  })
  const key = JSON.stringify(['p', saved.id, 'request'])
  useLeadConfirm.setState({
    entries: {
      [key]: {
        source: 'feature',
        destination: 'main',
        cited: 'Old chat quote',
        confirmed: false,
      },
    },
  })
  useStore.getState().patchTask('p', null, {
    simple: { startedMs: 100, chatId: 'chat-b', log: [] } as never,
  })
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('queued')
  expect(useLeadConfirm.getState().entries[key]).toMatchObject({
    cited: 'Old chat quote',
    confirmed: false,
  })
})
test('oversized merge preflight errors are bounded before saving requestState', async () => {
  const { preflightLeadMerge } = await import('./leadStages')
  vi.mocked(preflightLeadMerge).mockRejectedValueOnce(new Error('x'.repeat(100 * 1024)))
  const saved = mockRequestDriver('startMerge', {
    mergeAnyway: true,
    instruction: 'Retain my changes',
  })
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('failed')
  expect(new TextEncoder().encode(saved.requests![0].result ?? '').length).toBeLessThan(64 * 1024)
  expect(saved.requests![0].result).toContain('(truncated)')
})
test.each(['startPlan', 'startBuild', 'startFix', 'startMerge'] satisfies WorkflowAction[])(
  '%s runs its stage for the team once',
  async (action) => {
    const saved = mockRequestDriver(action)
    await Promise.all([refreshChatTeams('p'), refreshChatTeams('p')])
    expect(startLeadStage).toHaveBeenCalledOnce()
    expect(saved.requests![0].state).toBe('starting')
  },
)
test.each([undefined, { worker: [] }, { worker: ['uninstalled'] }])(
  'startAgent fails before delegating with sub-builder roles %j',
  async (roles) => {
    const saved = mockRequestDriver('startAgent', { preset: preset.id, instructions: 'Inspect' })
    saved.agentRoles = roles
    await refreshChatTeams('p')
    expect(saved.requests![0]).toMatchObject({
      state: 'failed',
      result:
        'Sub-builders are off (Settings → Agent roles → Sub-builders). Use a stage such as startPlan, startBuild or startAuto, or ask the user to turn sub-builders on.',
    })
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).not.toContain(
      'chat_team_delegate_shared',
    )
  },
)

test('a running lead stage is checked for its agent finishing', async () => {
  const saved = mockRequestDriver('startBuild')
  saved.requests![0].state = 'running'
  vi.mocked(settleLeadStage).mockResolvedValueOnce(undefined)
  await refreshChatTeams('p')
  expect(settleLeadStage).toHaveBeenCalledOnce()
  expect(startLeadStage).not.toHaveBeenCalled()
})
test('work under way settles while a change waits on a forgotten lead, and nothing starts', async () => {
  const saved = mockRequestDriver('startBuild')
  saved.reset = {
    id: 'clear',
    nextSession: 'lead',
    phase: 'queued',
    clearHistory: true,
    error: null,
  }
  await refreshChatTeams('p')
  expect(startLeadStage).not.toHaveBeenCalled()
  saved.requests![0].state = 'running'
  vi.mocked(settleLeadStage).mockResolvedValue(undefined)
  await refreshChatTeams('p')
  expect(settleLeadStage).toHaveBeenCalledOnce()
  // A lead that still exists is being replaced now, so its work waits for that.
  useStore.setState({ sessionRecords: [record] })
  await refreshChatTeams('p')
  expect(settleLeadStage).toHaveBeenCalledOnce()
})
test.each(['running', 'paused'] as const)(
  'closeAgent runs once while work is %s and reports what it closed',
  async (state) => {
    const saved = mockRequestDriver('closeAgent', { session: 'fixer', reason: 'Stalled' })
    saved.state = state
    vi.mocked(closeLeadAgent).mockResolvedValue('Closed Builder.')
    await Promise.all([refreshChatTeams('p'), refreshChatTeams('p')])
    expect(closeLeadAgent).toHaveBeenCalledOnce()
    expect(saved.requests![0]).toMatchObject({ state: 'completed', result: 'Closed Builder.' })
  },
)
test.each(['running', 'paused'] as const)(
  'setWorktreeCleanup saves the setting while work is %s and reports it',
  async (state) => {
    useStore.getState().patchTask('p', null, {
      simple: {
        startedMs: 1,
        selectedAgent: 'lead',
        log: [
          {
            id: 'cleanup-prompt',
            atMs: 2,
            stage: 'merge',
            kind: 'prompt',
            sessionId: 'lead',
            text: 'Turn on worktree cleanup',
            mentions: [],
          },
        ],
      },
    })
    const saved = mockRequestDriver('setWorktreeCleanup', {
      enabled: true,
      instruction: 'Turn on worktree cleanup',
    })
    saved.state = state
    await refreshChatTeams('p')
    expect(useStore.getState().workspaceSettings.autoWorktreeCleanup).toBe(true)
    expect(saved.requests![0]).toMatchObject({
      state: 'completed',
      result: 'Worktree cleanup for Auto and Chat lead merges is now on',
    })
    expect(invoke).toHaveBeenCalledWith(
      'chat_team_control',
      expect.objectContaining({
        control: expect.objectContaining({ kind: 'catalog', autoWorktreeCleanup: true }),
      }),
    )
  },
)
test('a changed cleanup setting reaches the team before the next message', async () => {
  useStore.setState({ workspaceSettings: { autoWorktreeCleanup: true } })
  const stale = team()
  vi.mocked(invoke)
    .mockResolvedValueOnce({ session: record, generation: 1, outcome: 'connected', team: stale })
    .mockResolvedValueOnce(team({ autoWorktreeCleanup: true }))
  const result = await continueChat(stale)
  expect(result.team.autoWorktreeCleanup).toBe(true)
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_control',
    expect.objectContaining({
      control: expect.objectContaining({ kind: 'catalog', autoWorktreeCleanup: true }),
    }),
  )
})
test('a refused closeAgent reports why', async () => {
  const saved = mockRequestDriver('closeAgent', { session: 'mine', reason: 'Stalled' })
  vi.mocked(closeLeadAgent).mockRejectedValueOnce(new Error('The user started this agent.'))
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('The user started this agent.'),
  })
})
test('a stage is left to the closeAgent that is stopping its agent', async () => {
  const saved = mockRequestDriver('startFix')
  Object.assign(saved.requests![0], {
    state: 'running',
    result: JSON.stringify({ sessionId: 'fixer', startedMs: 1 }),
  })
  const closing = {
    id: 'close',
    action: 'closeAgent' as const,
    settings: { session: 'fixer', reason: 'Stalled' },
    state: 'starting' as WorkflowState,
    result: null,
  }
  saved.requests!.push(closing)
  await refreshChatTeams('p')
  expect(settleLeadStage).not.toHaveBeenCalled()
  // A restart leaves the close uncertain, so the stage settles from its agent again.
  closing.state = 'uncertain'
  vi.mocked(settleLeadStage).mockResolvedValueOnce(undefined)
  await refreshChatTeams('p')
  expect(settleLeadStage).toHaveBeenCalledOnce()
})
test('a queued request in a worktree the store has not loaded yet starts there', async () => {
  const saved = mockRequestDriver('startBuild', { worktree: 'w2' })
  vi.mocked(taskList).mockResolvedValueOnce([
    { id: 'w2', worktree: '/p-w2', missing: false } as Task,
  ])
  await refreshChatTeams('p')
  expect(startLeadStage).toHaveBeenCalledOnce()
  expect(vi.mocked(startLeadStage).mock.calls[0][0]).toMatchObject({ task: 'w2', target: '/p-w2' })
  expect(saved.requests![0].state).toBe('starting')
})
test('a queued request waits while the worktree list cannot be read, and fails once it is gone', async () => {
  const saved = mockRequestDriver('startBuild', { worktree: 'gone' })
  vi.mocked(taskList).mockRejectedValueOnce(new Error('offline'))
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('queued')
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({ state: 'failed' })
  expect(saved.requests![0].result).toContain('Worktree gone is no longer open')
  expect(startLeadStage).not.toHaveBeenCalled()
})
test('a lead stage refused by a worktree owner fails instead of repeating its handoff', async () => {
  const saved = mockRequestDriver('startBuild')
  vi.mocked(startLeadStage).mockRejectedValueOnce(new Error('This worktree is controlled by Auto'))
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('failed')
})
test('a lead stage refused by a merge agent asks the lead to check with the user', async () => {
  const saved = mockRequestDriver('startBuild')
  vi.mocked(startLeadStage).mockRejectedValueOnce(
    new Error(`${WORKTREE_BUSY} by “Merge feature → main”; stop it there first`),
  )
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('Ask the user whether to stop that merge agent'),
  })
})
test('a lead stage that cannot start reports why', async () => {
  const saved = mockRequestDriver('startFix')
  vi.mocked(startLeadStage).mockRejectedValueOnce(new Error('Review this worktree first'))
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('Review this worktree first'),
  })
})
test('an overlapping Auto start remains waiting and can be retried after scope release', async () => {
  const saved = mockRequestDriver('startAuto', { goal: 'New task' })
  startsRun()
  vi.mocked(startAuto).mockRejectedValueOnce(
    new Error('An unfinished provider run controls this worktree'),
  )
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].state).toBe('waiting'))
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(startAuto).toHaveBeenCalledTimes(2))
  await vi.waitFor(() => expect(saved.requests![0].result).toContain('runId'))
  expect(saved.requests![0].state).toBe('running')
  expect(startAuto).toHaveBeenLastCalledWith(
    'p',
    null,
    expect.objectContaining({ goal: 'New task', merge: { mode: 'ask', destinationBranch: '' } }),
  )
})

test.each([
  [false, undefined, undefined, 'standard'],
  [true, undefined, undefined, 'light'],
  [false, 'implement', 'light', 'light'],
] as const)(
  'lead Auto starts use matching defaults and honor explicit settings (Simple %s, stage %s, effort %s)',
  async (chatMode, stage, effort, expectedEffort) => {
    const previous: AutoRun = {
      goal: 'Old task',
      effort: 'thorough',
      device: 'old-device',
      merge: { mode: 'ask', destinationBranch: 'main' },
      agents: { plan: 'planner' },
      reviewers: ['reviewer'],
      scanners: ['scanner'],
      workers: ['worker'],
      overrides: { maxRounds: 4, severityFloor: 'low', validate: true },
      autonomous: true,
      background: true,
      resumeOnUsageReset: true,
      runId: 'old-run',
      ownershipId: 'old-owner',
      stage: 'done',
      status: 'done',
      round: 3,
      sessionId: 'old-session',
      sessionRequestId: 'old-request',
      implementationRun: 'old-build',
      implementationLaunch: 'old-launch',
      scanRound: 'old-scan',
      log: [{ atMs: 1, text: 'Old log' }],
    }
    useStore.setState({
      chatMode,
      devices: [
        {
          id: 'claude',
          name: 'Claude',
          command: 'claude',
          kind: 'agent',
          source: 'builtin',
          category: 'agents',
        },
        {
          id: 'codex',
          name: 'Codex',
          command: 'codex',
          kind: 'agent',
          source: 'builtin',
          category: 'agents',
        },
      ],
      agentRoles: {
        plan: ['claude'],
        review: ['claude', 'codex'],
        scan: ['claude'],
        worker: ['codex'],
      },
    })
    useStore.getState().patchTask('p', null, { auto: previous })
    startsRun()
    const saved = mockRequestDriver('startAuto', {
      ...(effort ? { effort } : {}),
      ...(stage ? { stage } : {}),
    })
    await refreshChatTeams('p')
    expect(saved.requests![0].state).toBe('running')
    await vi.waitFor(() => expect(startAuto).toHaveBeenCalledTimes(1))
    const runId = startedRunId()
    expect(runId).not.toBe(previous.runId)
    expect(startAuto).toHaveBeenCalledExactlyOnceWith('p', null, {
      runId,
      leadRequestId: 'request',
      goal: 'Goal',
      effort: expectedEffort,
      device: 'claude',
      merge: previous.merge,
      agents: {
        plan: 'claude',
        implement: 'claude',
        review: 'claude',
        fix: 'claude',
        // Unassigned `merge` falls back to the Codex lead's preset.
        merge: 'codex',
        scan: 'claude',
        worker: 'codex',
      },
      reviewers: ['claude', 'codex'],
      scanners: ['claude'],
      workers: ['codex'],
      overrides: chatMode ? { maxRounds: 4 } : previous.overrides,
      autonomous: true,
      background: true,
      resumeOnUsageReset: true,
      ...(stage ? { stage } : {}),
    })
  },
)

test('a lead Auto start for a story uses its text as the goal and links it once started', async () => {
  const stories = await import('./stories')
  const saved = mockRequestDriver('startAuto', { story: 's1', goal: 'Something else' })
  startsRun()
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].result).toContain('runId'))
  expect(saved.requests![0]).toMatchObject({
    state: 'running',
    result: JSON.stringify({ task: null, story: 's1', runId: startedRunId() }),
  })
  const settings = vi.mocked(startAuto).mock.calls[0][2]
  expect(settings.goal).toBe('Import\n\n- [ ] Works')
  expect(settings).not.toHaveProperty('story')
  expect(settings.storyIds).toEqual(['s1'])
  expect(stories.assertAvailable).toHaveBeenCalled()
})

test('a lead Auto start in a new worktree creates it in the background and links its story first', async () => {
  const stories = await import('./stories')
  const tasks = await import('./tasks')
  const saved = mockRequestDriver('startAuto', {
    story: 's1',
    newWorktree: true,
    merge: { mode: 'ask', destinationBranch: 'main' },
    autonomous: false,
    background: false,
  })
  startsRun()
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].result).toContain('runId'))
  // Saved before Auto starts, so a restart during the worktree's setup reuses the worktree.
  const results = vi
    .mocked(invoke)
    .mock.calls.flatMap(([cmd, args]) =>
      cmd === 'chat_team_control' ? [(args as { control: TeamControl }).control] : [],
    )
  expect(results).toContainEqual({
    kind: 'requestState',
    id: 'request',
    state: 'running',
    result: JSON.stringify({
      task: 'wt',
      story: 's1',
      previousStories: [{ id: 's1' }],
      branch: 'import-2',
      plannedRunId: startedRunId(),
    }),
  })
  expect(tasks.createBackgroundTask).toHaveBeenCalledExactlyOnceWith('p', {
    title: 'Import',
    branch: 'import-2',
    base: 'main',
    components: [],
  })
  expect(stories.claimStories).toHaveBeenCalledExactlyOnceWith(
    'p',
    'wt',
    expect.any(String),
    ['s1'],
    undefined,
    undefined,
    undefined,
    'request',
  )
  const settings = vi.mocked(startAuto).mock.calls[0][2]
  expect(vi.mocked(startAuto).mock.calls[0][1]).toBe('wt')
  // The lead may turn autonomy off, but a run beside the user's screen keeps driving.
  expect(settings).toMatchObject({ autonomous: false, background: true, resumeOnUsageReset: true })
  expect(settings).not.toHaveProperty('newWorktree')
  expect(settings.storyIds).toEqual(['s1'])
  expect(saved.requests![0]).toMatchObject({
    state: 'running',
    result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import-2', runId: startedRunId() }),
  })
})

test("a new worktree starts from the merge defaults, not the lead worktree's last run", async () => {
  const tasks = await import('./tasks')
  useStore.getState().patchTask('p', null, {
    auto: {
      runId: 'old',
      status: 'done',
      stage: 'done',
      merge: { mode: 'auto', destinationBranch: 'release' },
    } as AutoRun,
  })
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  startsRun()
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].result).toContain('runId'))
  // It starts where its run will merge, the local main, not the checkout's open HEAD.
  expect(vi.mocked(tasks.createBackgroundTask).mock.calls[0]?.[1].base).toBe('main')
  expect(vi.mocked(startAuto).mock.calls[0][2].merge).toEqual({
    mode: 'ask',
    destinationBranch: '',
  })
})

test('a story whose Auto does not start in its new worktree fails once and returns to the backlog', async () => {
  const stories = await import('./stories')
  const tasks = await import('./tasks')
  useStore.setState({ stories: [{ id: 's1', task: 'wt' } as Story] })
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  vi.mocked(startAuto).mockRejectedValue(new Error('This worktree is controlled by another run'))
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].state).toBe('failed'))
  expect(saved.requests![0].result).toContain(
    'Worktree branch import-2 was created for story s1, but Auto did not start',
  )
  expect(stories.restoreStories).toHaveBeenCalled()
  // An ownership error never makes it wait for a retry that would create another worktree.
  await refreshChatTeams('p')
  expect(tasks.createBackgroundTask).toHaveBeenCalledOnce()
})

test('a worktree creation failure is never retried', async () => {
  const tasks = await import('./tasks')
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  vi.mocked(tasks.createBackgroundTask).mockRejectedValue(
    new Error('An unfinished provider run controls this worktree'),
  )
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].state).toBe('failed'))
  expect(saved.requests![0].result).toContain("Story s1's worktree could not be created")
  await refreshChatTeams('p')
  expect(tasks.createBackgroundTask).toHaveBeenCalledOnce()
})

test('a story the board could not link to its new worktree fails, naming the branch', async () => {
  const stories = await import('./stories')
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  vi.mocked(stories.claimStories).mockRejectedValueOnce(new Error('store locked'))
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].state).toBe('failed'))
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining(
      'Worktree branch import-2 was created for story s1, but the story could not be linked',
    ),
  })
  expect(startAuto).not.toHaveBeenCalled()
})

test('a new worktree start interrupted by a restart starts again in the same worktree', async () => {
  const tasks = await import('./tasks')
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  saved.requests![0].state = 'running'
  saved.requests![0].result = JSON.stringify({ task: 'wt', story: 's1', branch: 'import-2' })
  startsRun()
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].result).toContain(`"runId":"${startedRunId()}"`))
  expect(vi.mocked(startAuto).mock.calls[0][1]).toBe('wt')
  expect(tasks.createBackgroundTask).not.toHaveBeenCalled()
})

test('a restart before the worktree was saved reuses the worktree made for its branch', async () => {
  const tasks = await import('./tasks')
  useStore.setState({ tasks: [{ id: 'wt', branch: 'import-2' } as Task] })
  // The project checkout's own run is not this request's.
  useStore.getState().patchTask('p', null, {
    auto: { runId: 'mine', status: 'running', stage: 'plan' } as AutoRun,
  })
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  saved.requests![0].state = 'running'
  saved.requests![0].result = JSON.stringify({ task: null, story: 's1', branch: 'import-2' })
  startsRun()
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].result).toContain(`"runId":"${startedRunId()}"`))
  expect(tasks.createBackgroundTask).not.toHaveBeenCalled()
  expect(vi.mocked(startAuto).mock.calls[0][1]).toBe('wt')
})

test('a story whose Auto settings fail in the background still returns to the backlog', async () => {
  const stories = await import('./stories')
  useStore.setState({ stories: [{ id: 's1', task: 'wt' } as Story] })
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  saved.requests![0].state = 'running'
  saved.requests![0].result = JSON.stringify({
    task: 'wt',
    story: 's1',
    branch: 'import-2',
    plannedRunId: 'attempt',
    previousStories: [{ id: 's1', task: null }],
  })
  vi.mocked(stories.findStoryWithBoard).mockRejectedValue(new Error('Unknown story s1'))
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(saved.requests![0].state).toBe('failed'))
  expect(stories.restoreStories).toHaveBeenCalled()
  expect(saved.requests![0].result).toContain('The story is back in its previous state')
})

test('a story started while another worktree is still being created gets its own branch', async () => {
  const tasks = await import('./tasks')
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  // The first worktree is still being created, so git doesn't list its branch yet.
  let finishFirst = () => {}
  vi.mocked(tasks.createBackgroundTask).mockReturnValueOnce(
    new Promise((resolve) => {
      finishFirst = () => resolve({ id: 'wt' } as Task)
    }),
  )
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(tasks.createBackgroundTask).toHaveBeenCalledOnce())
  saved.requests!.push({
    id: 'second',
    action: 'startAuto',
    settings: { story: 's2', newWorktree: true },
    state: 'queued',
    result: null,
  })
  startsRun()
  await refreshChatTeams('p')
  await vi.waitFor(() => expect(tasks.createBackgroundTask).toHaveBeenCalledTimes(2))
  expect(vi.mocked(tasks.createBackgroundTask).mock.calls.map(([, d]) => d.branch)).toEqual([
    'import-2',
    'import-3',
  ])
  finishFirst()
  await vi.waitFor(() => expect(startAuto).toHaveBeenCalledTimes(2))
})

test('a started run whose id was not saved is adopted instead of failing', async () => {
  const saved = mockRequestDriver('startAuto', { story: 's1', newWorktree: true })
  saved.requests![0].state = 'running'
  saved.requests![0].result = JSON.stringify({ task: 'wt', story: 's1', branch: 'import-2' })
  useStore.getState().patchTask('p', 'wt', {
    auto: { runId: 'run', status: 'running', stage: 'plan' } as AutoRun,
  })
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'running',
    result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import-2', runId: 'run' }),
  })
  expect(startAuto).not.toHaveBeenCalled()
})

test('pause controls the run of the startAuto request it names', async () => {
  useStore
    .getState()
    .patchTask('p', 'wt', { auto: { runId: 'run', status: 'running', stage: 'plan' } as AutoRun })
  const saved = mockRequestDriver('pauseAuto', { request: 'story-run' })
  saved.requests!.push({
    id: 'story-run',
    action: 'startAuto',
    settings: { story: 's1', newWorktree: true },
    state: 'running',
    result: JSON.stringify({ task: 'wt', runId: 'run', story: 's1' }),
  })
  await refreshChatTeams('p')
  expect(leadAutoControl).toHaveBeenCalledExactlyOnceWith('p', 'wt', 'pause')
})

test('resumeAuto with device ignores a pending startAuto request', async () => {
  const saved = mockRequestDriver('resumeAuto', { request: 'story-run', device: 'codex' })
  saved.requests!.push({
    id: 'story-run',
    action: 'startAuto',
    settings: { story: 's1', newWorktree: true },
    state: 'running',
    result: JSON.stringify({ task: null, story: 's1', branch: 's1', plannedRunId: 'p1' }),
  })
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('no longer linked to its worktree'),
  })
  // The pending start itself goes on in the background; let it finish before the next test.
  const stories = await import('./stories')
  await vi.waitFor(() => expect(stories.claimStories).toHaveBeenCalledOnce())
})

test('a new worktree needs a story', async () => {
  const tasks = await import('./tasks')
  const saved = mockRequestDriver('startAuto', { newWorktree: true })
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('newWorktree needs a story'),
  })
  expect(tasks.createBackgroundTask).not.toHaveBeenCalled()
})

test('a running lead Auto request settles once its run waits for merge approval', async () => {
  const saved = mockRequestDriver('startAuto', { story: 's1' })
  saved.requests![0].state = 'running'
  saved.requests![0].result = JSON.stringify({ task: null, runId: 'run', story: 's1' })
  useStore.getState().patchTask('p', null, {
    auto: { runId: 'run', status: 'running', stage: 'review' } as AutoRun,
  })
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('running')
  useStore.getState().patchTask('p', null, {
    auto: { runId: 'run', status: 'waitingOnYou', stage: 'mergeGate' } as AutoRun,
  })
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'completed',
    result: expect.stringContaining('waiting for the user'),
    follow: expect.objectContaining({ ownershipId: 'run' }),
  })
  useStore.getState().patchTask('p', null, {
    auto: { runId: 'next', ownershipId: 'run', status: 'done', stage: 'done' } as AutoRun,
  })
  await refreshChatTeams('p')
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_control',
    expect.objectContaining({
      control: expect.objectContaining({ kind: 'note', text: expect.stringContaining('is done') }),
    }),
  )
  expect(startAuto).not.toHaveBeenCalled()
})

test('live continuation resolves the durable lead once and keeps the transcript and draft', async () => {
  const saved = team()
  cacheTeam(saved)
  useStore.setState({ sessions: { lead: { running: true, generation: 1 } } })
  useSimpleUi.getState().patch(simpleKey('p', null), { draft: 'Pending question' })
  vi.mocked(invoke).mockResolvedValue({
    session: record,
    generation: 1,
    outcome: 'connected',
    team: saved,
  })
  const first = continueChat(saved)
  const second = continueChat(saved)
  expect(first).toBe(second)
  await first
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    'chat_continue',
    expect.objectContaining({
      id: 'team',
      projectId: 'p',
      savedContext: expect.stringContaining('Retain my changes'),
    }),
  )
  expect(useStore.getState().simple?.log[0].text).toBe('Retain my changes')
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)]).toMatchObject({
    draft: 'Pending question',
    connection: undefined,
  })
})

test('reconstruction adds a small notice once without clearing earlier messages', async () => {
  const original = useStore.getState().simple!
  const reconstructed = team({
    handoff: {
      id: 'automatic-recovery',
      sessionId: 'lead',
      generation: 2,
      startedMs: 100,
      text: 'Private coordination details',
      clearHistory: false,
    },
  })
  vi.mocked(invoke).mockResolvedValue({ ...reconstructed, handoff: null })
  await applyTeamHandoff(reconstructed)
  await applyTeamHandoff(reconstructed)
  expect(useStore.getState().simple?.log.map((e) => e.text)).toEqual([
    original.log[0].text,
    'Context restored from the saved conversation and team state.',
  ])
  expect(useStore.getState().simple?.clearBoundary).toBeUndefined()
})

test('continuation context honors visible-history clearing and excludes retained workflow text', () => {
  const original = useStore.getState().simple!
  useStore.getState().patchTask('p', null, {
    simple: {
      ...original,
      clearBoundary: { atMs: 10, runs: [] },
      retainedWorkflow: original.log,
      log: [...original.log, { ...original.log[0], id: 'fresh', atMs: 11, text: 'New request' }],
    },
  })
  const text = continuationContext('p', null)
  expect(text).toContain('New request')
  expect(text).not.toContain('Retain my changes')
})

test('structured access failures keep the selected lead, transcript and pending draft', async () => {
  const saved = team()
  cacheTeam(saved)
  useStore.setState({ sessions: { lead: { running: true, generation: 1 } } })
  useSimpleUi.getState().patch(simpleKey('p', null), { draft: 'Keep this draft' })
  vi.mocked(invoke).mockRejectedValue({
    kind: 'access',
    message: 'Allow the locked project folder',
  })
  await expect(continueChat(saved)).rejects.toMatchObject({
    kind: 'access',
    message: 'Allow the locked project folder',
  })
  expect(useStore.getState().simple?.selectedAgent).toBe('lead')
  expect(useStore.getState().simple?.log[0].text).toBe('Retain my changes')
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)]).toMatchObject({
    draft: 'Keep this draft',
    connection: undefined,
  })
})

test('the lead preset is found by its link, even after the preset changed', () => {
  useStore.setState({
    devices: [
      {
        id: 'claude',
        name: 'Claude',
        category: 'Agents',
        command: 'claude',
        kind: 'agent',
        source: 'builtin',
      },
      {
        id: 'lm',
        name: 'Local',
        category: 'Agents',
        command: 'PATCHBAY_LOCAL_MODEL=lm claude --model new',
        kind: 'agent',
        adapter: 'claude',
        source: 'local',
      },
    ],
  })
  const record = {
    id: 'lead',
    metadata: {
      terminalId: 'chat',
      name: 'Lead',
      adapter: 'claude',
      command: 'claude',
      device: 'lm',
    },
    spec: { command: 'PATCHBAY_LOCAL_MODEL=lm claude --model old' },
  } as unknown as Parameters<typeof leadPreset>[0]
  expect(leadPreset(record)).toMatchObject({
    id: 'lm',
    device: 'lm',
    command: expect.stringContaining('new'),
  })
  const unlinked = { ...record, metadata: { ...record.metadata, device: null } }
  expect(leadPreset(unlinked as typeof record)).toMatchObject({ id: 'claude', device: 'claude' })
})

/** Answer chat history commands from `saved`, and team commands with `answer`. */
function historyBackend(saved: { document: unknown }, answer: unknown, fail = false) {
  let revision = ''
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'chat_history_read') return { document: saved.document, revision }
    if (cmd === 'chat_history_write') {
      if (fail) throw new Error('disk full')
      saved.document = (args as { document: unknown }).document
      revision = `${revision}x`
      return true
    }
    return answer
  })
}
test('a cleared conversation is saved to Chat history with the lead it had, then a new chat opens', async () => {
  useStore.getState().setSession('lead', {
    generation: 1,
    running: true,
    replies: [{ sequence: 1, atMs: 3, text: 'Stories drafted', turn: null }],
  })
  const confirmed = team({
    lead: { ...team().lead, generation: 2, conversation: 'next' },
    handoff: {
      id: 'reset',
      sessionId: 'lead',
      generation: 2,
      text: 'Handoff',
      clearHistory: true,
      previous: {
        sessionId: 'lead',
        conversation: 'conversation',
        presetName: 'Codex',
        adapter: 'codex',
      },
    },
  })
  const saved: { document: unknown } = { document: null }
  historyBackend(saved, { ...confirmed, handoff: null })
  await applyTeamHandoff(confirmed)
  const chats = (saved.document as { chats: { entries: { text: string }[]; lead: unknown }[] })
    .chats
  expect(chats).toHaveLength(1)
  expect(chats[0].entries.map((e) => e.text)).toEqual(['Retain my changes', 'Stories drafted'])
  expect(chats[0].lead).toMatchObject({ conversation: 'conversation', presetName: 'Codex' })
  const simple = useStore.getState().simple!
  expect(simple.chatId).toBeTruthy()
  expect(simple.log.map((e) => e.text).join()).not.toContain('Retain my changes')
  // A retried handoff saves nothing twice.
  useStore
    .getState()
    .patchTask('p', null, { simple: { ...simple, coordinationHandoff: undefined } })
  await applyTeamHandoff(confirmed)
  expect((saved.document as { chats: { entries: unknown[] }[] }).chats[0].entries).toHaveLength(2)
})
test('a failed chat save reports a warning without wedging the confirmed handoff', async () => {
  const confirmed = team({
    handoff: { id: 'reset', sessionId: 'lead', generation: 2, text: 'Handoff', clearHistory: true },
  })
  historyBackend({ document: null }, { ...confirmed, handoff: null }, true)
  await applyTeamHandoff(confirmed)
  expect(useChatHistory.getState().errors.p.lostChat).toContain('disk full')
  expect(useStore.getState().message).toContain('disk full')
  expect(useStore.getState().simple?.coordinationHandoff).toBe('reset')
  expect(
    vi
      .mocked(invoke)
      .mock.calls.some(
        ([cmd, args]) =>
          cmd === 'chat_team_control' &&
          (args as { control?: { kind?: string } })?.control?.kind === 'handoffApplied',
      ),
  ).toBe(true)
})

test('a lost chat stays the History alert when marking read and routing results fail too', async () => {
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', null, { simple: { ...simple, chatId: 'chat-a' } })
  const { request, run } = textTask('qt-1', 'chat-a')
  const confirmed = team({
    requests: [request],
    handoff: {
      id: 'open',
      sessionId: 'lead',
      generation: 2,
      text: 'Handoff',
      clearHistory: true,
      chat: 'chat-b',
    },
  })
  const entry = { createdMs: 1, updatedMs: 1, entries: [], archivedFor: [] }
  const document = {
    version: 1,
    chats: [
      { ...entry, id: 'chat-a' },
      { ...entry, id: 'chat-b', unread: { count: 1, lastMs: 1 } },
    ],
  }
  historyBackend({ document }, { ...confirmed, handoff: null }, true)
  await applyTeamHandoff(confirmed)
  await routeCompletedTaskResults('p', [confirmed], [run])
  expect(historyError(useChatHistory.getState().errors.p)).toContain('Couldn’t save the previous')
  const shown = useStore.getState().notificationHistory.map((n) => n.message)
  expect(shown.some((m) => m.includes('mark the chat as read'))).toBe(false)
  expect(shown.filter((m) => m.includes('task result'))).toHaveLength(1)
})
test('a history failure in a background project names that project', async () => {
  const { request, run } = textTask('qt-1', 'other')
  const t = team({ requests: [request] })
  const document = { version: 1, chats: [{ id: 'other', createdMs: 1, updatedMs: 1, entries: [] }] }
  const name = useStore.getState().project!.name
  useStore.getState().loadProject({
    projectId: 'q',
    root: '/q',
    name: 'Q',
    schemaVersion: 4,
    components: [],
    links: [],
    groups: [],
  })
  historyBackend({ document }, t, true)
  await routeCompletedTaskResults('p', [t], [run])
  const { message } = useStore.getState()
  expect(message).toMatch(new RegExp(`^${name}: Couldn’t save a task result`))
  expect(useChatHistory.getState().errors.p.save).toContain('disk full')
  // Later polls still recognise it as shown.
  const { messageId } = useStore.getState()
  await routeCompletedTaskResults('p', [t], [run])
  expect(useStore.getState().messageId).toBe(messageId)
})

test('overlapping handoff calls preserve entries arriving during save and apply once', async () => {
  let releaseWrite!: () => void
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve
  })
  const saved: { document: unknown } = { document: null }
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'chat_history_read') return { document: saved.document, revision: '' }
    if (cmd === 'chat_history_write') {
      await writeGate
      saved.document = (args as { document: unknown }).document
      return true
    }
    return { ...confirmed, handoff: null }
  })
  const confirmed = team({
    lead: { ...team().lead, generation: 2, conversation: 'next' },
    handoff: {
      id: 'reset',
      sessionId: 'lead',
      generation: 2,
      startedMs: 10,
      text: 'Handoff',
      clearHistory: true,
    },
  })
  const first = applyTeamHandoff(confirmed)
  const second = applyTeamHandoff(confirmed)
  // A new reply for generation 2 arrives while the archive IPC is in flight.
  const current = useStore.getState().simple!
  useStore.getState().patchTask('p', null, {
    simple: {
      ...current,
      log: [
        ...current.log,
        {
          id: 'reply:lead:2:1',
          atMs: 12,
          stage: 'build',
          kind: 'reply',
          sessionId: 'lead',
          generation: 2,
          sequence: 1,
          text: 'Arrived during archive',
        },
      ],
    },
  })
  releaseWrite()
  await Promise.all([first, second])
  const simple = useStore.getState().simple!
  expect(simple.log.some((e) => e.kind === 'reply' && e.text === 'Arrived during archive')).toBe(
    true,
  )
  expect(simple.log.filter((e) => e.kind === 'action' && e.action === 'handoff')).toHaveLength(1)
  expect((saved.document as { chats: unknown[] }).chats).toHaveLength(1)
})

test('continueChat loads saved history before building continuationContext when cache is empty', async () => {
  const simple = useStore.getState().simple!
  useStore.getState().setSession('lead', { running: true, generation: 1 })
  useStore.getState().patchTask('p', null, { simple: { ...simple, chatId: 'stories' } })
  const saved = team({ state: 'stopped' })
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'chat_history_read')
      return {
        revision: 'rev-1',
        document: {
          version: 1,
          chats: [
            {
              id: 'stories',
              createdMs: 1,
              updatedMs: 2,
              entries: [
                {
                  id: 'old-prompt',
                  atMs: 1,
                  stage: 'plan',
                  kind: 'prompt',
                  sessionId: 'lead',
                  text: 'Earlier saved turn',
                  mentions: [],
                },
              ],
              archivedFor: [],
            },
          ],
        },
      }
    return {
      session: record,
      generation: 1,
      outcome: 'reconstructed',
      team: saved,
    }
  })
  await continueChat(saved)
  const call = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === 'chat_continue')
  const context = (call?.[1] as { savedContext?: string } | undefined)?.savedContext
  expect(context).toContain('Earlier saved turn')
  expect(context).toContain('Retain my changes')
})
test('opening a saved chat resumes its conversation in a slot of the same provider, else starts fresh', async () => {
  useStore.setState({ sessionRecords: [record] })
  const chat = {
    id: 'stories',
    createdMs: 1,
    updatedMs: 2,
    lead: {
      sessionId: 'gone',
      conversation: 'saved-conversation',
      presetName: 'Codex',
      adapter: 'codex' as const,
    },
    entries: [
      {
        id: 'p1',
        atMs: 1,
        stage: 'plan' as const,
        kind: 'prompt' as const,
        text: 'Draft stories',
        mentions: [],
      },
    ],
    archivedFor: [],
  }
  vi.mocked(invoke).mockResolvedValue(team())
  await openSavedChat(team(), chat)
  const control = (n: number) =>
    (
      vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'chat_team_control')[n][1] as {
        control: TeamControl
      }
    ).control
  expect(control(0)).toMatchObject({
    kind: 'openChat',
    session: 'lead',
    chat: 'stories',
    conversation: 'saved-conversation',
  })
  await openSavedChat(team(), { ...chat, lead: { ...chat.lead, adapter: 'claude' } })
  expect(control(1)).not.toHaveProperty('conversation')
  expect(control(1)).toMatchObject({ kind: 'openChat', session: 'lead' })
  expect((control(1) as { savedContext: string }).savedContext).toContain('User: Draft stories')
})

test('startTask dispatches with resultKind task when Sub-builders is off and falls back to task role or lead preset', async () => {
  // Sub-builders off: no worker role configured.
  useStore.getState().setAgentRoles({})
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', null, {
    simple: {
      ...simple,
      chatId: 'chat-main',
      log: [
        ...simple.log,
        {
          id: 'qp-1',
          atMs: 50,
          stage: 'plan',
          kind: 'prompt',
          sessionId: 'lead',
          generation: 1,
          text: 'Take screenshot',
          mentions: [],
        },
      ],
    },
  })
  const queued = team({
    agentRoles: {},
    presets: [preset],
    requests: [
      {
        id: 'qt-1',
        action: 'startTask',
        settings: { instructions: 'Take screenshot' },
        state: 'queued',
        result: null,
      },
    ],
  })
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'chat_teams') return { revision: '1', teams: [queued], runs: [] }
    if (cmd === 'provider_auth_check')
      return { provider: 'codex', status: 'authenticated', summary: 'ok', detail: null }
    if (cmd === 'agent_hooks_check')
      return [{ provider: 'codex', status: 'installed', summary: 'ok', detail: null }]
    if (cmd === 'chat_team_control') {
      const control = (args as { control?: TeamControl })?.control
      if (control?.kind === 'requestState')
        return {
          ...queued,
          requests: queued.requests?.map((r) =>
            r.id === control.id ? { ...r, state: control.state, result: control.result } : r,
          ),
        }
      return queued
    }
    if (cmd === 'chat_team_delegate_shared') return queued
    return undefined
  })
  await refreshChatTeams('p')

  const claim = vi
    .mocked(invoke)
    .mock.calls.find(
      ([cmd, args]) =>
        cmd === 'chat_team_control' &&
        (args as { control?: { kind?: string; state?: string } })?.control?.kind ===
          'requestState' &&
        (args as { control?: { state?: string } })?.control?.state === 'starting',
    )
  expect(claim).toBeDefined()
  expect((claim![1] as { control: TeamControl }).control).toMatchObject({
    kind: 'requestState',
    id: 'qt-1',
    state: 'starting',
    chatId: 'chat-main',
  })

  const delegated = vi
    .mocked(invoke)
    .mock.calls.find(([cmd]) => cmd === 'chat_team_delegate_shared')
  expect(delegated?.[1]).toMatchObject({
    requestId: 'qt-1',
    worktree: null,
    assignments: [
      {
        id: 'qt-1',
        preset: preset.id,
        instructions: 'Take screenshot',
        resultKind: 'task',
      },
    ],
  })

  const settled = vi
    .mocked(invoke)
    .mock.calls.find(
      ([cmd, args]) =>
        cmd === 'chat_team_control' &&
        (args as { control?: { kind?: string; state?: string } })?.control?.kind ===
          'requestState' &&
        (args as { control?: { state?: string } })?.control?.state === 'completed',
    )
  expect(settled).toBeTruthy()
})

test('a completed task result for a non-open chat lands in that SavedChat with unread set', async () => {
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', null, { simple: { ...simple, chatId: 'chat-current' } })
  const saved: { document: unknown } = {
    document: {
      version: 1,
      chats: [
        {
          id: 'chat-promo',
          title: 'Promo',
          createdMs: 1,
          updatedMs: 10,
          entries: [
            {
              id: 'p-promo',
              atMs: 5,
              stage: 'plan',
              kind: 'prompt',
              sessionId: 'lead',
              text: 'Record a clip',
              mentions: [],
            },
          ],
          archivedFor: [],
        },
      ],
    },
  }
  historyBackend(saved, team())
  const t = team({
    requests: [
      {
        id: 'qt-clip',
        action: 'startTask',
        settings: { instructions: 'Record a clip' },
        state: 'completed',
        result: 'Task accepted',
        chatId: 'chat-promo',
        chatTitle: 'Promo',
      },
    ],
  })
  const run = {
    chatTeam: t.id,
    id: 'qt-clip',
    projectId: 'p',
    task: null,
    kind: 'implementation' as const,
    state: 'complete' as const,
    goal: 'Record a clip',
    components: [],
    target: '/repo',
    branch: 'main',
    sourceRevision: 'abc',
    integratedHead: 'abc',
    jobs: [
      {
        id: 'qt-clip',
        resultKind: 'task' as const,
        sharedWorktree: true,
        preset: preset.id,
        terminal: preset,
        state: 'complete' as const,
        requestId: 'r-clip',
        sessionId: 'w-clip',
        error: null,
        report: null,
        instructions: 'Record a clip',
        components: [],
        dependencies: [],
        task: null,
        base: null,
        commit: null,
        summary: 'Recorded 5s clip',
        outputs: ['/repo/.git/patchbay/outputs/qt-clip/clip.mp4'],
        reportedMs: 99,
        integratedHead: null,
      },
    ],
    coordinator: null,
    workers: [],
    sealed: true,
    acceptedPartial: false,
    error: null,
  }
  await routeCompletedTaskResults('p', [t], [run])
  const promo = (
    saved.document as {
      chats: { id: string; unread?: { count: number; lastMs: number }; entries: unknown[] }[]
    }
  ).chats.find((c) => c.id === 'chat-promo')
  expect(promo?.unread).toEqual({ count: 1, lastMs: 99 })
  expect(promo?.entries.at(-1)).toMatchObject({
    kind: 'files',
    taskId: 'qt-clip',
    paths: ['/repo/.git/patchbay/outputs/qt-clip/clip.mp4'],
    summary: 'Recorded 5s clip',
  })
})

const textTask = (id: string, chatId: string) => ({
  request: {
    id,
    action: 'startTask' as const,
    settings: { instructions: 'Answer' },
    state: 'completed' as const,
    result: 'Task accepted',
    chatId,
  },
  run: {
    chatTeam: 'team',
    jobs: [
      {
        id,
        resultKind: 'task',
        state: 'complete',
        reportedMs: 99,
        outputs: [],
        summary: 'It is 42.',
      },
    ],
  } as unknown as ProviderRun,
})
test('a task result with nothing to show leaves its saved chat untouched', async () => {
  const { request, run } = textTask('qt-1', 'other')
  run.jobs[0].summary = ' \n'
  const t = team({ requests: [request] })
  const chat = { id: 'other', createdMs: 1, updatedMs: 1, entries: [] }
  const saved: { document: unknown } = { document: { version: 1, chats: [chat] } }
  historyBackend(saved, t)
  await routeCompletedTaskResults('p', [t], [run])
  expect(saved.document).toEqual({ version: 1, chats: [chat] })
})
test('a failed routed save is shown once across polls, then retried and cleared', async () => {
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', null, { simple: { ...simple, chatId: 'chat-current' } })
  const saved: { document: unknown } = {
    document: {
      version: 1,
      chats: [{ id: 'other', title: 'Other', createdMs: 1, updatedMs: 1, entries: [] }],
    },
  }
  // The second task's chat was deleted, so its pass reads history and writes nothing.
  const tasks = [textTask('qt-1', 'other'), textTask('qt-2', 'deleted')]
  const t = team({ requests: tasks.map((x) => x.request) })
  const poll = () =>
    routeCompletedTaskResults(
      'p',
      [t],
      tasks.map((x) => x.run),
    )
  historyBackend(saved, t, true)
  await poll()
  const { message, messageId } = useStore.getState()
  expect(message).toContain('Couldn’t save a task result to Chat history')
  expect(message).toContain('disk full')
  await poll()
  await poll()
  expect(useStore.getState().messageId).toBe(messageId)
  expect(useChatHistory.getState().errors.p.save).toBe(message)

  historyBackend(saved, t)
  await poll()
  expect(useChatHistory.getState().errors.p.save).toBeUndefined()
  expect(saved.document).toMatchObject({
    chats: [{ id: 'other', unread: { count: 1 }, entries: [{ taskId: 'qt-1' }] }],
  })
})
test('saving the project chat keeps visible task results and shows a failure', async () => {
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', null, { simple: { ...simple, chatId: 'chat-current' } })
  const { request, run } = textTask('qt-1', 'chat-current')
  const t = team({ requests: [request] })
  useChatTeams.setState({ teams: { p: [t] }, runs: { p: [run] } })
  const saved: { document: unknown } = { document: null }
  historyBackend(saved, t, true)
  expect(await saveProjectChat('p', 'merge')).toBeTruthy()
  expect(useStore.getState().message).toContain('disk full')
  expect(useChatHistory.getState().errors.p.lostChat).toContain('disk full')

  historyBackend(saved, t)
  await saveProjectChat('p', 'merge')
  expect(saved.document).toMatchObject({
    chats: [{ entries: [{ kind: 'prompt' }, { taskId: 'qt-1', summary: 'It is 42.' }] }],
  })
})

test('the catalog carries the chosen models and is sent again once one changes', async () => {
  setModel('worker', 'codex', 'gpt-5')
  const models = { worker: { codex: 'gpt-5' } }
  vi.mocked(invoke)
    .mockResolvedValueOnce(team())
    .mockResolvedValueOnce(team({ agentModels: models }))
  await initializeTeam('p', null, record)
  expect(invoke).toHaveBeenNthCalledWith(
    2,
    'chat_team_control',
    expect.objectContaining({ control: expect.objectContaining({ kind: 'catalog', models }) }),
  )
})

test('a retry on another agent uses the model of the job’s role', async () => {
  setModel('task', 'codex', 'task-model')
  setModel('worker', 'codex', 'worker-model')
  useChatTeams.setState({
    runs: {
      p: [
        { jobs: [{ id: 'quick', resultKind: 'task' }, { id: 'sub' }] },
      ] as unknown as ProviderRun[],
    },
  })
  vi.mocked(invoke).mockImplementation(async (cmd: string) =>
    cmd === 'chat_team_control' ? team() : undefined,
  )
  const sent = () =>
    (
      vi
        .mocked(invoke)
        .mock.calls.filter(([cmd]) => cmd === 'chat_team_control')
        .at(-1)![1] as {
        control: { terminal: TerminalSpec }
      }
    ).control.terminal.model
  await retryOnAgent(team(), 'quick', preset)
  expect(sent()).toBe('task-model')
  await retryOnAgent(team(), 'sub', preset)
  expect(sent()).toBe('worker-model')
})

test('a lead record keeps the model chosen for it, not the one its preset names', () => {
  const launched = (model: string) =>
    leadPreset({ ...record, metadata: { ...record.metadata, device: 'codex', model } })
  useStore.setState({
    devices: [{ ...preset, command: 'codex -m own', category: 'Agents', source: 'builtin' }],
  })
  expect(launched('gpt-5')).toMatchObject({ device: 'codex', model: 'gpt-5' })
  expect(launched('own')).not.toHaveProperty('model')
})

test('a stale Auto request cannot stop its replacement', async () => {
  useStore.getState().patchTask('p', null, {
    auto: { runId: 'replacement', stage: 'review', status: 'running' } as AutoRun,
  })
  const saved = mockRequestDriver('stopAuto', { request: 'old' })
  saved.requests!.push({
    id: 'old',
    action: 'startAuto',
    state: 'completed',
    settings: {},
    result: JSON.stringify({ task: null, runId: 'first' }),
  })
  await refreshChatTeams('p')
  expect(saved.requests![0]).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('replaced'),
  })
  expect(leadAutoControl).not.toHaveBeenCalled()
})
test('standalone worktree creation avoids branch collisions and starts no Auto run', async () => {
  const tasks = await import('./tasks')
  const saved = mockRequestDriver('createWorktree', {
    title: 'Import',
    branch: null,
    base: ' main ',
  })
  await refreshChatTeams('p')
  expect(tasks.createBackgroundTask).toHaveBeenCalledWith('p', {
    branch: 'import-2',
    title: 'Import',
    base: 'main',
    components: [],
  })
  expect(saved.requests![0].state).toBe('completed')
  expect(startAuto).not.toHaveBeenCalled()
})
test.each([
  ['main over the open branch', ['feat/login', 'main'], {}, 'main'],
  ['master without main', ['feat/login', 'master'], {}, 'master'],
  ['the current commit without either', ['feat/login'], {}, 'HEAD'],
  ['the base asked for', ['feat/login', 'main'], { base: 'feat/login' }, 'feat/login'],
  ['no base for a named branch', ['feat/login', 'main'], { branch: 'theirs' }, undefined],
])('a standalone worktree starts from %s', async (_name, branches, settings, base) => {
  const { gitBranches } = await import('./ipc')
  // Read for the base and for free branch names.
  vi.mocked(gitBranches).mockResolvedValue(branches)
  try {
    const tasks = await import('./tasks')
    const saved = mockRequestDriver('createWorktree', { title: 'Typo', ...settings })
    await refreshChatTeams('p')
    expect(vi.mocked(tasks.createBackgroundTask).mock.lastCall?.[1].base).toBe(base)
    expect(saved.requests![0].state).toBe('completed')
    expect(JSON.parse(saved.requests![0].result!).base).toBe(base)
  } finally {
    vi.mocked(gitBranches).mockResolvedValue(['main', 'import'])
  }
})
test.each(['merge', 'done', 'nonsense'])('lead cannot start Auto at %s', async (stage) => {
  const saved = mockRequestDriver('startAuto', { stage })
  await refreshChatTeams('p')
  expect(saved.requests![0].state).toBe('failed')
  expect(startAuto).not.toHaveBeenCalled()
})

test('the team catalog publishes the current Auto execution', async () => {
  useStore
    .getState()
    .patchTask('p', null, { auto: { runId: 'run', stage: 'plan', status: 'running' } as AutoRun })
  vi.mocked(invoke).mockResolvedValue(team())
  await initializeTeam('p', null, record)
  expect(invoke).toHaveBeenCalledWith(
    'chat_team_control',
    expect.objectContaining({
      control: expect.objectContaining({
        kind: 'catalog',
        autoCatalog: expect.objectContaining({
          runs: [expect.objectContaining({ runId: 'run', worktree: null })],
        }),
      }),
    }),
  )
})

test.each([{ effort: 'unknown' }, { goal: 42 }])(
  'lead rejects invalid Auto settings %j',
  async (settings) => {
    const saved = mockRequestDriver('startAuto', settings)
    await refreshChatTeams('p')
    expect(saved.requests![0].state).toBe('failed')
    expect(startAuto).not.toHaveBeenCalled()
  },
)

test('unchanged coordination preserves store identity and releases each Auto owner once', async () => {
  const { readChatTeams, autoOwnership, useChatTeams } = await import('./chatTeams')
  const projectId = 'idle'
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  call
    .mockReset()
    .mockResolvedValueOnce({ revision: 'stable', teams: [], runs: [] })
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce({ revision: 'stable', teams: null, runs: null })
  const teams = await readChatTeams(projectId)
  const state = useChatTeams.getState()
  expect(await readChatTeams(projectId)).toBe(teams)
  expect(useChatTeams.getState()).toBe(state)
  expect(call).toHaveBeenLastCalledWith('chat_teams', { projectId, known: 'stable' })
  call.mockResolvedValue(undefined)
  await autoOwnership(projectId, null, false, 'owner')
  await autoOwnership(projectId, null, false, 'owner')
  expect(call).toHaveBeenCalledTimes(4)
  await autoOwnership(projectId, null, true, 'owner')
  await autoOwnership(projectId, null, false, 'owner')
  expect(call).toHaveBeenCalledTimes(6)
})

test('a release overtaken by a resume, or saved before recovery, is sent again', async () => {
  const { autoOwnership } = await import('./chatTeams')
  const { forgetCoordination } = await import('./chatRevisions')
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  let settle!: () => void
  call
    .mockReset()
    .mockReturnValueOnce(new Promise<void>((resolve) => (settle = resolve)))
    .mockResolvedValue(undefined)
  const early = autoOwnership('race', null, false, 'owner')
  await autoOwnership('race', null, true, 'owner')
  settle()
  await early
  await autoOwnership('race', null, false, 'owner')
  expect(call).toHaveBeenCalledTimes(3)
  forgetCoordination('race')
  await autoOwnership('race', null, false, 'owner')
  expect(call).toHaveBeenCalledTimes(4)
})

test('cacheTeam clears the revision and readChatTeams returns fresh responses even across races', async () => {
  const { cacheTeam, readChatTeams } = await import('./chatTeams')
  const { chatRevisions } = await import('./chatRevisions')
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  const first = team({ id: 't1', projectId: 'fresh', state: 'running' })
  const newer = team({ id: 't1', projectId: 'fresh', state: 'paused' })
  chatRevisions.clear()
  call
    .mockReset()
    .mockResolvedValueOnce({ revision: 'r1', teams: [first], runs: [] })
    .mockResolvedValueOnce([])
  expect(await readChatTeams('fresh')).toEqual([first])
  expect(chatRevisions.get('fresh')).toBe('r1')
  // External team writes drop the revision so the next poll refreshes instead of receiving null.
  cacheTeam(first)
  expect(chatRevisions.get('fresh')).toBeUndefined()
  // A response returned after another write changed the revision still reaches its caller.
  let resolvePoll!: (value: unknown) => void
  call
    .mockReturnValueOnce(new Promise((resolve) => (resolvePoll = resolve)))
    .mockResolvedValueOnce({ revision: 'r3', teams: [newer], runs: [] })
  const pending = readChatTeams('fresh')
  chatRevisions.set('fresh', 'r2')
  resolvePoll({ revision: 'r1', teams: [first], runs: [] })
  expect(await pending).toEqual([first])
  // A null response after the revision changed mid-flight retries and returns fresh teams.
  call
    .mockReset()
    .mockImplementationOnce(async () => {
      chatRevisions.delete('fresh')
      return { revision: 'r2', teams: null, runs: null }
    })
    .mockResolvedValueOnce({ revision: 'r3', teams: [newer], runs: [] })
  expect(await readChatTeams('fresh')).toEqual([newer])
})

test('a completed task stays visible after compaction, reload and a duplicate hot copy', async () => {
  const { setChatRuns, taskRuns, readChatTeams } = await import('./chatTeams')
  const { forgetCoordination } = await import('./chatRevisions')
  const id = 'compact'
  const run = {
    id: 'task',
    state: 'complete',
    jobs: [{ resultKind: 'task', summary: 'result' }],
  } as never
  setChatRuns(id, [run])
  setChatRuns(id, [])
  expect(useChatTeams.getState().runs[id]).toEqual([])
  expect(taskRuns(id)).toEqual([run])
  forgetCoordination(id)
  expect(taskRuns(id)).toEqual([])
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  call
    .mockReset()
    .mockResolvedValueOnce({ revision: '1', teams: [], runs: [] })
    .mockResolvedValueOnce([run])
  await readChatTeams(id)
  expect(taskRuns(id)).toEqual([run])
  setChatRuns(id, [run])
  expect(taskRuns(id)).toEqual([run])
})

test('a running or paused quick task that vanishes between polls reloads archived task runs', async () => {
  const { setChatRuns, taskRuns } = await import('./chatTeams')
  const { forgetCoordination } = await import('./chatRevisions')
  const id = 'compact-active'
  forgetCoordination(id)
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  call.mockReset().mockResolvedValueOnce([])
  const activeRun = {
    id: 'old-task',
    state: 'paused',
    jobs: [{ id: 'j', resultKind: 'task', state: 'complete', summary: 'done' }],
  } as never
  const archivedRun = {
    id: 'old-task',
    state: 'complete',
    jobs: [{ id: 'j', resultKind: 'task', state: 'complete', summary: 'done' }],
  } as never
  // Initial load with teams fetches archived_task_runs once.
  setChatRuns(id, [activeRun], [])
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1))
  expect(call).toHaveBeenCalledWith('archived_task_runs', { projectId: id })
  // Next poll no longer contains the previously paused run; re-fetching picks up its archive copy.
  let finish!: (runs: unknown[]) => void
  call.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  setChatRuns(id, [])
  expect(taskRuns(id)).toMatchObject([
    { state: 'stopped', jobs: [{ resultKind: 'task', id: 'j' }] },
  ])
  finish([archivedRun])
  await vi.waitFor(() => expect(taskRuns(id)).toEqual([archivedRun]))
  expect(call).toHaveBeenCalledTimes(2)
})

test('awaitingArchive drops entries omitted by a refresh read, superseded, or already known', async () => {
  const { setChatRuns, taskRuns } = await import('./chatTeams')
  const { forgetCoordination } = await import('./chatRevisions')
  const id = 'compact-prune'
  forgetCoordination(id)
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  const run = (runId: string, state = 'running') =>
    ({
      id: runId,
      state,
      jobs: [{ id: 'j', resultKind: 'task', state: 'running' }],
    }) as never

  // Omitted by refresh read: the entry pending at read start is pruned, later entries stay.
  let finishOmitted!: (runs: unknown[]) => void
  call.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      finishOmitted = resolve
    }),
  )
  setChatRuns(id, [run('vanished')])
  setChatRuns(id, [])
  expect(useChatTeams.getState().awaitingArchive?.[id]?.map((r) => r.id)).toEqual(['vanished'])
  useChatTeams.setState((s) => ({
    awaitingArchive: {
      ...s.awaitingArchive,
      [id]: [...(s.awaitingArchive?.[id] ?? []), run('added-mid-read', 'stopped')],
    },
  }))
  finishOmitted([])
  await vi.waitFor(() =>
    expect(useChatTeams.getState().awaitingArchive?.[id]?.map((r) => r.id)).toEqual([
      'added-mid-read',
    ]),
  )

  // Already present in archivedTasks when archived_task_runs returns it: stale entry is pruned.
  forgetCoordination(id)
  let finishKnown!: (runs: unknown[]) => void
  call.mockReset().mockReturnValueOnce(
    new Promise((resolve) => {
      finishKnown = resolve
    }),
  )
  const knownArchived = run('already-archived', 'complete')
  setChatRuns(id, [run('already-archived')])
  setChatRuns(id, [])
  useChatTeams.setState((s) => ({
    archivedTasks: { ...s.archivedTasks, [id]: [knownArchived] },
  }))
  finishKnown([knownArchived])
  await vi.waitFor(() => expect(useChatTeams.getState().awaitingArchive?.[id]).toEqual([]))
  expect(taskRuns(id)).toEqual([knownArchived])

  // Reappearing in hot runs prunes awaitingArchive immediately.
  forgetCoordination(id)
  call.mockReset().mockReturnValueOnce(new Promise(() => {}))
  setChatRuns(id, [run('back-again')])
  setChatRuns(id, [])
  expect(useChatTeams.getState().awaitingArchive?.[id]?.map((r) => r.id)).toEqual(['back-again'])
  setChatRuns(id, [run('back-again')])
  expect(useChatTeams.getState().awaitingArchive?.[id]).toEqual([])
})

test('a non-refresh archive read after a failed refresh prunes omitted awaitingArchive entries', async () => {
  const { setChatRuns } = await import('./chatTeams')
  const { forgetCoordination } = await import('./chatRevisions')
  const id = 'compact-prune-retry'
  forgetCoordination(id)
  const call = vi.mocked((await import('@tauri-apps/api/core')).invoke)
  const run = (runId: string) =>
    ({
      id: runId,
      state: 'running',
      jobs: [{ id: 'j', resultKind: 'task', state: 'running' }],
    }) as never

  call.mockReset().mockRejectedValueOnce(new Error('transient'))
  setChatRuns(id, [run('vanished')])
  setChatRuns(id, [])
  expect(call).toHaveBeenCalledTimes(1)
  expect(useChatTeams.getState().awaitingArchive?.[id]?.map((r) => r.id)).toEqual(['vanished'])
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(useChatTeams.getState().awaitingArchive?.[id]?.map((r) => r.id)).toEqual(['vanished'])

  call.mockResolvedValueOnce([])
  setChatRuns(id, [], [])
  expect(call).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => expect(useChatTeams.getState().awaitingArchive?.[id]).toEqual([]))
})
