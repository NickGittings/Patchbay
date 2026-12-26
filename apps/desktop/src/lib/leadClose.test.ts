import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
// Closing may only stop the process: any other command is missing here, so calling it throws.
vi.mock('./ipc', () => ({
  terminalStop: vi.fn(),
  terminalSnapshot: vi.fn(),
  gitWorktrees: vi.fn(),
  planRead: vi.fn(),
  mergeOutcome: vi.fn(),
}))
vi.mock('./sessions', () => ({ startTerminal: vi.fn() }))
vi.mock('./planHandoff', () => ({ implementPlannerPlan: vi.fn() }))
vi.mock('./reviewHandoff', () => ({ fixReviewFindings: vi.fn() }))
vi.mock('./reviewAgents', () => ({}))
vi.mock('./reviewGate', () => ({}))
vi.mock('./launchStage', () => ({}))
import { invoke } from '@tauri-apps/api/core'
import { useStore, workspaceOf } from '../store'
import type { AutoRun, SessionRecord, SessionState, Task, Worktree } from '../types'
import { useChatTeams, type ChatTeam, type TeamControl } from './chatTeams'
import { gitWorktrees, terminalSnapshot, terminalStop } from './ipc'
import { closeLeadAgent } from './leadClose'
import type { ProviderRun } from './orchestration'
import type { SimpleOrigin, SimpleState } from './simple'

type Request = NonNullable<ChatTeam['requests']>[number]
const SID = 'fixer'
const fix = (patch: Partial<Request> = {}): Request => ({
  id: 'fix',
  action: 'startFix',
  settings: { worktree: 'login' },
  state: 'running',
  result: JSON.stringify({ sessionId: SID, startedMs: 100 }),
  ...patch,
})
const close = (settings: Record<string, unknown> = {}): Request => ({
  id: 'close',
  action: 'closeAgent',
  settings: { session: SID, reason: 'Stalled on its usage limit.', ...settings },
  state: 'starting',
  result: null,
})
const agent = (patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id: SID,
  requestIds: ['launch'],
  metadata: {
    projectId: 'p',
    projectRoot: '/p',
    projectName: 'P',
    componentId: '@worker',
    terminalId: SID,
    task: 'login',
    name: 'Codex',
    kind: 'agent',
    adapter: 'codex',
    conversationId: null,
    command: 'codex',
  },
  spec: { cwd: '/p-login', command: 'codex' },
  snapshot: null,
  history: [],
  interrupted: false,
  ...patch,
})
const working = {
  running: true,
  generation: 3,
  status: { agent: { state: 'working', sinceMs: 200 } },
} as SessionState

/** The project with one agent in worktree `login`, and the team's saved requests. */
function setup(requests: Request[], record = agent(), session: SessionState = working) {
  const team = {
    id: 'team',
    projectId: 'p',
    task: null,
    target: '/p',
    lead: { sessionId: 'lead' },
    state: 'running',
    requests,
    messages: [],
  } as unknown as ChatTeam
  useChatTeams.setState({ teams: { p: [team] }, runs: {} })
  useStore.setState({
    sessionRecords: [record],
    sessions: { [record.id]: session },
    tasks: [
      { id: 'login', title: 'Story login', branch: 'feat/login', worktree: '/p-login' } as Task,
    ],
  })
  return team
}
const logged = (
  task: string | null,
  origin: SimpleOrigin,
  generation = 3,
  action: 'fix' | 'merge' = 'fix',
) =>
  useStore.getState().patchTask('p', task, {
    simple: {
      startedMs: 1,
      log: [
        {
          id: 'e',
          atMs: 2,
          kind: 'action',
          action,
          stage: 'build',
          sessionId: SID,
          origin,
          generation,
        },
      ],
    } as SimpleState,
  })
const settled = () =>
  vi
    .mocked(invoke)
    .mock.calls.map(([, args]) => (args as { control: TeamControl }).control)
    .filter((c) => c.kind === 'requestState')
const REFUSED =
  'Closing a user-started agent needs "instruction" quoting a user message from this conversation.'
const CLOSE_ASK = 'Close that agent'
const seedPrompt = (text = CLOSE_ASK) =>
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      log: [
        {
          id: 'prompt-1',
          atMs: 5,
          kind: 'prompt',
          stage: 'plan',
          sessionId: 'lead',
          generation: 1,
          text,
          mentions: [],
        },
      ],
    } as SimpleState,
  })

beforeEach(() => {
  vi.resetAllMocks()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  vi.mocked(invoke).mockImplementation(async () => useChatTeams.getState().teams.p[0] as never)
  vi.mocked(terminalSnapshot).mockResolvedValue(null)
  vi.mocked(gitWorktrees).mockResolvedValue([
    { path: '/p', branch: 'main', main: true, current: true } as Worktree,
    { path: '/p-login', branch: 'feat/login', main: false } as Worktree,
  ])
})

test('a stalled fix agent stops, its request fails with the reason and the user is told', async () => {
  const team = setup([fix(), close()])
  const result = await closeLeadAgent(team, close())
  // The mocked ipc has no other command that changes anything, and only requests were settled.
  expect(terminalStop).toHaveBeenCalledExactlyOnceWith(SID)
  expect(new Set(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd))).toEqual(
    new Set(['chat_team_control']),
  )
  expect(settled()).toEqual([
    {
      kind: 'requestState',
      id: 'fix',
      state: 'failed',
      passive: true,
      result:
        'Fix in worktree login “Story login” (branch feat/login): agent closed by the lead: Stalled on its usage limit. Its changes are kept in the worktree.',
    },
  ])
  const { message, messageHeading } = useStore.getState()
  expect(messageHeading).toBe('Agent closed')
  expect(message).toMatch(
    /^Lead closed .*Codex in Story login · feat\/login: Stalled on its usage limit$/,
  )
  expect(result).toContain('(branch feat/login): Stalled on its usage limit.')
  expect(result).toContain('uncommitted changes were kept')
})

test('a long reason is shortened in the notice, which names a project not on screen', async () => {
  const team = setup([fix()])
  const open = useStore.getState()
  useStore.setState({
    projects: { p: { state: open } } as unknown as typeof open.projects,
    project: { ...open.project!, id: 'other', name: 'Other' },
  })
  await closeLeadAgent(team, close({ reason: 'x'.repeat(500) }))
  const { message } = useStore.getState()
  expect(message).toMatch(/^P: Lead closed /)
  expect(message.endsWith('x…')).toBe(true)
  expect(message.length).toBeLessThan(260)
})

test('a settled stage agent is still the lead’s through its log', async () => {
  const team = setup([fix({ state: 'completed', result: 'Fix agent reached a ready prompt.' })])
  logged('login', 'lead')
  await closeLeadAgent(team, close())
  expect(terminalStop).toHaveBeenCalledOnce()
  expect(settled()).toEqual([])
})

test('a merge agent logged under its source counts while it runs in its destination', async () => {
  const record = agent({ spec: { cwd: '/p', command: 'codex' } })
  record.metadata = { ...record.metadata, componentId: '@merge', task: null }
  const team = setup([], record)
  logged('login', 'lead', 3, 'merge')
  expect(await closeLeadAgent(team, close())).toContain('in the project folder (branch main)')
  expect(terminalStop).toHaveBeenCalledOnce()
})

test('a sub-builder and a reviewer the lead launched are its own until started again', async () => {
  const job = { sessionId: SID, requestId: 'launch' }
  const review = fix({
    id: 'review',
    action: 'startReview',
    result: null,
    councilRun: { round: 'r', branch: 'b', base: 'main', members: [job] } as never,
  })
  const start = {
    subBuilder: (record: SessionRecord) => {
      const team = setup([], record)
      useChatTeams.setState({
        runs: { p: [{ chatTeam: 'team', jobs: [job] } as unknown as ProviderRun] },
      })
      return team
    },
    reviewer: (record: SessionRecord) => setup([review], record),
  }
  for (const launch of Object.values(start)) {
    vi.mocked(terminalStop).mockClear()
    await closeLeadAgent(launch(agent()), close())
    expect(terminalStop).toHaveBeenCalledOnce()
    const restarted = launch(agent({ requestIds: ['launch', 'by-user'] }))
    await expect(closeLeadAgent(restarted, close())).rejects.toThrow(REFUSED)
    expect(terminalStop).toHaveBeenCalledOnce()
  }
})

test.each([
  ['the user started', () => logged('login', 'chat')],
  ['the user started again', () => logged('login', 'lead', 2)],
  [
    'the lead only adopted',
    (team: ChatTeam) => {
      team.scopes = { [SID]: { generation: 3, components: [] } }
    },
  ],
])('an agent %s closes only when the user asked', async (_, prepare) => {
  const team = setup([])
  prepare(team)
  await expect(closeLeadAgent(team, close())).rejects.toThrow(REFUSED)
  expect(terminalStop).not.toHaveBeenCalled()
  expect(useStore.getState().message).toBe('')
  seedPrompt()
  await closeLeadAgent(team, close({ instruction: CLOSE_ASK }))
  expect(terminalStop).toHaveBeenCalledExactlyOnceWith(SID)
  const actions = workspaceOf(useStore.getState(), null).simple?.log ?? []
  expect(actions.at(-1)).toMatchObject({ kind: 'action', cited: CLOSE_ASK })
})

test('the lead and an unfinished Auto run’s agents are refused even when the user asked', async () => {
  seedPrompt()
  const team = setup([fix()])
  useStore.getState().patchTask('p', 'login', {
    auto: {
      runId: 'run',
      status: 'paused',
      stage: 'fix',
      sessionId: SID,
      log: [],
    } as never as AutoRun,
  })
  await expect(closeLeadAgent(team, close({ instruction: CLOSE_ASK }))).rejects.toThrow('stopAuto')
  const lead = setup([], agent({ id: 'lead' }))
  await expect(
    closeLeadAgent(lead, close({ session: 'lead', instruction: CLOSE_ASK })),
  ).rejects.toThrow('close itself')
  expect(terminalStop).not.toHaveBeenCalled()
})

test.each([
  ['scanner', { stage: 'scan', scanRound: 'round' }, false],
  ['sub-builder', { stage: 'implement', implementationRun: 'round' }, false],
  ['Builder', { stage: 'implement', implementationLaunch: 'round' }, true],
])(
  'an unfinished Auto run’s %s is refused, and closes once the run ended',
  async (_, run, builds) => {
    seedPrompt()
    const team = setup([])
    const job = { sessionId: SID, requestId: 'launch' }
    useChatTeams.setState({
      runs: {
        p: [
          { id: 'round', jobs: builds ? [] : [job], coordinator: builds ? job : null },
        ] as unknown as ProviderRun[],
      },
    })
    const auto = (status: AutoRun['status']) =>
      useStore.getState().patchTask('p', 'login', {
        auto: { runId: 'run', status, log: [], ...run } as never as AutoRun,
      })
    auto('running')
    for (const instruction of [CLOSE_ASK, undefined])
      await expect(closeLeadAgent(team, close({ instruction }))).rejects.toThrow('stopAuto')
    expect(terminalStop).not.toHaveBeenCalled()
    auto('stopped')
    await closeLeadAgent(team, close({ instruction: CLOSE_ASK }))
    expect(terminalStop).toHaveBeenCalledExactlyOnceWith(SID)
  },
)

test('only a known agent of this project can be closed', async () => {
  seedPrompt()
  const other = agent()
  other.metadata = { ...other.metadata, projectId: 'other' }
  await expect(
    closeLeadAgent(setup([fix()], other), close({ instruction: CLOSE_ASK })),
  ).rejects.toThrow('Unknown session')
  const shell = agent()
  shell.metadata = { ...shell.metadata, kind: 'shell' }
  await expect(
    closeLeadAgent(setup([fix()], shell), close({ instruction: CLOSE_ASK })),
  ).rejects.toThrow('not an agent')
  expect(terminalStop).not.toHaveBeenCalled()
})

test('an agent that already exited needs no stop or notice', async () => {
  const team = setup([fix()], agent(), { ...working, running: false })
  expect(await closeLeadAgent(team, close())).toContain('had already ended')
  expect(terminalStop).not.toHaveBeenCalled()
  expect(useStore.getState().message).toBe('')
})

test('a stage whose turn had ended keeps its real result', async () => {
  const team = setup([fix()], agent(), {
    ...working,
    status: { agent: { state: 'review', sinceMs: 200, authoritative: true } },
  } as SessionState)
  await closeLeadAgent(team, close())
  expect(settled()).toEqual([expect.objectContaining({ id: 'fix', state: 'completed' })])
  expect(terminalStop).toHaveBeenCalledOnce()
})

test('a failed stop leaves the stage running and shows no notice', async () => {
  const team = setup([fix()])
  vi.mocked(terminalStop).mockRejectedValueOnce(new Error('service unavailable'))
  await expect(closeLeadAgent(team, close())).rejects.toThrow('service unavailable')
  expect(settled()).toEqual([])
  expect(useStore.getState().message).toBe('')
})
