import {
  markQuitting,
  resetQuitting,
  chooseLimitResume,
  usageResumeOf,
  usageResumes,
} from './usageResume'
import { sessionResume } from './ipc'
import { continueChat } from './chatTeams'
vi.mock('./workspace', () => ({ flushWorkspace: vi.fn() }))
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
vi.mock('./providerAuth', () => ({
  requireDeviceAuth: vi.fn(async () => {}),
  checkProviderAuth: vi.fn(),
}))
vi.mock('./agentHooks', () => ({
  checkHooks: vi.fn(async () => ({})),
  hooksUsable: vi.fn(() => true),
}))
vi.mock('./auto', () => ({
  autoRun: vi.fn(),
  pauseAuto: vi.fn(),
  PAUSED_BY_LEAD: 'paused-by-lead',
  resumeAuto: vi.fn(),
  stopAuto: vi.fn(),
}))
vi.mock('./ipc', () => ({
  agentProvider: vi.fn(async () => 'codex'),
  agentModels: vi.fn(async () => []),
  gitWorktrees: vi.fn(async () => [{ path: '/p', branch: 'feature' }]),
  mergeOutcome: vi.fn(async () => 'notMerged'),
  planRead: vi.fn(async () => ({ text: '', savedMs: null })),
  reviewRead: vi.fn(async () => null),
  sessionResume: vi.fn(),
  terminalPrompt: vi.fn(async () => {}),
}))
vi.mock('./usage', async (original) => ({
  ...(await original<typeof import('./usage')>()),
  refreshUsage: vi.fn(async () => null),
}))
vi.mock('./notifications', () => ({ sendUsageNotification: vi.fn() }))
vi.mock('./simpleActions', () => ({ logSimple: vi.fn() }))
vi.mock('./chatAgent', () => ({ changeChatAgent: vi.fn(async () => {}) }))
vi.mock('./chatTeams', async () => {
  const { create } = await import('zustand')
  return {
    PENDING_REQUESTS: [],
    UNSETTLED_REQUESTS: [],
    RESTART_NOTICE: 'Paused after restart',
    continueChat: vi.fn(),
    leadDeliveryPending: vi.fn(() => false),
    controlTeam: vi.fn(async () => {}),
    projectTeam: vi.fn(() => undefined),
    readChatTeams: vi.fn(async () => []),
    requestWorktree: (team: { task: string | null }) => team.task,
    retryOnAgent: vi.fn(async () => {}),
    teamFor: vi.fn(() => undefined),
    useChatTeams: create(() => ({ teams: {}, runs: {} })),
  }
})
vi.mock('./launchStage', () => ({
  planningAgent: vi.fn(() => 'planner'),
  taskOfWorktree: ({ path }: { path: string }) => (path === '/m' ? 'main-task' : undefined),
}))
vi.mock('./orchestration', async (original) => ({
  hasFailedJob: (await original<typeof import('./orchestration')>()).hasFailedJob,
  controlProviderRun: vi.fn(async () => {}),
  findProviderRun: async (
    project: string,
    id: string,
    live?: import('./orchestration').ProviderRun[],
  ) =>
    (live ?? (await (await import('./orchestration')).providerRuns(project)))?.find(
      (r) => r.id === id,
    ),
  providerRuns: vi.fn(async () => []),
}))
vi.mock('./planHandoff', () => ({
  implementPlannerPlan: vi.fn(async () => ({ sessionId: 'next', requestId: 'next-launch' })),
}))
vi.mock('./reviewAgents', () => ({
  startMerge: vi.fn(async () => ({ kind: 'started', sessionId: 'next', requestId: 'n' })),
  startReviewAgents: vi.fn(async () => ({
    started: [{ sessionId: 'next', requestId: 'n' }],
    round: 'r1',
  })),
}))
vi.mock('./reviewGate', () => ({ reviewRecordForFix: vi.fn(() => ({ id: 'reviewer' })) }))
vi.mock('./reviewHandoff', () => ({
  fixReviewFindings: vi.fn(async () => ({ sessionId: 'next', requestId: 'n' })),
}))
vi.mock('./sessions', () => ({
  reconcileFreshSessions: vi.fn(),
  startTerminal: vi.fn(async () => 'n'),
}))
vi.mock('./simpleComposer', () => ({
  waitForPrompt: vi.fn(),
  normalizeLines: (text: string) => text.trim(),
  withTerminalAuthority: vi.fn(async (_: string, act: () => unknown) => act()),
}))
vi.mock('./stageRecord', () => ({
  recordStageLaunch: vi.fn(async () => {}),
  refuseWhileAutoRuns: vi.fn(),
}))
vi.mock('./stopAndWait', () => ({ stopAndWait: vi.fn(async () => true) }))
import { useStore } from '../store'
import { PLAN_SCOPE, type DeviceManifest, type SessionRecord, type SessionState } from '../types'
import {
  controlTeam,
  projectTeam,
  readChatTeams,
  retryOnAgent,
  useChatTeams,
  type ChatTeam,
} from './chatTeams'
import { mergeOutcome, planRead, reviewRead, terminalPrompt } from './ipc'
import { limitPending, setLimitsFollowed, useLimits } from './limitState'
import {
  continueStage,
  followLimits,
  limitedWork,
  retryJobOnAgent,
  reviewerBackup,
  switchPending,
} from './limitSwitch'
import { controlProviderRun, providerRuns } from './orchestration'
import { changeChatAgent } from './chatAgent'
import { requireDeviceAuth } from './providerAuth'
import { implementPlannerPlan } from './planHandoff'
import { startMerge, startReviewAgents } from './reviewAgents'
import { fixReviewFindings } from './reviewHandoff'
import { startTerminal } from './sessions'
import { logSimple } from './simpleActions'
import { recordStageLaunch, refuseWhileAutoRuns } from './stageRecord'
import { stopAndWait } from './stopAndWait'
import { refreshUsage, useUsage } from './usage'

const preset = (id: 'claude' | 'codex' | 'antigravity') =>
  ({
    id,
    name: id,
    command: id,
    kind: 'agent',
    adapter: id,
    category: 'agent',
    source: 'builtin',
  }) as DeviceManifest
const codex = preset('codex')
const START = 10_000
function stopped(action: string | null, entry: object = {}, record: object = {}, atMs = START + 5) {
  useStore.setState({
    sessionRecords: [
      {
        id: 's',
        requestIds: ['launch'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__root__',
          terminalId: 'r',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
          ...record,
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      s: {
        running: true,
        generation: 1,
        status: {
          agent: { state: 'idle', authoritative: true, sinceMs: atMs, limitStoppedMs: atMs },
        },
      } as SessionState,
    },
  })
  useStore.getState().patchTask('p', 't', {
    simple: {
      startedMs: 1,
      log: action
        ? [
            {
              id: 'e',
              kind: 'action',
              action,
              stage: 'build',
              sessionId: 's',
              generation: 1,
              atMs: 9000,
              origin: 'manual',
              ...entry,
            } as never,
          ]
        : [],
    },
  })
}
const mode = (value: string, extra: object = {}) =>
  useStore.setState({ workspaceSettings: { agentBackups: { mode: value, ...extra } } })
const flush = async () => {
  await vi.advanceTimersByTimeAsync(10)
}
let stop: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(START)
  vi.clearAllMocks()
  resetQuitting()
  vi.mocked(projectTeam).mockReturnValue(undefined)
  vi.stubGlobal('document', { hasFocus: () => true })
  useStore.setState(useStore.getInitialState())
  useLimits.setState({ busy: {}, waits: {}, failed: {}, done: {}, reserved: {} })
  useUsage.setState({ usage: null, error: null })
  useChatTeams.setState({ teams: { p: [] }, runs: {} })
  useStore.setState({
    project: { projectId: 'p', id: 'p', name: 'P', root: '/p', components: [], links: [] } as never,
    projectOrder: ['p'],
    activeTask: 't',
    serviceConnected: true,
    restoring: false,
    devices: [preset('claude'), codex, preset('antigravity')],
  })
})
afterEach(() => {
  stop?.()
  stop = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('an agent added by hand is never offered a backup', () => {
  stopped(null)
  expect(limitedWork('p')).toEqual([])
})

test('a stage the user has moved past is no longer offered', () => {
  stopped('implement')
  expect(limitedWork('p')).toHaveLength(1)
  const simple = useStore.getState().simple!
  useStore.getState().patchTask('p', 't', {
    simple: {
      ...simple,
      log: [
        ...simple.log,
        { ...simple.log[0], id: 'later', sessionId: 'other', atMs: 9500 } as never,
      ],
    },
  })
  expect(limitedWork('p')).toEqual([])
  nearReset(START + 60000)
  stop = followLimits()
  expect(useStore.getState().usageOffers).toEqual([])
})

test.each([
  ['implement', () => vi.mocked(implementPlannerPlan)],
  ['fix', () => vi.mocked(fixReviewFindings)],
] as const)(
  '%s continues once in its worktree, told whose work it takes over',
  async (action, fn) => {
    stopped(action)
    const [work] = limitedWork('p')
    await continueStage(work, { ...codex, backupModel: 'gpt-9' })
    expect(stopAndWait).toHaveBeenCalledWith('s', expect.any(String))
    expect(fn()).toHaveBeenCalledTimes(1)
    expect(fn().mock.calls[0][2]).toBe('codex')
    expect(fn().mock.calls[0][4]).toMatchObject({
      projectId: 'p',
      task: 't',
      takeover: {
        backupModel: 'gpt-9',
        continuation: { agent: 'claude', stage: action === 'fix' ? 'Fix' : 'Build', sinceMs: 9000 },
      },
    })
    expect(recordStageLaunch).toHaveBeenCalledWith(expect.objectContaining({ action, task: 't' }))
  },
)

test('a planner is asked for the same plan', async () => {
  stopped('plan', { goal: 'Add login' }, { componentId: PLAN_SCOPE, terminalId: 'claude' })
  await continueStage(limitedWork('p')[0], codex)
  expect(startTerminal).toHaveBeenCalledWith(
    PLAN_SCOPE,
    'codex',
    't',
    'p',
    expect.objectContaining({ kickoff: { kind: 'planRequest' }, planRequest: 'Add login' }),
  )
})

test('a reviewer is replaced in its own lane, unless it already wrote its findings', async () => {
  stopped('review', { base: 'main' }, { lane: 'claude', componentId: '__review__' })
  const findings = (finished: boolean) =>
    ({ round: 'r1', base: 'main', reviewers: [{ lane: 'claude', finished }] }) as never
  vi.mocked(reviewRead).mockResolvedValueOnce(findings(true))
  const [work] = limitedWork('p')
  await continueStage(work, codex)
  expect(limitedWork('p')).toEqual([])
  expect(stopAndWait).not.toHaveBeenCalled()
  useLimits.setState({ done: {} })
  vi.mocked(reviewRead).mockResolvedValueOnce(findings(false))
  await continueStage(work, codex)
  expect(startReviewAgents).toHaveBeenCalledWith(
    expect.anything(),
    { worktree: '/p', branch: 'feature', base: 'main' },
    [expect.objectContaining({ id: 'codex' })],
    undefined,
    { round: 'r1', lane: 'claude' },
  )
})

test('a merge that already finished is not started again', async () => {
  const request = {
    source: '/p',
    sourceBranch: 'feature',
    destination: '/m',
    destinationBranch: 'main',
  }
  stopped('merge', { request })
  vi.mocked(mergeOutcome).mockResolvedValueOnce('merged' as never)
  const [work] = limitedWork('p')
  await continueStage(work, codex)
  expect(startMerge).not.toHaveBeenCalled()
  // Answered: a second switch of the same stop does nothing.
  await continueStage(work, codex)
  expect(startMerge).not.toHaveBeenCalled()
  useLimits.setState({ done: {} })
  await continueStage(work, codex)
  expect(startMerge).toHaveBeenCalledWith(expect.objectContaining({ request }))
})

test.each([true, false])(
  'a team’s failed job retried on another agent is handed over only after a limit (%s)',
  async (limited) => {
    const team = { id: 'team', projectId: 'p' } as ChatTeam
    vi.mocked(projectTeam).mockReturnValue(team)
    stopped(null, {}, { model: 'opus' })
    if (!limited) useStore.setState({ sessions: { s: { running: true } as SessionState } })
    useStore.setState({
      workspaceSettings: { agentBackups: { mode: 'ask', models: { codex: { strong: 'gpt-9' } } } },
    })
    const job = { id: 'job', sessionId: 's', state: 'failed', terminal: { id: 'claude' } }
    useChatTeams.setState({
      runs: {
        p: [{ id: 'run', kind: 'implementation', state: 'paused', chatTeam: 'team', jobs: [job] }],
      } as never,
    })
    await retryJobOnAgent(team, 'job', codex)
    expect(retryOnAgent).toHaveBeenCalledTimes(1)
    const [, id, terminal] = vi.mocked(retryOnAgent).mock.calls[0]
    expect([id, terminal.id]).toEqual(['job', 'codex'])
    if (limited) {
      expect(stopAndWait).toHaveBeenCalledWith('s', expect.any(String))
      expect(terminal).toMatchObject({
        backupModel: 'gpt-9',
        continuation: { agent: 'claude', stage: 'Sub-builder', sinceMs: 9000 },
      })
    } else {
      expect(stopAndWait).not.toHaveBeenCalled()
      expect(terminal.continuation).toBeUndefined()
    }
    vi.mocked(projectTeam).mockReturnValue(undefined)
  },
)

test('a failed launch keeps the notice, with the reason', async () => {
  stopped('implement')
  vi.mocked(implementPlannerPlan).mockRejectedValueOnce(new Error('No plan'))
  const [work] = limitedWork('p')
  await expect(continueStage(work, codex)).rejects.toThrow('No plan')
  expect(useLimits.getState()).toMatchObject({ busy: {}, failed: { [work.key]: 'No plan' } })
  expect(limitedWork('p')).toHaveLength(1)
})

test('automatic mode switches each stop once; ask mode never starts anything', async () => {
  mode('ask')
  stop = followLimits()
  stopped('implement')
  await flush()
  expect(implementPlannerPlan).not.toHaveBeenCalled()
  mode('auto')
  await flush()
  useStore.setState((s) => ({ sessions: { ...s.sessions } }))
  await vi.advanceTimersByTimeAsync(30_000)
  expect(implementPlannerPlan).toHaveBeenCalledTimes(1)
})

test('a limit from before Patchbay started only asks', async () => {
  mode('auto')
  stopped('implement', {}, {}, START - 1)
  stop = followLimits()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(implementPlannerPlan).not.toHaveBeenCalled()
  expect(limitedWork('p')).toHaveLength(1)
})

test('a near reset is waited out in the same conversation', async () => {
  mode('auto')
  stop = followLimits()
  useUsage.setState({
    usage: {
      claude: {
        fiveHour: { usedPercent: 100, resetsAtMs: START + 60_000, windowMinutes: 300 },
        weekly: null,
        observedMs: START,
      },
      errors: {},
    } as never,
  })
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(Object.values(useLimits.getState().waits)).toEqual([START + 60_000])
  await vi.advanceTimersByTimeAsync(90_000)
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  expect(terminalPrompt).toHaveBeenCalledWith('s', 1, expect.stringContaining('Continue the task'))
  expect(implementPlannerPlan).not.toHaveBeenCalled()
  expect(useLimits.getState().waits).toEqual({})
})

const nearReset = (atMs: number) =>
  useUsage.setState({
    usage: {
      claude: {
        fiveHour: { usedPercent: 100, resetsAtMs: atMs, windowMinutes: 300 },
        weekly: null,
        observedMs: START,
      },
      errors: {},
    } as never,
  })
const session = (change: (s: SessionState) => SessionState) =>
  useStore.setState((s) => ({ sessions: { ...s.sessions, s: change(s.sessions.s) } }))
const userStops = () =>
  session((s) => ({ ...s, running: false, status: { ...s.status!, stopped: true } }))

test.each([
  ['a stage agent', false],
  ['the lead', true],
])('%s the user stops while it waits is not replaced or prompted', async (_, lead) => {
  if (lead) vi.mocked(projectTeam).mockReturnValue(leadTeam())
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped(lead ? null : 'implement')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(Object.values(useLimits.getState().waits)).toEqual([START + 60_000])
  userStops()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(useLimits.getState()).toMatchObject({ busy: {}, waits: {} })
  expect(terminalPrompt).not.toHaveBeenCalled()
  expect(implementPlannerPlan).not.toHaveBeenCalled()
  expect(changeChatAgent).not.toHaveBeenCalled()
  // The user can still hand it over.
  if (!lead) expect(limitedWork('p')).toHaveLength(1)
  vi.mocked(projectTeam).mockReturnValue(undefined)
})

test('an agent the user stops while a backup is chosen is not replaced', async () => {
  mode('auto')
  stop = followLimits()
  const release = holdUsage()
  stopped('implement')
  await flush()
  userStops()
  release()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(implementPlannerPlan).not.toHaveBeenCalled()
})

test('a stop stays pending after the reset prompt until the agent’s next turn', async () => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('review', { base: 'main' }, { componentId: '__review__' })
  await vi.advanceTimersByTimeAsync(75_000)
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  expect(await reviewerBackup('p', 's')).toBe('pending')
  expect(limitPending('s', useStore.getState().sessions.s)).toBe(true)
  session((s) => ({
    ...s,
    status: { ...s.status!, agent: { ...s.status!.agent!, limitStoppedMs: undefined } },
  }))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(useLimits.getState()).toMatchObject({ busy: {}, waits: {}, failed: {} })
  expect(startReviewAgents).not.toHaveBeenCalled()
})

test('an agent that ignores the reset prompt is left to the user', async () => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('implement')
  await vi.advanceTimersByTimeAsync(150_000)
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  expect(Object.values(useLimits.getState().failed)).toEqual([
    expect.stringContaining('did not start again'),
  ])
  expect(limitPending('s', useStore.getState().sessions.s)).toBe(false)
})

test.each(['stopped', 'discarded'])(
  'a %s job is not switched or offered, but a retry still hands it over',
  async (dismissed) => {
    const team = { id: 'team', projectId: 'p', lead: { sessionId: 'lead' } } as never
    vi.mocked(projectTeam).mockReturnValue(team)
    mode('auto')
    stop = followLimits()
    const job = { id: 'job', sessionId: 's', state: 'failed', terminal: { id: 'claude' } }
    useChatTeams.setState({
      runs: {
        p: [
          {
            id: 'run',
            kind: 'implementation',
            state: 'paused',
            chatTeam: 'team',
            jobs: [{ ...job, [dismissed]: true }],
          },
        ],
      } as never,
    })
    stopped(null)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(limitedWork('p')).toEqual([])
    expect(retryOnAgent).not.toHaveBeenCalled()
    await retryJobOnAgent(team, 'job', codex)
    expect(vi.mocked(retryOnAgent).mock.calls[0][2].continuation).toMatchObject({ agent: 'claude' })
    vi.mocked(projectTeam).mockReturnValue(undefined)
  },
)

test('with no backup left the user is told why nothing switched', async () => {
  useStore.setState({ devices: [preset('claude')] })
  mode('auto')
  stop = followLimits()
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(Object.values(useLimits.getState().failed)).toEqual(['No backup agent has usage left.'])
})

test('a lead’s running stage goes on under the new agent', async () => {
  const team = {
    id: 'team',
    requests: [
      {
        id: 'request',
        action: 'startBuild',
        state: 'running',
        settings: {},
        result: '{"sessionId":"s","startedMs":100}',
      },
    ],
  }
  vi.mocked(projectTeam).mockReturnValue(team as never)
  stopped('implement', { origin: 'lead' })
  await continueStage(limitedWork('p')[0], codex)
  expect(controlTeam).toHaveBeenCalledWith(
    team,
    expect.objectContaining({
      kind: 'requestState',
      id: 'request',
      state: 'running',
      result: expect.stringContaining('"sessionId":"next"'),
    }),
  )
  vi.mocked(projectTeam).mockReturnValue(undefined)
})

/** Holds the usage reading automatic mode waits on, until the returned function is called. */
function holdUsage() {
  let release = () => {}
  const reading = new Promise<null>((resolve) => {
    release = () => resolve(null)
  })
  vi.mocked(refreshUsage).mockReturnValueOnce(reading)
  return () => release()
}

test.each([
  ['automatic mode is turned off', () => mode('ask')],
  ['the stop is answered', () => useLimits.setState({ done: { [limitedWork('p')[0].key]: true } })],
])('nothing switches when %s while usage is read', async (_, change) => {
  mode('auto')
  stop = followLimits()
  const release = holdUsage()
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(refreshUsage).toHaveBeenCalledTimes(1)
  change()
  release()
  await flush()
  expect(implementPlannerPlan).not.toHaveBeenCalled()
  expect(useLimits.getState()).toMatchObject({ busy: {}, failed: {} })
})

const leadTeam = (sessionId = 's') =>
  ({ id: 'team', projectId: 'p', task: 't', lead: { sessionId }, requests: [] }) as never

test.each([
  ['once, checked in its own worktree', () => {}, 1],
  [
    'not after another lead took over',
    () => vi.mocked(projectTeam).mockReturnValue(leadTeam('x')),
    0,
  ],
])('a lead at its limit is replaced %s', async (_, change, calls) => {
  vi.mocked(projectTeam).mockReturnValue(leadTeam())
  mode('auto')
  stop = followLimits()
  const release = holdUsage()
  stopped(null)
  await flush()
  expect(refreshUsage).toHaveBeenCalledTimes(1)
  change()
  release()
  await vi.advanceTimersByTimeAsync(40_000)
  expect(changeChatAgent).toHaveBeenCalledTimes(calls)
  if (calls)
    expect(requireDeviceAuth).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'codex' }),
      'p',
      't',
      undefined,
      false,
    )
  vi.mocked(projectTeam).mockReturnValue(undefined)
})

test('overlapping checks of a lead’s reviewer choose one replacement', async () => {
  mode('auto')
  stopped('review', { base: 'main' }, { componentId: '__review__' })
  setLimitsFollowed(START)
  const release = holdUsage()
  const first = reviewerBackup('p', 's')
  expect(await reviewerBackup('p', 's')).toBe('pending')
  release()
  const chosen = await first
  expect(chosen).toMatchObject({ preset: { id: 'codex' } })
  if (chosen && chosen !== 'pending') chosen.failed('Signed out')
  useLimits.setState({ failed: {} })
  const again = holdUsage()
  const second = reviewerBackup('p', 's')
  mode('ask')
  again()
  expect(await second).toBe('pending')
  expect(await reviewerBackup('p', 's')).toBeUndefined()
  setLimitsFollowed(undefined)
})

/** Two reviewers of round `r1`, each in its own lane, both stopped at their limit. */
function stoppedReviewers() {
  stopped('review', { base: 'main', round: 'r1' }, { componentId: '__review__', lane: 'claude' })
  const { sessionRecords, sessions, simple } = useStore.getState()
  const [record] = sessionRecords
  useStore.setState({
    sessionRecords: [
      record,
      {
        ...record,
        id: 's2',
        requestIds: ['launch2'],
        metadata: { ...record.metadata, lane: 'other', device: 'claude2', name: 'other' },
      },
    ],
    sessions: { ...sessions, s2: sessions.s },
  })
  useStore.getState().patchTask('p', 't', {
    simple: {
      ...simple!,
      log: [...simple!.log, { ...simple!.log[0], id: 'e2', sessionId: 's2' } as never],
    },
  })
}

test('reviewers that stop together get different backups', async () => {
  mode('auto')
  vi.mocked(reviewRead).mockResolvedValue({
    round: 'r1',
    base: 'main',
    reviewers: [
      { lane: 'claude', finished: false },
      { lane: 'other', finished: false },
    ],
  } as never)
  stoppedReviewers()
  // Both are found by the same check.
  stop = followLimits()
  useStore.setState((s) => ({ sessions: { ...s.sessions } }))
  await vi.advanceTimersByTimeAsync(100)
  const used = vi.mocked(startReviewAgents).mock.calls.map((call) => call[2][0].id)
  expect(used.sort()).toEqual(['antigravity', 'codex'])
  expect(useLimits.getState().reserved).toEqual({})
  vi.mocked(reviewRead).mockResolvedValue(null)
})

test('a reviewer is not offered a backup once a later round started', async () => {
  stopped('review', { base: 'main', round: 'r1' }, { componentId: '__review__' })
  const [work] = limitedWork('p')
  const { simple } = useStore.getState()
  const later = (round: string) =>
    useStore.getState().patchTask('p', 't', {
      simple: {
        ...simple!,
        log: [
          ...simple!.log,
          { ...simple!.log[0], id: 'later', sessionId: 'other', atMs: 9500, round } as never,
        ],
      },
    })
  later('r1')
  expect(limitedWork('p')).toHaveLength(1)
  later('r2')
  expect(limitedWork('p')).toEqual([])
  // One started since the notice was shown isn't replaced either.
  vi.mocked(reviewRead).mockResolvedValueOnce({ round: 'r2', base: 'main', reviewers: [] } as never)
  await expect(continueStage(work, codex)).rejects.toThrow('newer review')
  expect(stopAndWait).not.toHaveBeenCalled()
})

test.each([
  ['its story’s planner', 'claude', { kickoff: { kind: 'planStory' }, story: 'story' }],
  ['another planner beside it', 'other', { kickoff: { kind: 'planRequest' } }],
])('%s is replaced with what it was asked', async (_, planStoryTerminal, expected) => {
  stopped(
    'plan',
    { goal: 'Only the API', components: ['api'] },
    { componentId: PLAN_SCOPE, terminalId: 'claude' },
  )
  useStore.getState().patchTask('p', 't', { planStory: 'story', planStoryTerminal })
  await continueStage(limitedWork('p')[0], codex)
  const options = vi.mocked(startTerminal).mock.calls[0][4]
  expect(options).toMatchObject({ ...expected, planRequest: 'Only the API', components: ['api'] })
  if (planStoryTerminal === 'other') expect(options?.story).toBeUndefined()
})

test.each([
  ['resumes', 'pending', 1],
  ['stays paused for another failed job', 'failed', 0],
])('a run whose limited job moved %s', async (_, other, resumes) => {
  stopped(null)
  const job = { id: 'job', sessionId: 's', state: 'failed', terminal: { id: 'claude' } }
  const run = { id: 'run', kind: 'scan', state: 'paused', coordinator: null, jobs: [job] }
  useChatTeams.setState({ runs: { p: [run] } as never })
  vi.mocked(providerRuns).mockResolvedValueOnce([
    {
      ...run,
      jobs: [
        { ...job, state: 'pending' },
        { id: 'b', state: other },
      ],
    },
  ] as never)
  const [work] = limitedWork('p')
  await continueStage(work, codex)
  const kinds = vi.mocked(controlProviderRun).mock.calls.map((call) => call[2].kind)
  expect(kinds).toEqual(resumes ? ['retry', 'resume'] : ['retry'])
  expect(useLimits.getState()).toMatchObject({ failed: {}, done: { [work.key]: true } })
})

test('turning automatic mode off cancels a wait', async () => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(Object.values(useLimits.getState().waits)).toHaveLength(1)
  mode('ask')
  expect(useLimits.getState().waits).toEqual({})
  await vi.advanceTimersByTimeAsync(120_000)
  expect(terminalPrompt).not.toHaveBeenCalled()
  expect(limitedWork('p')).toHaveLength(1)
})

test('nobody waits for a switch of a stage another has followed', () => {
  mode('auto')
  setLimitsFollowed(START)
  stopped('plan')
  const session = () => useStore.getState().sessions.s
  expect(switchPending('p', 's', session())).toBe(true)
  const { simple } = useStore.getState()
  useStore.getState().patchTask('p', 't', {
    simple: {
      ...simple!,
      log: [
        ...simple!.log,
        { ...simple!.log[0], id: 'b', action: 'implement', sessionId: 'b', atMs: 9500 } as never,
      ],
    },
  })
  expect(limitPending('s', session())).toBe(true)
  expect(switchPending('p', 's', session())).toBe(false)
  setLimitsFollowed(undefined)
})

test('a council member is replaced, and only a backup that runs counts as a switch', async () => {
  mode('auto')
  setLimitsFollowed(START)
  stopped(null, {}, { componentId: '__review__', lane: 'claude' })
  const member = { preset: codex, requestId: 'launch', sessionId: 's', state: 'running' }
  vi.mocked(projectTeam).mockReturnValue({
    id: 'team',
    projectId: 'p',
    task: 't',
    requests: [
      {
        action: 'startCouncilReview',
        state: 'running',
        settings: {},
        councilRun: { round: 'r1', branch: 'feature', base: 'main', members: [member] },
      },
    ],
  } as never)
  const [work] = limitedWork('p')
  expect(work).toMatchObject({ role: 'review', entry: { base: 'main', round: 'r1' } })
  const backup = await reviewerBackup('p', 's')
  if (!backup || backup === 'pending') throw new Error('no backup')
  expect(backup.preset.id).toBe('codex')
  // Until it runs nothing is announced, and nothing else may replace the same reviewer.
  expect(logSimple).not.toHaveBeenCalled()
  expect(await reviewerBackup('p', 's')).toBe('pending')
  backup.failed('Signed out')
  expect(logSimple).not.toHaveBeenCalled()
  expect(useLimits.getState()).toMatchObject({
    busy: {},
    reserved: {},
    failed: { [work.key]: 'Signed out' },
  })
  expect(limitPending('s', useStore.getState().sessions.s)).toBe(false)
  useLimits.setState({ failed: {} })
  const again = await reviewerBackup('p', 's')
  if (!again || again === 'pending') throw new Error('no backup')
  again.launched('next')
  expect(logSimple).toHaveBeenCalledTimes(1)
  expect(limitedWork('p')).toEqual([])
  vi.mocked(projectTeam).mockReturnValue(undefined)
  setLimitsFollowed(undefined)
})

/** A planner started by hand whose status shows `latest`, with `log` after its launch in Chat. */
function handPlanner(latest: string, log: object[] = []) {
  stopped('plan', {}, { componentId: PLAN_SCOPE, terminalId: 'claude' })
  const { sessions, simple } = useStore.getState()
  const agent = { ...sessions.s.status!.agent!, prompt: latest.slice(0, 200) }
  useStore.setState({ sessions: { s: { ...sessions.s, status: { agent } } as SessionState } })
  useStore.getState().patchTask('p', 't', {
    simple: {
      ...simple!,
      log: [
        ...simple!.log,
        ...log.map(
          (e, i) =>
            ({
              id: `l${i}`,
              stage: 'plan',
              sessionId: 's',
              generation: 1,
              atMs: 9100 + i,
              ...e,
            }) as never,
        ),
      ],
    },
  })
}
const REQUEST = `Add exports. ${'Every format counts. '.repeat(40)}`
const said = (text: string, extra: object = {}) => ({
  kind: 'prompt',
  text,
  mentions: [],
  ...extra,
})

test('a planner prompted from Chat is replaced with everything it was asked', async () => {
  handPlanner('yes, option 2', [said(REQUEST), said('yes, option 2')])
  await continueStage(limitedWork('p')[0], codex)
  expect(vi.mocked(startTerminal).mock.calls[0][4]).toMatchObject({
    kickoff: { kind: 'planRequest' },
    planRequest: `${REQUEST.trim()}\n\nyes, option 2`,
  })
})

test.each([
  ['only its status is known', REQUEST, []],
  ['its latest prompt was typed in its terminal', 'yes, option 2', [said(REQUEST)]],
  [
    'it had answered before Chat’s first prompt',
    'yes, option 2',
    [{ kind: 'reply', sequence: 1, text: 'Which?' }, said('yes, option 2')],
  ],
  [
    'an earlier run may hold its request',
    'go on',
    [said(REQUEST, { generation: 0 }), said('go on')],
  ],
])('a planner is not replaced when %s', async (_, latest, log) => {
  handPlanner(latest, log)
  await expect(continueStage(limitedWork('p')[0], codex)).rejects.toThrow('everything')
  expect(stopAndWait).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test.each([
  ['is done', 9500, 0],
  ['from before its launch is not its own', 8000, 1],
])('a plan saved by the stopped planner %s', async (_, savedMs, starts) => {
  stopped('plan', { goal: 'Add login' }, { componentId: PLAN_SCOPE, terminalId: 'claude' })
  vi.mocked(planRead).mockResolvedValueOnce({ text: '# Plan', savedMs } as never)
  const [work] = limitedWork('p')
  await continueStage(work, codex)
  expect(startTerminal).toHaveBeenCalledTimes(starts)
  expect(stopAndWait).toHaveBeenCalledTimes(starts)
  expect(useLimits.getState().done).toEqual({ [work.key]: true })
})

test('a merge is not continued in a destination Auto runs in', async () => {
  const request = { source: '/p', destination: '/m' }
  stopped('merge', { request })
  vi.mocked(refuseWhileAutoRuns).mockImplementation((_, task) => {
    if (task === 'main-task') throw new Error('Auto is running')
  })
  await expect(continueStage(limitedWork('p')[0], codex)).rejects.toThrow('Auto is running')
  expect(stopAndWait).not.toHaveBeenCalled()
  // Auto may also start while the old agent stops.
  vi.mocked(refuseWhileAutoRuns).mockReset()
  vi.mocked(stopAndWait).mockImplementationOnce(async () => {
    vi.mocked(refuseWhileAutoRuns).mockImplementation((_, task) => {
      if (task === 'main-task') throw new Error('Auto is running')
    })
    return true
  })
  await expect(continueStage(limitedWork('p')[0], codex)).rejects.toThrow('Auto is running')
  expect(startMerge).not.toHaveBeenCalled()
  vi.mocked(refuseWhileAutoRuns).mockReset()
})

test.each([
  ['turned off while signing in', requireDeviceAuth, () => mode('ask'), 0],
  ['turned off while the agent stops', stopAndWait, () => mode('ask'), 1],
  [
    'answered by stopping the agent',
    requireDeviceAuth,
    () =>
      useStore.setState((s) => ({
        sessions: {
          s: {
            ...s.sessions.s,
            running: false,
            status: { ...s.sessions.s.status!, stopped: true },
          },
        },
      })),
    0,
  ],
])('an automatic switch %s starts nothing', async (_, during, change, stops) => {
  mode('auto')
  stopped('implement')
  const [work] = limitedWork('p')
  vi.mocked(during as () => Promise<unknown>).mockImplementationOnce(async () => change())
  await expect(continueStage(work, codex, { automatic: true })).rejects.toThrow()
  expect(stopAndWait).toHaveBeenCalledTimes(stops)
  expect(implementPlannerPlan).not.toHaveBeenCalled()
})

test('a lead’s stage counts its new agent’s turn from before it launched', async () => {
  stopped('implement', { origin: 'lead' })
  vi.mocked(projectTeam).mockReturnValue({
    id: 'team',
    projectId: 'p',
    task: 't',
    requests: [
      {
        id: 'r',
        action: 'startBuild',
        state: 'running',
        settings: {},
        result: JSON.stringify({ sessionId: 's', startedMs: 9000 }),
      },
    ],
  } as never)
  vi.mocked(implementPlannerPlan).mockImplementationOnce(async () => {
    vi.setSystemTime(START + 500)
    return { sessionId: 'next', requestId: 'n' } as never
  })
  await continueStage(limitedWork('p')[0], codex)
  const state = vi
    .mocked(controlTeam)
    .mock.calls.map((call) => call[1])
    .find((c) => c.kind === 'requestState') as { result: string }
  expect(JSON.parse(state.result)).toMatchObject({ sessionId: 'next', startedMs: START })
  vi.mocked(projectTeam).mockReturnValue(undefined)
})

test('a council member keeps its offer while a backup is queued, until the council is cancelled', () => {
  stopped(null, {}, { componentId: '__review__', lane: 'claude' })
  const council = (run: object, member: object = {}) =>
    vi.mocked(projectTeam).mockReturnValue({
      id: 'team',
      projectId: 'p',
      task: 't',
      requests: [
        {
          action: 'startCouncilReview',
          state: 'failed',
          settings: {},
          councilRun: {
            round: 'r1',
            branch: 'feature',
            base: 'main',
            members: [
              { preset: codex, requestId: 'launch', sessionId: 's', state: 'failed', ...member },
              { preset: { ...codex, id: 'antigravity' }, requestId: 'q', state: 'queued' },
            ],
            ...run,
          },
        },
      ],
    } as never)
  council({}, { requestId: 'backup', replacing: 'launch' })
  const [work] = limitedWork('p')
  // The member still waiting for a slot is a reviewer too.
  expect(work.exclude).toEqual(['antigravity'])
  council({}, { requestId: 'backup' })
  expect(limitedWork('p')).toEqual([])
  council({ cancelled: true })
  expect(limitedWork('p')).toEqual([])
  vi.mocked(projectTeam).mockReturnValue(undefined)
})

test('a job stopped with its whole round is handed over when the user retries it', async () => {
  const team = { id: 'team', projectId: 'p' } as ChatTeam
  vi.mocked(projectTeam).mockReturnValue(team)
  stopped(null)
  const job = { id: 'job', sessionId: 's', state: 'failed', terminal: { id: 'claude' } }
  const round = (jobPatch: object, chatTeam?: string) =>
    useChatTeams.setState({
      runs: {
        p: [
          {
            id: 'run',
            kind: 'implementation',
            state: 'stopped',
            chatTeam,
            jobs: [{ ...job, ...jobPatch }],
          },
        ],
      } as never,
    })
  // Core refuses to retry these.
  round({ stopped: true })
  expect(limitedWork('p', { dismissed: true })).toEqual([])
  round({}, 'team')
  expect(limitedWork('p', { dismissed: true })).toEqual([])
  round({ stopped: true, discarded: true }, 'team')
  expect(limitedWork('p')).toEqual([])
  await retryJobOnAgent(team, 'job', codex)
  expect(stopAndWait).toHaveBeenCalledWith('s', expect.any(String))
  expect(vi.mocked(retryOnAgent).mock.calls[0][2].continuation).toMatchObject({ agent: 'claude' })
  vi.mocked(projectTeam).mockReturnValue(undefined)
})

test('a later review supersedes one recorded without a round', () => {
  stopped('review', { base: 'main' }, { componentId: '__review__' })
  expect(limitedWork('p')).toHaveLength(1)
  const { simple } = useStore.getState()
  useStore.getState().patchTask('p', 't', {
    simple: {
      ...simple!,
      log: [
        ...simple!.log,
        { ...simple!.log[0], id: 'later', sessionId: 'other', atMs: 9500 } as never,
      ],
    },
  })
  expect(limitedWork('p')).toEqual([])
})

test('an agent that already exited moves to a backup instead of waiting for its reset', async () => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('implement')
  session((s) => ({ ...s, running: false }))
  await vi.advanceTimersByTimeAsync(15_000)
  expect(implementPlannerPlan).toHaveBeenCalledTimes(1)
  expect(useLimits.getState()).toMatchObject({ waits: {}, failed: {} })
})

test('an agent that exits by itself while it waits moves to a backup', async () => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  expect(Object.values(useLimits.getState().waits)).toHaveLength(1)
  session((s) => ({ ...s, running: false }))
  await vi.advanceTimersByTimeAsync(15_000)
  expect(implementPlannerPlan).toHaveBeenCalledTimes(1)
  expect(useLimits.getState()).toMatchObject({ waits: {}, failed: {} })
})

test('a lead’s reviewer that already exited gets a backup despite a near reset', async () => {
  mode('auto')
  setLimitsFollowed(START)
  nearReset(START + 60_000)
  stopped('review', { base: 'main' }, { componentId: '__review__' })
  session((s) => ({ ...s, running: false }))
  const backup = await reviewerBackup('p', 's')
  if (!backup || backup === 'pending') throw new Error('no backup')
  expect(backup.preset.id).toBe('codex')
  backup.failed('Signed out')
  setLimitsFollowed(undefined)
})

test.each([
  ['a little is waited out again', START + 120_000, 1, 0],
  ['by days moves the work to a backup', START + 3 * 86_400_000, 0, 1],
])('a reset the provider moved by %s', async (_, movedMs, prompts, switches) => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  vi.mocked(refreshUsage).mockImplementationOnce(async () => {
    nearReset(movedMs)
    return null
  })
  await vi.advanceTimersByTimeAsync(60_000)
  expect(terminalPrompt).not.toHaveBeenCalled()
  if (prompts) expect(Object.values(useLimits.getState().waits)).toEqual([movedMs])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(terminalPrompt).toHaveBeenCalledTimes(prompts)
  expect(implementPlannerPlan).toHaveBeenCalledTimes(switches)
})

test('turning automatic mode off while usage is read again prompts nobody', async () => {
  mode('auto')
  stop = followLimits()
  nearReset(START + 60_000)
  stopped('implement')
  await vi.advanceTimersByTimeAsync(15_000)
  const release = holdUsage()
  await vi.advanceTimersByTimeAsync(60_000)
  mode('ask')
  release()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(terminalPrompt).not.toHaveBeenCalled()
  expect(useLimits.getState()).toMatchObject({ busy: {}, waits: {} })
})

test('a hand-started planner’s request is kept for a second backup', async () => {
  handPlanner('yes, option 2', [said(REQUEST), said('yes, option 2')])
  await continueStage(limitedWork('p')[0], codex)
  expect(recordStageLaunch).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'plan', goal: `${REQUEST.trim()}\n\nyes, option 2` }),
  )
})

const PLAN_KICKOFF = 'Plan the request in the Plan request section of your briefing. Write a plan.'
/** `handPlanner`, but started with a recorded goal. */
function goalPlanner(latest: string, log: object[] = []) {
  handPlanner(latest, log)
  const { simple } = useStore.getState()
  const [first, ...rest] = simple!.log
  useStore.getState().patchTask('p', 't', {
    simple: { ...simple!, log: [{ ...first, goal: 'Add login' } as never, ...rest] },
  })
}

test.each([
  ['its own kickoff', PLAN_KICKOFF, [], 'Add login'],
  ['a follow-up from Chat', 'and logout', [said('and logout')], 'Add login\n\nand logout'],
])('a planner last sent %s is replaced with all it was asked', async (_, latest, log, asked) => {
  goalPlanner(latest, log)
  await continueStage(limitedWork('p')[0], codex)
  expect(vi.mocked(startTerminal).mock.calls[0][4]).toMatchObject({ planRequest: asked })
})

test.each([
  ['with nothing asked since is done', PLAN_KICKOFF, true],
  ['but was then prompted in its terminal is left to the user', 'also cover migrations', false],
])('a planner that saved its plan %s', async (_, latest, done) => {
  goalPlanner(latest)
  vi.mocked(planRead).mockResolvedValueOnce({ text: '# Plan', savedMs: 9500 } as never)
  const [work] = limitedWork('p')
  const switching = continueStage(work, codex)
  if (done) await switching
  else await expect(switching).rejects.toThrow('everything')
  expect(useLimits.getState().done).toEqual(done ? { [work.key]: true } : {})
  expect(limitedWork('p')).toHaveLength(done ? 0 : 1)
  expect(startTerminal).not.toHaveBeenCalled()
  vi.mocked(planRead)
    .mockReset()
    .mockResolvedValue({ text: '', savedMs: null } as never)
})

test.each(['lead', 'implement', 'agent', 'task', 'worker'])(
  'offers a reset for %s and respects the saved answer',
  async (kind) => {
    mode('ask')
    if (kind === 'lead') vi.mocked(projectTeam).mockReturnValue(leadTeam())
    if (kind === 'task' || kind === 'worker')
      useChatTeams.setState({
        runs: {
          p: [
            {
              id: 'r',
              kind: 'implementation',
              chatTeam: 'team',
              state: 'paused',
              jobs: [
                {
                  id: 'j',
                  state: 'failed',
                  sessionId: 's',
                  resultKind: kind === 'task' ? 'task' : 'report',
                },
              ],
            } as never,
          ],
        },
      })
    stopped(kind === 'implement' ? kind : null)
    nearReset(START + 60000)
    stop = followLimits()
    const [offer] = useStore.getState().usageOffers
    expect(offer.sid).toBe('s')
    chooseLimitResume(offer, 'stay')
    expect(useStore.getState().usageOffers).toEqual([])
    useStore.setState((s) => ({
      workspaceSettings: { ...s.workspaceSettings, agentBackups: { mode: 'auto' } },
    }))
    await vi.advanceTimersByTimeAsync(90000)
    expect(terminalPrompt).not.toHaveBeenCalled()
    expect(implementPlannerPlan).not.toHaveBeenCalled()
    expect(retryOnAgent).not.toHaveBeenCalled()
  },
)
test('an old stop or a user-closed agent has no offer', () => {
  stopped(null)
  nearReset(START + 6 * 3600000)
  stop = followLimits()
  expect(useStore.getState().usageOffers).toEqual([])
  nearReset(START + 60000)
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  userStops()
  expect(usageResumeOf(offer.key)).toBeUndefined()
  expect(useStore.getState().usageOffers).toEqual([])
})
test.each(['lead', 'job'])(
  'a due %s resumes once after a restart and a paused team waits',
  async (kind) => {
    const team = {
      ...(leadTeam(kind === 'lead' ? 's' : 'lead') as ChatTeam),
      state: 'paused' as ChatTeam['state'],
    }
    vi.mocked(projectTeam).mockReturnValue(team)
    if (kind === 'job')
      useChatTeams.setState({
        runs: {
          p: [
            {
              id: 'r',
              kind: 'implementation',
              chatTeam: 'team',
              state: 'paused',
              jobs: [
                {
                  id: 'j',
                  state: 'failed',
                  sessionId: 's',
                  terminal: { id: 'claude' },
                  resultKind: 'task',
                },
              ],
            } as never,
          ],
        },
      })
    stopped(null)
    nearReset(START + 60000)
    stop = followLimits()
    const [offer] = useStore.getState().usageOffers
    chooseLimitResume(offer, 'resume')
    stop()
    if (kind === 'lead') userStops()
    vi.setSystemTime(START + 70000)
    stop = followLimits()
    await flush()
    expect(terminalPrompt).not.toHaveBeenCalled()
    expect(retryOnAgent).not.toHaveBeenCalled()
    const reopened = (state: 'idle' | 'working' = 'idle', sinceMs = START + 70000) =>
      session((s) => ({
        ...s,
        running: true,
        generation: 2,
        status: { agent: { state, authoritative: true, sinceMs } } as SessionState['status'],
      }))
    if (kind === 'lead')
      vi.mocked(continueChat).mockImplementationOnce(async () => {
        reopened()
        return { session: { id: 's' }, generation: 2 } as never
      })
    if (kind === 'lead')
      vi.mocked(terminalPrompt).mockImplementationOnce(async () => {
        reopened('working', START + 70001)
      })
    team.state = 'running'
    await vi.advanceTimersByTimeAsync(45000)
    expect(continueChat).toHaveBeenCalledTimes(kind === 'lead' ? 1 : 0)
    if (kind === 'lead') expect(continueChat).toHaveBeenCalledWith(team, { interactive: false })
    expect(retryOnAgent).toHaveBeenCalledTimes(kind === 'job' ? 1 : 0)
    expect(terminalPrompt).toHaveBeenCalledTimes(kind === 'lead' ? 1 : 0)
    expect(usageResumeOf(offer.key)).toBeUndefined()
    expect(useLimits.getState().failed[offer.key]).toBeUndefined()
  },
)

test.each(['stage', 'agent'])('a due %s resumes once after a restart', async (kind) => {
  stopped(kind === 'stage' ? 'implement' : null)
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  stop()
  if (kind === 'agent') userStops()
  vi.setSystemTime(START + 70000)
  const reopened = (state: 'idle' | 'working' = 'idle', sinceMs = START + 70000) =>
    session((s) => ({
      ...s,
      running: true,
      generation: 2,
      status: { agent: { state, authoritative: true, sinceMs } } as SessionState['status'],
    }))
  if (kind === 'agent')
    vi.mocked(sessionResume).mockImplementationOnce(async () => {
      reopened()
      return 's'
    })
  vi.mocked(terminalPrompt).mockImplementationOnce(async () => {
    reopened('working', START + 70001)
  })
  stop = followLimits()
  await vi.advanceTimersByTimeAsync(45000)
  expect(sessionResume).toHaveBeenCalledTimes(kind === 'agent' ? 1 : 0)
  if (kind === 'agent')
    expect(sessionResume).toHaveBeenCalledWith('s', expect.any(String), false, false)
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  expect(usageResumeOf(offer.key)).toBeUndefined()
  expect(useLimits.getState().failed[offer.key]).toBeUndefined()
})

test('a reconstructed lead polls the replacement session and does not fail on the old stopped id', async () => {
  const team = { ...(leadTeam('s') as ChatTeam), state: 'running' as ChatTeam['state'] }
  vi.mocked(projectTeam).mockReturnValue(team)
  stopped(null)
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  stop()
  userStops()
  vi.setSystemTime(START + 70000)
  stop = followLimits()
  vi.mocked(continueChat).mockImplementationOnce(async () => {
    useStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        'lead-new': {
          running: true,
          generation: 1,
          status: { agent: { state: 'idle', authoritative: true, sinceMs: START + 70000 } },
        } as SessionState,
      },
    }))
    return { session: { id: 'lead-new' }, generation: 1 } as never
  })
  vi.mocked(terminalPrompt).mockImplementationOnce(async () => {
    // Prompt resolves before the agent starts its turn; old session `s` stays stopped.
  })
  await vi.advanceTimersByTimeAsync(16000)
  expect(continueChat).toHaveBeenCalledWith(team, { interactive: false })
  expect(terminalPrompt).toHaveBeenCalledWith('lead-new', 1, expect.any(String))
  expect(useLimits.getState().failed[offer.key]).toBeUndefined()
  expect(usageResumeOf(offer.key)?.choice).toBe('resume')
  useStore.setState((s) => ({
    sessions: {
      ...s.sessions,
      'lead-new': {
        ...s.sessions['lead-new'],
        status: {
          agent: { state: 'working', authoritative: true, sinceMs: START + 71000 },
        } as SessionState['status'],
      },
    },
  }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(useLimits.getState().failed[offer.key]).toBeUndefined()
  expect(usageResumeOf(offer.key)).toBeUndefined()
})

test('a restarted agent waits for a turn to start instead of clearing on the generation bump', async () => {
  stopped(null)
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  stop()
  userStops()
  vi.setSystemTime(START + 70000)
  stop = followLimits()
  vi.mocked(sessionResume).mockImplementationOnce(async () => {
    session((s) => ({
      ...s,
      running: true,
      generation: 2,
      status: {
        agent: { state: 'idle', authoritative: true, sinceMs: START + 70000 },
      } as SessionState['status'],
    }))
    return 's'
  })
  await vi.advanceTimersByTimeAsync(16000)
  expect(sessionResume).toHaveBeenCalledWith('s', expect.any(String), false, false)
  expect(terminalPrompt).toHaveBeenCalledWith('s', 2, expect.any(String))
  expect(usageResumeOf(offer.key)?.choice).toBe('resume')
  expect(useLimits.getState().failed[offer.key]).toBeUndefined()
  await vi.advanceTimersByTimeAsync(31000)
  expect(usageResumeOf(offer.key)).toBeUndefined()
  expect(useLimits.getState().failed[offer.key]).toContain('did not start again')
})

test('after restart with RESTART_NOTICE, a scheduled job resume retries, unblocks the team, and lets the lead resume', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    lead: { sessionId: 'lead', generation: 1 },
    state: 'paused' as ChatTeam['state'],
    error: 'Paused after restart',
    messages: [],
    requests: [],
  } as unknown as ChatTeam
  vi.mocked(projectTeam).mockImplementation(() => team)
  useChatTeams.setState({
    teams: { p: [team] },
    runs: {
      p: [
        {
          id: 'r',
          kind: 'implementation',
          chatTeam: 'team',
          state: 'paused',
          jobs: [
            {
              id: 'j',
              state: 'failed',
              sessionId: 'worker',
              terminal: { id: 'claude' },
              resultKind: 'report',
            },
          ],
        } as never,
      ],
    },
  })
  useStore.setState({
    sessionRecords: [
      {
        id: 'lead',
        requestIds: ['lead-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__root__',
          terminalId: 'r',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'worker',
        requestIds: ['worker-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__worker__',
          terminalId: 'w',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      lead: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      worker: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
    },
  })
  nearReset(START + 60000)
  stop = followLimits()
  const offers = useStore.getState().usageOffers
  expect(offers).toHaveLength(2)
  const leadOffer = offers.find((o) => o.sid === 'lead')!
  const workerOffer = offers.find((o) => o.sid === 'worker')!
  chooseLimitResume(leadOffer, 'resume')
  chooseLimitResume(workerOffer, 'resume')
  vi.mocked(controlTeam).mockImplementationOnce(async (_team, control) => {
    if (control.kind === 'resume') {
      expect(useLimits.getState().busy[workerOffer.key]).toBe(true)
      team.state = 'running'
      team.error = null
      useChatTeams.setState({ teams: { p: [{ ...team }] } })
    }
    return team
  })
  vi.mocked(terminalPrompt).mockImplementationOnce(async () => {
    useStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        lead: {
          ...s.sessions.lead,
          status: {
            agent: { state: 'working', authoritative: true, sinceMs: START + 70001 },
          } as SessionState['status'],
        },
      },
    }))
  })
  vi.setSystemTime(START + 70000)
  await vi.advanceTimersByTimeAsync(20000)
  expect(retryOnAgent).toHaveBeenCalledWith(team, 'j', expect.anything(), false)
  expect(controlTeam).toHaveBeenCalledWith(team, { kind: 'resume' })
  expect(terminalPrompt).toHaveBeenCalledWith('lead', 1, expect.any(String))
  expect(usageResumeOf(workerOffer.key)).toBeUndefined()
  expect(usageResumeOf(leadOffer.key)).toBeUndefined()
})

test('after restart with RESTART_NOTICE and an uncertain message, a scheduled job resume stays paused', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    lead: { sessionId: 'lead', generation: 1 },
    state: 'paused' as ChatTeam['state'],
    error: 'Paused after restart',
    messages: [{ id: 'm1', state: 'uncertain' }],
    requests: [],
  } as unknown as ChatTeam
  vi.mocked(projectTeam).mockReturnValue(team)
  useChatTeams.setState({
    teams: { p: [team] },
    runs: {
      p: [
        {
          id: 'r',
          kind: 'implementation',
          chatTeam: 'team',
          state: 'paused',
          jobs: [
            {
              id: 'j',
              state: 'failed',
              sessionId: 's',
              terminal: { id: 'claude' },
              resultKind: 'report',
            },
          ],
        } as never,
      ],
    },
  })
  stopped(null)
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  vi.setSystemTime(START + 70000)
  await vi.advanceTimersByTimeAsync(30000)
  expect(retryOnAgent).not.toHaveBeenCalled()
  expect(controlTeam).not.toHaveBeenCalled()
  expect(usageResumeOf(offer.key)?.choice).toBe('resume')
})
test('a later reset keeps the saved wake id', async () => {
  stopped(null)
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  const choice = { wakeId: 'a'.repeat(32) }
  chooseLimitResume(offer, choice)
  nearReset(START + 120000)
  await vi.advanceTimersByTimeAsync(75000)
  expect(usageResumeOf(offer.key)).toMatchObject({ choice, atMs: START + 120000 })
  expect(terminalPrompt).not.toHaveBeenCalled()
})

test('Auto ownership suppresses a wake offer', () => {
  stopped('implement')
  useStore.setState({ auto: { sessionId: 's', status: 'running' } as never })
  nearReset(START + 60000)
  stop = followLimits()
  expect(useStore.getState().usageOffers).toEqual([])
})
test('Always schedules fresh stops and changing to Never keeps just the resume', () => {
  useStore.setState({ workspaceSettings: { autoWake: 'always' } })
  stopped(null, {}, {}, START - 1)
  nearReset(START + 60000)
  stop = followLimits()
  expect(usageResumes()).toEqual({})
  stopped(null)
  const [schedule] = Object.values(usageResumes())
  expect(schedule.choice).toMatchObject({ wakeId: expect.any(String) })
  useStore.setState((s) => ({ workspaceSettings: { ...s.workspaceSettings, autoWake: 'never' } }))
  expect(Object.values(usageResumes())[0].choice).toBe('resume')
  expect(useStore.getState().usageOffers).toEqual([])
})
test('fresh clearance resumes early and an uncertain prompt is never retried', async () => {
  stopped('implement')
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  vi.mocked(terminalPrompt).mockRejectedValueOnce(new Error('uncertain'))
  useUsage.setState({
    usage: {
      claude: { fiveHour: { usedPercent: 0, resetsAtMs: offer.atMs }, observedMs: START + 10 },
    } as never,
  })
  await flush()
  expect(terminalPrompt).toHaveBeenCalledOnce()
  expect(usageResumeOf(offer.key)).toBeUndefined()
  expect(useLimits.getState().failed[offer.key]).toContain('uncertain')
  await vi.advanceTimersByTimeAsync(90000)
  expect(terminalPrompt).toHaveBeenCalledOnce()
})
test('a paused or stopped Chat team does not block unrelated scheduled resumes', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    lead: { sessionId: 'lead', generation: 1 },
    state: 'paused' as ChatTeam['state'],
    error: 'Paused by user',
    messages: [],
    requests: [],
  } as unknown as ChatTeam
  vi.mocked(projectTeam).mockImplementation(() => team)
  useChatTeams.setState({
    teams: { p: [team] },
    runs: {
      p: [
        {
          id: 'non-team-run',
          kind: 'scan',
          state: 'paused',
          jobs: [
            {
              id: 'scan-job',
              state: 'failed',
              sessionId: 'scanner',
              terminal: { id: 'claude' },
              resultKind: 'report',
            },
          ],
        } as never,
      ],
    },
  })
  useStore.setState({
    sessionRecords: [
      {
        id: 'lead',
        requestIds: ['lead-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__root__',
          terminalId: 'r',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'standalone',
        requestIds: ['a-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__root__',
          terminalId: 'a',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'stage',
        requestIds: ['st-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__root__',
          terminalId: 'st',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'scanner',
        requestIds: ['sc-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__scan__',
          terminalId: 'sc',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      lead: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      standalone: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      stage: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      scanner: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
    },
  })
  useStore.getState().patchTask('p', 't', {
    simple: {
      startedMs: 1,
      log: [
        {
          id: 'e-stage',
          kind: 'action',
          action: 'implement',
          stage: 'build',
          sessionId: 'stage',
          generation: 1,
          atMs: 9000,
          origin: 'manual',
        } as never,
      ],
    },
  })
  nearReset(START + 60000)
  stop = followLimits()
  const offers = useStore.getState().usageOffers
  expect(offers).toHaveLength(4)
  for (const offer of offers) chooseLimitResume(offer, 'resume')
  vi.mocked(controlProviderRun).mockResolvedValue(undefined as never)
  vi.mocked(terminalPrompt).mockImplementation(async (sid) => {
    useStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        [sid]: {
          ...s.sessions[sid],
          status: {
            agent: { state: 'working', authoritative: true, sinceMs: START + 70001 },
          } as SessionState['status'],
        },
      },
    }))
  })
  try {
    vi.setSystemTime(START + 70000)
    await vi.advanceTimersByTimeAsync(20000)
    // Standalone agent and manual stage prompt; non-team provider job retries; lead stays paused.
    expect(terminalPrompt).toHaveBeenCalledWith('standalone', 1, expect.any(String))
    expect(terminalPrompt).toHaveBeenCalledWith('stage', 1, expect.any(String))
    expect(controlProviderRun).toHaveBeenCalledWith('p', 'non-team-run', {
      kind: 'retry',
      job: 'scan-job',
      terminal: expect.objectContaining({ id: 'claude' }),
    })
    expect(terminalPrompt).not.toHaveBeenCalledWith('lead', 1, expect.any(String))
    expect(controlTeam).not.toHaveBeenCalledWith(team, { kind: 'resume' })
  } finally {
    vi.mocked(controlProviderRun)
      .mockReset()
      .mockResolvedValue(undefined as never)
    vi.mocked(terminalPrompt)
      .mockReset()
      .mockResolvedValue(undefined as never)
  }
})

test('after restart with RESTART_NOTICE, two scheduled jobs on the same team both retry and unblock the team', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    lead: { sessionId: 'lead', generation: 1 },
    state: 'paused' as ChatTeam['state'],
    error: 'Paused after restart',
    messages: [],
    requests: [],
  } as unknown as ChatTeam
  const jobs = [
    {
      id: 'j1',
      state: 'failed',
      sessionId: 'w1',
      terminal: { id: 'claude', name: 'claude' },
      resultKind: 'report',
    },
    {
      id: 'j2',
      state: 'failed',
      sessionId: 'w2',
      terminal: { id: 'claude', name: 'claude' },
      resultKind: 'report',
    },
  ]
  const coreJobs = jobs.map((j) => ({ ...j }))
  vi.mocked(projectTeam).mockImplementation(() => team)
  useChatTeams.setState({
    teams: { p: [team] },
    runs: {
      p: [
        {
          id: 'r',
          kind: 'implementation',
          chatTeam: 'team',
          state: 'paused',
          jobs,
        } as never,
      ],
    },
  })
  useStore.setState({
    sessionRecords: [
      {
        id: 'lead',
        requestIds: ['lead-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__root__',
          terminalId: 'r',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'w1',
        requestIds: ['w1-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__worker__',
          terminalId: 'w1',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'w2',
        requestIds: ['w2-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__worker__',
          terminalId: 'w2',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      lead: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      w1: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      w2: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
    },
  })
  nearReset(START + 60000)
  stop = followLimits()
  const offers = useStore.getState().usageOffers
  expect(offers).toHaveLength(3)
  for (const offer of offers) chooseLimitResume(offer, 'resume')
  vi.mocked(retryOnAgent).mockImplementation(async (_team, assignment) => {
    const job = coreJobs.find((j) => j.id === assignment)
    if (job) job.state = 'running'
    if (team.state !== 'paused' || team.error !== 'Paused after restart') team.error = null
    useChatTeams.setState({ teams: { p: [{ ...team }] } })
    return team
  })
  vi.mocked(readChatTeams).mockImplementation(async () => {
    useChatTeams.setState({
      teams: { p: [{ ...team }] },
      runs: {
        p: [
          {
            id: 'r',
            kind: 'implementation',
            chatTeam: 'team',
            state: 'paused',
            jobs: coreJobs.map((j) => ({ ...j })),
          } as never,
        ],
      },
    })
    return [team]
  })
  vi.mocked(controlTeam).mockImplementation(async (_team, control) => {
    if (control.kind === 'resume') {
      team.state = 'running'
      team.error = null
      useChatTeams.setState({ teams: { p: [{ ...team }] } })
    }
    return team
  })
  vi.mocked(terminalPrompt).mockImplementationOnce(async () => {
    useStore.setState((s) => ({
      sessions: {
        ...s.sessions,
        lead: {
          ...s.sessions.lead,
          status: {
            agent: { state: 'working', authoritative: true, sinceMs: START + 70001 },
          } as SessionState['status'],
        },
      },
    }))
  })
  try {
    vi.setSystemTime(START + 70000)
    await vi.advanceTimersByTimeAsync(20000)
    expect(retryOnAgent).toHaveBeenCalledWith(team, 'j1', expect.anything(), false)
    expect(retryOnAgent).toHaveBeenCalledWith(team, 'j2', expect.anything(), false)
    expect(controlTeam).toHaveBeenCalledWith(expect.objectContaining({ id: 'team' }), {
      kind: 'resume',
    })
    expect(terminalPrompt).toHaveBeenCalledWith('lead', 1, expect.any(String))
    for (const offer of offers) expect(usageResumeOf(offer.key)).toBeUndefined()
  } finally {
    vi.mocked(retryOnAgent)
      .mockReset()
      .mockResolvedValue(undefined as never)
    vi.mocked(readChatTeams).mockReset().mockResolvedValue([])
    vi.mocked(controlTeam)
      .mockReset()
      .mockResolvedValue(undefined as never)
    vi.mocked(terminalPrompt)
      .mockReset()
      .mockResolvedValue(undefined as never)
  }
})

test('after restart with RESTART_NOTICE, an unscheduled failed job still blocks a scheduled sibling job', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    lead: { sessionId: 'lead', generation: 1 },
    state: 'paused' as ChatTeam['state'],
    error: 'Paused after restart',
    messages: [],
    requests: [],
  } as unknown as ChatTeam
  vi.mocked(projectTeam).mockReturnValue(team)
  useChatTeams.setState({
    teams: { p: [team] },
    runs: {
      p: [
        {
          id: 'r',
          kind: 'implementation',
          chatTeam: 'team',
          state: 'paused',
          jobs: [
            {
              id: 'j1',
              state: 'failed',
              sessionId: 'w1',
              terminal: { id: 'claude', name: 'claude' },
              resultKind: 'report',
            },
            {
              id: 'j2',
              state: 'failed',
              sessionId: 'w2',
              terminal: { id: 'claude', name: 'claude' },
              resultKind: 'report',
            },
          ],
        } as never,
      ],
    },
  })
  useStore.setState({
    sessionRecords: [
      {
        id: 'w1',
        requestIds: ['w1-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__worker__',
          terminalId: 'w1',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
      {
        id: 'w2',
        requestIds: ['w2-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__worker__',
          terminalId: 'w2',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      w1: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
      w2: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
    },
  })
  nearReset(START + 60000)
  stop = followLimits()
  const offers = useStore.getState().usageOffers
  const w1Offer = offers.find((o) => o.sid === 'w1')!
  const w2Offer = offers.find((o) => o.sid === 'w2')!
  chooseLimitResume(w1Offer, 'resume')
  chooseLimitResume(w2Offer, 'stay')
  vi.setSystemTime(START + 70000)
  await vi.advanceTimersByTimeAsync(20000)
  expect(retryOnAgent).not.toHaveBeenCalled()
  expect(controlTeam).not.toHaveBeenCalled()
  expect(usageResumeOf(w1Offer.key)?.choice).toBe('resume')
})

test('stopping the service on quit preserves the saved choice', () => {
  stopped(null)
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  markQuitting()
  userStops()
  expect(usageResumeOf(offer.key)?.choice).toBe('resume')
})

test('cancelling a scheduled job resume while its session stops does not retry the job', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    state: 'running' as ChatTeam['state'],
    error: null,
    lead: { sessionId: 'lead', generation: 1 },
    messages: [],
    requests: [],
  } as unknown as ChatTeam
  vi.mocked(projectTeam).mockImplementation(() => team)
  useChatTeams.setState({
    teams: { p: [team] },
    runs: {
      p: [
        {
          id: 'r',
          kind: 'implementation',
          chatTeam: 'team',
          state: 'paused',
          jobs: [
            {
              id: 'j',
              state: 'failed',
              sessionId: 'worker',
              terminal: { id: 'claude' },
              resultKind: 'report',
            },
          ],
        } as never,
      ],
    },
  })
  useStore.setState({
    sessionRecords: [
      {
        id: 'worker',
        requestIds: ['worker-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__worker__',
          terminalId: 'w',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      worker: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
    },
  })
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  let releaseStop!: () => void
  vi.mocked(stopAndWait).mockImplementationOnce(
    () => new Promise<boolean>((resolve) => (releaseStop = () => resolve(true))),
  )
  vi.setSystemTime(START + 70000)
  await vi.advanceTimersByTimeAsync(16000)
  expect(stopAndWait).toHaveBeenCalledWith('worker', expect.any(String))
  // User cancels while stopAndWait is pending.
  chooseLimitResume(offer, 'stay')
  releaseStop()
  await vi.advanceTimersByTimeAsync(5000)
  expect(retryOnAgent).not.toHaveBeenCalled()
  expect(controlTeam).not.toHaveBeenCalled()
  expect(usageResumeOf(offer.key)?.choice).toBe('stay')
})

test('cancelling after a non-team retry still resumes the paused run and finishes bookkeeping', async () => {
  const run = {
    id: 'non-team-run',
    kind: 'scan',
    state: 'paused',
    jobs: [
      {
        id: 'scan-job',
        state: 'failed',
        sessionId: 'scanner',
        terminal: { id: 'claude', name: 'claude' },
        resultKind: 'report',
      },
    ],
  } as never
  useChatTeams.setState({ teams: { p: [] }, runs: { p: [run] } })
  useStore.setState({
    sessionRecords: [
      {
        id: 'scanner',
        requestIds: ['scan-req'],
        snapshot: { startedMs: 9000 },
        spec: { cwd: '/p', command: 'claude' },
        metadata: {
          projectId: 'p',
          task: 't',
          componentId: '__scanner__',
          terminalId: 'sc',
          name: 'claude',
          kind: 'agent',
          command: 'claude',
          adapter: 'claude',
          device: 'claude',
          branch: 'feature',
        },
      } as unknown as SessionRecord,
    ],
    sessions: {
      scanner: {
        running: true,
        generation: 1,
        status: {
          agent: {
            state: 'idle',
            authoritative: true,
            sinceMs: START + 5,
            limitStoppedMs: START + 5,
          },
        },
      } as SessionState,
    },
  })
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  let releaseRuns!: () => void
  vi.mocked(providerRuns).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseRuns = () =>
          resolve([
            {
              id: 'non-team-run',
              kind: 'scan',
              state: 'paused',
              jobs: [
                {
                  id: 'scan-job',
                  state: 'pending',
                  sessionId: 'scanner',
                  terminal: { id: 'claude', name: 'claude' },
                  resultKind: 'report',
                },
              ],
            } as never,
          ])
      }),
  )
  vi.setSystemTime(START + 70000)
  await vi.advanceTimersByTimeAsync(16000)
  expect(controlProviderRun).toHaveBeenCalledWith('p', 'non-team-run', {
    kind: 'retry',
    job: 'scan-job',
    terminal: expect.objectContaining({ id: 'claude' }),
  })
  // User cancels while findProviderRun is in flight after retry already committed.
  chooseLimitResume(offer, 'stay')
  releaseRuns()
  await vi.advanceTimersByTimeAsync(100)
  expect(controlProviderRun).toHaveBeenCalledWith('p', 'non-team-run', { kind: 'resume' })
  expect(useLimits.getState().done[offer.key]).toBe(true)
  expect(usageResumeOf(offer.key)).toBeUndefined()
})

test('a failed team note after prompting does not report a resumed stage as failed', async () => {
  const team = {
    id: 'team',
    projectId: 'p',
    task: 't',
    state: 'running' as ChatTeam['state'],
    error: null,
    lead: { sessionId: 'lead', generation: 1 },
    messages: [],
    requests: [],
  } as unknown as ChatTeam
  vi.mocked(projectTeam).mockImplementation(() => team)
  stopped('implement')
  nearReset(START + 60000)
  stop = followLimits()
  const [offer] = useStore.getState().usageOffers
  chooseLimitResume(offer, 'resume')
  vi.mocked(controlTeam).mockRejectedValueOnce(new Error('note write failed'))
  vi.mocked(terminalPrompt).mockImplementationOnce(async () => {
    session((s) => ({
      ...s,
      status: {
        agent: { state: 'working', authoritative: true, sinceMs: START + 70001 },
      } as SessionState['status'],
    }))
  })
  vi.setSystemTime(START + 70000)
  await vi.advanceTimersByTimeAsync(16000)
  expect(terminalPrompt).toHaveBeenCalledWith('s', 1, expect.any(String))
  expect(controlTeam).toHaveBeenCalledWith(
    team,
    expect.objectContaining({ kind: 'note', sessions: ['s'] }),
  )
  expect(useLimits.getState().failed[offer.key]).toBeUndefined()
  expect(usageResumeOf(offer.key)).toBeUndefined()
})
