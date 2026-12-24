import { afterEach, beforeEach, expect, test, vi } from 'vitest'
vi.mock('./providerAuth', () => ({
  requireDeviceAuth: vi.fn(async () => {}),
  checkProviderAuth: vi.fn(),
}))
vi.mock('./agentHooks', () => ({
  checkHooks: vi.fn(async () => ({})),
  hooksUsable: vi.fn(() => true),
}))
vi.mock('./ipc', () => ({
  agentProvider: vi.fn(async () => 'codex'),
  agentModels: vi.fn(async () => []),
  gitWorktrees: vi.fn(async () => [{ path: '/p', branch: 'feature' }]),
  mergeOutcome: vi.fn(async () => 'notMerged'),
  reviewRead: vi.fn(async () => null),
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
    controlTeam: vi.fn(async () => {}),
    projectTeam: vi.fn(() => undefined),
    retryOnAgent: vi.fn(async () => {}),
    useChatTeams: create(() => ({ teams: {}, runs: {} })),
  }
})
vi.mock('./launchStage', () => ({ planningAgent: vi.fn(() => 'planner') }))
vi.mock('./orchestration', () => ({
  controlProviderRun: vi.fn(async () => {}),
  providerRuns: vi.fn(async () => []),
}))
vi.mock('./planHandoff', () => ({
  implementPlannerPlan: vi.fn(async () => ({ sessionId: 'next', requestId: 'next-launch' })),
}))
vi.mock('./reviewAgents', () => ({
  startMerge: vi.fn(async () => ({ kind: 'started', sessionId: 'next', requestId: 'n' })),
  startReviewAgents: vi.fn(async () => ({ started: [{ sessionId: 'next', requestId: 'n' }] })),
}))
vi.mock('./reviewGate', () => ({ reviewRecordForFix: vi.fn(() => ({ id: 'reviewer' })) }))
vi.mock('./reviewHandoff', () => ({
  fixReviewFindings: vi.fn(async () => ({ sessionId: 'next', requestId: 'n' })),
}))
vi.mock('./sessions', () => ({ startTerminal: vi.fn(async () => 'n') }))
vi.mock('./simpleComposer', () => ({
  withTerminalAuthority: vi.fn(async (_: string, act: () => unknown) => act()),
}))
vi.mock('./stageRecord', () => ({
  recordStageLaunch: vi.fn(async () => {}),
  refuseWhileAutoRuns: vi.fn(),
}))
vi.mock('./stopAndWait', () => ({ stopAndWait: vi.fn(async () => true) }))
import { useStore } from '../store'
import { PLAN_SCOPE, type DeviceManifest, type SessionRecord, type SessionState } from '../types'
import { controlTeam, projectTeam, retryOnAgent, useChatTeams, type ChatTeam } from './chatTeams'
import { mergeOutcome, reviewRead, terminalPrompt } from './ipc'
import { limitPending, setLimitsFollowed, useLimits } from './limitState'
import {
  continueStage,
  followLimits,
  limitedWork,
  retryJobOnAgent,
  reviewerBackup,
} from './limitSwitch'
import { changeChatAgent } from './chatAgent'
import { requireDeviceAuth } from './providerAuth'
import { implementPlannerPlan } from './planHandoff'
import { startMerge, startReviewAgents } from './reviewAgents'
import { fixReviewFindings } from './reviewHandoff'
import { startTerminal } from './sessions'
import { recordStageLaunch } from './stageRecord'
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
  vi.stubGlobal('document', { hasFocus: () => true })
  useStore.setState(useStore.getInitialState())
  useLimits.setState({ busy: {}, waits: {}, failed: {}, done: {} })
  useUsage.setState({ usage: null, error: null })
  useChatTeams.setState({ teams: {}, runs: {} })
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
  expect(await first).toMatchObject({ preset: { id: 'codex' } })
  const again = holdUsage()
  const second = reviewerBackup('p', 's')
  mode('ask')
  again()
  expect(await second).toBe('pending')
  expect(await reviewerBackup('p', 's')).toBeUndefined()
  setLimitsFollowed(undefined)
})
