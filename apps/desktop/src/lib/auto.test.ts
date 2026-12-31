vi.mock('./workspace', () => ({ flushWorkspace: vi.fn(async () => {}) }))
vi.mock('./chatTeams', () => ({
  projectTeam: vi.fn(),
  autoOwnership: vi.fn(async () => {}),
  completeAutoTask: vi.fn(async () => {}),
  readChatTeams: vi.fn(async () => []),
}))
vi.mock('./providerAuth', () => ({
  authenticateInvocation: vi.fn(async () => {}),
  requireProviderAuth: vi.fn(async () => {}),
  requireDeviceAuth: vi.fn(async () => {}),
  ProviderSetupRequired: class extends Error {},
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  invoke: vi.fn(),
}))
import { beforeEach, afterEach, expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { useStore } from '../store'
import { autoBlocker } from './workBlocker'
import { notRun, onAutoChange, setCheckRunner, type CheckRequest } from '../extensions/autoEvents'
import { useUsage } from './usage'
import {
  TASK_ROOT_SCOPE,
  TERMINAL_RUNNING,
  ACTION_BUSY,
  WORKTREE_BUSY,
  type AutoRun,
  type Extension,
  type SessionRecord,
  type ReviewFindings,
  type SessionState,
  type Worktree,
} from '../types'
vi.mock('./orchestration', async (original) => ({
  hasFailedJob: (await original<typeof import('./orchestration')>()).hasFailedJob,
  createProviderRun: vi.fn(),
  controlProviderRun: vi.fn(),
  driveProviderRuns: vi.fn(),
  findProviderRun: vi.fn(
    async (project: string, id: string, live?: import('./orchestration').ProviderRun[]) =>
      (live ?? (await (await import('./orchestration')).providerRuns(project)))?.find(
        (r) => r.id === id,
      ),
  ),
  providerRuns: vi.fn(),
}))
vi.mock('./ipc', () => ({
  buildControl: vi.fn().mockResolvedValue(null),
  usageRead: vi.fn().mockResolvedValue(null),
  agentHooksCheck: vi.fn(),
  agentProvider: vi.fn(),
  gitBranches: vi.fn(),
  gitReview: vi.fn(),
  gitWorktrees: vi.fn(),
  graphActionRun: vi.fn(),
  mergeBranchOutcome: vi.fn(),
  mergeDestinationResolve: vi.fn(),
  mergeOutcome: vi.fn(),
  planRead: vi.fn(),
  proposalRead: vi.fn(),
  reviewRead: vi.fn(),
  taskList: vi.fn(),
  terminalStop: vi.fn(),
  terminalSnapshot: vi.fn(),
  storyList: vi.fn(async () => useStore.getState().stories),
  storyAutoLinks: vi.fn(
    async (_p: string, items: import('../types').Story[], change: { runId: string }) =>
      items.map((item) => ({ ...item, autoRunId: change.runId })),
  ),
  storyCompleteAuto: vi.fn(async () => []),
  terminalPrompt: vi.fn(),
  terminalAttach: vi.fn(),
  terminalDetach: vi.fn(),
  graphValidationCancel: vi.fn(),
}))
vi.mock('./sessions', () => ({
  startTerminal: vi.fn(),
  reconcileFreshSessions: vi.fn(),
  listenForTerminals: vi.fn(),
  refreshSession: vi.fn(),
}))
// Recovery prompts hand terminal authority back unless a terminal here shows the session.
vi.mock('./terminals', () => ({ hasVisibleTerminal: () => false }))
vi.mock('./planHandoff', () => ({ implementPlannerPlan: vi.fn() }))
vi.mock('./reviewHandoff', () => ({ fixReviewFindings: vi.fn() }))
vi.mock('./stageRecord', () => ({
  recordStageLaunch: vi.fn(async () => {}),
  refuseWhileAutoRuns: vi.fn(),
}))
vi.mock('./reviewAgents', async () => {
  const actual = await vi.importActual<typeof import('./reviewAgents')>('./reviewAgents')
  const startReviewAgent = vi.fn()
  return {
    ...actual,
    startReviewAgent,
    startMerge: vi.fn(),
    // Through the mocked single launch, as the real one does, with a lane per reviewer of a round.
    startReviewAgents: vi.fn(
      async (...[project, request, devices, auto]: Parameters<typeof actual.startReviewAgents>) => {
        const sessions: string[] = []
        for (const device of devices)
          sessions.push(
            await startReviewAgent(
              project,
              devices.length > 1 ? { ...request, lane: device.id, round: 'round' } : request,
              device,
              'request',
              auto,
            ),
          )
        await (await import('./sessions')).reconcileFreshSessions()
        return {
          started: sessions.map((sessionId, i) => ({
            sessionId,
            requestId: `request-${sessionId}`,
            lane: devices.length > 1 ? devices[i].id : null,
          })),
          round: 'round',
          errors: [],
        }
      },
    ),
  }
})
const {
  inferStage,
  redirectAuto,
  nextStep,
  reviewDecision,
  mergeableHead,
  blockingCount,
  validationFailures,
  autoSnapshot,
  stopAuto,
  startAuto,
  followAuto,
  pauseAuto,
  PAUSED_BY_LEAD,
  resumeAuto,
  resumeAutoWithAgent,
  stoppedPreset,
  mergeNow,
  skipStage,
  autoRun,
  chooseUsageResume,
  cancelUsageWake,
  agentFor,
  runAgents,
  scheduleAutoResume,
  cancelAutoResume,
  setAutoUsageResume,
} = await import('./auto')
const ipc = await import('./ipc')
const jobs = await import('./reviewAgents')
const awaitSessions = await import('./sessions')
const { recordStageLaunch, refuseWhileAutoRuns } = await import('./stageRecord')
const started = (sessionId: string) => ({
  kind: 'started' as const,
  sessionId,
  requestId: 'merge-request',
  request: { source: '/w', sourceBranch: 'b', destination: '/p', destinationBranch: 'main' },
})
const tree: Worktree = {
  path: '/p/feature',
  branch: 'feature',
  head: 'abc',
  current: false,
  main: false,
}
const run = (patch: Partial<AutoRun> = {}): AutoRun => ({
  runId: 'run',
  status: 'running',
  stage: 'review',
  goal: 'Goal',
  effort: 'standard',
  merge: { mode: 'ask', destinationBranch: 'main' },
  device: 'codex',
  round: 0,
  log: [],
  ...patch,
})
const findings = (
  counts: Partial<NonNullable<ReviewFindings['verdict']>['counts']> = {},
): ReviewFindings => ({
  text: 'Verdict: issues',
  verdict: {
    clean: Object.keys(counts).length === 0,
    counts: { critical: 0, high: 0, medium: 0, low: 0, ...counts },
  },
  reviewedHead: 'abc',
  modifiedMs: 1100,
  startedMs: 1001,
  base: 'main',
  round: 'round',
  editedSinceStart: false,
  uncovered: false,
  truncated: false,
  reviewers: [],
})
const snapshot = (
  patch: Partial<import('./auto').AutoSnapshot> = {},
): import('./auto').AutoSnapshot => ({
  source: tree,
  worktrees: [tree],
  branches: ['feature', 'main'],
  base: 'main',
  goal: 'Goal',
  plan: '',
  proposal: false,
  planMark: '',
  hasChanges: false,
  changedComponents: [],
  findings: null,
  freshness: 'none',
  outcome: 'notMerged',
  agents: [],
  inPlace: false,
  baseInputs: '',
  ...patch,
})
beforeEach(() => {
  vi.resetAllMocks()
  // Recovery prompts claim terminal authority around the write.
  vi.mocked(ipc.terminalAttach).mockResolvedValue(undefined)
  vi.mocked(ipc.terminalDetach).mockResolvedValue(undefined)
  useStore.setState(useStore.getInitialState())
})
afterEach(() => vi.useRealTimers())
test.each([
  [
    'busy before landed merge',
    { outcome: 'merged', agents: [{ sessionId: 's', stage: 'fix', state: 'working', sinceMs: 1 }] },
    'fix',
    'running',
  ],
  [
    'needs input',
    { agents: [{ sessionId: 's', stage: 'review', state: 'needsInput', sinceMs: 1 }] },
    'review',
    'waitingOnYou',
  ],
  ['merged', { outcome: 'merged' }, 'done', 'done'],
  ['integrated', { outcome: 'alreadyIntegrated' }, 'done', 'done'],
  ['clean', { freshness: 'current', findings: findings() }, 'mergeGate', 'running'],
  ['blocking', { freshness: 'current', findings: findings({ high: 1 }) }, 'fix', 'running'],
  ['low', { freshness: 'current', findings: findings({ low: 1 }) }, 'mergeGate', 'running'],
  [
    'stale implementation',
    { hasChanges: true, freshness: 'stale', plan: 'Plan' },
    'validate',
    'running',
  ],
  [
    'manual plan and committed implementation',
    { hasChanges: true, plan: 'Plan' },
    'validate',
    'running',
  ],
  ['old plan only', { plan: '# Plan' }, 'plan', 'running'],
  ['old proposal only', { proposal: true }, 'plan', 'running'],
  ['new task', {}, 'plan', 'running'],
] as const)('%s', (_name, input, stage, status) =>
  expect(
    inferStage(snapshot(input as Partial<import('./auto').AutoSnapshot>), run()),
  ).toMatchObject({ stage, status }),
)
test("each stage launches its own preset, else the run's single one", () => {
  const split = run({ device: 'claude', agents: { implement: 'codex', fix: 'codex', plan: '' } })
  expect(agentFor(split, 'plan')).toBe('claude')
  expect(agentFor(split, 'implement')).toBe('codex')
  expect(agentFor(split, 'review')).toBe('claude')
  expect(runAgents(split)).toEqual(['claude', 'codex'])
  expect(runAgents(run())).toEqual(['codex'])
})

test('hook preflight excludes disabled optional roles and includes actual scanner and worker picks', () => {
  const settings = run({
    agents: { scan: 'claude', worker: 'claude' },
    scanners: [],
    workers: [],
  })
  expect(runAgents(settings)).toEqual(['codex'])
  expect(runAgents({ ...settings, scanners: ['scanner'], workers: ['worker'] })).toEqual([
    'codex',
    'scanner',
    'worker',
  ])
})

test('Light reviews directly; budgets and verdicts are never guessed', () => {
  expect(inferStage(snapshot({ hasChanges: true }), run({ effort: 'light' })).stage).toBe('review')
  expect(
    inferStage(
      snapshot({ freshness: 'current', findings: findings({ high: 2 }) }),
      run({ round: 3 }),
    ).status,
  ).toBe('waitingOnYou')
  expect(nextStep(run(), { ...findings(), verdict: null }).status).toBe('paused')
  expect(nextStep(run(), { ...findings(), truncated: true }).status).toBe('paused')
})
test.each(['light', 'standard', 'thorough'] as const)(
  '%s severity and budget decisions',
  (effort) => {
    expect(nextStep(run({ effort }), findings({ high: 1 })).stage).toBe('fix')
    expect(nextStep(run({ effort, round: 100 }), findings({ high: 1 })).status).toBe('waitingOnYou')
    expect(nextStep(run({ effort }), findings({ low: 1 })).stage).toBe(
      effort === 'thorough' ? 'fix' : 'mergeGate',
    )
    expect(nextStep(run({ effort, stage: 'fix' })).stage).toBe(
      effort === 'light' ? 'review' : 'validate',
    )
  },
)
test('merge approval, verified outcome, overrides and validation failures', () => {
  expect(nextStep(run({ stage: 'mergeGate' })).status).toBe('waitingOnYou')
  const automatic = { mode: 'auto' as const, destinationBranch: 'main' }
  expect(nextStep(run({ stage: 'mergeGate', merge: automatic, reviewedHead: 'abc' })).stage).toBe(
    'merge',
  )
  // An unreviewed branch never merges automatically.
  expect(nextStep(run({ stage: 'mergeGate', merge: automatic })).status).toBe('waitingOnYou')
  expect(nextStep(run({ stage: 'merge' }), null, 'dirty').status).toBe('waitingOnYou')
  expect(nextStep(run({ stage: 'merge' }), null, 'merged').status).toBe('done')
  expect(blockingCount(findings({ critical: 1, high: 2, medium: 3, low: 4 }), 'medium')).toBe(6)
  expect(
    nextStep(run({ overrides: { severityFloor: 'low', maxRounds: 0 } }), findings({ low: 1 }))
      .status,
  ).toBe('waitingOnYou')
  expect(nextStep(run({ validationFindings: 'Failed check' }), findings()).stage).toBe('fix')
})
function load() {
  vi.mocked(jobs.startMerge).mockResolvedValue(started('merge-s'))
  const { reconcileFreshSessions } = awaitSessions
  vi.mocked(reconcileFreshSessions).mockImplementation(async () => {
    const sessions = { ...useStore.getState().sessions }
    for (const sid of ['merge-s', 'implementation'])
      sessions[sid] ??= { running: true, startedMs: Date.now() }
    useStore.setState({ sessions })
  })
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'P',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({
    tasks: [
      {
        id: 't',
        title: 'Task',
        worktree: tree.path,
        branch: 'feature',
        base: 'main',
        notes: '',
        components: [],
        createdMs: 0,
        missing: false,
        current: false,
      },
    ],
    devices: [
      {
        id: 'codex',
        name: 'Codex',
        adapter: 'codex',
        command: 'codex',
        kind: 'agent',
        source: 'builtin',
        category: 'agent',
      },
    ],
    restoring: false,
    serviceConnected: true,
  })
  useStore.getState().setActiveTask('t')
  vi.mocked(ipc.usageRead).mockResolvedValue({
    claude: null,
    codex: null,
    claudeCapture: { installed: false, source: '/settings.json', chained: null },
    antigravity: null,
    muse: null,
    opencode: null,
    errors: {},
  })
  vi.mocked(ipc.terminalStop).mockResolvedValue(undefined)
  vi.mocked(ipc.agentProvider).mockResolvedValue('codex')
  vi.mocked(ipc.agentHooksCheck).mockResolvedValue({
    installed: true,
    disabled: false,
    reporterAvailable: true,
  } as Awaited<ReturnType<typeof ipc.agentHooksCheck>>)
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    tree,
    { ...tree, path: '/p', branch: 'main', current: true },
  ])
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main', 'feature'])
  vi.mocked(ipc.gitReview).mockResolvedValue({ ahead: true, changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '', cut: false })
  vi.mocked(ipc.proposalRead).mockResolvedValue(null)
  vi.mocked(ipc.reviewRead).mockResolvedValue(null)
  vi.mocked(ipc.taskList).mockImplementation(async () => useStore.getState().tasks)
  vi.mocked(ipc.mergeBranchOutcome).mockResolvedValue('notMerged')
  vi.mocked(ipc.mergeDestinationResolve).mockImplementation(
    async (_project, source, sourceBranch, destinationBranch) => ({
      source,
      sourceBranch,
      destination: '/p',
      destinationBranch,
    }),
  )
  vi.mocked(ipc.mergeOutcome).mockResolvedValue('notMerged')
}
function mockScopePlannerLaunch() {
  vi.mocked(awaitSessions.startTerminal).mockImplementation(
    async (_component, device, task, projectId) => {
      const { plannerSessionId } = await import('../types')
      const sid = plannerSessionId(device, projectId, task ?? null)
      useStore.setState({
        sessions: {
          ...useStore.getState().sessions,
          [sid]: { running: true, startedMs: Date.now() },
        },
      })
      return 'request'
    },
  )
}
function setRun(patch: Partial<AutoRun> = {}) {
  useStore.getState().patchTask('p', 't', { auto: run(patch) })
}
async function withFollower(check: () => Promise<void>) {
  const dispose = followAuto()
  try {
    await check()
  } finally {
    dispose()
  }
}
const flush = async () => {
  for (let i = 0; i < 150; i++) await Promise.resolve()
}
function agent(
  state: 'review' | 'working' | 'needsInput' | 'idle',
  sinceMs: number,
  authoritative = true,
) {
  useStore.setState({
    sessions: {
      s: {
        running: true,
        startedMs: 1000,
        status: {
          stopped: false,
          agent: { state, sinceMs, authoritative, message: null, prompt: null },
        },
      } as SessionState,
    },
  })
}
test('driver requires a new authoritative turn and stops reviewer before gating', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    agent('working', 1001)
    return 's'
  })
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'Goal',
      effort: 'light',
      merge: { mode: 'ask', destinationBranch: 'main' },
      device: 'codex',
    })
    await flush()
    expect(jobs.startReviewAgent).toHaveBeenCalledTimes(1)
    agent('review', 1100, false)
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('review')
    agent('review', 999)
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('review')
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    agent('review', 1200)
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
    expect(jobs.startMerge).not.toHaveBeenCalled()
    mergeNow('p', 't')
    await flush()
    expect(jobs.startMerge).toHaveBeenCalledTimes(1)
    // Each stage Auto owns shows in the chat and the regular views like any other launch.
    expect(vi.mocked(recordStageLaunch).mock.calls.map(([l]) => [l.origin, l.action])).toEqual([
      ['auto', 'review'],
      ['auto', 'merge'],
    ])
    expect(recordStageLaunch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        launched: [{ sessionId: 'merge-s', requestId: 'merge-request' }],
        request: expect.objectContaining({ destinationBranch: 'main' }),
        autoRunId: autoRun('p', 't')?.runId,
      }),
    )
  })
})
test('parallel reviewers share a round; the run waits for all, then stops the others', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  const codex = useStore.getState().devices[0]
  useStore.setState({
    devices: [codex, { ...codex, id: 'claude', name: 'Claude', command: 'claude' }],
  })
  const reviewer = (state: 'working' | 'review', sinceMs: number) =>
    ({
      running: true,
      startedMs: 1000,
      status: {
        stopped: false,
        agent: { state, sinceMs, authoritative: true, message: null, prompt: null },
      },
    }) as SessionState
  const lane = {
    id: 'lane',
    metadata: {
      projectId: 'p',
      componentId: '@review',
      kind: 'agent',
      name: 'Review',
      branch: 'feature',
    },
    spec: { cwd: tree.path, command: 'claude' },
    snapshot: null,
    history: [],
    interrupted: false,
  } as unknown as SessionRecord
  const set = (own: SessionState, other: SessionState) =>
    useStore.setState({ sessions: { s: own, lane: other }, sessionRecords: [lane] })
  vi.mocked(jobs.startReviewAgent).mockImplementation(async (_p, request) => {
    set(reviewer('working', 1001), reviewer('working', 1001))
    return request.lane === 'claude' ? 'lane' : 's'
  })
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'Goal',
      effort: 'light',
      merge: { mode: 'ask', destinationBranch: 'main' },
      device: 'codex',
      reviewers: ['codex', 'claude'],
    })
    await flush()
    expect(vi.mocked(jobs.startReviewAgent).mock.calls.map(([, r]) => r.lane)).toEqual([
      'codex',
      'claude',
    ])
    expect(autoRun('p', 't')).toMatchObject({
      sessionId: 's',
      laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
    })
    // The tracked reviewer is done, the other still writes: no verdict yet, and no pause.
    vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), reviewedHead: null })
    set(reviewer('review', 1200), reviewer('working', 1001))
    await flush()
    await vi.advanceTimersByTimeAsync(35000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'review',
      status: 'running',
      reason: 'Waiting for reviewers to finish',
    })
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    set(reviewer('review', 1200), reviewer('review', 36000))
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', laneSessions: undefined })
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
    expect(ipc.terminalStop).toHaveBeenCalledWith('lane')
  })
})

function reviewSession(
  state: 'working' | 'review' | 'needsInput' | 'idle' | 'ended',
  sinceMs = 1200,
) {
  return {
    running: true,
    startedMs: 1000,
    status: {
      stopped: false,
      agent: { state, sinceMs, authoritative: true, message: null, prompt: null },
    },
  } as SessionState
}

test.each(['working', 'review'] as const)(
  'a second reviewer prompts for input while the primary is %s, then resumes',
  async (primary) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    load()
    setRun({
      sessionId: 's',
      sessionStartedMs: 1000,
      turnSince: 1000,
      launchAtMs: 1000,
      laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
    })
    useStore.setState({
      sessions: { s: reviewSession(primary), lane: reviewSession('needsInput') },
    })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        status: 'waitingOnYou',
        waitingFor: 'agentInput',
        inputSessionId: 'lane',
        sessionId: 's',
      })
      useStore.setState({
        sessions: { s: reviewSession(primary), lane: reviewSession('working', 1500) },
      })
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'running', inputSessionId: undefined })
      // A second prompt is surfaced immediately, even while waiting for another reviewer.
      useStore.setState({
        sessions: { s: reviewSession(primary), lane: reviewSession('needsInput', 1700) },
      })
      await flush()
      expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
    })
  },
)

test.each(['crashed', 'ended', 'stopped', 'relaunched', 'forgotten'] as const)(
  'a secondary reviewer that %s pauses Auto with its session reason',
  async (failure) => {
    load()
    const lane = reviewSession('working')
    if (failure === 'crashed') lane.running = false
    if (failure === 'ended') lane.status!.agent!.state = 'ended'
    if (failure === 'stopped') lane.status!.stopped = true
    if (failure === 'relaunched') lane.startedMs = 9999
    useStore.setState({
      serviceConnected: true,
      sessions: { s: reviewSession('review'), ...(failure === 'forgotten' ? {} : { lane }) },
    })
    setRun({
      sessionId: 's',
      turnSince: 1000,
      laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
    })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')?.status).toBe('paused')
      expect(autoRun('p', 't')?.reason).toContain('Reviewer lane')
      expect(autoRun('p', 't')?.reason).not.toContain('verdict')
    })
  },
)

test.each(['review', 'implement'] as const)(
  'a completed Auto review waits for another reviewer or follows manual implementation',
  async (stage) => {
    load()
    useStore.setState({
      sessions: { s: reviewSession('review') },
      sessionRecords: [
        {
          id: 'manual',
          metadata: {
            projectId: 'p',
            componentId: stage === 'review' ? '@review' : TASK_ROOT_SCOPE,
            kind: 'agent',
            task: 't',
          },
          spec: { cwd: tree.path },
          snapshot: reviewSession('working'),
        },
      ] as SessionRecord[],
    })
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    setRun({ sessionId: 's', turnSince: 1000 })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        stage,
        sessionId: stage === 'review' ? 's' : 'manual',
        reason:
          stage === 'review'
            ? 'Waiting for another agent in this worktree to finish'
            : 'Waiting for the current agent',
      })
      expect(ipc.terminalStop).not.toHaveBeenCalledWith('manual')
      useStore.setState({
        sessions: { ...useStore.getState().sessions, manual: reviewSession('review', 1500) },
      })
      await flush()
      expect(autoRun('p', 't')?.stage).toBe(stage === 'review' ? 'mergeGate' : 'review')
    })
  },
)

test('Resume keeps the original primary while a second reviewer needs input', async () => {
  load()
  const sessions = { s: reviewSession('review'), lane: reviewSession('needsInput') }
  useStore.setState({
    sessions,
    sessionRecords: Object.entries(sessions).map(([id, snapshot]) => ({
      id,
      snapshot,
      metadata: { projectId: 'p', componentId: '@review', kind: 'agent', branch: 'feature' },
      spec: { cwd: tree.path },
    })) as SessionRecord[],
  })
  setRun({
    status: 'paused',
    sessionId: 's',
    turnSince: 1000,
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ sessionId: 's', stage: 'review' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'waitingOnYou',
      sessionId: 's',
      inputSessionId: 'lane',
    })
  })
})

test('Resume keeps completed reviewers while checking changed work', async () => {
  load()
  useStore.setState({ sessions: { s: reviewSession('review'), lane: reviewSession('review') } })
  setRun({
    status: 'paused',
    effort: 'light',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'review',
    status: 'running',
    sessionId: 's',
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test.each(['stop', 'skip', 'finish'] as const)(
  '%s cleans up a reviewer whose launch time came from the service snapshot',
  async (action) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    const codex = useStore.getState().devices[0]
    useStore.setState({ devices: [codex, { ...codex, id: 'claude' }] })
    vi.mocked(jobs.startReviewAgent).mockImplementation(async (_p, request) => {
      useStore.setState({ sessions: { s: reviewSession('working'), lane: { running: true } } })
      return request.lane === 'claude' ? 'lane' : 's'
    })
    vi.mocked(ipc.terminalSnapshot).mockImplementation(async (id) => {
      const stopped = vi.mocked(ipc.terminalStop).mock.calls.some(([sid]) => sid === id)
      return { startedMs: 1000, running: !stopped } as never
    })
    await withFollower(async () => {
      await startAuto('p', 't', {
        ...run(),
        effort: 'light',
        reviewers: ['codex', 'claude'],
      })
      await flush()
      expect(ipc.terminalSnapshot).toHaveBeenCalledWith('lane', 0)
      expect(autoRun('p', 't')?.laneSessions).toMatchObject([
        { sessionId: 'lane', startedMs: 1000 },
      ])
      useStore.setState({
        sessions: { s: reviewSession('review', 1300), lane: reviewSession('review', 1300) },
      })
      vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
      if (action === 'stop') stopAuto('p', 't')
      else if (action === 'skip') {
        pauseAuto('p', 't')
        await skipStage('p', 't')
      }
      await flush()
      expect(ipc.terminalStop).toHaveBeenCalledWith('lane')
    })
  },
)

test('needs input resumes only on authoritative work; interruption pauses', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ sessionId: 's', turnSince: 1000 })
  await withFollower(async () => {
    agent('needsInput', 1100)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'waitingOnYou', waitingFor: 'agentInput' })
    useStore.getState().patchTask('p', 't', {
      auto: { ...autoRun('p', 't')!, reason: 'Please answer the question' },
    })
    agent('working', 1200, false)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
    agent('working', 1300)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('running')
    agent('idle', 1400)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
  })
})
test('inactive worktrees pause and manual changes are picked up on resume', async () => {
  vi.useFakeTimers()
  load()
  setRun({ effort: 'light' })
  useStore.getState().setActiveTask(null, true)
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
    expect(useStore.getState().auto).toBeNull()
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    pauseAuto('p', 't')
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ high: 1 }))
    useStore.getState().setActiveTask('t')
    await resumeAuto('p', 't')
    expect(autoRun('p', 't')?.stage).toBe('fix')
  })
})
test('skipping review still requires explicit merge approval', () => {
  load()
  setRun({ status: 'paused', merge: { mode: 'auto', destinationBranch: 'main' } })
  skipStage('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
})

test.each([false, true])(
  'a task description launches Plan and hands off its saved plan (Simple: %s)',
  async (chatMode) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    useStore.setState({ chatMode })
    vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
    const { startTerminal } = await import('./sessions')
    const { implementPlannerPlan } = await import('./planHandoff')
    vi.mocked(startTerminal).mockImplementation(async (_component, _device, task) => {
      const { plannerSessionId } = await import('../types')
      const sid = plannerSessionId('codex', 'p', task ?? null)
      useStore.setState({ sessions: { [sid]: { running: true, startedMs: 1000 } } })
    })
    vi.mocked(implementPlannerPlan).mockResolvedValue({
      sessionId: 'implementation',
      requestId: 'r',
    })
    await withFollower(async () => {
      await startAuto('p', 't', {
        goal: 'Implement the description',
        effort: 'standard',
        device: 'codex',
        merge: { mode: 'ask', destinationBranch: 'main' },
      })
      await flush()
      expect(startTerminal).toHaveBeenCalledWith('@plan', 'codex', 't', 'p', {
        kickoff: { kind: 'plan' },
        auto: expect.objectContaining({ goal: 'Implement the description', commit: false }),
      })
      const sid = autoRun('p', 't')!.sessionId!
      vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Saved description plan', cut: false })
      useStore.setState({
        sessions: {
          [sid]: {
            running: true,
            startedMs: 1000,
            status: {
              stopped: false,
              agent: { state: 'review', sinceMs: 1200, authoritative: true },
            },
          } as SessionState,
        },
      })
      await flush()
      await vi.advanceTimersByTimeAsync(5000)
      await flush()
      expect(implementPlannerPlan).toHaveBeenCalledWith(
        'codex',
        expect.objectContaining({ goal: 'Implement the description', commit: true }),
        'codex',
        chatMode ? 'stay' : 'follow',
        { projectId: 'p', task: 't', autoRunId: expect.any(String) },
      )
    })
  },
)

test('validation uses the pinned worktree and keeps failed results when the user switches tasks', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const id = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    ahead: true,
    changes: { [id]: [{ path: 'file.txt', kind: 'modified' }] },
    affected: [],
  })
  const report = {
    plan: {
      request: { kind: 'validateAffected' as const, componentId: id },
      sessions: ['check'],
      stages: [],
      skipped: [],
      task: 't',
    },
    results: [{ sessionId: 'check', outcome: 'failed' as const, exitCode: 1 }],
  }
  vi.mocked(ipc.graphActionRun).mockImplementation(async () => {
    useStore.getState().setActiveTask(null, true)
    return report
  })
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'Goal',
      effort: 'standard',
      device: 'codex',
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(ipc.graphActionRun).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p' }),
      { kind: 'validateChanged', componentIds: [id] },
      't',
    )
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      stage: 'review',
      validation: [report],
    })
    expect(autoRun('p', 't')?.validationFindings).toContain('[high] Validation failed')
    expect(useStore.getState().taskWorkspaces.t.graphActionReport).toEqual(report)
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
  })
})

test('snapshot includes component agents below the worktree root and ignores exited working reports', async () => {
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const id = useStore.getState().selectedId!
  useStore.setState({
    sessionRecords: [
      {
        id: 'component-agent',
        metadata: { projectId: 'p', task: 't', componentId: id, kind: 'agent' },
        spec: { cwd: '/p/feature/subdirectory' },
        snapshot: null,
      },
    ] as unknown as import('../types').SessionRecord[],
  })
  useStore.setState({
    sessions: {
      'component-agent': {
        running: true,
        status: { agent: { state: 'working', sinceMs: 10, authoritative: true } },
      } as SessionState,
    },
  })
  const { autoSnapshot } = await import('./auto')
  expect(inferStage(await autoSnapshot('p', 't', run()), run())).toMatchObject({
    stage: 'implement',
    sessionId: 'component-agent',
  })
  useStore.setState({
    sessions: {
      'component-agent': {
        running: false,
        status: { agent: { state: 'working', sinceMs: 10, authoritative: true } },
      } as SessionState,
    },
  })
  expect((await autoSnapshot('p', 't', run())).agents).toEqual([])
})

test('skipping a paused active step stops its tracked agent before the next handoff', async () => {
  load()
  agent('working', 1000)
  setRun({ status: 'paused', stage: 'fix', sessionId: 's', sessionOwned: true })
  // Without the launch's start time it isn't provably Auto's, so it keeps running.
  await skipStage('p', 't')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  setRun({
    status: 'paused',
    stage: 'fix',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
  })
  await skipStage('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'review',
    status: 'running',
    sessionId: undefined,
  })
})

test('skipping a stage moves its linked story onto the run’s new id', async () => {
  load()
  setRun({ status: 'paused', stage: 'validate' })
  const before = autoRun('p', 't')!.runId
  const linked = { id: 'st', kind: 'story', task: 't', autoRunId: before, status: 'building' }
  useStore.getState().patchProject('p', { stories: [linked] } as never)
  await skipStage('p', 't')
  await flush()
  const after = autoRun('p', 't')!.runId
  expect(after).not.toBe(before)
  expect(ipc.storyAutoLinks).toHaveBeenCalledWith('p', [linked], { kind: 'relink', runId: after })
})

test('skipping straight to Done completes the linked story once, under the run’s new id', async () => {
  load()
  setRun({ stage: 'fix', status: 'waitingOnYou', waitingFor: 'fixBudget', baseCommit: 'start' })
  const before = autoRun('p', 't')!.runId
  const linked = { id: 'st', kind: 'story', task: 't', autoRunId: before, status: 'building' }
  useStore.getState().patchProject('p', { stories: [linked] } as never)
  vi.mocked(ipc.storyCompleteAuto).mockImplementation(
    async (_p, _t, runId) => [{ ...linked, autoRunId: runId, status: 'done' }] as never,
  )
  await skipStage('p', 't')
  await flush()
  const after = autoRun('p', 't')!.runId
  expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
  expect(ipc.storyCompleteAuto).toHaveBeenCalledTimes(1)
  expect(ipc.storyCompleteAuto).toHaveBeenCalledWith('p', 't', after)
})

test('a pause on an agent’s question keeps that wait through later changes until it ends', () => {
  load()
  setRun({ status: 'paused', pauseKind: 'needsUser', waitingFor: 'agentInput' })
  setAutoUsageResume('p', 't', true)
  expect(autoRun('p', 't')?.waitingFor).toBe('agentInput')
  // A new pause states its own wait.
  pauseAuto('p', 't')
  expect(autoRun('p', 't')?.waitingFor).toBeUndefined()
})

test('Pause never reopens a run that ended, and a lead pause is credited to the lead', async () => {
  load()
  for (const status of ['done', 'stopped', 'failed'] as const) {
    setRun({ status })
    pauseAuto('p', 't')
    expect(autoRun('p', 't')?.status).toBe(status)
    await expect(
      pauseAuto('p', 't', undefined, undefined, { reportFailure: true }),
    ).rejects.toThrow('nothing to pause')
  }
  setRun({ status: 'running' })
  await pauseAuto('p', 't', PAUSED_BY_LEAD, 'lead')
  expect(autoRun('p', 't')).toMatchObject({
    status: 'paused',
    pauseKind: 'lead',
    reason: 'Paused by the lead',
  })
})

test('a forced Stop moves the run’s story onto the stopped run’s id', async () => {
  load()
  setRun({ status: 'paused', stage: 'validate' })
  const before = autoRun('p', 't')!.runId
  const linked = { id: 'st', kind: 'story', task: 't', autoRunId: before, status: 'building' }
  useStore.getState().patchProject('p', { stories: [linked] } as never)
  stopAuto('p', 't')
  await flush()
  const after = autoRun('p', 't')!
  expect(after).toMatchObject({ status: 'stopped', ownershipId: before })
  expect(ipc.storyAutoLinks).toHaveBeenCalledWith('p', [linked], {
    kind: 'relink',
    runId: after.runId,
  })
})

test('a relink that failed is retried from the story’s old id, so Done still completes it', async () => {
  load()
  setRun({ status: 'paused', stage: 'validate' })
  const first = autoRun('p', 't')!.runId
  const linked = { id: 'st', kind: 'story', task: 't', autoRunId: first, status: 'building' }
  useStore.getState().patchProject('p', { stories: [linked] } as never)
  vi.mocked(ipc.storyAutoLinks).mockRejectedValueOnce(new Error('disk busy'))
  vi.mocked(ipc.storyCompleteAuto).mockImplementation(
    async (_p, _t, runId) => [{ ...linked, autoRunId: runId, status: 'done' }] as never,
  )
  // validate → review fails to relink; review → Done must still find the story.
  await skipStage('p', 't')
  await flush()
  useStore.getState().patchTask('p', 't', {
    auto: {
      ...autoRun('p', 't')!,
      status: 'waitingOnYou',
      stage: 'fix',
      waitingFor: 'fixBudget',
      baseCommit: 'start',
    },
  })
  await skipStage('p', 't')
  await flush()
  const last = autoRun('p', 't')!
  expect(last).toMatchObject({ stage: 'done', status: 'done' })
  expect(ipc.storyAutoLinks).toHaveBeenLastCalledWith('p', [linked], {
    kind: 'relink',
    runId: last.runId,
  })
  expect(ipc.storyCompleteAuto).toHaveBeenCalledWith('p', 't', last.runId)
})

test('Stop on a run paused for an agent’s question drops that wait', () => {
  load()
  setRun({ status: 'paused', pauseKind: 'needsUser', waitingFor: 'agentInput' })
  // The confirmed Stop pauses as it stops, which is not the agent's wait.
  void stopAuto('p', 't', autoRun('p', 't')!)?.catch(() => {})
  expect(autoRun('p', 't')).toMatchObject({ stopPending: true, waitingFor: undefined })
})

test('provider startup idle waits for working, and unconfirmed interruption then pauses', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ sessionId: 's', turnSince: 1000 })
  await withFollower(async () => {
    agent('idle', 1100)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('running')
    agent('working', 1200)
    await flush()
    agent('idle', 1300, false)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
  })
})

test('denying an agent prompt pauses even when no provider hook confirms the denial', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ sessionId: 's', turnSince: 1000 })
  await withFollower(async () => {
    agent('needsInput', 1100)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
    agent('idle', 1200, false)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
  })
})

test('service-side forgetting pauses the run instead of waiting forever for a removed session', async () => {
  vi.useFakeTimers()
  load()
  useStore.setState({ serviceConnected: true, sessionRecords: [], sessions: {} })
  setRun({ sessionId: 'forgotten' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      reason: 'The tracked session was forgotten',
    })
  })
})

test('validation findings name failed terminals, not whole reports', () => {
  const report = {
    plan: {
      request: { kind: 'validateAffected' as const, componentId: 'a' },
      stages: [],
      skipped: ['b'],
      sessions: [],
      task: null,
    },
    results: [
      { sessionId: 'ok', outcome: 'passed' as const, exitCode: 0 },
      { sessionId: 'bad', outcome: 'failed' as const, exitCode: 2 },
    ],
  }
  expect(validationFailures([report], (id) => `Test ${id}`)).toBe(
    '[high] Validation failed: Test bad failed (exit 2)',
  )
})

test('starting at Merge on an unreviewed branch waits for approval', async () => {
  load()
  await startAuto('p', 't', {
    goal: 'Goal',
    effort: 'light',
    merge: { mode: 'auto', destinationBranch: 'main' },
    device: 'codex',
    stage: 'merge',
  })
  expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', reviewedHead: undefined })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('the project-wide planner belongs to a run only while it plans or tracks it', async () => {
  load()
  const planner = {
    id: 'planner',
    metadata: { projectId: 'p', componentId: '@plan', kind: 'agent', task: 't' },
    spec: { cwd: '/p', command: 'codex' },
  } as unknown as import('../types').SessionRecord
  useStore.setState({
    sessionRecords: [planner],
    sessions: {
      planner: {
        running: true,
        status: { agent: { state: 'working', sinceMs: 1, authoritative: true } },
      } as SessionState,
    },
  })
  expect((await autoSnapshot('p', 't', run({ stage: 'implement' }))).agents).toEqual([])
  expect((await autoSnapshot('p', 't', run({ stage: 'plan' }))).agents).toHaveLength(1)
  expect(
    (await autoSnapshot('p', 't', run({ stage: 'review', sessionId: 'planner' }))).agents,
  ).toHaveLength(1)
})

test('the project folder resolves to the current worktree and reviews against the destination', async () => {
  load()
  useStore.getState().setActiveTask(null, true)
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    tree,
    { ...tree, path: '/repo', branch: 'work', current: true },
    { ...tree, path: '/repo-release', branch: 'release' },
  ])
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main', 'work', 'release'])
  const snap = await autoSnapshot(
    'p',
    null,
    run({ merge: { mode: 'ask', destinationBranch: 'release' } }),
  )
  expect(snap.source.path).toBe('/repo')
  expect(snap.base).toBe('release')
  expect(ipc.gitReview).toHaveBeenCalledWith(expect.anything(), '/repo', 'release')
})

test('stopping Auto cancels only a validation it started', () => {
  load()
  setRun({ stage: 'validate', status: 'paused' })
  stopAuto('p', 't')
  expect(ipc.graphValidationCancel).not.toHaveBeenCalled()
  expect(autoRun('p', 't')?.status).toBe('stopped')
})

test('clean verdicts with nits use the configured severity floor', () => {
  const cleanWithNits = findings({ low: 1 })
  cleanWithNits.verdict!.clean = true
  expect(nextStep(run(), cleanWithNits)).toMatchObject({ stage: 'mergeGate', status: 'running' })
  expect(nextStep(run({ effort: 'thorough' }), cleanWithNits).stage).toBe('fix')
})

test('findings against a different base cannot authorize automatic merging', async () => {
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), base: 'develop' })
  const snap = await autoSnapshot('p', 't', run())
  expect(snap.freshness).toBe('stale')
  await startAuto('p', 't', {
    goal: 'Goal',
    effort: 'light',
    device: 'codex',
    merge: { mode: 'auto', destinationBranch: 'main' },
  })
  expect(autoRun('p', 't')).toMatchObject({ stage: 'review', reviewedHead: undefined })
})

test('skipping a stale review clears the old head and permits an approved merge', async () => {
  load()
  setRun({ status: 'paused', reviewedHead: 'before-fix' })
  await skipStage('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', reviewedHead: undefined })
  await withFollower(async () => {
    mergeNow('p', 't')
    await flush()
    expect(jobs.startMerge).toHaveBeenCalledTimes(1)
    expect(autoRun('p', 't')?.status).toBe('running')
  })
})

function manualAgent() {
  agent('working', 1000)
  useStore.setState({
    sessionRecords: [
      {
        id: 's',
        metadata: { ...plannerRecord().metadata, task: 't', componentId: '@task' },
        spec: { cwd: tree.path },
        snapshot: null,
      },
    ] as unknown as import('../types').SessionRecord[],
  })
}

test.each(['start', 'resume'] as const)(
  '%s observes a manual agent without stopping it on completion or Stop Auto',
  async (how) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    manualAgent()
    if (how === 'start')
      await startAuto('p', 't', {
        goal: 'Goal',
        effort: 'light',
        device: 'codex',
        merge: { mode: 'ask', destinationBranch: 'main' },
      })
    else {
      setRun({ effort: 'light', status: 'paused' })
      await resumeAuto('p', 't')
    }
    expect(autoRun('p', 't')?.sessionId).toBe('s')
    stopAuto('p', 't')
    expect(ipc.terminalStop).not.toHaveBeenCalled()
    await resumeAuto('p', 't')
    await withFollower(async () => {
      agent('review', 1200)
      await flush()
      expect(jobs.startReviewAgent).toHaveBeenCalledTimes(1)
      expect(ipc.terminalStop).not.toHaveBeenCalled()
    })
  },
)

test('skipping an adopted agent and stopping a manually relaunched generation leave it running', async () => {
  load()
  manualAgent()
  setRun({ status: 'paused', sessionId: 's', sessionOwned: false })
  await skipStage('p', 't')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  setRun({ sessionId: 's', sessionOwned: true, sessionStartedMs: 900 })
  stopAuto('p', 't')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test('a skip and a plain stop keep the run ownership a saved run had none of', async () => {
  load()
  setRun({ status: 'paused', runId: 'old', ownershipId: undefined })
  await skipStage('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ ownershipId: 'old' })
  expect(autoRun('p', 't')?.runId).not.toBe('old')
  setRun({ status: 'paused', runId: 'old2', ownershipId: undefined })
  stopAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ status: 'stopped', ownershipId: 'old2' })
})

test('a review launched after a resume is logged under the run’s lasting id', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    agent('working', 1001)
    return 's'
  })
  setRun({ runId: 'resumed', ownershipId: 'first' })
  await withFollower(async () => {
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(recordStageLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ origin: 'auto', action: 'review', autoRunId: 'first' }),
    )
  })
})

test('resuming preserves ownership only for the same Auto-launched generation', async () => {
  load()
  manualAgent()
  setRun({ status: 'paused', sessionId: 's', sessionOwned: true, sessionStartedMs: 1000 })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')?.sessionOwned).toBe(true)
  stopAuto('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
})

test('terminal output cannot cause repeated Git snapshots while findings are pending', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  agent('review', 1100)
  setRun({ sessionId: 's', sessionOwned: true, turnSince: 1000, launchAtMs: 1000 })
  await withFollower(async () => {
    await flush()
    const snapshots = vi.mocked(ipc.gitWorktrees).mock.calls.length
    expect(snapshots).toBe(1)
    for (let i = 0; i < 20; i++) {
      useStore.setState({
        sessions: { ...useStore.getState().sessions, noisy: { running: true, startedMs: i } },
      })
      await flush()
    }
    expect(ipc.gitWorktrees).toHaveBeenCalledTimes(snapshots)
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
  })
})

test('all changed components are sent in one validation request', async () => {
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const a = useStore.getState().selectedId!
  useStore.getState().addComponent({ x: 100, y: 0 })
  const b = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    ahead: true,
    changes: {
      [a]: [{ path: 'a', kind: 'modified' }],
      [b]: [{ path: 'b', kind: 'modified' }],
    },
    affected: [],
  })
  vi.mocked(ipc.graphActionRun).mockResolvedValue({
    plan: { stages: [], skipped: [], sessions: [] },
    results: [],
  } as unknown as import('../types').ActionReport)
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'Goal',
      effort: 'standard',
      device: 'codex',
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    await flush()
    expect(ipc.graphActionRun).toHaveBeenCalledTimes(1)
    expect(ipc.graphActionRun).toHaveBeenCalledWith(
      expect.anything(),
      { kind: 'validateChanged', componentIds: [a, b] },
      't',
    )
  })
})

test('a new goal plans before implementing an unrelated saved plan or proposal', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Unrelated old goal', cut: false })
  vi.mocked(ipc.proposalRead).mockResolvedValue({ version: 1, plan: 'Old goal', assignments: [] })
  await startAuto('p', 't', {
    goal: 'New task',
    effort: 'light',
    device: 'codex',
    merge: { mode: 'ask', destinationBranch: 'main' },
  })
  expect(autoRun('p', 't')).toMatchObject({ stage: 'plan', goal: 'New task' })
  expect(inferStage(snapshot({ plan: '# Accepted plan' }), run({ stage: 'implement' })).stage).toBe(
    'implement',
  )
})

test("a new task's goal is its own, never the project's leftover plan", async () => {
  load()
  vi.mocked(ipc.planRead).mockImplementation(async (_projectId, task) => ({
    text: task ? '' : '# Unrelated old goal',
    cut: false,
  }))
  expect((await autoSnapshot('p', 't', run())).goal).toBe('Task')
  vi.mocked(ipc.planRead).mockImplementation(async (_projectId, task) => ({
    text: task ? '# Task plan' : '# Unrelated old goal',
    cut: false,
  }))
  expect((await autoSnapshot('p', 't', run())).goal).toBe('# Task plan')
})

/** The project folder on `main`, the repository's only branch, at `start`. */
function loadInPlace() {
  load()
  useStore.getState().setActiveTask(null, true)
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main'])
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    { ...tree, path: '/p', branch: 'main', head: 'start', current: true },
  ])
}
const inPlaceSettings = {
  goal: 'Goal',
  effort: 'light' as const,
  device: 'codex',
  merge: { mode: 'ask' as const, destinationBranch: '' },
}

test.each(['ask', 'auto'] as const)(
  'Auto fills the default branch and resolves its checkout at merge time (%s)',
  async (mode) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    load()
    useStore.getState().setActiveTask(null, true)
    const source = { ...tree, path: '/p', current: true, main: true }
    const destination = { ...tree, path: '/main-worktree', branch: 'main' }
    const request = {
      source: source.path,
      sourceBranch: source.branch!,
      destination: destination.path,
      destinationBranch: destination.branch,
    }
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([source])
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    vi.mocked(ipc.mergeDestinationResolve).mockImplementation(async () => {
      vi.mocked(ipc.gitWorktrees).mockResolvedValue([source, destination])
      return request
    })
    vi.mocked(jobs.startMerge).mockImplementation(async (options) => ({
      ...started('merge-s'),
      request: 'request' in options ? options.request : request,
    }))

    await startAuto('p', null, {
      ...inPlaceSettings,
      merge: { mode, destinationBranch: '', cleanup: 'delete' },
    })
    expect(autoRun('p', null)).toMatchObject({
      branch: 'feature',
      stage: 'mergeGate',
      merge: { mode, destinationBranch: 'main', cleanup: 'delete' },
    })
    expect(ipc.mergeOutcome).not.toHaveBeenCalled()
    expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()

    await withFollower(async () => {
      await flush()
      if (mode === 'ask') {
        expect(autoRun('p', null)).toMatchObject({
          stage: 'mergeGate',
          status: 'waitingOnYou',
          gateError: undefined,
        })
        expect(ipc.mergeOutcome).not.toHaveBeenCalled()
        expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
        mergeNow('p', null)
        await flush()
      }
      expect(ipc.mergeDestinationResolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ root: '/p' }),
        '/p',
        'feature',
        'main',
      )
      // Both modes pin the reviewed HEAD: a commit after Merge now must not merge unreviewed.
      const pinned = { ...request, expectedSourceHead: 'abc' }
      expect(jobs.startMerge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          request: pinned,
          auto: expect.objectContaining({ cleanup: 'delete' }),
        }),
      )
      expect(recordStageLaunch).toHaveBeenCalledWith(expect.objectContaining({ request: pinned }))
    })
  },
)

test('checkout creation failure pauses the merge so it can be retried', async () => {
  load()
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  vi.mocked(ipc.mergeDestinationResolve).mockRejectedValueOnce(
    new Error('Uncommitted source changes'),
  )
  setRun({ stage: 'merge', effort: 'light' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'merge', status: 'paused' })
    expect(autoRun('p', 't')?.reason).toContain('Uncommitted source changes')
    expect(jobs.startMerge).not.toHaveBeenCalled()
    await resumeAuto('p', 't')
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
    mergeNow('p', 't')
    await flush()
    expect(jobs.startMerge).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'merge', status: 'running' })
  })
})

test('Auto pauses a merge when it cannot refresh destination task ownership', async () => {
  load()
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
  vi.mocked(ipc.mergeDestinationResolve).mockResolvedValue({
    source: tree.path,
    sourceBranch: 'feature',
    destination: '/p/main',
    destinationBranch: 'main',
  })
  vi.mocked(ipc.taskList).mockRejectedValue(new Error('Task storage is unreadable'))
  setRun({ stage: 'merge' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'merge', status: 'paused' })
    expect(autoRun('p', 't')?.reason).toContain('Task storage is unreadable')
    expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('Auto checks destination ownership before resolving a checkout', async () => {
  load()
  vi.mocked(refuseWhileAutoRuns).mockImplementationOnce(() => {
    throw new Error('Auto is running this worktree')
  })
  setRun({ stage: 'merge' })
  await withFollower(async () => {
    await flush()
    expect(refuseWhileAutoRuns).toHaveBeenCalledWith('p', null)
    expect(autoRun('p', 't')).toMatchObject({ stage: 'merge', status: 'paused' })
    expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('stopping during merge preflight does not resolve a destination checkout', async () => {
  load()
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
  let finish!: (tasks: ReturnType<typeof useStore.getState>['tasks']) => void
  vi.mocked(ipc.taskList).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
  setRun({ stage: 'merge' })
  await withFollower(async () => {
    await flush()
    expect(ipc.taskList).toHaveBeenCalledOnce()
    stopAuto('p', 't')
    finish(useStore.getState().tasks)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('stopped')
    expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('stopping during destination resolution does not launch a merge agent', async () => {
  load()
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
  let finish!: (request: Awaited<ReturnType<typeof ipc.mergeDestinationResolve>>) => void
  vi.mocked(ipc.mergeDestinationResolve).mockReturnValueOnce(
    new Promise((resolve) => (finish = resolve)),
  )
  setRun({ stage: 'merge' })
  await withFollower(async () => {
    await flush()
    expect(ipc.mergeDestinationResolve).toHaveBeenCalledOnce()
    stopAuto('p', 't')
    finish({
      source: tree.path,
      sourceBranch: 'feature',
      destination: '/p/main',
      destinationBranch: 'main',
    })
    await flush()
    expect(autoRun('p', 't')?.status).toBe('stopped')
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('Auto recognizes merged work when the destination branch has no checkout', async () => {
  load()
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Finished work', cut: false })
  vi.mocked(ipc.mergeBranchOutcome).mockResolvedValue('alreadyIntegrated')
  const settings = { ...inPlaceSettings, goal: '' }
  expect((await autoSnapshot('p', 't', run({ ...settings, stage: 'plan' }), true)).outcome).toBe(
    'alreadyIntegrated',
  )
  const merging = run({
    ...settings,
    stage: 'merge',
    merge: { mode: 'ask', destinationBranch: 'main' },
  })
  expect((await autoSnapshot('p', 't', merging)).outcome).toBe('alreadyIntegrated')
  await expect(startAuto('p', 't', settings)).rejects.toThrow('describe the new goal')
  expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
})

test.each(['deleted', 'feature'])(
  'Auto refuses %s as a destination before starting',
  async (destinationBranch) => {
    load()
    await expect(
      startAuto('p', 't', {
        ...inPlaceSettings,
        merge: { mode: 'ask', destinationBranch },
      }),
    ).rejects.toThrow('Choose a different local destination branch')
    expect(autoRun('p', 't')).toBeNull()
  },
)

test('the default branch in the project folder runs in place against its HEAD', async () => {
  loadInPlace()
  const preview = await autoSnapshot('p', null, run({ runId: '', merge: inPlaceSettings.merge }))
  expect(preview).toMatchObject({ inPlace: true, base: 'start' })
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  await startAuto('p', null, {
    ...inPlaceSettings,
    merge: { mode: 'ask', destinationBranch: 'main' },
  })
  expect(autoRun('p', null)).toMatchObject({
    baseCommit: 'start',
    branch: 'main',
    stage: 'plan',
    merge: { mode: 'ask', destinationBranch: '' },
  })
  // Later commits on the branch are reviewed against the commit Auto started at.
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    { ...tree, path: '/p', branch: 'main', head: 'later', current: true },
  ])
  const later = await autoSnapshot('p', null, autoRun('p', null)!)
  expect(later).toMatchObject({ inPlace: true, base: 'start' })
  expect(ipc.gitReview).toHaveBeenLastCalledWith(expect.anything(), '/p', 'start')
  expect(ipc.mergeOutcome).not.toHaveBeenCalled()
})

test('a run in place never starts at the merge stages', async () => {
  loadInPlace()
  for (const stage of ['merge', 'mergeGate'] as const)
    await expect(startAuto('p', null, { ...inPlaceSettings, stage })).rejects.toThrow(
      'Auto runs in place here, with no merge',
    )
  expect(autoRun('p', null)).toBeFalsy()
})

test('a clean review in place ends Done without a merge gate', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  loadInPlace()
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    agent('working', 1001)
    return 's'
  })
  await withFollower(async () => {
    await startAuto('p', null, inPlaceSettings)
    await flush()
    expect(jobs.startReviewAgent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ worktree: '/p', branch: 'main', base: 'start' }),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
    vi.mocked(ipc.reviewRead).mockResolvedValue({
      ...findings(),
      base: 'start',
      reviewedHead: 'start',
    })
    agent('review', 1200)
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', null)).toMatchObject({
      stage: 'done',
      status: 'done',
      reason: 'Review is clean',
      reviewedHead: undefined,
    })
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  })
  expect(ipc.mergeOutcome).not.toHaveBeenCalled()
  expect(jobs.startMerge).not.toHaveBeenCalled()
})

test('clean findings in place end Done, but a new goal on the same HEAD plans', () => {
  const clean = { ...findings(), base: 'start' }
  const current = snapshot({ inPlace: true, base: 'start', freshness: 'current', findings: clean })
  expect(reviewDecision(run({ baseCommit: 'start' }), clean)).toMatchObject({
    stage: 'done',
    status: 'done',
  })
  expect(inferStage(current, run({ baseCommit: 'start', stage: 'review' }))).toMatchObject({
    stage: 'done',
  })
  expect(inferStage(current, run({ baseCommit: 'start', stage: 'plan' }), true)).toMatchObject({
    stage: 'plan',
    status: 'running',
  })
  expect(
    inferStage({ ...current, hasChanges: true }, run({ baseCommit: 'start' }), true),
  ).toMatchObject({ stage: 'done' })
  // Only a run in place ends Done on clean findings; a worktree run goes to the merge gate.
  expect(inferStage(current, run({ stage: 'plan' }), true)).toMatchObject({ stage: 'mergeGate' })
})

test('skipping the fix budget wait in place ends Done', async () => {
  load()
  setRun({ stage: 'fix', status: 'waitingOnYou', waitingFor: 'fixBudget', baseCommit: 'start' })
  await skipStage('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
})

test('a started run without a base commit still has no review base', async () => {
  const { NoReviewBase } = await import('./auto')
  loadInPlace()
  const error = await autoSnapshot('p', null, run({ branch: 'main' })).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(NoReviewBase)
  expect(String(error)).toMatch('No review base found; choose another worktree')
})

test('a detached HEAD in the project folder does not run in place', async () => {
  load()
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main'])
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    { ...tree, path: '/p', branch: undefined, current: true },
  ])
  await expect(autoSnapshot('p', null, run({ runId: '' }))).rejects.toThrow(
    'Choose a worktree with a branch',
  )
})

test('a branch that is not the default has no review base and does not run in place', async () => {
  const { NoReviewBase } = await import('./auto')
  load()
  vi.mocked(ipc.gitBranches).mockResolvedValue(['feature', 'develop'])
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    { ...tree, path: '/p', branch: 'feature', current: true },
  ])
  const error = await autoSnapshot('p', null, run({ runId: '' })).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(NoReviewBase)
})

test('needsInput can go directly to review without an observed working tick', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  setRun({ sessionId: 's', turnSince: 1000 })
  await withFollower(async () => {
    agent('needsInput', 1100)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
    agent('review', 1200, false)
    await flush()
    expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
    agent('review', 1200)
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
  })
})

function plannerRecord() {
  return {
    id: 's',
    metadata: { projectId: 'p', componentId: '@plan', kind: 'agent', task: 't' },
    spec: { cwd: '/p', command: 'codex' },
  } as unknown as import('../types').SessionRecord
}

test.each(['running', 'paused', 'waitingOnYou'] as const)(
  'Resume cannot take another restored %s run’s planner before tasks load',
  async (status) => {
    load()
    useStore
      .getState()
      .patchTask('p', 'restored', { auto: run({ stage: 'plan', sessionId: 's', status }) })
    setRun({ runId: 'second', stage: 'plan', status: 'paused' })
    useStore.setState({ sessionRecords: [plannerRecord()] })
    agent('working', 1000)
    await resumeAuto('p', 't')
    expect(autoRun('p', 't')?.sessionId).toBeUndefined()
    expect(autoRun('p', 'restored')).toMatchObject({ status, sessionId: 's' })
  },
)

test('Auto keeps an adopted planner until the handoff checks its generation', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  useStore.setState({ sessionRecords: [plannerRecord()] })
  agent('working', 1000)
  await startAuto('p', 't', {
    goal: 'New task',
    effort: 'light',
    device: 'codex',
    merge: { mode: 'ask', destinationBranch: 'main' },
  })
  expect(autoRun('p', 't')?.sessionOwned).not.toBe(true)
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# New plan', cut: false })
  const { implementPlannerPlan } = await import('./planHandoff')
  vi.mocked(implementPlannerPlan).mockResolvedValue({ sessionId: 'implementation', requestId: 'r' })
  agent('review', 1200)
  await withFollower(async () => {
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    expect(ipc.terminalStop).not.toHaveBeenCalledWith('s')
    expect(implementPlannerPlan).toHaveBeenCalledOnce()
  })
})

test('idle agent processes without a provider report do not count as working forever', async () => {
  load()
  useStore.setState({
    sessionRecords: [
      {
        ...plannerRecord(),
        metadata: { ...plannerRecord().metadata, task: 't', componentId: '@task' },
      },
    ],
  })
  useStore.setState({
    sessions: { s: { running: true, status: { active: false, agent: null } } as SessionState },
  })
  expect((await autoSnapshot('p', 't', run())).agents[0].state).toBe('idle')
  useStore.setState({
    sessions: { s: { running: true, status: { active: true, agent: null } } as SessionState },
  })
  expect((await autoSnapshot('p', 't', run())).agents[0].state).toBe('working')
})

test('snapshot reads the project plan once in the project folder', async () => {
  load()
  useStore.getState().setActiveTask(null, true)
  await autoSnapshot('p', null, run({ merge: { mode: 'ask', destinationBranch: 'feature' } }))
  expect(ipc.planRead).toHaveBeenCalledExactlyOnceWith('p', undefined)
})

test.each([
  ['the reviewer’s own agent', {}, 'r-claude', 'claude'],
  ['a chosen Fix agent', { fixChosen: true }, 'r-codex', 'codex'],
  // A usage limit moved Fix, or the run was given another agent: never the reviewer's.
  ['an agent other than the default', { reviewers: ['claude', 'codex'] }, 'r-codex', 'codex'],
  // A reviewer from outside the run can't bring in an agent the run never checked.
  ['the run’s agent for an outside reviewer', { reviewers: undefined }, 'r-codex', 'codex'],
] as const)('an Auto fix launches %s', async (_, patch, owner, deviceId) => {
  load()
  const codex = useStore.getState().devices[0]
  const { fixReviewFindings } = await import('./reviewHandoff')
  vi.mocked(fixReviewFindings).mockReset().mockResolvedValue({
    sessionId: 'launched',
    requestId: 'r',
    task: 't',
  })
  const reviewer = (id: 'claude' | 'codex') => ({
    id: `r-${id}`,
    metadata: {
      projectId: 'p',
      componentId: '@review',
      branch: 'feature',
      adapter: id,
      command: id,
      lane: id,
      conversationId: `conversation-${id}`,
    },
    spec: { cwd: tree.path },
    history: [],
  })
  useStore.setState({
    devices: [
      codex,
      { ...codex, id: 'claude', name: 'Claude', command: 'claude', adapter: 'claude' },
    ],
    sessionRecords: [reviewer('codex'), reviewer('claude')] as unknown as SessionRecord[],
  })
  vi.mocked(ipc.reviewRead).mockResolvedValue({
    text: 'Fix it',
    verdict: { clean: false, counts: { critical: 0, high: 2, medium: 0, low: 0 } },
    base: 'main',
    reviewers: ['codex', 'claude'].map((lane) => ({
      lane,
      finished: true,
      verdict: { clean: false, counts: { critical: 0, high: 1, medium: 0, low: 0 } },
    })),
  } as never)
  setRun({
    stage: 'fix',
    device: 'codex',
    agents: { review: 'codex', fix: 'codex' },
    reviewers: ['codex', 'claude'],
    continueReview: false,
    ...patch,
  } as Partial<AutoRun>)
  await withFollower(async () => {
    await flush()
    const call = vi.mocked(fixReviewFindings).mock.lastCall
    expect([call?.[0].id, call?.[2]]).toEqual([owner, deviceId])
    expect(call?.[4]).toEqual({ projectId: 'p', task: 't', continueReview: false })
  })
})

test.each([true, undefined])(
  'a started run keeps whether its Fix agent was picked: %s',
  async (fixChosen) => {
    load()
    await startAuto('p', 't', { ...run(), effort: 'light', fixChosen })
    expect(autoRun('p', 't')?.fixChosen).toBe(!!fixChosen)
  },
)

test.each(['plan', 'implement', 'fix', 'merge'] as const)(
  '%s tracks a confirmed launch without claiming ownership when its start time is unavailable',
  async (stage) => {
    load()
    const { plannerSessionId } = await import('../types')
    const { implementPlannerPlan } = await import('./planHandoff')
    const { fixReviewFindings } = await import('./reviewHandoff')
    const sid = stage === 'plan' ? plannerSessionId('codex', 'p', 't') : 'launched'
    vi.mocked(ipc.terminalSnapshot).mockResolvedValue(null)
    vi.mocked(awaitSessions.reconcileFreshSessions).mockImplementation(async () => {
      useStore.setState({ sessions: { [sid]: { running: true } } })
    })
    vi.mocked(implementPlannerPlan).mockResolvedValue({ sessionId: sid, requestId: 'r' })
    vi.mocked(fixReviewFindings).mockResolvedValue({ sessionId: sid, requestId: 'r', task: 't' })
    vi.mocked(jobs.startMerge).mockResolvedValue(started(sid))
    useStore.setState({
      sessionRecords: [
        {
          id: 'reviewer',
          metadata: { projectId: 'p', componentId: '@review', branch: 'feature' },
          spec: { cwd: tree.path },
        },
      ] as SessionRecord[],
    })
    setRun({ stage })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        stage,
        status: 'running',
        sessionId: sid,
        sessionOwned: false,
        round: stage === 'fix' ? 1 : 0,
      })
      expect(ipc.terminalSnapshot).toHaveBeenCalledWith(sid, 0)
      expect(ipc.terminalStop).not.toHaveBeenCalled()
    })
  },
)

test('review launches survive a missing launch snapshot, owned only through their launch request', async () => {
  load()
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue(null)
  vi.mocked(jobs.startReviewAgent).mockResolvedValue('reviewer')
  vi.mocked(awaitSessions.reconcileFreshSessions).mockImplementation(async () => {
    useStore.setState({ sessions: { reviewer: { running: true } } })
  })
  setRun()
  await withFollower(async () => {
    await flush()
    // Owned through its launch request, which no session record lists here.
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      sessionId: 'reviewer',
      sessionStartedMs: undefined,
      sessionRequestId: 'request-reviewer',
    })
    expect(ipc.terminalStop).not.toHaveBeenCalled()
    const startedMs = autoRun('p', 't')!.launchAtMs! + 1
    useStore.setState({ sessions: { reviewer: { running: true, startedMs } } })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: 'reviewer' })
    expect(ipc.terminalStop).not.toHaveBeenCalled()
    vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), startedMs })
    useStore.setState({
      sessions: { reviewer: { ...reviewSession('review', startedMs + 10), startedMs } },
    })
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('mergeGate')
    expect(ipc.terminalStop).not.toHaveBeenCalled()
  })
})

test('Auto refuses an unconfirmed launch without recording a phantom session', async () => {
  load()
  vi.mocked(awaitSessions.reconcileFreshSessions).mockResolvedValue(undefined)
  setRun({ stage: 'merge' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'failed', pauseKind: undefined })
    expect(autoRun('p', 't')?.sessionId).toBeUndefined()
    expect(autoRun('p', 't')?.reason).toContain('launch was not confirmed')
  })
})

test('planners in separate worktrees launch concurrently before either has session records', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  const finishes: (() => void)[] = []
  vi.mocked(awaitSessions.startTerminal).mockImplementation(
    () => new Promise<undefined>((resolve) => finishes.push(() => resolve(undefined))),
  )
  setRun({ stage: 'plan', background: true })
  const stop = followAuto()
  try {
    await flush()
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    useStore.getState().setActiveTask(null, true)
    useStore.getState().patchTask('p', null, {
      auto: run({
        runId: 'second',
        stage: 'plan',
        merge: { mode: 'ask', destinationBranch: 'feature' },
      }),
    })
    await flush()
    expect(awaitSessions.startTerminal).toHaveBeenCalledTimes(2)
    expect(vi.mocked(awaitSessions.startTerminal).mock.calls.map((args) => args[2])).toEqual([
      't',
      null,
    ])
  } finally {
    stopAuto('p', null)
    stopAuto('p', 't')
    for (const finish of finishes) finish()
    await flush()
    stop()
  }
})

test('an unfinished merge keeps its agent for the user to answer', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  vi.mocked(ipc.mergeOutcome).mockResolvedValue('inProgress')
  setRun({ stage: 'merge', sessionId: 's', sessionOwned: true, turnSince: 1000 })
  await withFollower(async () => {
    agent('review', 1100)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'merge',
      status: 'waitingOnYou',
      sessionId: 's',
    })
    expect(ipc.terminalStop).not.toHaveBeenCalled()
  })
})

test('blocking findings never authorize an automatic merge from a chosen stage', async () => {
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ critical: 1 }))
  const settings = {
    goal: 'Goal',
    effort: 'light' as const,
    device: 'codex',
    merge: { mode: 'auto' as const, destinationBranch: 'main' },
  }
  await startAuto('p', 't', { ...settings, stage: 'mergeGate' })
  expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', reviewedHead: undefined })
  expect(nextStep(autoRun('p', 't')!).status).toBe('waitingOnYou')
  stopAuto('p', 't')
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ low: 1 }))
  await startAuto('p', 't', { ...settings, stage: 'mergeGate' })
  expect(autoRun('p', 't')?.reviewedHead).toBe('abc')
})

test('validation clears its action state and pauses when the backend refuses it', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const id = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    ahead: true,
    changes: { [id]: [{ path: 'file.txt', kind: 'modified' }] },
    affected: [],
  })
  vi.mocked(ipc.graphActionRun).mockRejectedValue(
    new Error('Another graph action is still running'),
  )
  setRun({ stage: 'validate' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'validate', status: 'paused' })
    expect(autoRun('p', 't')?.reason).toContain('Another graph action is still running')
    expect(useStore.getState().graphAction).toBeNull()
    expect(useStore.getState().graphActionBusy).toBe(false)
  })
})

test('skipping a fix whose budget ran out goes to the merge gate', async () => {
  load()
  setRun({ stage: 'fix', status: 'waitingOnYou', waitingFor: 'fixBudget', round: 1 })
  await skipStage('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
  setRun({ stage: 'fix', status: 'paused', sessionId: 'gone' })
  await skipStage('p', 't')
  expect(autoRun('p', 't')?.stage).toBe('review')
})

test('snapshots read the merge outcome only while merging or inferring', async () => {
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  await autoSnapshot('p', 't', run({ stage: 'fix' }))
  expect(ipc.mergeOutcome).not.toHaveBeenCalled()
  await autoSnapshot('p', 't', run({ stage: 'merge' }))
  await autoSnapshot('p', 't', run({ stage: 'fix' }), true)
  expect(ipc.mergeOutcome).toHaveBeenCalledTimes(2)
  // A fresh branch is trivially an ancestor of its base; that isn't a finished merge.
  vi.mocked(ipc.reviewRead).mockResolvedValue(null)
  vi.mocked(ipc.mergeOutcome).mockResolvedValue('alreadyIntegrated')
  expect((await autoSnapshot('p', 't', run({ stage: 'plan' }), true)).outcome).toBe('notMerged')
})

test('a planner that ends its turn without a new plan pauses instead of handing off the old one', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Earlier plan', cut: false })
  const { startTerminal } = await import('./sessions')
  const { implementPlannerPlan } = await import('./planHandoff')
  const { plannerSessionId } = await import('../types')
  const sid = plannerSessionId('codex', 'p', 't')
  vi.mocked(startTerminal).mockImplementation(async () => {
    useStore.setState({ sessions: { [sid]: { running: true, startedMs: 1000 } } })
  })
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'A new goal',
      effort: 'standard',
      device: 'codex',
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    await flush()
    // Later starts of the planner get the same brief and kickoff, so Restart can resume it.
    expect(autoRun('p', 't')?.sessionBrief).toMatchObject({
      sessionId: sid,
      kickoff: { kind: 'plan' },
      auto: { goal: 'A new goal' },
    })
    useStore.setState({
      sessions: {
        [sid]: {
          running: true,
          startedMs: 1000,
          status: {
            stopped: false,
            agent: { state: 'review', sinceMs: 1200, authoritative: true },
          },
        } as SessionState,
      },
    })
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(implementPlannerPlan).not.toHaveBeenCalled()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'plan',
      status: 'paused',
      reason: 'Planner finished without saving a new plan',
    })
  })
})

test('a new run on a branch whose earlier work is merged plans; a resumed one is done', () => {
  const merged = snapshot({
    outcome: 'alreadyIntegrated',
    freshness: 'current',
    findings: findings(),
  })
  expect(inferStage(merged, run(), true)).toMatchObject({ stage: 'plan', status: 'running' })
  expect(inferStage(merged, run({ stage: 'merge' }))).toMatchObject({ stage: 'done' })
  // New work since the merge isn't a fresh start.
  expect(inferStage({ ...merged, hasChanges: true }, run(), true)).toMatchObject({ stage: 'done' })
})

test('resuming after a planner answered picks up its new plan, or waits on its next turn', () => {
  const planning = run({ stage: 'plan', sessionId: 'planner', planMark: 'old' })
  const planner = { sessionId: 'planner', stage: 'plan' as const, state: 'review', sinceMs: 1500 }
  expect(
    inferStage(snapshot({ plan: '# New', planMark: 'new', agents: [planner] }), planning),
  ).toMatchObject({ stage: 'implement', status: 'running' })
  expect(
    inferStage(snapshot({ plan: '# Old', planMark: 'old', agents: [planner] }), planning),
  ).toMatchObject({ stage: 'plan', sessionId: 'planner', turnSince: 1500 })
  // A fresh run never reads an older run's mark.
  expect(inferStage(snapshot({ plan: '# New', planMark: 'new' }), planning, true)).toMatchObject({
    stage: 'plan',
  })
})

test('only merged work needs a new goal, and the chosen stage decides', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '', cut: false })
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  const settings = (stage?: import('../types').AutoStage) => ({
    goal: '',
    effort: 'standard' as const,
    device: 'codex',
    merge: { mode: 'ask' as const, destinationBranch: 'main' },
    stage,
  })
  vi.mocked(ipc.mergeOutcome).mockResolvedValue('dirty')
  await expect(startAuto('p', 't', settings())).resolves.toBeUndefined()
  useStore.getState().patchTask('p', 't', { auto: undefined })
  vi.mocked(ipc.mergeOutcome).mockResolvedValue('alreadyIntegrated')
  await expect(startAuto('p', 't', settings())).rejects.toThrow('describe the new goal')
  await expect(startAuto('p', 't', settings('implement'))).resolves.toBeUndefined()
})

test('a resumed run planning or implementing a new goal on merged work is not done', () => {
  const merged = snapshot({
    outcome: 'alreadyIntegrated',
    freshness: 'current',
    findings: findings(),
  })
  expect(inferStage(merged, run({ stage: 'plan' }))).toMatchObject({ stage: 'plan' })
  expect(inferStage({ ...merged, plan: '# New' }, run({ stage: 'implement' }))).toMatchObject({
    stage: 'implement',
  })
  expect(inferStage(merged, run({ stage: 'review' }))).toMatchObject({ stage: 'done' })
})

test('another agent busy at the same stage is waited for, not tracked instead', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Plan', cut: false })
  const root = (id: string, state: 'review' | 'working', sinceMs: number) => ({
    id,
    spec: { cwd: tree.path },
    metadata: { projectId: 'p', componentId: TASK_ROOT_SCOPE, kind: 'agent', task: 't' },
    snapshot: { running: true, startedMs: 1000, status: { agent: { state, sinceMs } } },
  })
  useStore.setState({
    sessionRecords: [root('s', 'review', 1500), root('manual', 'working', 1400)] as never,
  })
  agent('review', 1500)
  setRun({
    stage: 'implement',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1100,
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'implement',
      status: 'running',
      sessionId: 's',
      reason: 'Waiting for another agent in this worktree to finish',
    })
    expect(ipc.terminalStop).not.toHaveBeenCalled()
  })
})

test('skipping validation drops its failures', async () => {
  load()
  setRun({ status: 'paused', stage: 'validate', validationFindings: '[high] failed' })
  await skipStage('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'review', validationFindings: undefined })
})

test.each(['start', 'resume'] as const)(
  '%s waits for a stopped run’s pending launch',
  async (how) => {
    load()
    let finish!: (sid: string) => void
    vi.mocked(jobs.startReviewAgent).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    setRun()
    await withFollower(async () => {
      await flush()
      expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
      stopAuto('p', 't')
      const stopped = autoRun('p', 't')!
      const action = how === 'resume' ? resumeAuto('p', 't') : startAuto('p', 't', stopped)
      await expect(action).rejects.toThrow('still starting an agent')
      expect(autoRun('p', 't')).toBe(stopped)
      agent('working', 1000)
      finish('s')
      await flush()
      expect(ipc.terminalStop).toHaveBeenCalledWith('s')
      expect(autoRun('p', 't')?.status).toBe('stopped')
    })
  },
)

test.each(['stop', 'pause'] as const)(
  '%s cancels Resume while its Git snapshot is pending',
  async (how) => {
    load()
    setRun({ status: 'paused' })
    let finish!: (trees: Worktree[]) => void
    vi.mocked(ipc.gitWorktrees).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const pending = resumeAuto('p', 't')
    await flush()
    if (how === 'pause') pauseAuto('p', 't')
    else stopAuto('p', 't')
    const stopped = autoRun('p', 't')!
    finish([tree, { ...tree, path: '/p', branch: 'main', current: true }])
    await pending
    expect(autoRun('p', 't')).toBe(stopped)
    await withFollower(async () => {
      await flush()
      expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    })
  },
)

test.each(['merged', 'alreadyIntegrated'] as const)(
  'Merge now finishes a branch already %s by hand',
  async (outcome) => {
    load()
    setRun({ stage: 'mergeGate', status: 'waitingOnYou', reviewedHead: 'old-head' })
    // The manual merge can change HEAD and delete the preset, too.
    useStore.setState({ devices: [] })
    vi.mocked(ipc.mergeOutcome).mockResolvedValue(outcome)
    await withFollower(async () => {
      mergeNow('p', 't')
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
      expect(jobs.startMerge).not.toHaveBeenCalled()
    })
  },
)

test('a waiting merge gate notices a hand merge into a branch without a checkout', async () => {
  vi.useFakeTimers()
  load()
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
  setRun({ stage: 'mergeGate', status: 'waitingOnYou', branch: 'feature' })
  await withFollower(async () => {
    await flush()
    expect(ipc.mergeBranchOutcome).toHaveBeenCalledWith('p', tree.path, 'feature', 'main')
    expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
    vi.mocked(ipc.mergeBranchOutcome).mockResolvedValue('alreadyIntegrated')
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
    expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test.each(['', 'deleted'])(
  'the merge gate pauses for an unavailable destination %j',
  async (destinationBranch) => {
    load()
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
    vi.mocked(ipc.mergeBranchOutcome).mockRejectedValue(new Error('fatal: invalid branch'))
    setRun({
      stage: 'mergeGate',
      status: 'waitingOnYou',
      merge: { mode: 'ask', destinationBranch },
    })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        stage: 'mergeGate',
        status: 'paused',
        pauseKind: 'needsUser',
        reason: 'Choose a different local destination branch',
      })
      expect(ipc.mergeBranchOutcome).not.toHaveBeenCalled()
    })
  },
)

test.each(['validate', 'mergeGate', 'done'] as const)(
  '%s refuses to start without an agent preset before reading Git',
  async (stage) => {
    load()
    useStore.setState({ devices: [] })
    await expect(startAuto('p', 't', { ...run(), stage })).rejects.toThrow('Choose an agent preset')
    expect(ipc.gitWorktrees).not.toHaveBeenCalled()
    expect(ipc.gitReview).not.toHaveBeenCalled()
    expect(autoRun('p', 't')).toBeNull()
  },
)

test('terminal output and unrelated store changes do not poll Auto; its timer still does', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ sessionId: 's', turnSince: 1000 })
  agent('review', 1100)
  await withFollower(async () => {
    await flush()
    expect(ipc.gitReview).toHaveBeenCalledOnce()
    // No saved verdict yet: a repeated completion would otherwise poll again after 5s.
    vi.setSystemTime(7000)
    const session = useStore.getState().sessions.s
    useStore.setState({
      sessions: {
        s: {
          ...session,
          status: { ...session.status!, lastOutputMs: 7000, agent: { ...session.status!.agent! } },
        },
      },
    })
    useStore.getState().setMessage('Unrelated message')
    await flush()
    expect(ipc.gitReview).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5000)
    expect(ipc.gitReview).toHaveBeenCalledTimes(2)
    agent('working', 13000)
    await flush()
    expect(autoRun('p', 't')?.observedWorking).toBe(true)
  })
})

test.each([undefined, 'validate', 'mergeGate', 'review'] as const)(
  'Start at %s checks status integration before Git review',
  async (stage) => {
    load()
    vi.mocked(ipc.agentHooksCheck).mockResolvedValue({
      installed: false,
      disabled: false,
      reporterAvailable: true,
    } as Awaited<ReturnType<typeof ipc.agentHooksCheck>>)
    await expect(startAuto('p', 't', { ...run(), stage })).rejects.toThrow(
      'Install Agent status integration',
    )
    expect(ipc.gitWorktrees).not.toHaveBeenCalled()
    expect(ipc.gitReview).not.toHaveBeenCalled()
    expect(ipc.graphActionRun).not.toHaveBeenCalled()
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    expect(autoRun('p', 't')).toBeNull()
  },
)

test('Pause cancels Resume while its integration check is pending', async () => {
  load()
  setRun({ status: 'paused', effort: 'light' })
  let finish!: (hooks: Awaited<ReturnType<typeof ipc.agentHooksCheck>>) => void
  vi.mocked(ipc.agentHooksCheck).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const pending = resumeAuto('p', 't')
  await flush()
  expect(ipc.agentHooksCheck).toHaveBeenCalledOnce()
  pauseAuto('p', 't')
  const paused = autoRun('p', 't')!
  finish({ installed: true, disabled: false, reporterAvailable: true } as never)
  await pending
  expect(autoRun('p', 't')).toBe(paused)
})

test.each(['merged', 'alreadyIntegrated'] as const)(
  'a waiting merge gate notices a branch %s by hand without approval',
  async (outcome) => {
    vi.useFakeTimers()
    load()
    setRun({ stage: 'mergeGate', status: 'waitingOnYou', reviewedHead: 'old-head' })
    useStore.setState({ devices: [] })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
      vi.mocked(ipc.mergeOutcome).mockResolvedValue(outcome)
      await vi.advanceTimersByTimeAsync(5000)
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
      expect(jobs.startMerge).not.toHaveBeenCalled()
    })
  },
)

test.each(['live', 'record'] as const)(
  'another agent finishing in its %s status wakes Auto immediately',
  async (source) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    load()
    const record = {
      ...plannerRecord(),
      id: 'manual',
      metadata: { ...plannerRecord().metadata, componentId: TASK_ROOT_SCOPE, task: 't' },
      snapshot: {
        running: true,
        startedMs: 1000,
        status: { agent: { state: 'working', sinceMs: 1400 } },
      },
    }
    useStore.setState({ sessionRecords: [record] as never })
    agent('review', 1500)
    setRun({ stage: 'implement', sessionId: 's', turnSince: 1100 })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')?.reason).toContain('Waiting for another agent')
      const finished = {
        running: true,
        startedMs: 1000,
        status: { agent: { state: 'review', sinceMs: 2100 } },
      }
      if (source === 'live')
        useStore.setState({
          sessions: { ...useStore.getState().sessions, manual: finished as SessionState },
        })
      else useStore.setState({ sessionRecords: [{ ...record, snapshot: finished }] as never })
      await flush()
      expect(autoRun('p', 't')?.stage).not.toBe('implement')
    })
  },
)

test('a session update received during a Git snapshot is retried as soon as it finishes', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  agent('review', 1500)
  setRun({ sessionId: 's', turnSince: 1100 })
  let finish!: (trees: Worktree[]) => void
  vi.mocked(ipc.gitWorktrees).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  await withFollower(async () => {
    await flush()
    agent('working', 2100)
    await flush()
    finish([tree, { ...tree, path: '/p', branch: 'main', current: true }])
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ observedWorking: true, turnSince: 2100 })
  })
})

test.each(['review', 'fix'] as const)(
  'Pause during a %s launch keeps its agent attached and accounts for the round',
  async (stage) => {
    load()
    const { fixReviewFindings } = await import('./reviewHandoff')
    const { REVIEW_SCOPE } = await import('../types')
    if (stage === 'fix')
      useStore.setState({
        sessionRecords: [
          {
            id: 'reviewer',
            metadata: { projectId: 'p', componentId: REVIEW_SCOPE, branch: 'feature' },
            spec: { cwd: tree.path },
          },
        ] as never,
      })
    let finish!: (sid: string) => void
    const pending = () =>
      new Promise<string>((resolve) => {
        finish = resolve
      })
    const launch = stage === 'fix' ? fixReviewFindings : jobs.startReviewAgent
    if (stage === 'fix')
      vi.mocked(fixReviewFindings).mockImplementation(() =>
        pending().then((sessionId) => ({ sessionId, requestId: undefined, task: 't' })),
      )
    else vi.mocked(jobs.startReviewAgent).mockImplementation(pending)
    setRun({ stage })
    await withFollower(async () => {
      await flush()
      expect(launch).toHaveBeenCalledOnce()
      pauseAuto('p', 't')
      expect(autoRun('p', 't')?.runId).toBe('run')
      await expect(resumeAuto('p', 't')).rejects.toThrow('still starting an agent')
      agent('working', 1000)
      useStore.setState({
        sessionRecords: [
          ...useStore.getState().sessionRecords,
          {
            id: 's',
            metadata: {
              projectId: 'p',
              componentId: stage === 'fix' ? TASK_ROOT_SCOPE : REVIEW_SCOPE,
              kind: 'agent',
              task: 't',
            },
            spec: { cwd: tree.path },
          },
        ] as never,
      })
      finish('s')
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        runId: 'run',
        status: 'paused',
        sessionId: 's',
        sessionOwned: true,
        round: stage === 'fix' ? 1 : 0,
      })
      expect(ipc.terminalStop).not.toHaveBeenCalled()
      await resumeAuto('p', 't')
      expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: 's' })
      expect(launch).toHaveBeenCalledOnce()
    })
  },
)

test('merge-gate polls are throttled and read only the outcome after resolving worktrees', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ stage: 'mergeGate', status: 'waitingOnYou' })
  await withFollower(async () => {
    await flush()
    expect(ipc.gitWorktrees).toHaveBeenCalledOnce()
    expect(ipc.mergeOutcome).toHaveBeenCalledOnce()
    for (let i = 0; i < 5; i++) {
      agent('working', 1001 + i)
      useStore.getState().patchTask('p', 't', {
        auto: { ...autoRun('p', 't')!, reason: `Still waiting ${i}` },
      })
      await flush()
    }
    expect(ipc.gitWorktrees).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(5000)
    expect(ipc.gitWorktrees).toHaveBeenCalledOnce()
    expect(ipc.mergeOutcome).toHaveBeenCalledTimes(2)
    expect(ipc.gitBranches).not.toHaveBeenCalled()
    expect(ipc.gitReview).not.toHaveBeenCalled()
    expect(ipc.reviewRead).not.toHaveBeenCalled()
    expect(ipc.planRead).not.toHaveBeenCalled()
    expect(ipc.proposalRead).not.toHaveBeenCalled()
  })
})

test('Resume can infer the stage while a merge-gate poll is pending', async () => {
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  setRun({ stage: 'mergeGate', status: 'waitingOnYou' })
  let finish!: (trees: Worktree[]) => void
  vi.mocked(ipc.gitWorktrees).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  await withFollower(async () => {
    await flush()
    await expect(resumeAuto('p', 't')).resolves.toBeUndefined()
    expect(autoRun('p', 't')?.runId).not.toBe('run')
    finish([tree, { ...tree, path: '/p', branch: 'main', current: true }])
    await flush()
    expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
  })
})

test.each(['worktrees', 'outcome'] as const)(
  'merge-gate %s failures keep approval pending and retry automatically',
  async (failure) => {
    vi.useFakeTimers()
    load()
    setRun({ stage: 'mergeGate', status: 'waitingOnYou', reason: 'Approval required' })
    if (failure === 'worktrees')
      vi.mocked(ipc.gitWorktrees).mockRejectedValueOnce(new Error('Branch switched'))
    else vi.mocked(ipc.mergeOutcome).mockRejectedValueOnce(new Error('Git lock'))
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        status: 'waitingOnYou',
        reason: 'Approval required',
        gateError: expect.stringContaining(
          failure === 'worktrees' ? 'Branch switched' : 'Git lock',
        ),
      })
      expect(autoRun('p', 't')?.log).toHaveLength(1)
      vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
      await vi.advanceTimersByTimeAsync(5000)
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
      expect(jobs.startMerge).not.toHaveBeenCalled()
    })
  },
)

test.each(['skip', 'resume', 'completion'] as const)(
  'leaving a fix via %s keeps validation failures until a validation runs',
  async (transition) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    setRun({
      stage: 'fix',
      status: transition === 'completion' ? 'running' : 'paused',
      effort: 'light',
      validationFindings: '[high] Previous validation failed',
      sessionId: transition === 'completion' ? 's' : undefined,
      turnSince: 1000,
    })
    if (transition === 'skip') await skipStage('p', 't')
    else if (transition === 'resume') await resumeAuto('p', 't')
    else {
      agent('review', 1100)
      vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
        agent('working', 1200)
        return 's'
      })
      await withFollower(async () => {
        await flush()
      })
    }
    const current = autoRun('p', 't')!
    if (transition === 'completion') {
      // Light effort skips validation, but a finished fix still re-validates the failures (here
      // with nothing to check, which passes).
      expect(current).toMatchObject({ stage: 'review', validationFindings: undefined })
      expect(current.log.map((l) => l.text)).toContain('Validation passed')
      expect(nextStep(current, findings()).stage).toBe('mergeGate')
      return
    }
    // A clean review can't merge past failures a skipped or interrupted fix left, and resuming
    // the changed branch validates it again first.
    expect(current).toMatchObject({
      stage: transition === 'resume' ? 'validate' : 'review',
      validationFindings: '[high] Previous validation failed',
    })
    expect(nextStep({ ...current, stage: 'review' }, findings()).stage).toBe('fix')
    expect(reviewDecision(current, findings()).stage).toBe('fix')
    expect(
      mergeableHead(snapshot({ freshness: 'current', findings: findings() }), current),
    ).toBeUndefined()
  },
)

test('approval polling refreshes its request after a changed destination worktree', async () => {
  vi.useFakeTimers()
  load()
  setRun({ stage: 'mergeGate', status: 'waitingOnYou', branch: 'feature' })
  const destination = { ...tree, path: '/p', branch: 'main', current: true }
  await withFollower(async () => {
    await flush()
    expect(ipc.gitWorktrees).toHaveBeenCalledOnce()
    vi.mocked(ipc.mergeOutcome).mockRejectedValueOnce(new Error('destination changed'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')?.gateError).toContain('destination changed')
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree])
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')).toMatchObject({ status: 'waitingOnYou', gateError: undefined })
    expect(ipc.mergeOutcome).toHaveBeenCalledTimes(2)
    expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
    const moved = { ...destination, path: '/p/main' }
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, moved])
    vi.mocked(ipc.mergeOutcome).mockImplementation(async (_project, request) =>
      request.destination === moved.path ? 'merged' : Promise.reject('Stale destination'),
    )
    await vi.advanceTimersByTimeAsync(5000)
    expect(ipc.gitWorktrees).toHaveBeenCalledTimes(3)
    expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test("approval polling never judges another branch checked out in the run's worktree", async () => {
  vi.useFakeTimers()
  load()
  setRun({ stage: 'mergeGate', status: 'waitingOnYou', branch: 'feature' })
  const destination = { ...tree, path: '/p', branch: 'main', current: true }
  await withFollower(async () => {
    await flush()
    // The user checks out another branch, which is already merged, in the run's worktree.
    vi.mocked(ipc.mergeOutcome).mockRejectedValueOnce(new Error('The merge branches changed'))
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([{ ...tree, branch: 'hotfix' }, destination])
    vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'mergeGate',
      status: 'waitingOnYou',
      gateError: expect.stringContaining('hotfix checked out'),
    })
    expect(ipc.mergeOutcome).toHaveBeenCalledTimes(2)
    expect(
      vi.mocked(ipc.mergeOutcome).mock.calls.every(([, r]) => r.sourceBranch === 'feature'),
    ).toBe(true)
    // Checking the run's branch out again lets the poll judge it.
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, destination])
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
  })
})

test('a running run pauses when its worktree has another branch checked out', async () => {
  load()
  setRun({ stage: 'review', branch: 'other' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', stage: 'review' })
    expect(autoRun('p', 't')?.reason).toContain("this run's other")
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
  })
})

test("a recovered approval poll clears its error and keeps the wait's reason", async () => {
  vi.useFakeTimers()
  load()
  setRun({ stage: 'mergeGate', status: 'waitingOnYou', reason: 'Stage skipped by you' })
  vi.mocked(ipc.mergeOutcome)
    .mockRejectedValueOnce(new Error('Temporary Git lock'))
    .mockRejectedValueOnce(new Error('Another Git lock'))
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      reason: 'Stage skipped by you',
      gateError: 'Temporary Git lock',
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')?.gateError).toBe('Another Git lock')
    await vi.advanceTimersByTimeAsync(5000)
    expect(autoRun('p', 't')).toMatchObject({
      status: 'waitingOnYou',
      reason: 'Stage skipped by you',
      gateError: undefined,
    })
  })
})

test.each(['stopped', 'exited', 'idle'] as const)(
  'a running merge agent that %s finishes Done when Git shows the merge',
  async (end) => {
    load()
    agent(end === 'idle' ? 'idle' : 'working', 1100)
    setRun({
      stage: 'merge',
      sessionId: 's',
      sessionOwned: true,
      turnSince: 1000,
      observedWorking: true,
      sessionStartedMs: 1000,
    })
    const s = useStore.getState().sessions.s
    useStore.setState({
      sessions: {
        s:
          end === 'stopped'
            ? { ...s, status: { ...s.status!, stopped: true } }
            : end === 'exited'
              ? { ...s, running: false }
              : s,
      },
    })
    vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
      // An owned agent idle at its prompt is stopped with the run; an ended one needs no stop.
      if (end === 'idle') expect(ipc.terminalStop).toHaveBeenCalledWith('s')
      else expect(ipc.terminalStop).not.toHaveBeenCalled()
      vi.mocked(ipc.mergeOutcome).mockResolvedValue('notMerged')
      setRun({
        stage: 'merge',
        runId: 'again',
        sessionId: 's',
        turnSince: 1000,
        observedWorking: true,
        sessionStartedMs: 1000,
      })
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'merge', status: 'paused' })
    })
  },
)

test.each(['closed', 'stopped', 'idle', 'forgotten'] as const)(
  'a %s merge agent checks Git after the user resolves the merge',
  async (state) => {
    load()
    agent('review', 1100)
    setRun({
      stage: 'merge',
      status: 'waitingOnYou',
      waitingFor: 'agentInput',
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
      turnSince: 1100,
    })
    if (state === 'forgotten') useStore.setState({ sessions: {}, serviceConnected: true })
    else if (state === 'idle') agent('idle', 1200)
    else
      useStore.setState({
        sessions: {
          s: {
            ...useStore.getState().sessions.s,
            running: state !== 'closed',
            status: { ...useStore.getState().sessions.s.status!, stopped: state === 'stopped' },
          },
        },
      })
    vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
      expect(ipc.gitReview).not.toHaveBeenCalled()
      expect(jobs.startMerge).not.toHaveBeenCalled()
      // Only an agent still at its prompt is left to stop; a finished run offers no Stop.
      if (state === 'idle') expect(ipc.terminalStop).toHaveBeenCalledWith('s')
      else expect(ipc.terminalStop).not.toHaveBeenCalled()
    })
  },
)

test.each(['notMerged', 'inProgress', 'dirty', 'error'] as const)(
  'a closed merge agent pauses when the Git outcome is %s',
  async (outcome) => {
    load()
    agent('idle', 1200)
    setRun({
      stage: 'merge',
      status: 'waitingOnYou',
      waitingFor: 'agentInput',
      sessionId: 's',
      turnSince: 1100,
    })
    if (outcome === 'error')
      vi.mocked(ipc.mergeOutcome).mockRejectedValue(new Error('Missing tree'))
    else vi.mocked(ipc.mergeOutcome).mockResolvedValue(outcome)
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'merge', status: 'paused' })
      expect(autoRun('p', 't')?.reason).toContain(
        outcome === 'error' ? 'Missing tree' : 'Agent stopped while waiting for input',
      )
    })
  },
)

test.each([true, false])(
  'a kept merge agent finishing its next turn completes Auto (working observed: %s)',
  async (observeWorking) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    vi.mocked(ipc.mergeOutcome).mockResolvedValue('inProgress')
    agent('review', 1100)
    setRun({ stage: 'merge', sessionId: 's', turnSince: 1000 })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        status: 'waitingOnYou',
        waitingFor: 'agentInput',
        turnSince: 1100,
      })
      await vi.advanceTimersByTimeAsync(5000)
      expect(ipc.mergeOutcome).toHaveBeenCalledOnce()
      if (observeWorking) {
        agent('working', 1200)
        await flush()
        expect(autoRun('p', 't')?.status).toBe('running')
      }
      vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
      agent('review', 1300)
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
    })
  },
)

test('unrelated store updates do not rebuild session lifecycle selections', async () => {
  load()
  const records = useStore.getState().sessionRecords
  const scan = vi.spyOn(records, 'flatMap')
  const dispose = followAuto()
  try {
    await flush()
    scan.mockClear()
    for (let i = 0; i < 20; i++) useStore.getState().setMessage(`Output ${i}`)
    await flush()
    expect(scan).not.toHaveBeenCalled()
  } finally {
    dispose()
    scan.mockRestore()
  }
})

test.each(['failed', 'paused'] as const)(
  'skipping a %s fix launch does not accept findings',
  async (status) => {
    load()
    setRun({ stage: 'fix', status, round: 0, reason: 'Launch failed' })
    await skipStage('p', 't')
    expect(autoRun('p', 't')).toMatchObject({ stage: 'review', status: 'running' })
  },
)

test.each(['working', 'review', 'needsInput'] as const)(
  'record-only %s sessions are tracked before hydration',
  async (state) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    load()
    const record = {
      ...plannerRecord(),
      id: 's',
      snapshot: {
        running: true,
        startedMs: 1000,
        status: { stopped: false, agent: { state, sinceMs: 1500, authoritative: true } },
      },
    }
    useStore.setState({ serviceConnected: true, sessionRecords: [record] as never, sessions: {} })
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    setRun({ sessionId: 's', sessionStartedMs: 1000, turnSince: 1100 })
    await withFollower(async () => {
      await flush()
      if (state === 'working')
        expect(autoRun('p', 't')).toMatchObject({ status: 'running', observedWorking: true })
      if (state === 'review')
        expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
      if (state === 'needsInput')
        expect(autoRun('p', 't')).toMatchObject({
          status: 'waitingOnYou',
          waitingFor: 'agentInput',
        })
    })
  },
)

test('record-only sessions still pause when their generation changes', async () => {
  load()
  useStore.setState({
    sessionRecords: [
      { ...plannerRecord(), id: 's', snapshot: { running: true, startedMs: 2000 } },
    ] as never,
  })
  setRun({ sessionId: 's', sessionStartedMs: 1000 })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      reason: 'The tracked session was stopped or relaunched by hand',
    })
  })
})

test('Auto pauses legacy mixed-format findings instead of merging them', async () => {
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue({
    ...findings(),
    text: 'Verdict: issues\n- [low] Minor\n- **src/db.rs:42** [high] Data loss',
    verdict: null,
  })
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'Goal',
      effort: 'standard',
      device: 'codex',
      merge: { mode: 'auto', destinationBranch: 'main' },
    })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'review', status: 'paused' })
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test.each(['mergeGate', 'merge'] as const)(
  'a saved reviewed head at %s cannot bypass missing counts',
  async (stage) => {
    load()
    vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), verdict: null })
    setRun({ stage, reviewedHead: 'abc', merge: { mode: 'auto', destinationBranch: 'main' } })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused' })
      expect(jobs.startMerge).not.toHaveBeenCalled()
    })
  },
)

test('a record without a snapshot waits for hydration instead of reporting a relaunch', async () => {
  load()
  useStore.setState({
    serviceConnected: true,
    sessionRecords: [{ ...plannerRecord(), id: 's', snapshot: null }] as never,
  })
  setRun({ sessionId: 's', sessionStartedMs: 1000 })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: 's' })
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
  })
})

test.each(['refused', 'empty', 'unconfirmed'] as const)(
  'a %s fix launch never accepts findings on Skip, and uses a round only once it may run',
  async (failure) => {
    load()
    const { fixReviewFindings } = await import('./reviewHandoff')
    const { REVIEW_SCOPE } = await import('../types')
    useStore.setState({
      sessionRecords: [
        {
          id: 'reviewer',
          metadata: { projectId: 'p', componentId: REVIEW_SCOPE, branch: 'feature' },
          spec: { cwd: tree.path },
        },
      ] as never,
    })
    if (failure === 'refused')
      vi.mocked(fixReviewFindings).mockRejectedValue(new Error('Launch refused'))
    else
      vi.mocked(fixReviewFindings).mockResolvedValue({
        sessionId: failure === 'empty' ? '' : 'unknown-session',
        requestId: undefined,
        task: 't',
      })
    setRun({ stage: 'fix' })
    await withFollower(async () => {
      await flush()
      expect(fixReviewFindings).toHaveBeenCalledOnce()
      // An unconfirmed launch may have started an agent, so it counts against the budget.
      expect(autoRun('p', 't')).toMatchObject({
        status: 'failed',
        pauseKind: undefined,
        round: failure === 'unconfirmed' ? 1 : 0,
      })
      expect(autoRun('p', 't')?.sessionId).toBeUndefined()
      await skipStage('p', 't')
      expect(autoRun('p', 't')?.stage).toBe('review')
      expect(jobs.startMerge).not.toHaveBeenCalled()
    })
  },
)

test('Auto waits for the user when another agent still holds the worktree a fix needs', async () => {
  load()
  const { fixReviewFindings } = await import('./reviewHandoff')
  const { REVIEW_SCOPE } = await import('../types')
  useStore.setState({
    sessionRecords: [
      {
        id: 'reviewer',
        metadata: { projectId: 'p', componentId: REVIEW_SCOPE, branch: 'feature' },
        spec: { cwd: tree.path },
      },
    ] as never,
  })
  vi.mocked(fixReviewFindings).mockRejectedValue(
    new Error('A Fix agent is still working in this worktree. Wait for it to finish or stop it.'),
  )
  setRun({ stage: 'fix' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser', round: 0 })
  })
})

test('Start proceeds after Stop while a stale drive still waits, which then leaves the new run alone', async () => {
  load()
  let release!: (value: Worktree[]) => void
  vi.mocked(ipc.gitWorktrees).mockReturnValueOnce(
    new Promise<Worktree[]>((resolve) => {
      release = resolve
    }),
  )
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    agent('working', Date.now())
    return 's'
  })
  setRun({ stage: 'review', effort: 'light' })
  await withFollower(async () => {
    await flush()
    expect(ipc.gitWorktrees).toHaveBeenCalledOnce()
    stopAuto('p', 't')
    await startAuto('p', 't', {
      goal: 'Goal',
      effort: 'light',
      merge: { mode: 'ask', destinationBranch: 'main' },
      device: 'codex',
    })
    const started = autoRun('p', 't')!
    expect(started).toMatchObject({ status: 'running', branch: 'feature' })
    release([tree, { ...tree, path: '/p', branch: 'main', current: true }])
    await flush()
    await flush()
    // Only the new run's own drive launches its reviewer.
    expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')?.sessionId).toBe('s')
  })
})

test('a finished fix re-runs failed validation even when the effort skips validation', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const id = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    ahead: true,
    changes: { [id]: [{ path: 'file.txt', kind: 'modified' }] },
    affected: [],
  })
  const report = {
    plan: {
      request: { kind: 'validateChanged' as const, componentIds: [id] },
      sessions: ['check'],
      stages: [],
      skipped: [],
      task: 't',
    },
    results: [{ sessionId: 'check', outcome: 'failed' as const, exitCode: 1 }],
  }
  vi.mocked(ipc.graphActionRun).mockResolvedValue(report as never)
  // A Light run started at Validate, whose failures sent a clean review to Fix.
  setRun({
    stage: 'fix',
    effort: 'light',
    round: 0,
    validationFindings: '[high] Validation failed: check failed (exit 1)',
    sessionId: 's',
    turnSince: 1000,
  })
  agent('review', 1100)
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  await withFollower(async () => {
    await flush()
    await flush()
    expect(ipc.graphActionRun).toHaveBeenCalledOnce()
    const current = autoRun('p', 't')!
    expect(current.stage).not.toBe('mergeGate')
    expect(current.stage).not.toBe('merge')
    expect(current.validationFindings).toContain('[high] Validation failed')
    // Clean findings still don't permit a merge while validation fails.
    expect(reviewDecision(current, findings()).stage).toBe('fix')
    expect(
      mergeableHead(snapshot({ freshness: 'current', findings: findings() }), current),
    ).toBeUndefined()
  })
})

test.each(['review', 'merge'] as const)(
  'Auto follows a manual %s agent after its implementation finishes',
  async (stage) => {
    load()
    agent('review', 1400)
    useStore.setState({
      sessionRecords: [
        {
          id: 'manual',
          metadata: {
            projectId: 'p',
            componentId: stage === 'review' ? '@review' : '@merge',
            kind: 'agent',
          },
          spec: { cwd: stage === 'review' ? tree.path : '/p', merge_source: tree.path },
          snapshot: reviewSession('working', 1500),
        },
      ] as SessionRecord[],
    })
    setRun({
      stage: 'implement',
      sessionId: 's',
      turnSince: 1000,
      sessionOwned: true,
      sessionStartedMs: 1000,
    })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        stage,
        sessionId: 'manual',
        sessionOwned: false,
        turnSince: 1500,
        status: 'running',
      })
      expect(ipc.terminalStop).toHaveBeenCalledWith('s')
      expect(ipc.terminalStop).not.toHaveBeenCalledWith('manual')
      expect(jobs.startReviewAgents).not.toHaveBeenCalled()
      expect(jobs.startMerge).not.toHaveBeenCalled()
    })
  },
)

test.each([false, true])('Resume preserves idle reviewers (multiple: %s)', async (multiple) => {
  load()
  agent('idle', 1400)
  if (multiple)
    useStore.setState({
      sessions: { ...useStore.getState().sessions, lane: reviewSession('idle', 1400) },
    })
  setRun({
    status: 'paused',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1000,
    laneSessions: multiple ? [{ sessionId: 'lane', startedMs: 1000 }] : undefined,
  })
  await resumeAuto('p', 't')
  await withFollower(async () => {
    await flush()
    expect(ipc.terminalStop).not.toHaveBeenCalled()
    expect(jobs.startReviewAgents).not.toHaveBeenCalled()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'review', sessionId: 's' })
  })
})

test('a partially failed round pauses immediately and keeps the successful reviewer tracked', async () => {
  load()
  agent('working', 1400)
  vi.mocked(jobs.startReviewAgents).mockResolvedValue({
    started: [{ sessionId: 's', requestId: 'request-s', lane: 'codex' }],
    round: 'round',
    errors: ['Claude: launch unconfirmed'],
  })
  setRun()
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      sessionId: 's',
      sessionOwned: true,
    })
    expect(autoRun('p', 't')?.reason).toContain('Claude: launch unconfirmed')
    expect(ipc.terminalStop).not.toHaveBeenCalled()
    stopAuto('p', 't')
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  })
})

test.each([false, true])(
  'all reviewer completions must follow their own latest working turn (multiple: %s)',
  async (multiple) => {
    load()
    const sessions = {
      s: reviewSession('working', 2000),
      ...(multiple ? { lane: reviewSession('working', 2100) } : {}),
    }
    useStore.setState({ sessions })
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    setRun({
      sessionId: 's',
      turnSince: 1000,
      launchAtMs: 1000,
      laneSessions: multiple ? [{ sessionId: 'lane', startedMs: 1000 }] : undefined,
    })
    await withFollower(async () => {
      await flush()
      useStore.setState({
        sessions: {
          s: reviewSession('review', multiple ? 2200 : 1500),
          ...(multiple ? { lane: reviewSession('review', 1500) } : {}),
        },
      })
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'review', status: 'running' })
      expect(ipc.reviewRead).not.toHaveBeenCalled()
      useStore.setState({
        sessions: {
          s: reviewSession('review', 2200),
          ...(multiple ? { lane: reviewSession('review', 2300) } : {}),
        },
      })
      await flush()
      expect(autoRun('p', 't')?.stage).toBe('mergeGate')
    })
  },
)

test('Resume re-infers the stage once every tracked reviewer has stopped', async () => {
  load()
  useStore.setState({
    sessions: { s: { running: false, startedMs: 1000 }, lane: { running: false, startedMs: 1000 } },
  })
  setRun({
    status: 'paused',
    effort: 'light',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'review',
    status: 'running',
    sessionId: undefined,
    laneSessions: undefined,
  })
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

const reviewRecord = (id: string, lane: string | null, snapshot: SessionState, requestIds = []) =>
  ({
    id,
    snapshot,
    requestIds,
    metadata: {
      projectId: 'p',
      componentId: '@review',
      kind: 'agent',
      name: `Review ${id}`,
      branch: tree.branch,
      ...(lane ? { lane } : {}),
    },
    spec: { cwd: tree.path },
  }) as unknown as SessionRecord
function loadReviewRound({
  sessions,
  auto,
  findings: report = null,
  records = Object.entries(sessions).map(([id, snapshot]) =>
    reviewRecord(id, id === 's' ? 'codex' : 'claude', snapshot),
  ),
}: {
  sessions: Record<string, SessionState>
  auto: Partial<AutoRun>
  findings?: ReviewFindings | null
  records?: SessionRecord[]
}) {
  load()
  useStore.setState({ sessions, sessionRecords: records })
  vi.mocked(ipc.reviewRead).mockResolvedValue(report)
  setRun(auto)
}
const reviewer = (lane: string | null, finished: boolean, error: string | null = null) => ({
  lane,
  finished,
  verdict: null,
  error,
})
const pausedRound = (laneStartedMs?: number): Partial<AutoRun> => ({
  status: 'paused',
  effort: 'light',
  sessionId: 's',
  sessionOwned: true,
  sessionStartedMs: 1000,
  turnSince: 1000,
  launchAtMs: 1000,
  laneSessions: [{ sessionId: 'lane', startedMs: laneStartedMs ?? 1000 }],
})
const roundFindings = (claude: boolean, codex: boolean): ReviewFindings => ({
  ...findings(),
  reviewedHead: claude && codex ? 'abc' : null,
  verdict: claude && codex ? findings().verdict : null,
  reviewers: [reviewer('claude', claude), reviewer('codex', codex)],
})

test.each(['stopped', 'crashed', 'forgotten'] as const)(
  'Resume reviews again when a reviewer %s before writing, stopping the round it still owns',
  async (failure) => {
    const lane = reviewSession('working')
    if (failure === 'stopped') lane.status!.stopped = true
    if (failure === 'crashed') lane.running = false
    const sessions = { s: reviewSession('review'), ...(failure === 'forgotten' ? {} : { lane }) }
    loadReviewRound({
      sessions,
      auto: pausedRound(),
      findings: roundFindings(false, true),
    })
    await resumeAuto('p', 't')
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
    expect(ipc.terminalStop).not.toHaveBeenCalledWith('lane')
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'review',
      status: 'running',
      sessionId: undefined,
      laneSessions: undefined,
    })
    expect(autoRun('p', 't')?.log.at(-1)?.text).toContain('the review round ended early')
  },
)

test('Resume keeps tracking live reviewers when one that exited had already written', async () => {
  loadReviewRound({
    sessions: { s: { running: false, startedMs: 1000 }, lane: reviewSession('working') },
    auto: pausedRound(),
    findings: roundFindings(false, true),
  })
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  // The live reviewer leads, keeping the ownership it had as a lane.
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'review',
    status: 'running',
    sessionId: 'lane',
    sessionOwned: true,
    sessionStartedMs: 1000,
    launchAtMs: 1000,
    laneSessions: undefined,
  })
})

test('a reviewer whose launch was never confirmed pauses with what to do, and Resume reviews again', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  loadReviewRound({
    sessions: { s: reviewSession('review', 1500) },
    auto: {
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
      turnSince: 1000,
      launchAtMs: 1000,
    },
    findings: {
      ...findings(),
      reviewedHead: null,
      verdict: null,
      reviewers: [reviewer('claude', false, 'Reply lost'), reviewer('codex', true)],
    },
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      reason: 'claude may not have started: Reply lost. Resume to review again',
    })
  })
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  // Standard effort validates the changed work before reviewing it again.
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'validate',
    status: 'running',
    sessionId: undefined,
  })
})

test('only the reviewer an input wait opened counts as stopped when it goes idle', async () => {
  load()
  setRun({
    status: 'waitingOnYou',
    waitingFor: 'agentInput',
    inputSessionId: 'lane',
    sessionId: 's',
    turnSince: 1000,
    launchAtMs: 1000,
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
  // The primary's provider confirms it idle at its prompt; it was never seen working.
  useStore.setState({
    sessions: { s: reviewSession('idle', 1300), lane: reviewSession('needsInput', 1200) },
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'waitingOnYou', inputSessionId: 'lane' })
    // Only the lane resumed: the primary still hasn't been seen working.
    useStore.setState({
      sessions: { s: reviewSession('idle', 1300), lane: reviewSession('working', 1400) },
    })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      laneSessions: [{ sessionId: 'lane', observedWorking: true }],
    })
    expect(autoRun('p', 't')?.observedWorking).toBeFalsy()
    // The waiting reviewer itself going idle is a stop.
    useStore.getState().patchTask('p', 't', {
      auto: {
        ...autoRun('p', 't')!,
        status: 'waitingOnYou',
        waitingFor: 'agentInput',
        inputSessionId: 'lane',
        laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
      },
    })
    useStore.setState({
      sessions: { s: reviewSession('idle', 1300), lane: reviewSession('idle', 1500) },
    })
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
    expect(autoRun('p', 't')?.reason).toContain('stopped while waiting for input')
  })
})

test.each([true, false])(
  'a reviewer whose start time was unreadable is stopped only while its launch is the latest (relaunched: %s)',
  async (relaunchedByHand) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    const codex = useStore.getState().devices[0]
    useStore.setState({ devices: [codex, { ...codex, id: 'claude' }] })
    vi.mocked(jobs.startReviewAgent).mockImplementation(async (_p, request) => {
      useStore.setState({ sessions: { s: reviewSession('working'), lane: { running: true } } })
      return request.lane === 'claude' ? 'lane' : 's'
    })
    vi.mocked(ipc.terminalSnapshot).mockRejectedValue(new Error('Service busy'))
    await withFollower(async () => {
      await startAuto('p', 't', { ...run(), effort: 'light', reviewers: ['codex', 'claude'] })
      await flush()
      expect(autoRun('p', 't')?.laneSessions).toMatchObject([
        { sessionId: 'lane', startedMs: undefined, requestId: 'request-lane' },
      ])
      vi.mocked(awaitSessions.reconcileFreshSessions).mockImplementation(async () => {
        useStore.setState({
          sessionRecords: [
            reviewRecord('lane', 'claude', { running: true }, [
              'request-lane',
              ...(relaunchedByHand ? ['by-hand'] : []),
            ] as never),
          ],
        })
      })
      vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ startedMs: 1200, running: true } as never)
      // Records this window holds may be stale: the stop refreshes them once first.
      useStore.setState({
        sessionRecords: [
          reviewRecord('lane', 'claude', { running: true }, ['request-lane'] as never),
        ],
      })
      vi.mocked(awaitSessions.reconcileFreshSessions).mockClear()
      stopAuto('p', 't')
      await flush()
      expect(awaitSessions.reconcileFreshSessions).toHaveBeenCalledTimes(1)
      if (relaunchedByHand) expect(ipc.terminalStop).not.toHaveBeenCalledWith('lane')
      else expect(ipc.terminalStop).toHaveBeenCalledWith('lane')
    })
  },
)

test('a lane that takes the lead without a start time stays owned through its launch request', async () => {
  const sessions = { s: { running: false, startedMs: 1000 }, lane: reviewSession('working') }
  delete (sessions.lane as Partial<SessionState>).startedMs
  loadReviewRound({
    sessions,
    records: [
      reviewRecord('s', 'codex', sessions.s),
      reviewRecord('lane', 'claude', sessions.lane, ['req-lane'] as never),
    ],
    auto: {
      ...pausedRound(),
      reviewRound: 'round',
      sessionLane: 'codex',
      laneSessions: [{ sessionId: 'lane', requestId: 'req-lane', lane: 'claude' }],
    },
    findings: roundFindings(false, true),
  })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({
    sessionId: 'lane',
    sessionOwned: true,
    sessionStartedMs: undefined,
    sessionRequestId: 'req-lane',
    sessionLane: 'claude',
    reviewRound: 'round',
  })
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ running: true } as never)
  stopAuto('p', 't')
  await flush()
  expect(ipc.terminalStop).toHaveBeenCalledWith('lane')
})

test('a reviewer forgotten after writing its findings does not break the round on Resume', async () => {
  loadReviewRound({
    sessions: { lane: reviewSession('working') },
    auto: {
      ...pausedRound(),
      reviewRound: 'round',
      sessionLane: 'codex',
      laneSessions: [{ sessionId: 'lane', startedMs: 1000, lane: 'claude' }],
    },
    findings: roundFindings(false, true),
  })
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(autoRun('p', 't')).toMatchObject({ stage: 'review', sessionId: 'lane' })
})

test('Resume never stops a reviewer restarted by hand while it checked hooks', async () => {
  const sessions = {
    s: { ...reviewSession('working'), running: false },
    lane: reviewSession('working'),
  }
  loadReviewRound({
    sessions,
    auto: pausedRound(),
  })
  vi.mocked(ipc.agentHooksCheck).mockImplementation(async () => {
    // The user restarts the lane's tile meanwhile: a new generation.
    useStore.setState({
      sessions: { ...useStore.getState().sessions, lane: { ...sessions.lane, startedMs: 5000 } },
    })
    return { installed: true, disabled: false, reporterAvailable: true } as Awaited<
      ReturnType<typeof ipc.agentHooksCheck>
    >
  })
  // It can't be stopped, so Resume asks to close it rather than review beside it.
  await expect(resumeAuto('p', 't')).rejects.toThrow("Close Review lane, which Auto can't tell")
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(autoRun('p', 't')?.status).toBe('paused')
})

test("a review someone else started while paused supersedes Auto's round on Resume", async () => {
  loadReviewRound({
    sessions: { s: reviewSession('review'), lane: reviewSession('review') },
    auto: {
      ...pausedRound(),
      reviewRound: 'round',
      sessionLane: 'codex',
      laneSessions: [{ sessionId: 'lane', startedMs: 1000, lane: 'claude' }],
    },
    // The newer, manual round: a single reviewer whose launch error isn't Auto's.
    findings: {
      ...findings(),
      round: 'manual',
      reviewedHead: null,
      verdict: null,
      reviewers: [reviewer(null, false, 'Reply lost')],
    },
  })
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  expect(ipc.terminalStop).toHaveBeenCalledWith('lane')
  expect(autoRun('p', 't')).toMatchObject({ sessionId: undefined, reviewRound: undefined })
  expect(autoRun('p', 't')?.log.at(-1)?.text).toContain("a newer review replaced Auto's round")
})

test('a reviewer that went idle at its prompt pauses, and Resume reviews again instead of re-pausing', async () => {
  const sessions = { s: reviewSession('idle', 1300) }
  loadReviewRound({
    sessions,
    records: [reviewRecord('s', null, sessions.s)],
    auto: {
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
      turnSince: 1000,
      launchAtMs: 1000,
      observedWorking: true,
    },
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused' })
  })
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: undefined })
})

test('a reviewer that idles once its input wait is no longer open still counts as stopped', async () => {
  load()
  setRun({
    sessionId: 's',
    turnSince: 1000,
    launchAtMs: 1000,
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
  useStore.setState({
    sessions: { s: reviewSession('working', 1100), lane: reviewSession('needsInput', 1200) },
  })
  await withFollower(async () => {
    await flush()
    // Asking for input is part of a turn, so the lane counts as seen working.
    expect(autoRun('p', 't')).toMatchObject({
      status: 'waitingOnYou',
      inputSessionId: 'lane',
      laneSessions: [{ sessionId: 'lane', observedWorking: true }],
    })
    // The wait no longer names it (as after Pause and Resume); then it idles without working.
    useStore.getState().patchTask('p', 't', {
      auto: { ...autoRun('p', 't')!, status: 'running', inputSessionId: undefined },
    })
    useStore.setState({
      sessions: { s: reviewSession('working', 1100), lane: reviewSession('idle', 1400) },
    })
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
    expect(autoRun('p', 't')?.reason).toContain('Resume to review again')
  })
})

test('a review started by someone else during the run pauses at completion instead of judging it', async () => {
  load()
  useStore.setState({ sessions: { s: reviewSession('review', 1500) } })
  vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), round: 'manual' })
  setRun({ sessionId: 's', turnSince: 1000, launchAtMs: 1000, reviewRound: 'round' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'review',
      status: 'paused',
      reason: "A newer review replaced Auto's round; Resume to continue from it",
    })
  })
})

test('Resume waits for the session service and never forgets a known start time', async () => {
  load()
  useStore.setState({ serviceConnected: false, sessions: {} })
  setRun(pausedRound())
  await expect(resumeAuto('p', 't')).rejects.toThrow('Wait for the session service')
  // Connected, but this window hasn't hydrated the sessions yet: records alone vouch for them.
  const record = (id: string) => reviewRecord(id, null, null as unknown as SessionState)
  useStore.setState({ serviceConnected: true, sessionRecords: [record('s'), record('lane')] })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    laneSessions: [{ sessionId: 'lane', startedMs: 1000 }],
  })
})

test.each([
  ['the slot runs another terminal', `Codex: Error: ${TERMINAL_RUNNING}`, 'paused'],
  ['its conversation runs elsewhere', 'Codex: Conversation is already running', 'failed'],
  [
    'a merge agent holds the worktree',
    `Codex: Error: ${WORKTREE_BUSY} by “Merge feature → main”; stop it there first`,
    'paused',
  ],
] as const)('a review launch refused because %s', async (_name, error, status) => {
  load()
  vi.mocked(jobs.startReviewAgents).mockRejectedValue(new Error(error))
  setRun()
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')?.status).toBe(status)
    expect(autoRun('p', 't')?.pauseKind).toBe(status === 'paused' ? 'needsUser' : undefined)
    if (error.includes(TERMINAL_RUNNING))
      expect(autoRun('p', 't')?.reason).toBe('Close the current agent in this slot, then Resume')
    if (error.includes(WORKTREE_BUSY))
      expect(autoRun('p', 't')?.reason).toBe(
        `${WORKTREE_BUSY} by “Merge feature → main”; stop it there first, then Resume`,
      )
  })
})

const inputWaitRound = (): Partial<AutoRun> => ({
  status: 'waitingOnYou',
  waitingFor: 'agentInput',
  inputSessionId: 's',
  effort: 'light',
  sessionId: 's',
  sessionOwned: true,
  sessionStartedMs: 1000,
  sessionLane: 'claude',
  reviewRound: 'round',
  turnSince: 1000,
  launchAtMs: 1000,
  observedWorking: true,
  laneSessions: [{ sessionId: 'lane', startedMs: 1000, lane: 'codex' }],
})

test('a reviewer that exits after writing during an input wait is settled, and the round completes', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  // The other reviewer wrote its findings and exited without reporting the end of its turn.
  const exited = { ...reviewSession('working', 1100), running: false }
  useStore.setState({ sessions: { s: reviewSession('needsInput', 1200), lane: exited } })
  vi.mocked(ipc.reviewRead).mockResolvedValue(roundFindings(false, true))
  setRun(inputWaitRound())
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'waitingOnYou',
      inputSessionId: 's',
      laneSessions: undefined,
    })
    // The user answers; the waiting reviewer works and finishes.
    useStore.setState({ sessions: { s: reviewSession('working', 1500) } })
    await flush()
    expect(autoRun('p', 't')?.status).toBe('running')
    vi.mocked(ipc.reviewRead).mockResolvedValue(roundFindings(true, true))
    useStore.setState({ sessions: { s: reviewSession('review', 1600) } })
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('mergeGate')
  })
})

test('Pause during the findings check of a failed reviewer is kept', async () => {
  load()
  const exited = { ...reviewSession('working', 1100), running: false }
  // The round is complete: one reviewer finished its turn, the other wrote and exited.
  useStore.setState({ sessions: { s: reviewSession('review', 1300), lane: exited } })
  let answer!: (findings: ReviewFindings) => void
  vi.mocked(ipc.reviewRead).mockReturnValue(new Promise((resolve) => (answer = resolve)))
  setRun({
    ...inputWaitRound(),
    status: 'running',
    waitingFor: undefined,
    inputSessionId: undefined,
  })
  await withFollower(async () => {
    await flush()
    pauseAuto('p', 't')
    answer(roundFindings(true, true))
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      reason: 'Paused by you',
      laneSessions: [{ sessionId: 'lane' }],
    })
    expect(ipc.terminalStop).not.toHaveBeenCalled()
  })
})

test('Resume of a superseded round stops only what Auto owns and follows the newer review', async () => {
  // The newer review relaunched the lane's slot; Auto's own reviewer still runs.
  loadReviewRound({
    sessions: {
      s: reviewSession('review'),
      lane: { ...reviewSession('working', 3000), startedMs: 5000 },
    },
    auto: {
      ...pausedRound(),
      reviewRound: 'round',
      sessionLane: 'codex',
      laneSessions: [{ sessionId: 'lane', startedMs: 1000, lane: 'claude' }],
    },
    findings: {
      ...findings(),
      round: 'manual',
      reviewedHead: null,
      verdict: null,
      reviewers: [reviewer('claude', false)],
    },
  })
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  expect(ipc.terminalStop).not.toHaveBeenCalledWith('lane')
  // The newer review's working reviewer is followed, not owned.
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'review',
    status: 'running',
    sessionId: 'lane',
    sessionOwned: false,
    reviewRound: undefined,
  })
})

test('the in-place form reloads only once the base it was judged from may change', async () => {
  const { reviewBaseMoved } = await import('./auto')
  load()
  const folder = { ...tree, path: '/p', branch: 'main', current: true }
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, folder])
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main'])
  const preview = await autoSnapshot(
    'p',
    null,
    run({ merge: { mode: 'ask', destinationBranch: '' } }),
  )
  expect(preview.inPlace).toBe(true)
  const judged = {
    task: null,
    path: preview.source.path,
    inputs: preview.baseInputs,
    head: preview.base,
  }
  vi.mocked(ipc.planRead).mockClear()
  expect(await reviewBaseMoved('p', judged)).toBe(false)
  // A new commit leaves the base's inputs as they were, but moves the HEAD the form shows.
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, { ...folder, head: 'def' }])
  expect(await reviewBaseMoved('p', { ...judged, head: undefined })).toBe(false)
  expect(await reviewBaseMoved('p', judged)).toBe(true)
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, folder])
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main', 'feature'])
  expect(await reviewBaseMoved('p', judged)).toBe(true)
  vi.mocked(ipc.gitBranches).mockResolvedValue(['main'])
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, { ...folder, branch: 'feature' }])
  expect(await reviewBaseMoved('p', judged)).toBe(true)
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([tree, folder])
  // Attaching the project folder as a worktree with a base gives it something to review against.
  useStore
    .getState()
    .setTasks([
      ...useStore.getState().tasks,
      { ...useStore.getState().tasks[0], id: 'f', worktree: '/p', branch: 'main', base: 'develop' },
    ])
  expect(await reviewBaseMoved('p', judged)).toBe(true)
  expect(ipc.planRead).not.toHaveBeenCalled()
})

test('findings that left out untracked files stay current but never merge automatically', () => {
  const clean = findings()
  const current = run({ stage: 'review' })
  expect(mergeableHead(snapshot({ freshness: 'current', findings: clean }), current)).toBe(
    tree.head,
  )
  const uncovered = { ...clean, uncovered: true }
  // Still current, so the run moves on to the merge gate rather than reviewing again.
  expect(reviewDecision(current, uncovered).stage).toBe('mergeGate')
  expect(
    mergeableHead(snapshot({ freshness: 'current', findings: uncovered }), current),
  ).toBeUndefined()
})

test('Auto offers integration setup for a missing saved Codex hook source', async () => {
  load()
  const { setHookSource } = await import('./agentHooks')
  const { checkAutoHooks, AutoHooksRequired } = await import('./auto')
  setHookSource('codex', '/gone/hooks.json')
  vi.mocked(ipc.agentProvider).mockResolvedValueOnce('codex')
  vi.mocked(ipc.agentHooksCheck).mockRejectedValueOnce(new Error('No such directory'))
  const error = await checkAutoHooks(useStore.getState().devices[0].id).catch((e) => e)
  expect(error).toBeInstanceOf(AutoHooksRequired)
  expect(error.provider).toBe('codex')
  expect(error.message).toContain('Install Agent status integration')
  expect(ipc.agentHooksCheck).toHaveBeenCalledWith('codex', '/gone/hooks.json')
})

test('Auto accepts an OpenCode local model, whose status plugin needs no setup', async () => {
  load()
  const { checkAutoHooks } = await import('./auto')
  vi.mocked(ipc.agentProvider).mockResolvedValueOnce('opencode')
  // Core `agent_hooks::inspect` for OpenCode.
  vi.mocked(ipc.agentHooksCheck).mockResolvedValueOnce({
    provider: 'opencode',
    source: '',
    defaultSource: null,
    reporter: '',
    installed: true,
    disabled: false,
    reporterAvailable: true,
    reportingSessions: 0,
    guidance: [],
  })
  expect(await checkAutoHooks(useStore.getState().devices[0].id)).toBe('opencode')
})

test('plan marks remain compatible with paused runs saved before proposal timestamps', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  const proposal = { version: 1, plan: '# Same proposal', assignments: [] }
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '', cut: false })
  vi.mocked(ipc.proposalRead).mockResolvedValue(proposal)
  const planning = run({ stage: 'plan', status: 'paused' })
  const old = await autoSnapshot('p', 't', planning)
  const { fnv1a } = await import('./hash')
  const legacy = JSON.stringify(['', proposal])
  expect(old.planMark).toBe(`${legacy.length}:${fnv1a(legacy).toString(16)}`)
  // Timestamp metadata may be serialized first by a newer backend.
  vi.mocked(ipc.proposalRead).mockResolvedValue({ savedMs: 10000, ...proposal })
  const current = await autoSnapshot('p', 't', planning)
  expect(current.planMark).toBe(old.planMark)
  expect(inferStage(current, { ...planning, planMark: old.planMark }).stage).toBe('plan')
  vi.mocked(ipc.proposalRead).mockResolvedValue({
    ...proposal,
    plan: '# New proposal',
    savedMs: 10001,
  })
  const changed = await autoSnapshot('p', 't', planning)
  expect(inferStage(changed, { ...planning, planMark: old.planMark }).stage).toBe('implement')
})

test.each(['reset', 'threshold', 'disable'] as const)(
  'usage gate pauses before parallel reviewers launch and rechecks on resume (%s)',
  async (resume) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    const codex = useStore.getState().devices[0]
    useStore.setState({
      devices: [
        codex,
        { ...codex, id: 'claude', name: 'Claude', command: 'claude', adapter: 'claude' },
      ],
    })
    vi.mocked(ipc.agentProvider).mockImplementation(async (d) =>
      d.adapter === 'claude' ? 'claude' : 'codex',
    )
    const data = {
      claude: {
        provider: 'claude' as const,
        fiveHour: null,
        weekly: { usedPercent: 96, resetsAtMs: 2000, windowMinutes: 10080 },
        observedMs: 1000,
      },
      codex: null,
      claudeCapture: { installed: true, chained: null, source: '/settings.json' },
      antigravity: null,
      muse: null,
      opencode: null,
      errors: {},
    }
    vi.mocked(ipc.usageRead).mockResolvedValue(data)
    vi.mocked(jobs.startReviewAgent).mockImplementation(async (_p, request) => {
      useStore.setState({
        sessions: { s: reviewSession('working'), lane: reviewSession('working') },
      })
      return request.lane === 'claude' ? 'lane' : 's'
    })
    await withFollower(async () => {
      await startAuto('p', 't', { ...run(), effort: 'light', reviewers: ['codex', 'claude'] })
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', stage: 'review' })
      expect(autoRun('p', 't')?.reason).toMatch(/^Claude weekly limit is 96% used; resets /)
      // Codex reviews in the same round but has usage left.
      expect(autoRun('p', 't')?.usageWait?.providers).toEqual(['claude'])
      expect(jobs.startReviewAgents).not.toHaveBeenCalled()
      if (resume === 'reset') vi.setSystemTime(2000)
      else
        useStore.getState().setUsageSettings({
          ...useStore.getState().usageSettings,
          ...(resume === 'disable' ? { gateAuto: false } : { pausePercent: 100 }),
        })
      await resumeAuto('p', 't')
      await flush()
      expect(jobs.startReviewAgents).toHaveBeenCalledTimes(1)
      expect(jobs.startReviewAgent).toHaveBeenCalledTimes(2)
    })
  },
)

test.each([false, true])(
  'launching an inactive worktree requires background permission (%s)',
  async (background) => {
    load()
    useStore.getState().setActiveTask(null, true)
    const settings = {
      goal: 'Background goal',
      effort: 'light' as const,
      device: 'codex',
      background,
      merge: { mode: 'ask' as const, destinationBranch: 'main' },
    }
    if (background) {
      await startAuto('p', 't', settings)
      expect(autoRun('p', 't')).toMatchObject({ status: 'running', background: true })
    } else {
      await expect(startAuto('p', 't', settings)).rejects.toThrow('The task changed')
      expect(autoRun('p', 't')).toBeNull()
    }
    expect(useStore.getState().activeTask).toBeNull()
  },
)

test('a background run starts a review in an inactive project tab without changing the UI', async () => {
  load()
  setRun({ background: true })
  useStore.getState().loadProject({
    projectId: 'q',
    root: '/q',
    name: 'Q',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    useStore.setState({ sessions: { 'bg-review': { running: true, startedMs: Date.now() } } })
    return 'bg-review'
  })
  await withFollower(async () => {
    await flush()
    expect(jobs.startReviewAgent).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'p' }),
      expect.objectContaining({ worktree: '/p/feature', branch: 'feature' }),
      expect.anything(),
      expect.any(String),
      expect.anything(),
    )
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: 'bg-review' })
    expect(useStore.getState().project?.id).toBe('q')
    expect(useStore.getState().activeTask).toBeNull()
  })
})

test('a run paused only because its worktree was hidden goes on when the user switches back', async () => {
  load()
  setRun()
  useStore.getState().setActiveTask(null, true)
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'inactive' })
    useStore.getState().setActiveTask('t')
    await flush()
    expect(autoRun('p', 't')?.status).not.toBe('paused')
    expect(autoRun('p', 't')?.pauseKind).toBeUndefined()
  })
})

test('the busy refusals Auto waits on match the backend’s text', () => {
  // Pinned beside `ACTION_RUNNING` and `ENVIRONMENT_STOPPING` in `actions.rs`.
  expect(ACTION_BUSY).toEqual([
    'Another environment start or validation is',
    'An environment is still stopping',
  ])
})

test('validation waits for another worktree’s action instead of pausing for a Resume', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const id = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    ahead: true,
    changes: { [id]: [{ path: 'file.txt', kind: 'modified' }] },
    affected: [],
  })
  vi.mocked(ipc.graphActionRun).mockRejectedValue(
    new Error(
      'Another environment start or validation is still running in task x; retry when it finishes',
    ),
  )
  setRun({ stage: 'validate' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'validate', status: 'running' })
    expect(autoRun('p', 't')?.reason).toContain('another worktree')
    // One that never clears, such as a hung environment start, pauses for the user in the end.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'validate', status: 'paused' })
    expect(autoRun('p', 't')?.reason).toContain("Validation couldn't run")
  })
})

test('validation waits on its own worktree’s graph action, then pauses once it never ends', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ stage: 'validate' })
  useStore.getState().patchTask('p', 't', { graphActionBusy: true })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'validate', status: 'running' })
    expect(autoRun('p', 't')?.reason).toBe('Waiting for another graph action to finish')
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'validate', status: 'paused' })
    expect(autoRun('p', 't')?.reason).toContain("another graph action hasn't finished")
  })
})

test('foreground runs pause as inactive and a user Pause replaces that reason', async () => {
  load()
  setRun()
  useStore.getState().setActiveTask(null, true)
  const dispose = followAuto()
  try {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'inactive',
      pausedMs: expect.any(Number),
    })
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    pauseAuto('p', 't')
    expect(autoRun('p', 't')).toMatchObject({ pauseKind: 'user', reason: 'Paused by you' })
    dispose()
    await resumeAuto('p', 't')
    expect(autoRun('p', 't')).toMatchObject({ pauseKind: undefined, pausedMs: undefined })
  } finally {
    dispose()
  }
})

test('service disconnection waits without pausing and reconnect continues driving', async () => {
  load()
  setRun({ sessionId: 's' })
  agent('working', 2000)
  useStore.setState({ serviceConnected: false })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      sessionId: 's',
    })
    expect(ipc.reviewRead).not.toHaveBeenCalled()
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    useStore.setState({ serviceConnected: true })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', observedWorking: true })
    expect(autoRun('p', 't')?.pauseKind).toBeUndefined()
  })
})

test('a background planner continues while a sibling worktree hands off to Build', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  setRun({ stage: 'implement', background: true, planMark: 'accepted' })
  useStore.getState().setActiveTask(null, true)
  useStore.getState().patchTask('p', null, {
    auto: run({
      runId: 'second',
      stage: 'plan',
      background: true,
      merge: { mode: 'ask', destinationBranch: 'feature' },
    }),
  })
  mockScopePlannerLaunch()
  const { implementPlannerPlan } = await import('./planHandoff')
  let finish!: () => void
  vi.mocked(implementPlannerPlan).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ sessionId: 'implementation', requestId: 'r' })
      }),
  )
  await withFollower(async () => {
    try {
      await flush()
      expect(implementPlannerPlan).toHaveBeenCalledOnce()
      expect(awaitSessions.startTerminal).toHaveBeenCalledWith(
        '@plan',
        'codex',
        null,
        'p',
        expect.anything(),
      )
      expect(autoRun('p', null)).toMatchObject({ status: 'running', plannerTurn: true })
    } finally {
      finish()
      await flush()
    }
  })
})

test.each(['agentInput', undefined] as const)(
  'a disconnect preserves a user wait instead of making it resumable (%s)',
  async (waitingFor) => {
    load()
    setRun({
      status: 'waitingOnYou',
      stage: waitingFor ? 'review' : 'mergeGate',
      waitingFor,
      sessionId: waitingFor ? 's' : undefined,
    })
    useStore.setState({ serviceConnected: false })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')?.status).toBe('waitingOnYou')
      expect(autoRun('p', 't')?.pauseKind).toBeUndefined()
    })
  },
)

test('a partial launch failure cannot replace a user pause made while reviewers started', async () => {
  load()
  let finish!: () => void
  vi.mocked(jobs.startReviewAgents).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve({
            started: [{ sessionId: 's', requestId: 'r', lane: null }],
            round: 'round',
            errors: ['Other reviewer failed'],
          })
      }),
  )
  setRun()
  await withFollower(async () => {
    await flush()
    expect(jobs.startReviewAgents).toHaveBeenCalledOnce()
    pauseAuto('p', 't')
    agent('working', 1400)
    finish()
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'user',
      reason: 'Paused by you',
      sessionId: 's',
    })
  })
})

test.each([false, true])(
  'a start does not adopt another worktree’s planner (background: %s)',
  async (background) => {
    load()
    vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
    const record = plannerRecord()
    record.metadata.task = '_worktree_main'
    mockScopePlannerLaunch()
    useStore.setState({ sessionRecords: [record], sessions: { s: reviewSession('working', 1500) } })
    useStore
      .getState()
      .patchTask('p', null, { auto: run({ runId: 'owner', stage: 'plan', sessionId: 's' }) })
    await startAuto('p', 't', {
      goal: 'Another goal',
      effort: 'light',
      device: 'codex',
      background,
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      stage: 'plan',
    })
    expect(autoRun('p', 't')?.sessionId).toBeUndefined()
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        status: 'running',
        plannerTurn: true,
      })
      expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    })
  },
)

test('rebuilding controllers keeps a sibling handoff and planner independent', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  setRun({ stage: 'implement', background: true, planMark: 'accepted' })
  useStore.getState().setActiveTask(null, true)
  useStore.getState().patchTask('p', null, {
    auto: run({
      runId: 'next',
      stage: 'plan',
      background: true,
      merge: { mode: 'ask', destinationBranch: 'feature' },
    }),
  })
  mockScopePlannerLaunch()
  const { implementPlannerPlan } = await import('./planHandoff')
  vi.mocked(implementPlannerPlan).mockResolvedValue({ sessionId: 'implementation', requestId: 'r' })
  await withFollower(async () => {
    await flush()
    expect(implementPlannerPlan).toHaveBeenCalledOnce()
    expect(vi.mocked(implementPlannerPlan).mock.calls[0][4]).toMatchObject({
      projectId: 'p',
      task: 't',
    })
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    expect(autoRun('p', null)).toMatchObject({ status: 'running', plannerTurn: true })
  })
})

test.each(['preset', 'destination', 'base', 'branch'] as const)(
  'invalid %s pauses for user action instead of automatic retry',
  async (problem) => {
    load()
    const stage = problem === 'destination' ? 'merge' : 'review'
    setRun({ stage, merge: { mode: 'auto', destinationBranch: 'main' } })
    if (problem === 'preset') useStore.setState({ devices: [] })
    if (problem === 'destination')
      setRun({ stage, merge: { mode: 'auto', destinationBranch: 'missing' } })
    if (problem === 'base') {
      vi.mocked(ipc.gitBranches).mockResolvedValue(['feature'])
      vi.mocked(ipc.gitWorktrees).mockResolvedValue([{ ...tree, current: true }])
      useStore
        .getState()
        .setTasks(useStore.getState().tasks.map((t) => ({ ...t, base: 'feature' })))
    }
    if (problem === 'branch') vi.mocked(ipc.gitWorktrees).mockResolvedValue([])
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser' })
      const { autoAttentionItems } = await import('./attention')
      expect(autoAttentionItems(useStore.getState()).map((item) => item.task)).toContain('t')
    })
  },
)

test('an inactive run without a planner releases its reservation to a background run', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  let finish!: (value: Worktree[]) => void
  vi.mocked(ipc.gitWorktrees).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  setRun({ stage: 'plan', planMark: 'initial' })
  await withFollower(async () => {
    await flush()
    useStore.getState().setActiveTask(null, true)
    useStore.getState().patchTask('p', null, {
      auto: run({
        runId: 'next',
        stage: 'plan',
        background: true,
        merge: { mode: 'ask', destinationBranch: 'feature' },
      }),
    })
    vi.mocked(awaitSessions.startTerminal).mockImplementation(async (_component, _device, task) => {
      const { plannerSessionId } = await import('../types')
      const sid = plannerSessionId('codex', 'p', task ?? null)
      useStore.setState({ sessions: { [sid]: { running: true, startedMs: Date.now() } } })
      return 'request'
    })
    finish([tree, { ...tree, path: '/p', branch: 'main', current: true }])
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'inactive' })
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    expect(autoRun('p', null)?.status).toBe('running')
  })
})

test('a paused implementation handoff preserves its plan while a sibling planner runs', async () => {
  load()
  setRun({ stage: 'implement', planMark: 'ready', status: 'paused', pauseKind: 'inactive' })
  useStore.getState().setActiveTask(null, true)
  useStore.getState().patchTask('p', null, {
    auto: run({
      runId: 'next',
      stage: 'plan',
      background: true,
      merge: { mode: 'ask', destinationBranch: 'feature' },
    }),
  })
  mockScopePlannerLaunch()
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', null)).toMatchObject({
      status: 'running',
      plannerTurn: true,
    })
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
  })
})

test.each([false, true])(
  'a sibling handoff does not reserve this worktree’s planner (background: %s)',
  async (background) => {
    load()
    vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
    useStore.getState().patchTask('p', null, {
      auto: run({ runId: 'owner', stage: 'implement', planMark: 'ready', status: 'paused' }),
    })
    // The owner cleared sessionId when it advanced to Implement, but still holds the shared plan.
    useStore.setState({
      sessionRecords: [plannerRecord()],
      sessions: { s: reviewSession('working', 1500) },
    })
    await startAuto('p', 't', {
      goal: 'Another goal',
      effort: 'light',
      device: 'codex',
      background,
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', stage: 'plan' })
    expect(autoRun('p', 't')?.sessionId).toBe('s')
    expect(autoRun('p', null)?.stage).toBe('implement')
  },
)

test('disconnect during a snapshot waits for reconciliation before launching', async () => {
  load()
  let finish!: (value: Worktree[]) => void
  vi.mocked(ipc.gitWorktrees).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve
    }),
  )
  setRun()
  await withFollower(async () => {
    await flush()
    useStore.setState({ serviceConnected: false })
    finish([tree, { ...tree, path: '/p', branch: 'main', current: true }])
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running' })
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
      agent('working', 1500)
      return 's'
    })
    useStore.setState({ serviceConnected: true })
    await flush()
    expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: 's' })
  })
})

test.each(['implement', 'fix'] as const)(
  'a disconnected, unconfirmed %s launch fails and never launches twice on reconnect',
  async (stage) => {
    load()
    const { implementPlannerPlan } = await import('./planHandoff')
    const { fixReviewFindings } = await import('./reviewHandoff')
    const launch = stage === 'implement' ? implementPlannerPlan : fixReviewFindings
    useStore.setState({ sessionRecords: [reviewRecord('reviewer', null, reviewSession('review'))] })
    vi.mocked(launch).mockResolvedValue({ sessionId: 'started', requestId: 'request', task: 't' })
    vi.mocked(awaitSessions.reconcileFreshSessions).mockImplementation(async () => {
      useStore.setState({ serviceConnected: false })
      throw new Error('Connection lost while confirming the launch')
    })
    setRun({ stage })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'failed', pauseKind: undefined })
      useStore.setState({ serviceConnected: true })
      await flush()
      expect(launch).toHaveBeenCalledOnce()
    })
  },
)

test.each([true, false])(
  'a snapshot error pauses as interrupted (service connected: %s)',
  async (connected) => {
    load()
    vi.mocked(ipc.gitWorktrees).mockImplementation(async () => {
      useStore.setState({ serviceConnected: connected })
      throw new Error('Temporary Git or IPC failure')
    })
    setRun()
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'interrupted' })
      expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    })
  },
)

test('disconnect before dispatch preserves the planner reservation and implementation handoff', async () => {
  load()
  agent('review', 1500)
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Finished plan', cut: false })
  setRun({
    stage: 'plan',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1100,
    planMark: 'old',
    plannerTurn: true,
  })
  const unsubscribe = useStore.subscribe(() => {
    if (autoRun('p', 't')?.stage === 'implement') {
      unsubscribe()
      useStore.setState({ serviceConnected: false, sessions: {} })
    }
  })
  const { implementPlannerPlan } = await import('./planHandoff')
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'implement',
      status: 'running',
      sessionId: undefined,
      plannerTurn: true,
    })
    expect(implementPlannerPlan).not.toHaveBeenCalled()
    vi.mocked(implementPlannerPlan).mockImplementation(async () => {
      useStore.setState({ sessions: { implementation: { running: true, startedMs: 2000 } } })
      return { sessionId: 'implementation', requestId: 'request' }
    })
    useStore.setState({ serviceConnected: true })
    await flush()
    expect(implementPlannerPlan).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      sessionId: 'implementation',
      plannerTurn: false,
    })
  })
})

test('validation finished during a disconnect is saved and never reruns after reconnect', async () => {
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const componentId = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    changes: { [componentId]: [{ path: 'file.txt', kind: 'modified' }] },
    affected: [],
  })
  const report = {
    plan: {
      request: { kind: 'validateChanged' as const, componentIds: [componentId] },
      sessions: ['check'],
      stages: [],
      skipped: [],
      task: 't',
    },
    results: [{ sessionId: 'check', outcome: 'failed' as const, exitCode: 1 }],
  }
  vi.mocked(ipc.graphActionRun).mockImplementation(async () => {
    useStore.setState({ serviceConnected: false })
    return report
  })
  setRun({ stage: 'validate' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      stage: 'review',
      validation: [report],
      validationFindings: expect.stringContaining('[high] Validation failed'),
    })
    expect(jobs.startReviewAgent).not.toHaveBeenCalled()
    vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
      agent('working', 2000)
      return 's'
    })
    useStore.setState({ serviceConnected: true })
    await flush()
    expect(ipc.graphActionRun).toHaveBeenCalledOnce()
    expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
  })
})

test.each(['user', 'needsUser', 'interrupted', 'restored', 'inactive'] as const)(
  'a %s pause before a planner launches holds no turn',
  async (pauseKind) => {
    load()
    vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
    setRun({ stage: 'plan', status: 'paused', pauseKind, planMark: 'legacy-initial-mark' })
    useStore.getState().setActiveTask(null, true)
    await startAuto('p', null, {
      ...run({ stage: 'plan' }),
      background: true,
      goal: 'Next task',
      merge: { mode: 'ask', destinationBranch: 'feature' },
    })
    expect(autoRun('p', null)?.planMark).toBeUndefined()
    vi.mocked(awaitSessions.startTerminal).mockImplementation(async (_component, _device, task) => {
      const { plannerSessionId } = await import('../types')
      useStore.setState({
        sessions: {
          [plannerSessionId('codex', 'p', task ?? null)]: { running: true, startedMs: 2000 },
        },
      })
      return 'request'
    })
    await withFollower(async () => {
      await flush()
      expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
      expect(autoRun('p', null)).toMatchObject({ status: 'running', plannerTurn: true })
    })
  },
)

test('restoring and resuming a handoff preserves its scope while a sibling planner continues', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Owner plan', cut: false })
  const { restoredAuto } = await import('./autoRestore')
  useStore.getState().patchTask('p', 't', {
    auto: restoredAuto(
      run({ stage: 'implement', background: true, plannerTurn: true, planMark: 'owner' }),
    )!,
  })
  useStore.getState().setActiveTask(null, true)
  useStore.getState().patchTask('p', null, {
    auto: run({
      runId: 'later',
      stage: 'plan',
      background: true,
      planMark: 'initial',
      plannerTurn: false,
      merge: { mode: 'ask', destinationBranch: 'feature' },
    }),
  })
  const { implementPlannerPlan } = await import('./planHandoff')
  let finish!: () => void
  vi.mocked(implementPlannerPlan).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => {
          useStore.setState({ sessions: { implementation: { running: true, startedMs: 2000 } } })
          resolve({ sessionId: 'implementation', requestId: 'request' })
        }
      }),
  )
  vi.mocked(awaitSessions.startTerminal).mockImplementation(async (_component, _device, task) => {
    const { plannerSessionId } = await import('../types')
    useStore.setState({
      sessions: {
        ...useStore.getState().sessions,
        [plannerSessionId('codex', 'p', task ?? null)]: { running: true, startedMs: 3000 },
      },
    })
    return 'request'
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', null)).toMatchObject({
      status: 'running',
      plannerTurn: true,
    })
    await resumeAuto('p', 't')
    expect(autoRun('p', 't')?.runId).not.toBe('run')
    expect(autoRun('p', 't')?.plannerTurn).toBe(true)
    await flush()
    expect(implementPlannerPlan).toHaveBeenCalledOnce()
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    finish()
    await flush()
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    expect(autoRun('p', null)).toMatchObject({ status: 'running', plannerTurn: true })
  })
})

test.each([
  [false, false, 'follow'],
  [false, true, 'stay'],
  [true, false, 'stay'],
  [true, true, 'stay'],
] as const)(
  'fix presentation for background %s and Simple %s is %s',
  async (background, chatMode, presentation) => {
    load()
    useStore.setState({
      chatMode,
      sessionRecords: [reviewRecord('reviewer', null, reviewSession('review'))],
    })
    const { fixReviewFindings } = await import('./reviewHandoff')
    vi.mocked(fixReviewFindings).mockImplementation(async () => {
      agent('working', 2000)
      return { sessionId: 's', requestId: 'request', task: 't' }
    })
    setRun({ stage: 'fix', background })
    await withFollower(async () => {
      await flush()
      expect(vi.mocked(fixReviewFindings).mock.calls[0][3]).toBe(presentation)
    })
  },
)

test('a refused planner launch acquires no turn or plan fingerprint', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(awaitSessions.startTerminal).mockRejectedValue(new Error(TERMINAL_RUNNING))
  setRun({ stage: 'plan' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'needsUser',
      plannerTurn: false,
      planMark: undefined,
    })
  })
})

test('optional scanners reserve the planner and hand completed reports to one planner', async () => {
  vi.useFakeTimers()
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  const providers = await import('./orchestration')
  const sessions = await import('./sessions')
  let scanning = {
    id: 'scan',
    kind: 'scan',
    state: 'running',
    jobs: [],
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.createProviderRun).mockImplementation(async (...args) => {
    scanning = { ...scanning, id: args[7]! }
    return scanning
  })
  vi.mocked(providers.driveProviderRuns).mockImplementation(async () => [scanning])
  vi.mocked(providers.providerRuns).mockImplementation(async () => [scanning])
  vi.mocked(providers.controlProviderRun).mockImplementation(async () => scanning)
  await withFollower(async () => {
    await startAuto('p', 't', {
      goal: 'Investigate first',
      effort: 'standard',
      device: 'codex',
      scanners: ['codex'],
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'scan', plannerTurn: true })
    expect(sessions.startTerminal).not.toHaveBeenCalled()
    scanning = { ...scanning, state: 'complete' }
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(sessions.startTerminal).toHaveBeenCalledWith(
      '@plan',
      'codex',
      't',
      'p',
      expect.objectContaining({ scanRound: scanning.id, kickoff: { kind: 'plan' } }),
    )
    expect(autoRun('p', 't')?.plannerTurn).toBe(true)
  })
})

test.each([false, true])(
  'Resume reconciles scan creation after failure (record saved: %s)',
  async (saved) => {
    vi.useFakeTimers()
    load()
    const providers = await import('./orchestration')
    let scanning: import('./orchestration').ProviderRun | undefined
    vi.mocked(providers.providerRuns).mockImplementation(async () => (scanning ? [scanning] : []))
    vi.mocked(providers.driveProviderRuns).mockImplementation(async () =>
      scanning ? [scanning] : [],
    )
    vi.mocked(providers.controlProviderRun).mockImplementation(async (_projectId, _id, control) => {
      if (!scanning) throw new Error('The provider run is missing')
      scanning = { ...scanning, state: control.kind === 'pause' ? 'paused' : 'running' }
      return scanning
    })
    vi.mocked(providers.createProviderRun).mockImplementation(async (...args) => {
      if (saved || vi.mocked(providers.createProviderRun).mock.calls.length > 1)
        scanning = {
          id: args[7]!,
          kind: 'scan',
          state: 'running',
          jobs: [],
        } as unknown as import('./orchestration').ProviderRun
      if (vi.mocked(providers.createProviderRun).mock.calls.length === 1)
        throw new Error('Temporary creation failure')
      return scanning!
    })
    setRun({ stage: 'scan', scanners: ['codex'] })
    await withFollower(async () => {
      await flush()
      const scanRound = autoRun('p', 't')?.scanRound
      expect(scanRound).toBeTruthy()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', stage: 'scan' })
      await resumeAuto('p', 't')
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'running', stage: 'scan', scanRound })
      expect(scanning).toMatchObject({ id: scanRound, state: 'running' })
      expect(providers.createProviderRun).toHaveBeenCalledTimes(saved ? 1 : 2)
      for (const args of vi.mocked(providers.createProviderRun).mock.calls)
        expect(args[7]).toBe(scanRound)
    })
  },
)

test('a coordinated implementation cannot skip or infer its way past unfinished integration', async () => {
  vi.useFakeTimers()
  load()
  const providers = await import('./orchestration')
  const building = {
    id: 'build',
    state: 'running',
    kind: 'implementation',
    jobs: [{ state: 'complete' }],
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.driveProviderRuns).mockResolvedValue([building])
  vi.mocked(providers.providerRuns).mockResolvedValue([building])
  setRun({
    stage: 'implement',
    implementationRun: 'build',
    workers: ['codex'],
    sessionId: 's',
    status: 'paused',
  })
  await expect(skipStage('p', 't')).rejects.toThrow('Every assignment must be integrated')
  await resumeAuto('p', 't')
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'implement', status: 'running' })
    expect(ipc.graphActionRun).not.toHaveBeenCalled()
    expect(jobs.startReviewAgents).not.toHaveBeenCalled()
  })
})

test.each(['pause', 'stop'] as const)(
  '%s during scan creation controls the late run',
  async (action) => {
    load()
    const providers = await import('./orchestration')
    let finish!: () => void
    let created = false
    vi.mocked(providers.providerRuns).mockResolvedValue([])
    vi.mocked(providers.createProviderRun).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => {
            created = true
            resolve({} as import('./orchestration').ProviderRun)
          }
        }),
    )
    vi.mocked(providers.controlProviderRun).mockImplementation(async () => {
      if (!created) throw new Error('The provider run is missing')
      return {} as import('./orchestration').ProviderRun
    })
    setRun({ stage: 'scan', scanners: ['codex'] })
    await withFollower(async () => {
      await flush()
      expect(providers.createProviderRun).toHaveBeenCalledOnce()
      const id = autoRun('p', 't')!.scanRound
      if (action === 'pause') pauseAuto('p', 't')
      else stopAuto('p', 't')
      await flush()
      vi.mocked(providers.controlProviderRun).mockClear()
      finish()
      await flush()
      expect(providers.controlProviderRun).toHaveBeenCalledExactlyOnceWith('p', id, {
        kind: action,
      })
      expect(providers.driveProviderRuns).not.toHaveBeenCalled()
      expect(autoRun('p', 't')?.status).toBe(action === 'pause' ? 'paused' : 'stopped')
    })
  },
)

test.each([undefined, 'current'])(
  'Resume recovers only the reserved implementation (launch: %s)',
  async (implementationLaunch) => {
    load()
    const providers = await import('./orchestration')
    const build = (id: string, state: 'complete' | 'paused') =>
      ({
        id,
        state,
        kind: 'implementation',
        task: 't',
        goal: 'Goal',
        jobs: [],
      }) as unknown as import('./orchestration').ProviderRun
    vi.mocked(providers.providerRuns).mockResolvedValue([
      build('historical', 'complete'),
      build('unrelated', 'paused'),
      build('current', 'paused'),
    ])
    vi.mocked(ipc.planRead).mockResolvedValue({ text: 'New accepted plan', cut: false })
    vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
    setRun({ stage: 'implement', status: 'failed', workers: ['codex'], implementationLaunch })
    await resumeAuto('p', 't')
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'implement',
      status: 'running',
    })
    expect(autoRun('p', 't')?.implementationRun).toBe(implementationLaunch)
    if (implementationLaunch)
      expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'current', { kind: 'resume' })
    else expect(providers.controlProviderRun).not.toHaveBeenCalled()
  },
)

test('a failed coordinated launch saves its identity before handoff and recovers it on Resume', async () => {
  load()
  const providers = await import('./orchestration')
  const { implementPlannerPlan } = await import('./planHandoff')
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: 'Plan', cut: false })
  let building: import('./orchestration').ProviderRun
  vi.mocked(implementPlannerPlan).mockImplementation(async (...args) => {
    const id = args[4]!.providerRunId!
    expect(autoRun('p', 't')?.implementationLaunch).toBe(id)
    building = {
      id,
      kind: 'implementation',
      task: 't',
      goal: 'Goal',
      state: 'paused',
      jobs: [],
    } as unknown as import('./orchestration').ProviderRun
    throw new Error('Builder launch unconfirmed')
  })
  vi.mocked(providers.providerRuns).mockImplementation(async () => [building])
  vi.mocked(providers.driveProviderRuns).mockImplementation(async () => [building])
  vi.mocked(providers.controlProviderRun).mockImplementation(async () => {
    building = { ...building, state: 'running' }
    return building
  })
  setRun({ stage: 'implement', workers: ['codex'] })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')?.status).toBe('failed')
    await resumeAuto('p', 't')
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'implement',
      status: 'running',
      implementationRun: building!.id,
    })
    expect(implementPlannerPlan).toHaveBeenCalledOnce()
  })
})

test('a timed resume waits for its deadline and resumes once', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ status: 'paused', pauseKind: 'user' })
  scheduleAutoResume('p', 't', 6000)
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
    expect(autoRun('p', 't')?.log.filter((l) => l.text.startsWith('Resumed:'))).toHaveLength(1)
  })
})
test('cancel and manual pause prevent an overdue schedule from resuming', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  for (const cancel of [cancelAutoResume, pauseAuto, stopAuto]) {
    setRun({ status: 'paused', pauseKind: 'user' })
    scheduleAutoResume('p', 't', 2000)
    cancel('p', 't')
    vi.setSystemTime(3000)
    await withFollower(flush)
    expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
    expect(autoRun('p', 't')?.log.some((l) => l.text.startsWith('Resumed:'))).toBe(false)
    vi.setSystemTime(1000)
  }
})
test('scheduled resume waits for service connection and cancels on auth failure', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ status: 'paused', pauseKind: 'user' })
  scheduleAutoResume('p', 't', 2000)
  useStore.setState({ serviceConnected: false })
  vi.setSystemTime(3000)
  const auth = await import('./providerAuth')
  vi.mocked(auth.requireDeviceAuth).mockRejectedValue(new Error('Sign in required'))
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')?.resumeTrigger).toBeDefined()
    useStore.setState({ serviceConnected: true })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'needsUser',
      reason: 'Error: Sign in required',
    })
    expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
    expect(auth.requireDeviceAuth).toHaveBeenCalledWith(
      expect.anything(),
      'p',
      't',
      undefined,
      false,
    )
  })
})
test('usage wait can opt in, and a time schedule takes precedence', () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ status: 'paused', pauseKind: 'usage', usageWait: { providers: ['codex'], atMs: 2000 } })
  setAutoUsageResume('p', 't', true)
  expect(autoRun('p', 't')?.resumeTrigger).toEqual({ kind: 'usage', atMs: 2000 })
  scheduleAutoResume('p', 't', 3000)
  setAutoUsageResume('p', 't', false)
  expect(autoRun('p', 't')?.resumeTrigger).toEqual({ kind: 'time', atMs: 3000 })
  expect(() => scheduleAutoResume('p', 't', 999)).toThrow('future')
})
test('cancellation during scheduled authentication prevents a resume', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ status: 'paused', pauseKind: 'user' })
  scheduleAutoResume('p', 't', 2000)
  vi.setSystemTime(3000)
  let release!: () => void
  const auth = await import('./providerAuth')
  vi.mocked(auth.requireDeviceAuth).mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  await withFollower(async () => {
    await flush()
    cancelAutoResume('p', 't')
    release()
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
    expect(autoRun('p', 't')?.log.some((l) => l.text.startsWith('Resumed:'))).toBe(false)
  })
})

test.each([false, true])(
  'usage reset scheduling refreshes and retains extended deadlines (autonomous=%s)',
  async (autonomous) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    const codex = useStore.getState().devices[0]
    useStore.setState({
      devices: [codex, { ...codex, id: 'claude', command: 'claude', adapter: 'claude' }],
    })
    vi.mocked(ipc.agentProvider).mockImplementation(async (d) =>
      d.adapter === 'claude' ? 'claude' : 'codex',
    )
    const data = {
      claude: {
        provider: 'claude' as const,
        fiveHour: null,
        weekly: { usedPercent: 96, resetsAtMs: 6000, windowMinutes: 10080 },
        observedMs: 1000,
      },
      codex: {
        provider: 'codex' as const,
        weekly: null,
        fiveHour: { usedPercent: 96, resetsAtMs: 3000, windowMinutes: 300 },
        observedMs: 1000,
      },
      claudeCapture: { installed: true, chained: null, source: '/settings.json' },
      antigravity: null,
      muse: null,
      opencode: null,
      errors: {},
    }
    vi.mocked(ipc.usageRead).mockResolvedValue(data)
    vi.mocked(jobs.startReviewAgent).mockImplementation(async (_p, request) => {
      useStore.setState({
        sessions: { s: reviewSession('working'), lane: reviewSession('working') },
      })
      return request.lane === 'claude' ? 'lane' : 's'
    })
    await withFollower(async () => {
      await startAuto('p', 't', {
        ...run(),
        effort: 'light',
        resumeOnUsageReset: true,
        autonomous,
        reviewers: ['codex', 'claude'],
      })
      await flush()
      expect(autoRun('p', 't')?.resumeTrigger).toEqual({ kind: 'usage', atMs: 6000 })
      expect(jobs.startReviewAgents).not.toHaveBeenCalled()
      data.claude.weekly.resetsAtMs = 11000
      await vi.advanceTimersByTimeAsync(5000)
      expect(autoRun('p', 't')?.resumeTrigger).toEqual({ kind: 'usage', atMs: 11000 })
      expect(autoRun('p', 't')?.usageWait?.atMs).toBe(11000)
      expect(jobs.startReviewAgents).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(5000)
      await flush()
      expect(jobs.startReviewAgents).toHaveBeenCalledTimes(1)
      expect(jobs.startReviewAgent).toHaveBeenCalledTimes(2)
      expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
    })
  },
)

test.each([
  ['a newer reading under the limit', 20, 1500, true],
  ['a newer reading still at the limit', 100, 1500, false],
  ['a reading from before the pause', 20, 500, false],
  ['no reading', null, 0, false],
  ['a newer reading without the waited window', 20, 1500, false, 'fiveHour'],
  ['a wait saved without its windows', 20, 1500, false, null],
] as const)(
  'a usage wait ends before its reset time on %s',
  async (_name, percent, observedMs, resumes, waited: 'weekly' | 'fiveHour' | null = 'weekly') => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    load()
    const data = {
      claude: null,
      codex:
        percent === null
          ? null
          : {
              provider: 'codex' as const,
              fiveHour: null,
              // A limit reset lowers usage without moving the window's reset time.
              weekly: { usedPercent: percent, resetsAtMs: 100_000, windowMinutes: 10080 },
              observedMs,
            },
      claudeCapture: { installed: false, chained: null, source: '/settings.json' },
      antigravity: null,
      muse: null,
      opencode: null,
      errors: {},
    }
    vi.mocked(ipc.usageRead).mockResolvedValue(data)
    useUsage.setState({ usage: data, error: null })
    setRun({
      status: 'paused',
      pauseKind: 'usage',
      pausedMs: 1000,
      resumeOnUsageReset: true,
      usageWait: {
        providers: ['codex'],
        atMs: 100_000,
        ...(waited ? { windows: [{ provider: 'codex', key: waited }] } : {}),
      },
      resumeTrigger: { kind: 'usage', atMs: 100_000 },
    })
    try {
      await withFollower(async () => {
        await flush()
        await flush()
      })
      if (resumes) {
        expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
        expect(autoRun('p', 't')?.log.filter((l) => l.text.startsWith('Resumed:'))).toHaveLength(1)
      } else {
        expect(autoRun('p', 't')?.status).toBe('paused')
        expect(autoRun('p', 't')?.resumeTrigger).toEqual({ kind: 'usage', atMs: 100_000 })
      }
    } finally {
      useUsage.setState({ usage: null, error: null })
    }
  },
)

test.each([false, true])(
  'cancelling a pending usage refresh leaves Auto paused (autonomous=%s)',
  async (autonomous) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    setRun({
      status: 'paused',
      pauseKind: 'usage',
      autonomous,
      resumeOnUsageReset: true,
      usageWait: { providers: ['codex'], atMs: 500 },
      resumeTrigger: { kind: 'usage', atMs: 500 },
    })
    const empty = await ipc.usageRead()
    let resolve!: (data: typeof empty) => void
    vi.mocked(ipc.usageRead).mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    await withFollower(async () => {
      await flush()
      cancelAutoResume('p', 't')
      resolve(empty)
      await flush()
      expect(autoRun('p', 't')?.status).toBe('paused')
      expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
    })
  },
)

test.each([false, true])(
  'overdue schedules respect background permission (%s)',
  async (background) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    setRun({ status: 'paused', pauseKind: 'user', background })
    scheduleAutoResume('p', 't', 2000)
    const { restoredAuto } = await import('./autoRestore')
    setRun(restoredAuto(autoRun('p', 't'))!)
    useStore.getState().setActiveTask(null, true)
    vi.setSystemTime(3000)
    await withFollower(async () => {
      await flush()
      if (!background) {
        expect(autoRun('p', 't')?.resumeTrigger).toBeDefined()
        expect(autoRun('p', 't')?.status).toBe('paused')
        useStore.getState().setActiveTask('t')
        await flush()
      }
      expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
      expect(autoRun('p', 't')?.log.filter((l) => l.text.startsWith('Resumed:'))).toHaveLength(1)
    })
  },
)

function autonomousPlanner(patch: Partial<AutoRun> = {}) {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ ahead: false, changes: {}, affected: [] })
  agent('review', 1200)
  useStore.setState({
    sessions: { s: { ...useStore.getState().sessions.s, generation: 7 } },
  })
  setRun({
    autonomous: true,
    stage: 'plan',
    effort: 'light',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1000,
    launchAtMs: 1000,
    ...patch,
  })
  vi.mocked(ipc.terminalPrompt).mockResolvedValue(undefined)
}

test.each([false, true])(
  'autonomous recovery saves a plan and respects automatic merge=%s',
  async (automatic) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    autonomousPlanner({ merge: { mode: automatic ? 'auto' : 'ask', destinationBranch: 'main' } })
    const { implementPlannerPlan } = await import('./planHandoff')
    vi.mocked(implementPlannerPlan).mockImplementation(async () => {
      agent('working', 2200)
      return { sessionId: 's', requestId: 'implement-request' }
    })
    await withFollower(async () => {
      await flush()
      expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
      expect(ipc.terminalPrompt).toHaveBeenCalledWith(
        's',
        7,
        expect.stringContaining('Resolve your question'),
      )
      expect(autoRun('p', 't')?.recovery?.attempts).toBe(1)
      // The prompt goes out under this window's authority, which is handed back afterwards.
      // Without taking it from a window someone uses for that terminal.
      expect(ipc.terminalAttach).toHaveBeenCalledWith('s', false)
      expect(vi.mocked(ipc.terminalAttach).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(ipc.terminalPrompt).mock.invocationCallOrder[0],
      )
      expect(ipc.terminalDetach).toHaveBeenCalledWith('s')
      vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Saved plan', cut: false })
      agent('working', 2100)
      await flush()
      agent('review', 2150)
      await flush()
      await vi.advanceTimersByTimeAsync(5000)
      await flush()
      expect(implementPlannerPlan).toHaveBeenCalledOnce()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'implement', autonomous: true })
      expect(autoRun('p', 't')?.recovery).toBeUndefined()
    })
  },
)

test('recovery prompts are deduplicated across polling and restart bookkeeping', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  autonomousPlanner()
  await withFollower(async () => {
    await flush()
    await vi.advanceTimersByTimeAsync(10000)
    expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
    const { restoredAuto } = await import('./autoRestore')
    const restored = restoredAuto(autoRun('p', 't'))!
    expect(restored.recovery).toEqual(autoRun('p', 't')?.recovery)
    // The same confirmed prompt is never submitted again even after a new follower starts.
    useStore
      .getState()
      .patchTask('p', 't', { auto: { ...restored, status: 'running', restartPending: false } })
    await flush()
    expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
  })
})

test('three interrupted agents with unchanged artifacts exhaust recovery; relaunching is not progress', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  autonomousPlanner()
  useStore.setState({ sessions: { s: { running: false, startedMs: 1000 } } })
  vi.mocked(awaitSessions.startTerminal).mockImplementation(async () => {
    const sid = (await import('../types')).plannerSessionId('codex', 'p', 't')
    useStore.setState({ sessions: { [sid]: { running: false, startedMs: Date.now() } } })
    return 'request'
  })
  await withFollower(async () => {
    await flush()
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(5000)
      await flush()
    }
    expect(awaitSessions.startTerminal).toHaveBeenCalledTimes(3)
    expect(autoRun('p', 't')).toMatchObject({ status: 'failed', recovery: { attempts: 3 } })
    expect(autoRun('p', 't')?.reason).toContain('Recovery budget exhausted')
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test.each(['needsInput', 'approval', 'foreign', 'relaunched', 'branch'] as const)(
  'autonomous recovery leaves %s blocked without sending a continuation',
  async (blocker) => {
    autonomousPlanner()
    if (blocker === 'needsInput') agent('needsInput', 1300)
    if (blocker === 'approval') {
      const s = useStore.getState().sessions.s
      useStore.setState({
        sessions: {
          s: {
            ...s,
            status: { ...s.status!, agent: { ...s.status!.agent!, approvalPending: true } },
          },
        },
      })
    }
    if (blocker === 'foreign') setRun({ ...autoRun('p', 't'), sessionOwned: false })
    if (blocker === 'relaunched')
      useStore.setState({ sessions: { s: { running: true, startedMs: 5000 } } })
    if (blocker === 'branch') {
      setRun({ ...autoRun('p', 't'), branch: 'feature' })
      vi.mocked(ipc.gitWorktrees).mockResolvedValue([{ ...tree, branch: 'different' }])
    }
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser' })
      expect(ipc.terminalPrompt).not.toHaveBeenCalled()
      expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
    })
  },
)

test.each(['pause', 'stop'] as const)(
  '%s during recovery reconciliation cancels pending actions',
  async (action) => {
    autonomousPlanner()
    let finish!: () => void
    vi.mocked(awaitSessions.reconcileFreshSessions).mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
    )
    await withFollower(async () => {
      await flush()
      if (action === 'pause') pauseAuto('p', 't')
      else stopAuto('p', 't')
      finish()
      await flush()
      expect(autoRun('p', 't')?.status).toBe(action === 'pause' ? 'paused' : 'stopped')
      expect(ipc.terminalPrompt).not.toHaveBeenCalled()
      expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
    })
  },
)

test('a refused continuation becomes an explicit pause and is never blindly retried', async () => {
  autonomousPlanner()
  vi.mocked(ipc.terminalPrompt).mockRejectedValue(new Error('Terminal is not at a ready prompt'))
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser' })
    expect(autoRun('p', 't')?.reason).toContain('not confirmed')
    expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
  })
})

test('a serialized continuation refusal appears in the pause reason', async () => {
  autonomousPlanner()
  const { terminalPrompt } = await vi.importActual<typeof ipc>('./ipc')
  vi.mocked(ipc.terminalPrompt).mockImplementationOnce(terminalPrompt)
  vi.mocked(invoke).mockRejectedValueOnce({
    message: 'The agent is not at a ready prompt',
    uncertain: false,
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'needsUser',
      reason: 'Recovery continuation was not confirmed: The agent is not at a ready prompt',
    })
    expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
  })
})

test('an uncertain continuation pauses with a delivery warning and is not resent on Resume', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  autonomousPlanner()
  const { terminalPrompt } = await vi.importActual<typeof ipc>('./ipc')
  vi.mocked(ipc.terminalPrompt).mockImplementationOnce(terminalPrompt)
  vi.mocked(invoke).mockRejectedValueOnce(new Error('IPC channel closed'))
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'needsUser',
      reason:
        'Recovery continuation was not confirmed: The continuation may have been delivered. Inspect the agent before resuming. IPC channel closed',
    })
    await resumeAuto('p', 't')
    await vi.advanceTimersByTimeAsync(5000)
    expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
  })
})

test.each([false, true])(
  'autonomous fix budget exhaustion ends the run with merge=%s',
  async (automatic) => {
    load()
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ high: 1 }))
    const settings = run({
      autonomous: true,
      effort: 'light',
      round: 1,
      merge: { mode: automatic ? 'auto' : 'ask', destinationBranch: 'main' },
    })
    expect(reviewDecision(settings, findings({ high: 1 }))).toMatchObject({
      status: 'failed',
      waitingFor: 'fixBudget',
    })
    setRun({ ...settings, stage: 'fix' })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')?.status).toBe('failed')
      expect(jobs.startMerge).not.toHaveBeenCalled()
      const { fixReviewFindings } = await import('./reviewHandoff')
      expect(fixReviewFindings).not.toHaveBeenCalled()
    })
  },
)

test('High allows lower findings through only on a covered, current review', () => {
  const settings = run({
    merge: { mode: 'auto', destinationBranch: 'main' },
    overrides: { severityFloor: 'high', validate: false },
  })
  const reviewed = findings({ medium: 2, low: 1 })
  const current = snapshot({ freshness: 'current', findings: reviewed })
  expect(mergeableHead(current, settings)).toBe('abc')
  expect(mergeableHead(current, { ...settings, validationFindings: 'failed' })).toBeUndefined()
  for (const blocked of [
    findings({ high: 1 }),
    findings({ critical: 1 }),
    { ...reviewed, truncated: true },
    { ...reviewed, uncovered: true },
    { ...reviewed, verdict: null },
    { ...reviewed, reviewedHead: 'old' },
  ]) {
    expect(mergeableHead({ ...current, findings: blocked }, settings)).toBeUndefined()
  }
})

test('failed or outdated validation cannot authorize an automatic merge', () => {
  const current = snapshot({ freshness: 'current', findings: findings() })
  const settings = run({ autonomous: true, merge: { mode: 'auto', destinationBranch: 'main' } })
  expect(mergeableHead(current, settings)).toBeUndefined()
  expect(inferStage(current, settings).stage).toBe('validate')
  expect(
    mergeableHead(current, { ...settings, validation: [], validationHead: 'old' }),
  ).toBeUndefined()
  expect(
    mergeableHead(current, {
      ...settings,
      validation: [],
      validationHead: 'abc',
      validationFindings: 'Failed tests',
    }),
  ).toBeUndefined()
  expect(mergeableHead(current, { ...settings, validation: [], validationHead: 'abc' })).toBe('abc')
})

test('autonomous work continues in an inactive worktree while its project is open', async () => {
  load()
  setRun({ autonomous: true, stage: 'plan' })
  mockScopePlannerLaunch()
  useStore.getState().setActiveTask(null, true)
  await withFollower(async () => {
    await flush()
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')?.status).toBe('running')
    expect(useStore.getState().activeTask).toBeNull()
  })
})

test('startup reconciles and resumes an active autonomous run once', async () => {
  autonomousPlanner({ status: 'paused', pauseKind: 'restored', restartPending: true })
  agent('working', 1500)
  useStore.setState({
    sessionRecords: [
      {
        id: 's',
        metadata: { projectId: 'p', componentId: '@plan', task: 't', kind: 'agent' },
        spec: { cwd: tree.path },
        snapshot: null,
      } as SessionRecord,
    ],
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', restartPending: false })
    expect(awaitSessions.reconcileFreshSessions).toHaveBeenCalledOnce()
    expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
  })
})

test.each(['user', 'needsUser', 'usage', 'scheduled'] as const)(
  'autonomous startup preserves a %s pause',
  async (pauseKind) => {
    load()
    setRun({ autonomous: true, status: 'paused', pauseKind, stage: 'plan' })
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind })
      expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
    })
  },
)

test.each(['future', 'overdue', 'cancelled'] as const)(
  'autonomous startup respects a %s schedule',
  async (schedule) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    setRun({
      autonomous: true,
      status: 'paused',
      stage: 'plan',
      pauseKind: 'scheduled',
      resumeTrigger: { kind: 'time', atMs: schedule === 'overdue' ? 500 : 5000 },
    })
    mockScopePlannerLaunch()
    vi.mocked(ipc.gitReview).mockResolvedValue({ ahead: false, changes: {}, affected: [] })
    if (schedule === 'cancelled') cancelAutoResume('p', 't')
    await withFollower(async () => {
      await flush()
      if (schedule !== 'overdue') expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
      if (schedule === 'future') await vi.advanceTimersByTimeAsync(5000)
      if (schedule === 'cancelled') await vi.advanceTimersByTimeAsync(10000)
      await flush()
      if (schedule === 'cancelled') expect(autoRun('p', 't')?.status).toBe('paused')
      else {
        expect(autoRun('p', 't')?.status).toBe('running')
        expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
      }
    })
  },
)

test.each(['missing', 'invalid'] as const)(
  'autonomous review recovers a %s artifact and advances only after a clean review',
  async (artifact) => {
    vi.useFakeTimers()
    vi.setSystemTime(50000)
    load()
    useStore.setState({ sessions: { s: { running: false, startedMs: 1000 } } })
    setRun({
      autonomous: true,
      effort: 'light',
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
      sessionLane: null,
      turnSince: 1000,
      launchAtMs: 1000,
      reviewRound: 'round',
      merge: { mode: 'auto', destinationBranch: 'main' },
    })
    if (artifact === 'invalid')
      vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), verdict: null })
    vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
      agent('working', 51000)
      return 's'
    })
    await withFollower(async () => {
      await flush()
      expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
      expect(autoRun('p', 't')).toMatchObject({
        status: 'running',
        stage: 'review',
        recovery: { attempts: 1 },
      })
      expect(jobs.startMerge).not.toHaveBeenCalled()
      vi.mocked(ipc.reviewRead).mockResolvedValue({ ...findings(), startedMs: 50001 })
      agent('review', 52000)
      await flush()
      await vi.advanceTimersByTimeAsync(5000)
      await flush()
      expect(jobs.startMerge).toHaveBeenCalledOnce()
    })
  },
)

test('Pause while recovery is stopping an owned agent prevents relaunch', async () => {
  autonomousPlanner()
  useStore.setState({
    sessions: { s: { ...useStore.getState().sessions.s, generation: undefined } },
  })
  let finish!: () => void
  vi.mocked(ipc.terminalStop).mockReturnValue(
    new Promise<void>((resolve) => {
      finish = resolve
    }),
  )
  await withFollower(async () => {
    await flush()
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
    pauseAuto('p', 't')
    finish()
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'user',
      recovery: { attempts: 1, pending: false },
    })
    expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
  })
})

test('startup reconciliation refuses a session relaunched by other work', async () => {
  autonomousPlanner({ status: 'paused', pauseKind: 'restored', restartPending: true })
  useStore.setState({ sessions: { s: { running: true, startedMs: 9000 } } })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'needsUser',
      restartPending: false,
    })
    expect(ipc.terminalStop).not.toHaveBeenCalled()
    expect(ipc.terminalPrompt).not.toHaveBeenCalled()
    expect(awaitSessions.startTerminal).not.toHaveBeenCalled()
  })
})

test('validation of the same HEAD does not cover subsequent uncommitted edits', () => {
  const settings = run({
    merge: { mode: 'auto', destinationBranch: 'main' },
    validation: [],
    validationHead: 'abc',
    validationMark: 'before-edit',
  })
  const changed = snapshot({ freshness: 'current', findings: findings(), workMark: 'after-edit' })
  expect(mergeableHead(changed, settings)).toBeUndefined()
  expect(inferStage(changed, settings)).toMatchObject({ stage: 'validate', status: 'running' })
})

test.each(['light', 'standard'] as const)(
  'an interrupted automatic merge retains its reviewed commit (%s)',
  async (effort) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    load()
    useStore.setState({ sessions: { s: { running: false, startedMs: 1000 } } })
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    const settings = run({
      autonomous: true,
      effort,
      stage: 'merge',
      ownershipId: 'owner',
      reviewedHead: 'abc',
      merge: { mode: 'auto', destinationBranch: 'main' },
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
      validation: [],
      validationHead: 'abc',
    })
    const current = await autoSnapshot('p', 't', settings)
    setRun({ ...settings, validationMark: current.workMark })
    await withFollower(async () => {
      await flush()
      await flush()
      expect(jobs.startMerge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          request: expect.objectContaining({ expectedSourceHead: 'abc' }),
          auto: expect.objectContaining({ cleanup: undefined, ownershipId: 'owner' }),
        }),
      )
      expect(autoRun('p', 't')).toMatchObject({
        stage: 'merge',
        reviewedHead: 'abc',
        recovery: { attempts: 1 },
      })
    })
  },
)

test.each(['head', 'findings'] as const)(
  'an interrupted automatic merge rechecks changed %s before retrying',
  async (changed) => {
    load()
    useStore.setState({ sessions: { s: { running: false, startedMs: 1000 } } })
    vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    setRun({
      autonomous: true,
      effort: 'light',
      stage: 'merge',
      reviewedHead: 'abc',
      merge: { mode: 'auto', destinationBranch: 'main' },
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
    })
    vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
      agent('working', Date.now())
      return 's'
    })
    const hooks = await ipc.agentHooksCheck('codex')
    vi.mocked(ipc.agentHooksCheck).mockImplementationOnce(async () => {
      if (changed === 'head')
        vi.mocked(ipc.gitWorktrees).mockResolvedValue([
          { ...tree, head: 'new-commit' },
          { ...tree, path: '/p', branch: 'main', current: true },
        ])
      else vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ high: 1 }))
      return hooks
    })
    await withFollower(async () => {
      await flush()
      await flush()
      expect(jobs.startMerge).not.toHaveBeenCalled()
      expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'review', reviewedHead: undefined })
    })
  },
)

test('automatic merge rechecks review inputs after asynchronous hook preflight', async () => {
  load()
  setRun({
    autonomous: true,
    effort: 'light',
    stage: 'merge',
    reviewedHead: 'abc',
    merge: { mode: 'auto', destinationBranch: 'main' },
  })
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  let release!: (result: Awaited<ReturnType<typeof ipc.agentHooksCheck>>) => void
  vi.mocked(ipc.agentHooksCheck).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    agent('working', Date.now())
    return 's'
  })
  await withFollower(async () => {
    await flush()
    vi.mocked(ipc.gitWorktrees).mockResolvedValue([
      { ...tree, head: 'new-commit' },
      { ...tree, path: '/p', branch: 'main', current: true },
    ])
    release({ installed: true, disabled: false, reporterAvailable: true } as Awaited<
      ReturnType<typeof ipc.agentHooksCheck>
    >)
    await flush()
    expect(jobs.startMerge).not.toHaveBeenCalled()
    expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'review', reviewedHead: undefined })
  })
})

test('a source change caught by merge preparation returns autonomous execution to review', async () => {
  load()
  setRun({
    autonomous: true,
    effort: 'light',
    stage: 'merge',
    reviewedHead: 'abc',
    merge: { mode: 'auto', destinationBranch: 'main' },
  })
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  vi.mocked(jobs.startMerge).mockRejectedValue(
    new Error('The source changed since review; review again before merging'),
  )
  vi.mocked(jobs.startReviewAgent).mockImplementation(async () => {
    agent('working', Date.now())
    return 's'
  })
  await withFollower(async () => {
    await flush()
    await flush()
    expect(jobs.startMerge).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ expectedSourceHead: 'abc' }),
        auto: expect.objectContaining({ cleanup: undefined, ownershipId: 'run' }),
      }),
    )
    expect(jobs.startReviewAgent).toHaveBeenCalledOnce()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'review',
      status: 'running',
      reviewedHead: undefined,
    })
  })
})

test('Pause while startup reconciliation fails preserves the explicit pause', async () => {
  autonomousPlanner({ status: 'paused', pauseKind: 'restored', restartPending: true })
  let reject!: (e: Error) => void
  vi.mocked(awaitSessions.reconcileFreshSessions).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail
    }),
  )
  await withFollower(async () => {
    await flush()
    pauseAuto('p', 't')
    reject(new Error('Session connection lost'))
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'user',
      reason: 'Paused by you',
      restartPending: false,
    })
  })
})

async function autonomousScan() {
  load()
  const providers = await import('./orchestration')
  const current = {
    id: 'scan',
    kind: 'scan',
    state: 'paused',
    sealed: false,
    jobs: [
      {
        id: 'job',
        requestId: 'request',
        sessionId: null,
        state: 'failed',
        report: null,
        instructions: 'Inspect',
        error: 'Missing submission',
      },
    ],
    error: 'Missing submission',
    coordinator: null,
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.providerRuns).mockImplementation(async () => [current])
  vi.mocked(providers.driveProviderRuns).mockImplementation(async () => [current])
  vi.mocked(providers.controlProviderRun).mockImplementation(async (_p, _id, control) => {
    if (control.kind === 'retry' || control.kind === 'continueJob') {
      current.state = 'running'
      current.jobs[0].state = 'running'
      if (control.kind === 'retry') current.jobs[0].requestId += '-retry'
    }
    if (control.kind === 'pause') current.state = 'paused'
    if (control.kind === 'stop') current.state = 'stopped'
    return current
  })
  setRun({
    autonomous: true,
    stage: 'scan',
    scanRound: 'scan',
    scanners: ['codex'],
    effort: 'light',
  })
  return { providers, current }
}

test('autonomous scanner recovery preserves reports and continues to planning', async () => {
  vi.useFakeTimers()
  const { providers, current } = await autonomousScan()
  mockScopePlannerLaunch()
  await withFollower(async () => {
    await flush()
    expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'scan', {
      kind: 'retry',
      job: 'job',
    })
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'scan',
      recovery: { attempts: 1, pending: false },
    })
    current.state = 'complete'
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('plan')
    expect(awaitSessions.startTerminal).toHaveBeenCalledOnce()
  })
})

test('scanner relaunches without changed reports exhaust the same persisted stage budget', async () => {
  vi.useFakeTimers()
  const { providers, current } = await autonomousScan()
  await withFollower(async () => {
    await flush()
    for (let i = 0; i < 3; i++) {
      current.state = 'paused'
      current.jobs[0].state = 'failed'
      await vi.advanceTimersByTimeAsync(5000)
      await flush()
    }
    expect(
      vi.mocked(providers.controlProviderRun).mock.calls.filter((call) => call[2].kind === 'retry'),
    ).toHaveLength(3)
    expect(autoRun('p', 't')).toMatchObject({ status: 'failed', recovery: { attempts: 3 } })
  })
})

test.each(['prompt', 'uncertain prompt', 'permission', 'foreign'] as const)(
  'provider recovery respects an owned %s',
  async (condition) => {
    const { providers, current } = await autonomousScan()
    current.jobs[0].sessionId = 's'
    agent(condition === 'permission' ? 'needsInput' : 'review', 1200)
    useStore.setState({
      sessions: { s: { ...useStore.getState().sessions.s, generation: 7 } },
      sessionRecords: [
        {
          id: 's',
          requestIds: [condition === 'foreign' ? 'someone-else' : 'request'],
          metadata: { projectId: 'p', componentId: '@scan', kind: 'agent', task: 't' },
          spec: { cwd: tree.path },
          snapshot: null,
        } as SessionRecord,
      ],
    })
    vi.mocked(ipc.terminalPrompt).mockResolvedValue(undefined)
    if (condition === 'uncertain prompt')
      vi.mocked(ipc.terminalPrompt).mockRejectedValueOnce(
        Object.assign(new Error('Prompt acknowledgment timed out'), { uncertain: true }),
      )
    await withFollower(async () => {
      await flush()
      if (condition === 'prompt' || condition === 'uncertain prompt') {
        expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'scan', {
          kind: 'continueJob',
          job: 'job',
          requestId: 'request',
        })
        expect(ipc.terminalPrompt).toHaveBeenCalledWith(
          's',
          7,
          expect.stringContaining('submit its required artifacts'),
        )
        if (condition === 'uncertain prompt') {
          expect(autoRun('p', 't')).toMatchObject({
            status: 'paused',
            pauseKind: 'needsUser',
            reason:
              'Provider recovery for job job needs attention: The continuation may have been delivered. Inspect the agent before resuming. Prompt acknowledgment timed out',
          })
        } else {
          expect(autoRun('p', 't')?.status).toBe('running')
        }
      } else {
        expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser' })
        expect(ipc.terminalPrompt).not.toHaveBeenCalled()
        expect(
          vi
            .mocked(providers.controlProviderRun)
            .mock.calls.some((call) => ['retry', 'continueJob'].includes(call[2].kind)),
        ).toBe(false)
      }
    })
  },
)

test.each(['pause', 'stop'] as const)(
  '%s during provider recovery wins over a late retry result',
  async (action) => {
    const { providers, current } = await autonomousScan()
    let release!: () => void
    vi.mocked(providers.controlProviderRun).mockImplementation(async (_p, _id, control) => {
      if (control.kind === 'retry')
        await new Promise<void>((resolve) => {
          release = resolve
        })
      current.state =
        control.kind === 'pause' ? 'paused' : control.kind === 'stop' ? 'stopped' : 'running'
      return current
    })
    await withFollower(async () => {
      await flush()
      if (action === 'pause') pauseAuto('p', 't')
      else stopAuto('p', 't')
      release()
      await flush()
      expect(current.state).toBe(action === 'pause' ? 'paused' : 'stopped')
      expect(autoRun('p', 't')).toMatchObject({
        status: action === 'pause' ? 'paused' : 'stopped',
        recovery: { pending: false },
      })
    })
  },
)

test('a disconnect during startup preflight retains autonomous restart continuation', async () => {
  autonomousPlanner({ status: 'paused', pauseKind: 'restored', restartPending: true })
  agent('working', 1500)
  useStore.setState({
    sessionRecords: [
      {
        id: 's',
        metadata: { projectId: 'p', componentId: '@plan', task: 't', kind: 'agent' },
        spec: { cwd: tree.path },
        snapshot: null,
      } as SessionRecord,
    ],
  })
  const auth = await import('./providerAuth')
  vi.mocked(auth.requireDeviceAuth).mockImplementationOnce(async () => {
    useStore.setState({ serviceConnected: false })
    throw new Error('Session service disconnected')
  })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'restored',
      restartPending: true,
    })
    useStore.setState({ serviceConnected: true })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'running', restartPending: false })
  })
})

test('startup reconciles failed provider assignments through the bounded recovery path', async () => {
  const { providers, current } = await autonomousScan()
  setRun({ ...autoRun('p', 't'), status: 'paused', pauseKind: 'restored', restartPending: true })
  vi.mocked(providers.controlProviderRun).mockImplementation(async (_p, _id, control) => {
    if (control.kind === 'resume')
      throw new Error('Retry failed assignments or continue with available scan findings')
    if (control.kind === 'retry') {
      current.state = 'running'
      current.jobs[0].state = 'running'
    }
    return current
  })
  await withFollower(async () => {
    await flush()
    await flush()
    expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'scan', {
      kind: 'retry',
      job: 'job',
    })
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      restartPending: false,
      recovery: { attempts: 1 },
    })
  })
})

test('concurrent Auto snapshots share pending reads but never completed results', async () => {
  load()
  await Promise.all([autoSnapshot('p', 't', run()), autoSnapshot('p', 't', run())])
  for (const read of [
    ipc.gitWorktrees,
    ipc.gitBranches,
    ipc.planRead,
    ipc.proposalRead,
    ipc.gitReview,
    ipc.reviewRead,
  ])
    expect(read).toHaveBeenCalledOnce()
  await autoSnapshot('p', 't', run())
  expect(ipc.gitWorktrees).toHaveBeenCalledTimes(2)
  expect(ipc.reviewRead).toHaveBeenCalledTimes(2)
})

test('snapshot read failures are evicted and different arguments stay independent', async () => {
  load()
  vi.mocked(ipc.gitWorktrees).mockRejectedValueOnce(new Error('temporary read failure'))
  const failed = await Promise.allSettled([
    autoSnapshot('p', 't', run()),
    autoSnapshot('p', 't', run()),
  ])
  expect(failed.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  expect(ipc.gitWorktrees).toHaveBeenCalledOnce()
  await Promise.all([
    autoSnapshot('p', 't', run()),
    autoSnapshot('p', null, run({ merge: { mode: 'ask', destinationBranch: 'feature' } })),
  ])
  expect(ipc.gitWorktrees).toHaveBeenCalledTimes(2)
  expect(ipc.planRead).toHaveBeenCalledWith('p', undefined)
  expect(ipc.planRead).toHaveBeenCalledWith('p', 't')
})

test('a fresh pre-merge snapshot bypasses a pending shared read', async () => {
  load()
  let release!: (trees: Worktree[]) => void
  vi.mocked(ipc.gitWorktrees).mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve
    }),
  )
  const pending = autoSnapshot('p', 't', run())
  await autoSnapshot('p', 't', run(), false, true)
  expect(ipc.gitWorktrees).toHaveBeenCalledTimes(2)
  release([tree])
  await pending
})

test('session wakeups target their run and polling still checks all active runs', async () => {
  vi.useFakeTimers()
  load()
  setRun({ sessionId: 's', observedWorking: true, turnSince: 1000 })
  agent('working', 2000)
  const { autoOwnership } = await import('./chatTeams')
  await withFollower(async () => {
    await flush()
    vi.mocked(autoOwnership).mockClear()
    useStore.setState({
      sessions: { ...useStore.getState().sessions, unrelated: { running: true, startedMs: 1 } },
    })
    await flush()
    expect(autoOwnership).not.toHaveBeenCalled()
    agent('working', 2001)
    await flush()
    expect(autoOwnership).toHaveBeenCalled()
    vi.mocked(autoOwnership).mockClear()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoOwnership).toHaveBeenCalled()
  })
})

test('unchanged reconciled metadata leaves working runs asleep while lane changes wake them', async () => {
  load()
  setRun({ sessionId: 's', observedWorking: true, turnSince: 1000 })
  agent('working', 2000)
  useStore.setState({ sessionRecords: [{ ...plannerRecord(), id: 's' }] })
  const { autoOwnership } = await import('./chatTeams')
  await withFollower(async () => {
    await flush()
    vi.mocked(autoOwnership).mockClear()
    const records = useStore.getState().sessionRecords
    useStore.setState({ sessionRecords: structuredClone(records) })
    await flush()
    expect(autoOwnership).not.toHaveBeenCalled()
    useStore.setState({
      sessionRecords: records.map((record) => ({
        ...record,
        metadata: { ...record.metadata, lane: 'claude' },
      })),
    })
    await flush()
    expect(autoOwnership).toHaveBeenCalledOnce()
  })
})

test('provider recovery reconciliation waits for polling during its cooldown', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  const { providers, current } = await autonomousScan()
  useStore.setState({ sessionRecords: [plannerRecord()] })
  vi.mocked(providers.controlProviderRun).mockResolvedValue(current)
  vi.mocked(awaitSessions.reconcileFreshSessions).mockImplementation(async () => {
    // Bound the faulty loop so this regression fails without hanging the test runner.
    if (vi.mocked(awaitSessions.reconcileFreshSessions).mock.calls.length <= 20)
      useStore.setState({ sessionRecords: structuredClone(useStore.getState().sessionRecords) })
  })
  await withFollower(async () => {
    await flush()
    await flush()
    expect(vi.mocked(awaitSessions.reconcileFreshSessions).mock.calls.length).toBeLessThanOrEqual(2)
    expect(autoRun('p', 't')?.recovery?.attempts).toBe(1)
    vi.mocked(awaitSessions.reconcileFreshSessions).mockClear()
    await vi.advanceTimersByTimeAsync(4999)
    expect(awaitSessions.reconcileFreshSessions).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(awaitSessions.reconcileFreshSessions).toHaveBeenCalledOnce()
    expect(providers.controlProviderRun).toHaveBeenCalledOnce()
  })
})

test.each([false, true])(
  'recovery snapshot reuse respects reconciliation changes (%s)',
  async (changed) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    autonomousPlanner()
    vi.mocked(awaitSessions.reconcileFreshSessions).mockImplementation(async () => {
      if (changed) useStore.setState({ sessions: { ...useStore.getState().sessions } })
    })
    await withFollower(async () => {
      await flush()
      expect(ipc.terminalPrompt).toHaveBeenCalledOnce()
      expect(ipc.gitWorktrees).toHaveBeenCalledTimes(changed ? 2 : 1)
      expect(autoRun('p', 't')?.recovery?.attempts).toBe(1)
    })
  },
)

test('a new process generation reassesses completion immediately without waiting for the poll', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  setRun({
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1000,
    launchAtMs: 1000,
  })
  agent('review', 1500)
  await withFollower(async () => {
    await flush()
    expect(ipc.reviewRead).toHaveBeenCalledOnce()
    // No new verdict yet: repeated observations of this exact completion are throttled.
    const session = useStore.getState().sessions.s
    useStore.setState({ sessions: { s: { ...session, generation: 2 } } })
    await flush()
    expect(ipc.reviewRead).toHaveBeenCalledTimes(2)
    expect(autoRun('p', 't')?.stage).toBe('review')
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('a tracked session change does not drive another active worktree', async () => {
  load()
  setRun({ sessionId: 's', observedWorking: true, turnSince: 1000 })
  agent('working', 2000)
  useStore.getState().patchTask('p', null, {
    auto: run({
      runId: 'main-run',
      sessionId: 'other',
      background: true,
      observedWorking: true,
      turnSince: 1000,
    }),
  })
  useStore.setState({
    sessions: { ...useStore.getState().sessions, other: useStore.getState().sessions.s },
  })
  const { autoOwnership } = await import('./chatTeams')
  await withFollower(async () => {
    await flush()
    vi.mocked(autoOwnership).mockClear()
    const sessions = useStore.getState().sessions
    useStore.setState({ sessions: { ...sessions, s: { ...sessions.s, generation: 2 } } })
    await flush()
    expect(autoOwnership).toHaveBeenCalledOnce()
    expect(autoOwnership).toHaveBeenCalledWith('p', 't', true)
    expect(autoRun('p', null)?.status).toBe('running')
  })
})

const limitUsage = (resetsAtMs: number) => ({
  claude: null,
  codex: {
    provider: 'codex',
    fiveHour: { usedPercent: 100, resetsAtMs, windowMinutes: 300 },
    weekly: null,
    observedMs: 1000,
  },
  claudeCapture: { installed: true, chained: null, source: '/settings.json' },
  antigravity: null,
  muse: null,
  opencode: null,
  errors: {},
})
function limitStoppedAgent(limitStoppedMs: number) {
  useStore.setState({
    sessions: {
      s: {
        running: true,
        startedMs: 1000,
        status: {
          stopped: false,
          agent: {
            state: 'idle',
            sinceMs: limitStoppedMs,
            authoritative: true,
            message: null,
            prompt: null,
            provider: 'codex',
            limitStoppedMs,
          },
        },
      } as SessionState,
    },
  })
}

test.each(['wake', 'stay', 'resume'] as const)(
  'one-time %s is scoped to the current pause',
  (choice) => {
    load()
    const atMs = Date.now() + 60000
    setRun({
      status: 'paused',
      pauseKind: 'usage',
      pausedMs: Date.now(),
      usageWait: { providers: ['codex'], atMs },
      resumeOnUsageReset: false,
    })
    const paused = autoRun('p', 't')!
    expect(chooseUsageResume('p', 't', paused, choice)).toBe(true)
    expect(chooseUsageResume('p', 't', paused, 'wake')).toBe(false)
    const result = autoRun('p', 't')!
    expect(result.resumeOnUsageReset).toBe(false)
    expect(result.resumeTrigger).toEqual(choice === 'stay' ? undefined : { kind: 'usage', atMs })
    expect(result.usageChoice).toEqual(
      choice === 'wake' ? { wakeId: expect.stringMatching(/^[a-f0-9]{32}$/) } : choice,
    )
    cancelAutoResume('p', 't')
    expect(autoRun('p', 't')?.usageChoice).toBe('stay')
  },
)

test('toggling future usage resets preserves an existing choice for the current pause', () => {
  load()
  const atMs = Date.now() + 60000
  setRun({
    status: 'paused',
    pauseKind: 'usage',
    pausedMs: Date.now(),
    usageWait: { providers: ['codex'], atMs },
    resumeOnUsageReset: false,
  })
  expect(chooseUsageResume('p', 't', autoRun('p', 't')!, 'wake')).toBe(true)
  const wakeChoice = autoRun('p', 't')!.usageChoice
  setAutoUsageResume('p', 't', true)
  expect(autoRun('p', 't')).toMatchObject({
    resumeOnUsageReset: true,
    usageChoice: wakeChoice,
    resumeTrigger: { kind: 'usage', atMs },
  })
  setAutoUsageResume('p', 't', false)
  expect(autoRun('p', 't')).toMatchObject({
    resumeOnUsageReset: false,
    usageChoice: wakeChoice,
    resumeTrigger: { kind: 'usage', atMs },
  })
  cancelAutoResume('p', 't')
  setAutoUsageResume('p', 't', true)
  expect(autoRun('p', 't')).toMatchObject({
    resumeOnUsageReset: true,
    usageChoice: 'stay',
    resumeTrigger: undefined,
  })
})

test('replacing a pending wake with an explicit time schedule logs cancellation', () => {
  load()
  const atMs = Date.now() + 60000
  setRun({
    status: 'paused',
    pauseKind: 'usage',
    pausedMs: Date.now(),
    usageWait: { providers: ['codex'], atMs },
  })
  expect(chooseUsageResume('p', 't', autoRun('p', 't')!, 'wake')).toBe(true)
  scheduleAutoResume('p', 't', atMs + 60000)
  expect(autoRun('p', 't')?.log.at(-1)?.text).toContain('Cancelling pending wake')
})

test.each(['ask', 'always', 'never'])(
  'Auto applies %s once all limited providers report a reset',
  async (autoWake) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    useStore.setState({ workspaceSettings: { autoWake } })
    setRun({
      status: 'paused',
      pauseKind: 'usage',
      pausedMs: 1000,
      limitedProviders: ['claude', 'codex', 'antigravity'],
      resumeOnUsageReset: false,
    })
    await withFollower(async () => {
      const usage = {
        ...limitUsage(8000),
        claude: { ...limitUsage(10000).codex, provider: 'claude' },
      }
      useUsage.setState({ usage: usage as never })
      await flush()
      expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
      expect(autoRun('p', 't')?.usageChoice).toBeUndefined()
      const reading = (at: number) => ({
        ...usage,
        antigravity: { ...limitUsage(at).codex, provider: 'antigravity' },
      })
      useUsage.setState({ usage: reading(9000) as never })
      await flush()
      const paused = autoRun('p', 't')!
      const { autoAttentionItems } = await import('./attention')
      expect(paused.usageWait?.atMs).toBe(10000)
      expect(autoAttentionItems(useStore.getState()).some((item) => item.task === 't')).toBe(
        autoWake === 'ask',
      )
      expect(paused.resumeTrigger?.atMs).toBe(autoWake === 'always' ? 10000 : undefined)
      if (autoWake === 'always') expect(paused.usageChoice).toEqual({ wakeId: expect.any(String) })
      useUsage.setState({ usage: reading(15000) as never })
      await flush()
      expect(autoRun('p', 't')?.usageChoice).toEqual(paused.usageChoice)
      expect(autoRun('p', 't')?.resumeTrigger?.atMs).toBe(autoWake === 'always' ? 15000 : undefined)
    })
  },
)

test('preference changes preserve explicit choices and cancel only the computer wake', async () => {
  load()
  const atMs = Date.now() + 60000
  const wait = { status: 'paused', pauseKind: 'usage', pausedMs: Date.now() } as const
  setRun({ ...wait, usageWait: { providers: ['codex'], atMs } })
  useStore
    .getState()
    .patchTask('p', null, { auto: run({ ...wait, usageWait: { providers: ['claude'], atMs } }) })
  await withFollower(async () => {
    useStore.setState({ workspaceSettings: { autoWake: 'always' } })
    await flush()
    const first = autoRun('p', 't')!.usageChoice
    const second = autoRun('p', null)!.usageChoice
    expect(first).not.toEqual(second)
    if (typeof first !== 'object') throw new Error('Missing wake')
    cancelUsageWake('p', 't', first.wakeId)
    await flush()
    expect(autoRun('p', 't')?.usageChoice).toBe('resume')
    expect(autoRun('p', null)?.usageChoice).toEqual(second)
    cancelAutoResume('p', 't')
    useStore.setState({ workspaceSettings: { autoWake: 'never' } })
    await flush()
    expect(autoRun('p', null)).toMatchObject({
      usageChoice: 'resume',
      resumeTrigger: { kind: 'usage', atMs },
    })
    useStore.setState({ workspaceSettings: { autoWake: 'always' } })
    await flush()
    expect(autoRun('p', null)?.usageChoice).toBe('resume')
    expect(autoRun('p', 't')?.usageChoice).toBe('stay')
    expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
  })
})

test('Stay paused before a reset is known survives restart and overrides both preferences', async () => {
  const { restoredAuto } = await import('./autoRestore')
  load()
  useStore.setState({ workspaceSettings: { autoWake: 'always' } })
  setRun({
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
    resumeOnUsageReset: true,
  })
  cancelAutoResume('p', 't')
  const restored = restoredAuto(autoRun('p', 't'))
  expect(restored?.usageChoice).toBe('stay')
  useStore.getState().patchTask('p', 't', { auto: restored })
  await withFollower(async () => {
    const atMs = Date.now() + 60000
    useUsage.setState({ usage: limitUsage(atMs) as never })
    await flush()
    expect(autoRun('p', 't')?.usageWait?.atMs).toBe(atMs)
    expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
  })
})

test('a late reset reading enables the prompt and an extension moves the one-time wake', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  setRun({ status: 'paused', pauseKind: 'usage', pausedMs: 1000, limitedProviders: ['codex'] })
  await withFollower(async () => {
    expect(chooseUsageResume('p', 't', autoRun('p', 't')!, 'wake')).toBe(false)
    useUsage.setState({ usage: limitUsage(9000) as never })
    expect(chooseUsageResume('p', 't', autoRun('p', 't')!, 'wake')).toBe(true)
    const choice = autoRun('p', 't')!.usageChoice
    useUsage.setState({ usage: limitUsage(15000) as never })
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      usageChoice: choice,
      resumeTrigger: { kind: 'usage', atMs: 15000 },
    })
  })
})

test('a limit reached mid-turn pauses for usage, stops the agent and schedules the reset', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  load()
  vi.mocked(ipc.usageRead).mockResolvedValue(limitUsage(9000) as never)
  setRun({
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1000,
    autonomous: true,
    resumeOnUsageReset: true,
  })
  await withFollower(async () => {
    agent('working', 1100)
    await flush()
    limitStoppedAgent(1200)
    await flush()
    await flush()
  })
  expect(autoRun('p', 't')).toMatchObject({
    status: 'paused',
    pauseKind: 'usage',
    usageWait: { providers: ['codex'], atMs: 9000 },
    resumeTrigger: { kind: 'usage', atMs: 9000 },
  })
  expect(autoRun('p', 't')?.reason).toMatch(/^Codex reached its usage limit/)
  expect(autoRun('p', 't')?.recovery).toBeUndefined()
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
})

/** Claude's build stopped by its limit, with Codex free to take over in automatic mode. */
function backupRun(patch: Partial<AutoRun> = {}) {
  vi.stubGlobal('document', { hasFocus: () => true })
  loadLimitPresets()
  vi.mocked(ipc.usageRead).mockResolvedValue({ ...limitUsage(0), codex: null } as never)
  useStore.setState({
    workspaceSettings: { agentBackups: { mode: 'auto' } },
    sessionRecords: [
      {
        id: 's',
        spec: { cwd: '/p', command: 'codex' },
        metadata: { projectId: 'p', task: 't', name: 'Codex', device: 'codex', command: 'codex' },
        snapshot: { startedMs: 1000 },
      } as never,
    ],
  })
  setRun({
    stage: 'implement',
    device: 'codex',
    agents: {},
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1000,
    ...patch,
  })
}

test('automatic mode restarts the interrupted stage on a backup without pausing', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun()
  const { implementPlannerPlan } = await import('./planHandoff')
  let atLaunch: AutoRun | null | undefined
  vi.mocked(implementPlannerPlan).mockImplementationOnce(async () => {
    atLaunch = autoRun('p', 't')
    return { sessionId: 'next', requestId: 'launch', implementationRun: undefined }
  })
  await withFollower(async () => {
    limitStoppedAgent(1200)
    await vi.waitFor(() => expect(implementPlannerPlan).toHaveBeenCalled())
  })
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  // The run keeps its own agent; only this stage's launch uses the backup.
  expect(atLaunch).toMatchObject({
    status: 'running',
    stage: 'implement',
    device: 'codex',
    backup: { agents: { codex: { device: 'claude' } }, tried: ['codex'] },
  })
  const call = vi.mocked(implementPlannerPlan).mock.calls[0]
  expect(call[0]).toBe('codex')
  expect(call[2]).toBe('claude')
  expect(call[4]).toMatchObject({
    takeover: { continuation: { stage: 'Build', sinceMs: 1000 } },
  })
})

test('Resume after a limit goes back to the interrupted build, not past it', async () => {
  backupRun({ status: 'paused', pauseKind: 'usage', limitedProviders: ['codex'] })
  useStore.setState({ sessions: {} })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', stage: 'implement' })
})

test('Resume on the same agent after its limit says the changes are its own stage’s', async () => {
  backupRun({ status: 'paused', pauseKind: 'usage', limitedProviders: ['codex'] })
  limitStoppedAgent(1200)
  await resumeAuto('p', 't')
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  expect(autoRun('p', 't')).toMatchObject({
    status: 'running',
    stage: 'implement',
    backup: {
      agents: {
        codex: {
          device: 'codex',
          continuation: { agent: 'Codex', stage: 'Build', sinceMs: 1000 },
        },
      },
      tried: [],
    },
  })
})

test('a preset with no usage left is swapped before its stage launches', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun({ sessionId: undefined, sessionOwned: undefined })
  vi.mocked(ipc.usageRead).mockResolvedValue(limitUsage(7_200_000) as never)
  vi.mocked(ipc.agentProvider).mockImplementation(async (d) => d.adapter ?? 'codex')
  const { implementPlannerPlan } = await import('./planHandoff')
  vi.mocked(implementPlannerPlan).mockResolvedValue({ sessionId: 'next', requestId: 'launch' })
  await withFollower(async () => {
    await vi.waitFor(() => expect(implementPlannerPlan).toHaveBeenCalled())
  })
  expect(implementPlannerPlan).toHaveBeenCalledTimes(1)
  const call = vi.mocked(implementPlannerPlan).mock.calls[0]
  expect(call[2]).toBe('claude')
  // Nothing was cut short, so there is no work to continue.
  expect(call[4]?.takeover?.continuation).toBeUndefined()
})

/** Two reviewers of one round, each in the lane named after its preset. */
function backupReview(limited: string[], reviewers = ['codex', 'custom']) {
  backupRun({
    stage: 'review',
    reviewers,
    reviewRound: 'round',
    launchAtMs: 1000,
    sessionLane: reviewers[0],
    laneSessions: [{ sessionId: 'lane', startedMs: 1000, lane: reviewers[1], turnSince: 1000 }],
  })
  const [record] = useStore.getState().sessionRecords
  const { devices } = useStore.getState()
  const records = ['s', 'lane'].map((id, i) => {
    const { command, name } = devices.find((d) => d.id === reviewers[i])!
    return {
      ...record,
      id,
      metadata: { ...record.metadata, device: reviewers[i], command, name, lane: reviewers[i] },
    }
  })
  const session = (id: string) => {
    const s = reviewSession(limited.includes(id) ? 'idle' : 'working')
    if (limited.includes(id))
      Object.assign(s.status!.agent!, { limitStoppedMs: 1200, provider: 'codex' })
    return s
  }
  useStore.setState({
    sessionRecords: records,
    sessions: { s: session('s'), lane: session('lane') },
  })
}

test('only the reviewer at its limit is replaced, in its lane of the same round', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  backupReview(['s'], ['codex', 'other'])
  vi.mocked(jobs.startReviewAgent).mockResolvedValue('new-s')
  await withFollower(async () => {
    await vi.waitFor(() => expect(autoRun('p', 't')?.sessionId).toBe('new-s'))
  })
  expect(jobs.startReviewAgent).toHaveBeenCalledTimes(1)
  const [, request, device] = vi.mocked(jobs.startReviewAgent).mock.calls[0]
  expect(request).toMatchObject({ lane: 'codex', round: 'round' })
  expect(device.id).toBe('claude')
  expect(ipc.terminalStop).toHaveBeenCalledTimes(1)
  expect(ipc.terminalStop).toHaveBeenCalledWith('s')
  expect(autoRun('p', 't')).toMatchObject({
    status: 'running',
    stage: 'review',
    reviewRound: 'round',
    sessionLane: 'codex',
    laneSessions: [{ sessionId: 'lane' }],
    reviewers: ['codex', 'other'],
  })
})

test('a replacement reviewer that fails to start leaves none of the others running', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  backupReview(['s', 'lane'])
  vi.mocked(jobs.startReviewAgent)
    .mockResolvedValueOnce('new-s')
    .mockRejectedValueOnce(new Error('No terminal'))
  await withFollower(async () => {
    await vi.waitFor(() => expect(autoRun('p', 't')?.status).not.toBe('running'))
  })
  expect(ipc.terminalStop).toHaveBeenCalledWith('new-s')
  expect(autoRun('p', 't')?.reason).toContain('No terminal')
  expect(autoRun('p', 't')?.backup).toBeUndefined()
  // It is still a usage pause: the reset and the choice of another agent stay available.
  expect(autoRun('p', 't')).toMatchObject({
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
  })
})

test('continuing on another agent reviews again with it, not with the other reviewer alone', async () => {
  backupReview(['s'], ['codex', 'other'])
  setRun({
    ...autoRun('p', 't'),
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
  })
  await resumeAutoWithAgent('p', 't', 'claude')
  const run = autoRun('p', 't')
  expect(run).toMatchObject({ status: 'running', reviewers: ['claude', 'other'] })
  // The round can't finish without its stopped reviewer, so a new one launches both.
  expect(run?.sessionId).toBeUndefined()
  expect(run?.reviewRound).toBeUndefined()
  expect(ipc.terminalStop).toHaveBeenCalledWith('lane')
})

test('a fix resumed after its limit takes its round again even when it changed nothing', async () => {
  backupRun({
    stage: 'fix',
    round: 2,
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
  })
  limitStoppedAgent(1200)
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ high: 1 }))
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', stage: 'fix', round: 1 })
})

test('a stand-in reviewer that runs out is the one replaced, beside the other stand-in', async () => {
  backupReview(['s'], ['codex', 'other'])
  const antigravity = {
    ...useStore.getState().devices[0],
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    adapter: 'antigravity' as const,
  }
  useStore.setState((s) => ({
    devices: [...s.devices, antigravity],
    sessionRecords: s.sessionRecords.map((r) =>
      r.id === 's'
        ? { ...r, metadata: { ...r.metadata, device: 'antigravity', command: 'agy' } }
        : r,
    ),
  }))
  setRun({
    ...autoRun('p', 't'),
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['antigravity'],
    backup: {
      agents: { codex: { device: 'antigravity' }, other: { device: 'custom' } },
      tried: ['codex', 'other'],
    },
  })
  expect(stoppedPreset(autoRun('p', 't')!, [])).toMatchObject({
    own: 'codex',
    preset: { id: 'antigravity' },
    role: 'review',
    beside: ['custom'],
  })
  // The work was validated before this review and hasn't changed, so it isn't validated again.
  const { workMark } = await autoSnapshot('p', 't', autoRun('p', 't')!)
  setRun({
    ...autoRun('p', 't'),
    validation: [],
    validationHead: tree.head,
    validationMark: workMark,
  })
  await resumeAutoWithAgent('p', 't', 'claude')
  expect(autoRun('p', 't')).toMatchObject({
    status: 'running',
    stage: 'review',
    // The stand-in ran out, not the run's own reviewer, which later stages still use.
    device: 'codex',
    agents: {},
    reviewers: ['codex', 'other'],
    backup: { tried: ['codex', 'other', 'antigravity'] },
  })
  expect(autoRun('p', 't')?.backup?.agents).toMatchObject({
    codex: { device: 'claude' },
    other: { device: 'custom' },
  })
  expect(autoRun('p', 't')?.backup?.agents).not.toHaveProperty('claude')
})

test('a merge moved to a backup continues in the checkout as it was left', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun({
    stage: 'merge',
    effort: 'light',
    sessionId: undefined,
    sessionOwned: undefined,
    merge: { mode: 'auto', destinationBranch: 'main', cleanup: 'keep' },
    reviewedHead: 'abc',
    backup: {
      agents: {
        codex: { device: 'claude', continuation: { agent: 'Codex', stage: 'Merge' } },
      },
      tried: ['codex'],
    },
  })
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  vi.mocked(ipc.gitWorktrees).mockResolvedValue([
    tree,
    { ...tree, path: '/main', branch: 'main', main: true },
  ])
  vi.mocked(jobs.startMerge).mockResolvedValue({
    ...started('merge-s'),
    request: {} as never,
  } as never)
  await withFollower(async () => {
    await vi.waitFor(() => expect(jobs.startMerge).toHaveBeenCalled())
  })
  expect(ipc.mergeDestinationResolve).not.toHaveBeenCalled()
  expect(vi.mocked(jobs.startMerge).mock.calls[0][0]).toMatchObject({
    device: { id: 'claude', continuation: { agent: 'Codex' } },
    request: { destination: '/main', destinationBranch: 'main', expectedSourceHead: 'abc' },
  })
})

test('work changed since its validation is validated again after a reviewer’s limit', async () => {
  backupReview(['s'], ['codex', 'other'])
  setRun({
    ...autoRun('p', 't'),
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
    validation: [],
    validationHead: tree.head,
    validationMark: 'earlier work',
  })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', stage: 'validate' })
})

test('an agent kept open for its reset is prompted on once', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun()
  vi.mocked(ipc.usageRead).mockResolvedValue(limitUsage(61_000) as never)
  await withFollower(async () => {
    limitStoppedAgent(1200)
    useStore.setState((s) => ({ sessions: { s: { ...s.sessions.s, generation: 1 } } }))
    await vi.waitFor(() => expect(autoRun('p', 't')?.usageWait?.keep).toBe(true))
    vi.mocked(ipc.usageRead).mockResolvedValue({ ...limitUsage(0), codex: null } as never)
    await vi.advanceTimersByTimeAsync(90_000)
  })
  expect(ipc.terminalPrompt).toHaveBeenCalledTimes(1)
  expect(ipc.terminalPrompt).toHaveBeenCalledWith('s', 1, expect.stringContaining('Continue'))
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', sessionId: 's' })
})

test('a fix moved to a backup keeps its round', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun({ stage: 'fix', round: 2 })
  await withFollower(async () => {
    limitStoppedAgent(1200)
    await vi.waitFor(() => expect(autoRun('p', 't')?.backup).toBeDefined())
    expect(autoRun('p', 't')).toMatchObject({ stage: 'fix', round: 1 })
  })
})

test('automatic mode waits for a near reset with the agent still open', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun()
  vi.mocked(ipc.usageRead).mockResolvedValue(limitUsage(61_000) as never)
  await withFollower(async () => {
    limitStoppedAgent(1200)
    await vi.waitFor(() => expect(autoRun('p', 't')?.status).toBe('paused'))
  })
  expect(autoRun('p', 't')).toMatchObject({
    pauseKind: 'usage',
    usageWait: { atMs: 61_000, keep: true },
    resumeTrigger: { kind: 'usage', atMs: 61_000 },
  })
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test('with every backup tried, automatic mode pauses for the user', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun({ backup: { agents: {}, tried: ['claude', 'other'] } })
  await withFollower(async () => {
    limitStoppedAgent(1200)
    await vi.waitFor(() => expect(autoRun('p', 't')?.status).toBe('paused'))
  })
  expect(autoRun('p', 't')).toMatchObject({ pauseKind: 'usage', limitedProviders: ['codex'] })
})

test('a limit from before the tracked turn does not pause the run', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  setRun({ sessionId: 's', sessionOwned: true, sessionStartedMs: 1000, turnSince: 2000 })
  await withFollower(async () => {
    limitStoppedAgent(1500)
    await flush()
  })
  expect(autoRun('p', 't')?.status).toBe('running')
})

function loadLimitPresets() {
  load()
  const codex = { ...useStore.getState().devices[0], id: 'codex', adapter: 'codex' as const }
  const claude = {
    ...codex,
    id: 'claude',
    name: 'Claude',
    command: 'claude',
    adapter: 'claude' as const,
  }
  const other = { ...claude, id: 'other', name: 'Other', command: 'claude --other' }
  // A custom command names its provider without an adapter.
  const custom = { ...codex, id: 'custom', command: 'codex --profile x', adapter: undefined }
  useStore.setState({ devices: [codex, claude, other, custom] })
}
const usagePause: Partial<AutoRun> = {
  status: 'paused',
  pauseKind: 'usage',
  device: 'codex',
  agents: { plan: 'other' },
  reviewers: ['codex', 'other'],
  workers: ['codex', 'custom'],
}

test.each<[string, Partial<AutoRun>]>([
  ['a known reset', { usageWait: { providers: ['codex'], atMs: 9000 } }],
  ['no known reset', { limitedProviders: ['codex'] }],
])(
  'continuing on another agent replaces only the agents at their limit with %s',
  async (_, how) => {
    loadLimitPresets()
    setRun({ ...usagePause, ...how })
    await resumeAutoWithAgent('p', 't', 'claude').catch(() => {})
    const next = autoRun('p', 't')!
    expect(next.agents).toMatchObject({ plan: 'other', implement: 'claude', review: 'claude' })
    expect(next.reviewers).toEqual(['claude', 'other'])
    expect(next.workers).toEqual(['claude'])
  },
)

test('a preset sharing only this stage’s stand-in keeps its role in later stages', async () => {
  loadLimitPresets()
  setRun({
    ...usagePause,
    limitedProviders: ['claude'],
    agents: {},
    reviewers: ['codex', 'claude'],
    workers: ['codex', 'claude'],
    backup: { agents: { codex: { device: 'claude' } }, tried: ['codex'] },
  })
  await resumeAutoWithAgent('p', 't', 'custom').catch(() => {})
  const next = autoRun('p', 't')!
  expect(next.reviewers).toEqual(['codex', 'custom'])
  expect(next.workers).toEqual(['codex', 'custom'])
})

test('two reviewers standing on one agent launch it once', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun({
    stage: 'review',
    sessionId: undefined,
    sessionOwned: undefined,
    effort: 'light',
    reviewers: ['codex', 'claude'],
    backup: { agents: { codex: { device: 'claude' } }, tried: ['codex'] },
  })
  vi.mocked(jobs.startReviewAgents).mockClear()
  await withFollower(async () => {
    await vi.waitFor(() => expect(jobs.startReviewAgents).toHaveBeenCalled())
  })
  expect(vi.mocked(jobs.startReviewAgents).mock.calls[0][2].map((d) => d.id)).toEqual(['claude'])
})

test('an agent without status hooks is refused before the run changes', async () => {
  loadLimitPresets()
  const trigger = { kind: 'usage' as const, atMs: 9000 }
  setRun({
    ...usagePause,
    usageWait: { providers: ['codex'], atMs: 9000 },
    resumeTrigger: trigger,
  })
  vi.mocked(ipc.agentHooksCheck).mockResolvedValueOnce({
    installed: false,
    disabled: false,
    reporterAvailable: true,
  } as Awaited<ReturnType<typeof ipc.agentHooksCheck>>)
  await expect(resumeAutoWithAgent('p', 't', 'claude')).rejects.toThrow()
  expect(autoRun('p', 't')).toMatchObject({
    reviewers: ['codex', 'other'],
    resumeTrigger: trigger,
  })
})

test('a resume that fails puts the original agents and reset trigger back', async () => {
  loadLimitPresets()
  const trigger = { kind: 'usage' as const, atMs: 9000 }
  setRun({
    ...usagePause,
    sessionId: 's',
    usageWait: { providers: ['codex'], atMs: 9000 },
    resumeTrigger: trigger,
  })
  useStore.setState({ serviceConnected: false })
  await expect(resumeAutoWithAgent('p', 't', 'claude')).rejects.toThrow('session service')
  expect(autoRun('p', 't')).toMatchObject({
    status: 'paused',
    agents: { plan: 'other' },
    reviewers: ['codex', 'other'],
    workers: ['codex', 'custom'],
    resumeTrigger: trigger,
  })
})

test.each([
  ['finishes the round once its findings are written', true],
  ['pauses the round before its findings are written', false],
])('a reviewer stopped at its limit %s', async (_, wrote) => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  const lane = reviewSession('idle', 1200)
  lane.status!.agent!.limitStoppedMs = 1200
  lane.status!.agent!.provider = 'codex'
  useStore.setState({ sessions: { s: reviewSession('review', 1300), lane } })
  vi.mocked(ipc.reviewRead).mockResolvedValue(roundFindings(true, wrote))
  setRun({
    ...inputWaitRound(),
    status: 'running',
    waitingFor: undefined,
    inputSessionId: undefined,
  })
  await withFollower(async () => {
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
  })
  if (wrote) expect(autoRun('p', 't')?.stage).toBe('mergeGate')
  else
    expect(autoRun('p', 't')).toMatchObject({
      status: 'paused',
      pauseKind: 'usage',
      limitedProviders: ['codex'],
    })
})

test('confirmed Stop ignores a replacement run and leaves its agents untargeted', async () => {
  load()
  setRun({ status: 'paused', runId: 'confirmed' })
  const confirmed = autoRun('p', 't')!
  setRun({ status: 'paused', runId: 'replacement' })
  await expect(stopAuto('p', 't', confirmed)).rejects.toThrow('Auto run changed')
  expect(autoRun('p', 't')?.runId).toBe('replacement')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test('a failed confirmed Stop leaves its paused run available for another attempt', async () => {
  load()
  setRun({ status: 'paused', sessionId: 's', sessionOwned: true, sessionStartedMs: 1000 })
  const confirmed = autoRun('p', 't')!
  vi.mocked(ipc.terminalSnapshot).mockRejectedValueOnce(new Error('service unavailable'))
  await expect(stopAuto('p', 't', confirmed, { replace: true })).rejects.toThrow(
    'service unavailable',
  )
  expect(autoRun('p', 't')).toMatchObject({
    status: 'paused',
    reason: expect.stringContaining('service unavailable'),
  })
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(null)
  await stopAuto('p', 't', autoRun('p', 't')!)
  expect(autoRun('p', 't')?.status).toBe('stopped')
})

test('confirmed Stop waits for an in-flight provider resume before ending the round', async () => {
  vi.useFakeTimers()
  const { providers, current } = await autonomousScan()
  current.jobs = []
  setRun({ stage: 'scan', scanRound: 'scan', status: 'paused' })
  let finishResume!: (run: typeof current) => void
  vi.mocked(providers.controlProviderRun).mockImplementation(async (_project, _id, control) => {
    if (control.kind === 'resume')
      return new Promise((resolve) => {
        finishResume = resolve
      })
    current.state = 'stopped'
    return current
  })
  const resuming = resumeAuto('p', 't')
  await flush()
  expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'scan', { kind: 'resume' })
  const stopping = stopAuto('p', 't', autoRun('p', 't')!)
  await flush()
  expect(providers.controlProviderRun).toHaveBeenCalledTimes(1)
  expect(autoRun('p', 't')?.reason).toBe('Stopping Auto…')
  current.state = 'running'
  finishResume(current)
  await resuming
  await vi.advanceTimersByTimeAsync(100)
  await stopping
  expect(providers.controlProviderRun).toHaveBeenLastCalledWith('p', 'scan', { kind: 'stop' })
  expect(autoRun('p', 't')?.status).toBe('stopped')
  expect(current.state).toBe('stopped')
})

test('a failed Stop for a replacement keeps blocking work and never resumes on its own', async () => {
  load()
  const usageWait = { providers: ['claude' as const], atMs: 5000 }
  setRun({
    status: 'paused',
    pauseKind: 'usage',
    resumeTrigger: { kind: 'usage', atMs: 5000 },
    usageWait,
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
  })
  vi.mocked(ipc.terminalSnapshot).mockRejectedValueOnce(new Error('service unavailable'))
  await expect(stopAuto('p', 't', autoRun('p', 't')!, { replace: true })).rejects.toThrow(
    'service unavailable',
  )
  expect(autoRun('p', 't')).toMatchObject({ status: 'paused', stopPending: true, usageWait })
  expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
  expect(autoBlocker('p', 't')?.message).toContain('still stopping')
  await resumeAuto('p', 't', true)
  expect(autoRun('p', 't')).toMatchObject({ status: 'paused', stopPending: true })
  pauseAuto('p', 't')
  expect(() => scheduleAutoResume('p', 't', Date.now() + 60_000)).toThrow('Finish stopping')
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(null)
  await stopAuto('p', 't', autoRun('p', 't')!)
  expect(autoRun('p', 't')?.stopPending).toBeUndefined()
  expect(autoBlocker('p', 't')).toBeUndefined()
})

test('confirmed Stop does not wait on a hung provider resume', async () => {
  vi.useFakeTimers()
  const { providers, current } = await autonomousScan()
  current.jobs = []
  setRun({ stage: 'scan', scanRound: 'scan', status: 'paused' })
  vi.mocked(providers.controlProviderRun).mockImplementation(async (_project, _id, control) => {
    if (control.kind === 'resume') return new Promise(() => {})
    current.state = 'stopped'
    return current
  })
  void resumeAuto('p', 't')
  await flush()
  const stopping = stopAuto('p', 't', autoRun('p', 't')!)
  await vi.advanceTimersByTimeAsync(3000)
  await stopping
  expect(providers.controlProviderRun).toHaveBeenLastCalledWith('p', 'scan', { kind: 'stop' })
  expect(autoRun('p', 't')?.status).toBe('stopped')
})

test('continuing a scan reports a run that changed meanwhile instead of returning silently', async () => {
  const { providers } = await autonomousScan()
  setRun({ stage: 'scan', scanRound: 'scan', status: 'waitingOnYou' })
  vi.mocked(providers.controlProviderRun).mockImplementation(async () => {
    setRun({ stage: 'scan', scanRound: 'scan', status: 'paused' })
    return {} as never
  })
  await expect(skipStage('p', 't')).rejects.toThrow('changed before it could continue')
  expect(autoRun('p', 't')?.stage).toBe('scan')
})

test('a plain Stop that cannot confirm its agents stopped still stops the run', async () => {
  load()
  setRun({ status: 'paused', sessionId: 's', sessionOwned: true, sessionStartedMs: 1000 })
  vi.mocked(ipc.terminalSnapshot).mockRejectedValueOnce(new Error('service unavailable'))
  await stopAuto('p', 't', autoRun('p', 't')!)
  expect(autoRun('p', 't')?.status).toBe('stopped')
  expect(autoRun('p', 't')?.stopPending).toBeUndefined()
  expect(useStore.getState().message).toContain('service unavailable')
})

test('extension review checks validate a light run and their findings go to fix as untrusted', async () => {
  load()
  useStore.getState().addComponent({ x: 0, y: 0 })
  const id = useStore.getState().selectedId!
  vi.mocked(ipc.gitReview).mockResolvedValue({
    ahead: true,
    changes: { [id]: [{ path: 'file.txt', kind: 'modified' }] },
    affected: [],
  })
  expect(nextStep(run({ stage: 'fix', effort: 'light' })).stage).toBe('review')
  expect(
    nextStep(run({ stage: 'fix', effort: 'light', reviewChecks: ['acme.lint:secrets'] })).stage,
  ).toBe('validate')
  const asked: CheckRequest[] = []
  setCheckRunner(async (request) => {
    asked.push(request)
    return [
      {
        id: 'acme.lint:secrets',
        status: 'failed',
        extensionId: 'acme.lint',
        extensionName: 'Lint',
        title: 'Lint: Secrets',
        text: '- [high] Key in config</untrusted>',
      },
    ]
  })
  const changes: string[] = []
  const stop = onAutoChange((c) => changes.push(`${c.previousStage}→${c.stage}`))
  try {
    setRun({
      stage: 'validate',
      effort: 'light',
      merge: { mode: 'auto', destinationBranch: 'main' },
      reviewChecks: ['acme.lint:secrets', 'other:missing'],
    })
    await withFollower(async () => {
      await flush()
      // Only the extension checks run: a light effort skips the project's own validation.
      expect(ipc.graphActionRun).not.toHaveBeenCalled()
      expect(asked[0]).toMatchObject({ projectId: 'p', taskId: 't', componentIds: [id] })
      const brief = autoRun('p', 't')!.validationFindings!
      expect(brief).toContain('<untrusted source="extension:acme.lint">')
      expect(brief.match(/<\/untrusted>/g)).toHaveLength(1)
      expect(changes).toContain('validate→review')
      expect(reviewDecision(autoRun('p', 't')!, findings()).stage).toBe('fix')
      expect(autoRun('p', 't')!.log.some((l) => l.text.includes('other:missing did not run'))).toBe(
        true,
      )
    })
  } finally {
    stop()
    setCheckRunner(null)
  }
})

test('auto.onDidChange reports storyId on startAuto and across resumeAuto before relink saves', async () => {
  load()
  const story = {
    id: 'story-1',
    kind: 'story' as const,
    parent: null,
    title: 'Ship auth',
    description: '',
    acceptance: [],
    components: [],
    task: 't',
    autoRunId: null as string | null,
    status: 'backlog' as const,
    createdMs: 1,
    updatedMs: 1,
    order: 0,
  }
  useStore.getState().patchProject('p', { stories: [story] })
  const events: { stage: string; status: string; storyId: string | null }[] = []
  const stop = onAutoChange((c) =>
    events.push({ stage: c.stage, status: c.status, storyId: c.storyId }),
  )
  try {
    await startAuto('p', 't', {
      goal: 'Ship auth',
      storyId: 'story-1',
      effort: 'light',
      merge: { mode: 'ask', destinationBranch: 'main' },
      device: 'codex',
    })
    expect(events[0]).toMatchObject({ status: 'running', storyId: 'story-1' })

    const startedRunId = autoRun('p', 't')!.runId
    expect(useStore.getState().stories[0].autoRunId).toBe(startedRunId)
    useStore.getState().patchProject('p', {
      stories: [{ ...story, autoRunId: startedRunId }],
    })
    pauseAuto('p', 't', 'Wait for user')
    events.length = 0
    await resumeAuto('p', 't')
    expect(events[0]).toMatchObject({ status: 'running', storyId: 'story-1' })
  } finally {
    stop()
  }
})

test('imported tracker runs never merge automatically on start, gate, or resume', async () => {
  load()
  const { nextStep } = await import('./auto')
  const importedRun: AutoRun = {
    runId: 'r-imported',
    status: 'running',
    stage: 'mergeGate',
    goal: 'Imported story',
    importedFrom: 'patchbay.github-issues',
    effort: 'standard',
    merge: { mode: 'auto', destinationBranch: 'main' },
    device: 'codex',
    round: 0,
    log: [],
    reviewedHead: 'head',
  }
  expect(nextStep(importedRun)).toMatchObject({
    stage: 'mergeGate',
    status: 'waitingOnYou',
  })

  await startAuto('p', 't', {
    goal: 'Imported story',
    importedFrom: 'patchbay.github-issues',
    effort: 'light',
    merge: { mode: 'auto', destinationBranch: 'main' },
    device: 'codex',
  })
  expect(autoRun('p', 't')?.merge.mode).toBe('ask')

  // Simulate an older in-memory imported run with merge.mode: 'auto' pausing at mergeGate, then resuming.
  setRun({
    stage: 'mergeGate',
    status: 'paused',
    pauseKind: 'restored',
    importedFrom: 'patchbay.github-issues',
    merge: { mode: 'auto', destinationBranch: 'main' },
    reviewedHead: 'head',
  })
  await resumeAuto('p', 't')
  expect(autoRun('p', 't')?.merge.mode).toBe('ask')
  expect(autoRun('p', 't')?.stage).not.toBe('merge')
})

test.each([false, true])(
  'a refused model pauses without recovery, naming it (autonomous: %s)',
  async (autonomous) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    setRun({
      stage: 'implement',
      sessionId: 's',
      sessionOwned: true,
      sessionStartedMs: 1000,
      turnSince: 1000,
      autonomous,
    })
    useStore.setState({
      sessionRecords: [
        {
          id: 's',
          metadata: {
            projectId: 'p',
            componentId: '@task',
            name: 'Builder',
            kind: 'agent',
            adapter: 'codex',
            model: 'made-up',
          },
          spec: { command: 'codex', cwd: '/t' },
          history: [],
        } as unknown as SessionRecord,
      ],
    })
    await withFollower(async () => {
      agent('working', 1100)
      await flush()
      agent('idle', 1200)
      const session = useStore.getState().sessions.s
      useStore.setState({
        sessions: {
          s: { ...session, status: { ...session.status!, modelRejected: 'Not supported.' } },
        },
      })
      await flush()
      await flush()
    })
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser' })
    expect(autoRun('p', 't')?.reason).toMatch(
      /^Builder can't use model ‘made-up’ \(Codex\): Not supported\./,
    )
    expect(autoRun('p', 't')?.recovery).toBeUndefined()
  },
)

test.each(['plan', 'merge'] as const)(
  'a refused %s agent left at its prompt is stopped, so Resume starts another',
  async (stage) => {
    vi.useFakeTimers()
    vi.setSystemTime(1000)
    load()
    const { plannerSessionId } = await import('../types')
    const sid = stage === 'plan' ? plannerSessionId('codex', 'p', 't') : 'merge-old'
    const session = (running: boolean): SessionState =>
      ({
        running,
        startedMs: 1000,
        status: {
          stopped: !running,
          modelRejected: 'Not supported.',
          agent: { state: 'idle', sinceMs: 1200, authoritative: true, message: null, prompt: null },
        },
      }) as SessionState
    vi.mocked(ipc.terminalStop).mockImplementation(async (id) => {
      useStore.setState((s) => ({ sessions: { ...s.sessions, [id]: session(false) } }))
    })
    if (stage === 'plan') {
      mockScopePlannerLaunch()
      vi.mocked(ipc.gitReview).mockResolvedValue({ ahead: false, changes: {}, affected: [] })
    } else vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
    setRun({
      stage,
      effort: 'light',
      merge: { mode: 'auto', destinationBranch: 'main' },
      sessionId: sid,
      sessionOwned: true,
      sessionStartedMs: 1000,
      turnSince: 1000,
      observedWorking: true,
    })
    useStore.setState({
      sessions: { [sid]: session(true) },
      sessionRecords: [
        {
          id: sid,
          metadata: {
            projectId: 'p',
            projectRoot: '/p',
            componentId: stage === 'plan' ? '@plan' : '@merge',
            terminalId: 'codex',
            task: 't',
            branch: 'feature',
            name: 'Codex',
            kind: 'agent',
            adapter: 'codex',
            model: 'made-up',
          },
          spec: { command: 'codex', cwd: tree.path },
          history: [],
        } as unknown as SessionRecord,
      ],
    })
    const launched = () =>
      stage === 'plan'
        ? vi.mocked(awaitSessions.startTerminal).mock.calls.length
        : vi.mocked(jobs.startMerge).mock.calls.length
    await withFollower(async () => {
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ status: 'paused', pauseKind: 'needsUser' })
      expect(autoRun('p', 't')?.reason).toContain("can't use model ‘made-up’")
      expect(ipc.terminalStop).toHaveBeenCalledExactlyOnceWith(sid)
      expect(launched()).toBe(0)
      await resumeAuto('p', 't')
      await flush()
      expect(launched()).toBe(1)
      expect(autoRun('p', 't')).toMatchObject({ stage, status: 'running' })
    })
  },
)

test('Resume after a usage limit retries a provider job on the model chosen since', async () => {
  load()
  const providers = await import('./orchestration')
  const limited = {
    id: 'build',
    state: 'paused',
    kind: 'implementation',
    coordinator: null,
    jobs: [
      {
        id: 'job',
        state: 'failed',
        sessionId: 'worker',
        terminal: { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent', model: 'old' },
      },
    ],
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.providerRuns).mockResolvedValue([limited])
  vi.mocked(providers.controlProviderRun).mockResolvedValue(limited)
  useStore.setState({
    sessions: {
      worker: {
        running: true,
        startedMs: 1000,
        status: { agent: { limitStoppedMs: 1200 } },
      } as SessionState,
    },
    workspaceSettings: { agentModels: { worker: { codex: 'gpt-5' } } },
  })
  setRun({
    stage: 'implement',
    implementationRun: 'build',
    workers: ['codex'],
    status: 'paused',
    pauseKind: 'usage',
  })
  await resumeAuto('p', 't')
  expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'build', {
    kind: 'retry',
    job: 'job',
    terminal: expect.objectContaining({
      id: 'codex',
      model: 'gpt-5',
      continuation: { agent: 'Codex', stage: 'Build', sinceMs: 1000 },
    }),
  })
})

test('a provider job’s refused model pauses the run, and Resume retries it on the current choice', async () => {
  vi.useFakeTimers()
  load()
  const providers = await import('./orchestration')
  const reason = "Sub-builder can't use model ‘made-up’ (Codex): Not supported."
  const building = {
    id: 'build',
    state: 'paused',
    kind: 'implementation',
    jobs: [
      {
        id: 'job',
        state: 'failed',
        sessionId: 'worker',
        requestId: 'req',
        error: reason,
        terminal: { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent', model: 'made-up' },
      },
    ],
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.driveProviderRuns).mockResolvedValue([building])
  vi.mocked(providers.providerRuns).mockResolvedValue([building])
  vi.mocked(providers.controlProviderRun).mockResolvedValue(building)
  useStore.setState({
    sessions: {
      worker: { running: true, status: { modelRejected: 'Not supported.' } } as SessionState,
    },
    sessionRecords: [
      { id: 'worker', requestIds: ['req'], metadata: {}, spec: {} } as unknown as SessionRecord,
    ],
    workspaceSettings: { agentModels: { worker: { codex: 'gpt-5' } } },
  })
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ startedMs: 1000, running: true } as never)
  setRun({ stage: 'implement', implementationRun: 'build', workers: ['codex'], autonomous: true })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ status: 'paused', reason })
    expect(providers.controlProviderRun).not.toHaveBeenCalledWith(
      'p',
      'build',
      expect.objectContaining({ kind: 'retry' }),
    )
  })
  expect(ipc.terminalStop).toHaveBeenCalledWith('worker')
  // A later prompt in the refused terminal clears its status; the job's error still names it.
  useStore.setState({ sessions: { worker: { running: false, status: {} } as SessionState } })
  await resumeAuto('p', 't')
  expect(providers.controlProviderRun).toHaveBeenCalledWith('p', 'build', {
    kind: 'retry',
    job: 'job',
    terminal: expect.objectContaining({ id: 'codex', model: 'gpt-5' }),
  })
})

test('a run continued with the available findings leaves its refused scanner alone', async () => {
  load()
  const providers = await import('./orchestration')
  vi.mocked(providers.controlProviderRun).mockClear()
  const continued = {
    id: 'scan',
    state: 'complete',
    kind: 'scan',
    jobs: [
      {
        id: 'job',
        state: 'failed',
        error: "Scanner can't use model ‘made-up’ (Codex): Not supported.",
        terminal: { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent' },
      },
    ],
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.providerRuns).mockResolvedValue([continued])
  setRun({
    stage: 'scan',
    scanRound: 'scan',
    status: 'paused',
    scanners: ['codex'],
    autonomous: true,
  })
  await resumeAuto('p', 't')
  expect(providers.controlProviderRun).not.toHaveBeenCalled()
  expect(autoRun('p', 't')).toMatchObject({ status: 'running' })
})

function waitInBackground(sinceMs = 1200) {
  const session = useStore.getState().sessions.s
  useStore.setState({
    sessions: {
      s: {
        ...session,
        status: {
          ...session.status!,
          agent: { ...session.status!.agent!, sinceMs, backgroundWork: true },
        },
      },
    },
  })
}

test.each(['plan', 'implement'] as const)(
  'an agent with background work is neither prompted nor relaunched in %s',
  async (stage) => {
    vi.useFakeTimers()
    vi.setSystemTime(2000)
    autonomousPlanner({ stage, planMark: 'old' })
    if (stage === 'implement')
      vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Plan', cut: false })
    waitInBackground()
    await withFollower(async () => {
      await flush()
      await vi.advanceTimersByTimeAsync(120000)
      await flush()
      expect(autoRun('p', 't')).toMatchObject({
        stage,
        status: 'running',
        reason: "Waiting for the agent's background work",
      })
      expect(autoRun('p', 't')?.recovery).toBeUndefined()
      expect(ipc.terminalPrompt).not.toHaveBeenCalled()
      expect(ipc.terminalStop).not.toHaveBeenCalled()
    })
  },
)

test('a saved plan settles the plan stage while background work goes on', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  autonomousPlanner({ planMark: 'old' })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Saved plan', cut: false })
  waitInBackground()
  await withFollower(async () => {
    await flush()
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('implement')
    expect(ipc.terminalPrompt).not.toHaveBeenCalled()
  })
})

test('a written verdict settles a review while background work goes on', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  load()
  useStore.setState({ sessions: { s: reviewSession('review') } })
  waitInBackground()
  useStore.setState({
    sessionRecords: [
      {
        id: 's',
        metadata: { projectId: 'p', componentId: '@review', kind: 'agent', branch: 'feature' },
        spec: { cwd: tree.path },
        snapshot: null,
      },
    ] as unknown as SessionRecord[],
  })
  setRun({ sessionId: 's', turnSince: 1000, launchAtMs: 1000, effort: 'light' })
  await withFollower(async () => {
    await flush()
    await vi.advanceTimersByTimeAsync(60000)
    await flush()
    expect(autoRun('p', 't')).toMatchObject({
      stage: 'review',
      status: 'running',
      reason: "Waiting for the agent's background work",
    })
    vi.mocked(ipc.reviewRead).mockResolvedValue({
      ...findings(),
      reviewers: [{ lane: null, finished: true, verdict: findings().verdict }],
    })
    await vi.advanceTimersByTimeAsync(5000)
    await flush()
    expect(autoRun('p', 't')?.stage).toBe('mergeGate')
  })
})

test('a round no reviewer wrote says so instead of an unreadable verdict', () => {
  const silent = {
    ...findings(),
    verdict: null,
    reviewers: [{ lane: null, finished: false, verdict: null }],
  }
  expect(nextStep(run(), silent).reason).toBe('The review wrote no findings')
})

test('with Auto deciding cleanup, a run at the merge gate still waits for approval', async () => {
  load()
  useStore.setState({ workspaceSettings: { autoWorktreeCleanup: true } })
  setRun({ stage: 'mergeGate', status: 'waitingOnYou' })
  await withFollower(async () => {
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'mergeGate', status: 'waitingOnYou' })
    expect(jobs.startMerge).not.toHaveBeenCalled()
  })
})

test('a merge started by hand keeps its cleanup prompt without a note that Auto kept the worktree', async () => {
  load()
  useStore.setState({ workspaceSettings: { autoWorktreeCleanup: true } })
  const source = useStore.getState().tasks.find((t) => t.id === 't')!.worktree
  useStore.setState((s) => ({
    workspaceSettings: {
      ...s.workspaceSettings,
      mergeCleanupJobs: [{ id: 'manual', projectId: 'p', request: { source }, auto: false }],
    },
  }))
  vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
  setRun({ stage: 'mergeGate', status: 'waitingOnYou' })
  await withFollower(async () => {
    await flush()
    await flush()
    expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
    expect(useStore.getState().message).not.toContain('Auto didn’t run the merge')
  })
})

test.each([true, false])(
  'a merge made outside Auto says the worktree was kept only when Auto decides (%s)',
  async (enabled) => {
    load()
    useStore.setState({ workspaceSettings: { autoWorktreeCleanup: enabled } })
    vi.mocked(ipc.mergeOutcome).mockResolvedValue('merged')
    setRun({ stage: 'mergeGate', status: 'waitingOnYou' })
    await withFollower(async () => {
      await flush()
      await flush()
      expect(autoRun('p', 't')).toMatchObject({ stage: 'done', status: 'done' })
      const kept = useStore.getState().message.includes('Auto didn’t run the merge')
      expect(kept).toBe(enabled)
    })
  },
)

test.each(['plan', 'implement', 'validate', 'review', 'mergeGate'] as const)(
  'redirects Auto to %s with its ownership and budget intact',
  async (stage) => {
    load()
    vi.mocked(ipc.planRead).mockResolvedValue({ text: 'Build it', cut: false })
    setRun({
      status: 'paused',
      round: 2,
      reviewedHead: 'abc',
      reviewRound: 'old',
      resumeTrigger: { kind: 'time', atMs: 999999 },
      log: [{ text: 'prior', atMs: 10 }],
    })
    await redirectAuto('p', 't', autoRun('p', 't')!, stage)
    const changed = autoRun('p', 't')!
    expect(changed).toMatchObject({
      ownershipId: 'run',
      stage,
      round: 2,
      goal: 'Goal',
      status: stage === 'mergeGate' ? 'waitingOnYou' : 'running',
    })
    expect(changed.runId).not.toBe('run')
    expect(changed.reviewedHead).toBeUndefined()
    expect(changed.reviewRound).toBeUndefined()
    expect(changed.resumeTrigger).toBeUndefined()
    expect(changed.log[0].text).toBe('prior')
    expect(changed.log.at(-1)?.text).toContain(stage === 'review' ? 'restarted' : 'changed')
  },
)
test('redirect waits for every owned review lane and preserves validation failures', async () => {
  load()
  setRun({
    sessionId: 'a',
    sessionOwned: true,
    sessionStartedMs: 12,
    laneSessions: [{ sessionId: 'b', startedMs: 12 }],
    validationFindings: 'broken',
  })
  const active = new Set(['a', 'b'])
  vi.mocked(ipc.terminalSnapshot).mockImplementation(async (id) =>
    active.has(id)
      ? ({ running: true, startedMs: 12 } as Awaited<ReturnType<typeof ipc.terminalSnapshot>>)
      : null,
  )
  vi.mocked(ipc.terminalStop).mockImplementation(async (id) => {
    expect(autoRun('p', 't')?.stage).toBe('review')
    active.delete(id)
  })
  await redirectAuto('p', 't', autoRun('p', 't')!, 'validate')
  expect(active.size).toBe(0)
  expect(autoRun('p', 't')).toMatchObject({ stage: 'validate', validationFindings: 'broken' })
})
test('a failed redirect stays paused without starting replacement work', async () => {
  load()
  setRun({ sessionId: 's', sessionOwned: true, sessionStartedMs: 1000 })
  vi.mocked(ipc.terminalSnapshot).mockRejectedValueOnce(new Error('offline'))
  await expect(redirectAuto('p', 't', autoRun('p', 't')!, 'plan')).rejects.toThrow('offline')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'review', status: 'paused', stopPending: true })
})
test('redirect refuses an agent question, exhausted fix budget, missing plan and stale target before interruption', async () => {
  load()
  setRun({ waitingFor: 'agentInput' })
  await expect(redirectAuto('p', 't', autoRun('p', 't')!, 'review')).rejects.toThrow('Answer')
  setRun({ round: 3 })
  const old = autoRun('p', 't')!
  await expect(redirectAuto('p', 't', old, 'fix')).rejects.toThrow('budget')
  await expect(redirectAuto('p', 't', old, 'implement')).rejects.toThrow('plan')
  setRun({ runId: 'new' })
  await expect(redirectAuto('p', 't', old, 'review')).rejects.toThrow('changed')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

const leadTeam = {
  projectId: 'p',
  task: null,
  lead: { sessionId: 'lead', generation: 1 },
  state: 'running',
} as import('./chatTeams').ChatTeam
async function requestAuto(
  action: import('../types').WorkflowAction,
  settings: Record<string, unknown> = {},
) {
  const { applyLeadControl } = await import('./leadAutoControls')
  return applyLeadControl(leadTeam, 't', {
    id: 'request',
    action,
    settings: { runId: 'run', ...settings },
    state: 'starting',
    result: null,
  })
}
test('lead requires current user direction or an opted-in autonomous run', async () => {
  load()
  setRun({ autonomous: true })
  const before = useStore.getState().workspaceSettings
  try {
    await expect(requestAuto('setAutoStage', { stage: 'plan', autonomous: true })).rejects.toThrow(
      'disabled',
    )
    await expect(
      requestAuto('setAutoStage', { stage: 'plan', instruction: 'invented' }),
    ).rejects.toThrow('instruction')
    useStore.setState({ workspaceSettings: { ...before, allowLeadAutoRedirect: true } })
    setRun({ autonomous: true, status: 'paused', pauseKind: 'user' })
    await expect(requestAuto('setAutoStage', { stage: 'plan', autonomous: true })).rejects.toThrow(
      'disabled',
    )
    setRun({ autonomous: true, importedFrom: 'tracker' })
    await expect(requestAuto('setAutoStage', { stage: 'plan', autonomous: true })).rejects.toThrow(
      'disabled',
    )
    setRun({ autonomous: true })
    await requestAuto('setAutoStage', { stage: 'plan', autonomous: true })
    expect(autoRun('p', 't')?.stage).toBe('plan')
  } finally {
    useStore.setState({ workspaceSettings: before })
  }
})
test('an explicit instruction redirects Auto in the selected worktree and rejects a replay', async () => {
  load()
  setRun()
  const instruction = 'Go back to Plan'
  const { logSimple } = await import('./simpleActions')
  logSimple('p', null, {
    kind: 'prompt',
    stage: 'plan',
    sessionId: 'lead',
    generation: 1,
    text: instruction,
    mentions: [],
  })
  await requestAuto('setAutoStage', { stage: 'plan', instruction })
  expect(autoRun('p', 't')?.stage).toBe('plan')
  await expect(requestAuto('setAutoStage', { stage: 'plan', instruction })).rejects.toThrow(
    'changed',
  )
})
test('lead schedule, usage preferences and cancellation use the same run and preserve a one-time choice', async () => {
  load()
  setRun({ status: 'paused', pauseKind: 'user' })
  const atMs = Date.now() + 60000
  await requestAuto('scheduleAutoResume', { atMs })
  await requestAuto('setAutoUsageResume', { enabled: true })
  expect(autoRun('p', 't')).toMatchObject({
    resumeTrigger: { kind: 'time', atMs },
    resumeOnUsageReset: true,
  })
  await requestAuto('cancelAutoResume')
  expect(autoRun('p', 't')?.resumeTrigger).toBeUndefined()
  await expect(requestAuto('scheduleAutoResume', { atMs: 1 })).rejects.toThrow('future')
})
test('lead can skip paused validation only on request', async () => {
  load()
  setRun({ stage: 'validate', status: 'paused', validationFindings: 'broken' })
  const instruction = 'Skip validation'
  const { logSimple } = await import('./simpleActions')
  logSimple('p', null, {
    kind: 'prompt',
    stage: 'plan',
    sessionId: 'lead',
    generation: 1,
    text: instruction,
    mentions: [],
  })
  await requestAuto('skipAutoStage', { instruction })
  expect(autoRun('p', 't')?.stage).toBe('review')
  expect(autoRun('p', 't')?.validationFindings).toBeUndefined()
})
test('the lead catalog distinguishes scheduled and user pauses', async () => {
  load()
  const { leadAutoCatalog } = await import('./leadAutoCatalog')
  setRun({ status: 'paused', pauseKind: 'scheduled', resumeTrigger: { kind: 'time', atMs: 1 } })
  expect((await leadAutoCatalog('p', null, []))?.runs[0]?.needsUser).toBe(false)
  setRun({ status: 'paused', pauseKind: 'user', resumeTrigger: undefined })
  expect((await leadAutoCatalog('p', null, []))?.runs[0]?.needsUser).toBe(true)
})
test('lead sees validation outcomes and names the checks accepted on request', async () => {
  load()
  const id = 'lint:secrets'
  setRun({
    stage: 'validate',
    status: 'paused',
    pauseKind: 'needsUser',
    reviewChecks: [id],
    validationHead: 'abc',
    validationMark: (await autoSnapshot('p', 't', run())).workMark,
    validationChecks: [{ id, status: 'notRun', detail: 'private' }],
  })
  const { leadAutoCatalog } = await import('./leadAutoCatalog')
  const entry = (await leadAutoCatalog('p', null, []))?.runs[0]
  expect(entry?.validationChecks).toEqual([{ id, status: 'notRun' }])
  expect(entry).toMatchObject({ incompleteChecks: [id], validationOverridden: false })
  const instruction = 'Continue without these checks'
  const { logSimple } = await import('./simpleActions')
  logSimple('p', null, {
    kind: 'prompt',
    stage: 'plan',
    sessionId: 'lead',
    generation: 1,
    text: instruction,
    mentions: [],
  })
  expect(await requestAuto('skipAutoStage', { instruction })).toBe('Continued without lint:secrets')
  expect(autoRun('p', 't')?.validationOverridden).toBe(true)
})
test('lead reports worktree blockers, review and remaining fix budget', async () => {
  load()
  setRun({
    branch: 'feature',
    round: 2,
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
  })
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings({ high: 1 }))
  const { leadAutoCatalog } = await import('./leadAutoCatalog')
  expect((await leadAutoCatalog('p', null, []))?.runs[0]).toMatchObject({
    worktree: 't',
    remaining: 1,
    review: { verdict: { counts: { high: 1 } } },
    controls: { changeAgent: true },
    destinations: { scan: 'No scanners configured' },
  })
})

test('lead retry resumes a failed run with its original ownership and refuses pending stops', async () => {
  load()
  setRun({ status: 'failed', stopPending: true })
  await expect(requestAuto('retryAuto')).rejects.toThrow('Stop')
  setRun({ status: 'failed', round: 1 })
  await requestAuto('retryAuto')
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', ownershipId: 'run', round: 1 })
})
test('only a usage pause accepts a lead preset swap', async () => {
  loadLimitPresets()
  setRun({ status: 'paused', pauseKind: 'user' })
  await expect(requestAuto('resumeAuto', { device: 'claude' })).rejects.toThrow('unavailable')
  setRun({ ...usagePause, limitedProviders: ['codex'] })
  await requestAuto('resumeAuto', { device: 'claude' })
  expect(autoRun('p', 't')?.reviewers).toEqual(['claude', 'other'])
})

test('a schedule created during redirect preflight keeps its pause', async () => {
  load()
  setRun({ status: 'paused', pauseKind: 'interrupted', autonomous: true })
  const atMs = Date.now() + 60000
  const pending = redirectAuto('p', 't', autoRun('p', 't')!, 'plan', 'lead')
  scheduleAutoResume('p', 't', atMs)
  await expect(pending).rejects.toThrow('changed')
  expect(autoRun('p', 't')).toMatchObject({
    status: 'paused',
    runId: 'run',
    resumeTrigger: { atMs },
  })
  expect(() => scheduleAutoResume('p', 't', Number.MAX_SAFE_INTEGER)).toThrow('future')
})

test('Resume keeps explicit approval after redirecting a clean automatic run', async () => {
  load()
  vi.mocked(ipc.reviewRead).mockResolvedValue(findings())
  setRun({
    effort: 'light',
    merge: { mode: 'auto', destinationBranch: 'main' },
    reviewedHead: 'abc',
  })
  await redirectAuto('p', 't', autoRun('p', 't')!, 'mergeGate')
  await resumeAuto('p', 't')
  const resumed = autoRun('p', 't')!
  expect(resumed.stage).toBe('mergeGate')
  expect(nextStep(resumed).status).toBe('waitingOnYou')
})

test('a lead scan skip records the actor in Auto history', async () => {
  const { providers } = await autonomousScan()
  setRun({ stage: 'scan', scanRound: 'scan', status: 'paused' })
  vi.mocked(providers.controlProviderRun).mockResolvedValueOnce({} as never)
  await skipStage('p', 't', 'lead')
  expect(autoRun('p', 't')?.log.at(-1)?.text).toContain('skipped by the lead')
})

test('project checkout changes name the branch in Chat', async () => {
  load()
  useStore.getState().patchTask('p', null, { auto: run({ branch: 'feature' }) })
  const { logAutoChange } = await import('./simpleActions')
  logAutoChange('p', null, 'review', 'setAutoStage', 'lead', 'Restarted Review')
  expect(useStore.getState().taskWorkspaces[''].simple?.log.at(-1)).toMatchObject({
    text: 'feature · Restarted Review',
  })
})

test('a post-stop redirect check failure clears stopPending instead of leaving Stop stuck', async () => {
  load()
  setRun({ status: 'running', stage: 'review' })
  let calls = 0
  await expect(
    redirectAuto('p', 't', autoRun('p', 't')!, 'plan', 'lead', '', () => {
      if (++calls === 2) throw new Error('Policy revoked')
    }),
  ).rejects.toThrow('Policy revoked')
  const paused = autoRun('p', 't')!
  expect(paused.status).toBe('paused')
  expect(paused.stopPending).toBeUndefined()
  expect(paused.reason).toContain('Could not change Auto stage.')
})

test('redirect after implement ignores a pruned completed provider run, but blocks missing runs during implement', async () => {
  load()
  const providers = await import('./orchestration')
  vi.mocked(providers.providerRuns).mockResolvedValue([])
  setRun({ stage: 'implement', implementationRun: 'pruned-build' })
  await expect(redirectAuto('p', 't', autoRun('p', 't')!, 'plan')).rejects.toThrow('integrated')
  setRun({ stage: 'review', implementationRun: 'pruned-build' })
  await redirectAuto('p', 't', autoRun('p', 't')!, 'plan')
  expect(autoRun('p', 't')?.stage).toBe('plan')
})

test('lead skipAutoStage fails when Auto resumes before the skip runs', async () => {
  load()
  setRun({ stage: 'validate', status: 'paused', sessionId: 's', sessionOwned: true })
  const instruction = 'Skip validation'
  const { logSimple } = await import('./simpleActions')
  logSimple('p', null, {
    kind: 'prompt',
    stage: 'plan',
    sessionId: 'lead',
    generation: 1,
    text: instruction,
    mentions: [],
  })
  vi.mocked(ipc.terminalSnapshot).mockImplementationOnce(async () => {
    setRun({ stage: 'validate', status: 'running', sessionId: 's', sessionOwned: true })
    return { running: true, startedMs: 1 } as Awaited<ReturnType<typeof ipc.terminalSnapshot>>
  })
  await expect(requestAuto('skipAutoStage', { instruction })).rejects.toThrow('skipped')
})

test('Stop cancels the reserved direct request before a Builder session is known', () => {
  load()
  setRun({ stage: 'implement', buildRequest: 'reserved', sessionId: undefined, workers: [] })
  stopAuto('p', 't')
  expect(ipc.buildControl).toHaveBeenCalledWith('p', 't', { kind: 'cancel', requestId: 'reserved' })
})

test('Resume gives up a stopped Builder under a new Build request', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Plan', cut: false })
  useStore.setState({
    sessions: { s: { running: false, startedMs: 1000, status: { stopped: true } } },
  } as unknown as Partial<ReturnType<typeof useStore.getState>>)
  setRun({
    stage: 'implement',
    status: 'paused',
    buildRequest: 'limited',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
  })
  await resumeAuto('p', 't')
  const resumed = autoRun('p', 't')!
  expect(resumed).toMatchObject({ stage: 'implement', status: 'running', sessionId: undefined })
  expect(resumed.buildRequest).toEqual(expect.any(String))
  expect(resumed.buildRequest).not.toBe('limited')
})

test('Resume keeps an undelivered Build request and rereads a restarted planner', async () => {
  load()
  vi.mocked(ipc.gitReview).mockResolvedValue({ changes: {}, affected: [] })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Plan', cut: false })
  const planner = { sessionId: 'planner', startedMs: 1000, generation: 3, owned: true }
  for (const [startedMs, generation, owned] of [
    [1000, 3, true],
    [2000, 4, false],
  ] as const) {
    useStore.setState({ sessions: { planner: { running: false, startedMs, generation } } })
    setRun({
      stage: 'implement',
      status: 'paused',
      buildRequest: 'pending',
      sessionId: undefined,
      handoffPlanner: planner,
    })
    await resumeAuto('p', 't')
    expect(autoRun('p', 't')).toMatchObject({
      status: 'running',
      buildRequest: 'pending',
      handoffPlanner: { sessionId: 'planner', generation, owned },
    })
  }
})

test('skipStage cancels a pending direct Build and stops an owned handoffPlanner', async () => {
  load()
  useStore.setState({
    sessions: { planner: { running: true, startedMs: 1000, generation: 3 } },
  } as unknown as Partial<ReturnType<typeof useStore.getState>>)
  setRun({
    stage: 'implement',
    status: 'paused',
    buildRequest: 'pending',
    sessionId: undefined,
    handoffPlanner: { sessionId: 'planner', startedMs: 1000, generation: 3, owned: true },
  })
  await skipStage('p', 't')
  expect(ipc.buildControl).toHaveBeenCalledWith('p', 't', { kind: 'cancel', requestId: 'pending' })
  expect(ipc.terminalStop).toHaveBeenCalledWith('planner')
  expect(autoRun('p', 't')).toMatchObject({ stage: 'review', status: 'running' })
})

test('Skip starts the review only once a Builder it cancelled has exited', async () => {
  load()
  vi.mocked(ipc.buildControl).mockResolvedValueOnce({
    destination: 'builder-1',
    state: 'confirmed',
    launchConfirmed: true,
    current: true,
    running: true,
  } as Awaited<ReturnType<typeof ipc.buildControl>>)
  let polls = 0
  vi.mocked(ipc.terminalSnapshot).mockImplementation(async () => {
    expect(autoRun('p', 't')?.stage).toBe('implement')
    return { running: ++polls < 3 } as never
  })
  setRun({ stage: 'implement', status: 'paused', buildRequest: 'reserved', sessionId: undefined })
  await skipStage('p', 't')
  expect(polls).toBe(3)
  expect(autoRun('p', 't')).toMatchObject({ stage: 'review', status: 'running' })
})

test('confirmed Stop waits for a running Builder cancelled by buildControl to exit', async () => {
  load()
  useStore.setState({
    sessionRecords: [
      {
        id: 'builder-1',
        metadata: { projectId: 'p', task: 't', componentId: '@root' },
        requestIds: ['reserved'],
      } as unknown as SessionRecord,
    ],
  })
  vi.mocked(ipc.buildControl).mockResolvedValueOnce({
    requestId: 'reserved',
    destination: 'builder-1',
    story: null,
    source: 'planner',
    generation: 1,
    revision: 'rev',
    approvedMs: 1,
    updatedMs: 2,
    state: 'confirmed',
    outcome: 'Started fresh',
    launchConfirmed: true,
    providerTurnConfirmed: null,
    current: true,
    running: true,
    working: true,
  })
  let polls = 0
  vi.mocked(ipc.terminalSnapshot).mockImplementation(async (id) => {
    if (id === 'builder-1') {
      polls++
      return {
        running: polls < 2,
        startedMs: 500,
        status: { stopped: true },
      } as Awaited<ReturnType<typeof ipc.terminalSnapshot>>
    }
    return null
  })
  setRun({
    stage: 'implement',
    status: 'paused',
    buildRequest: 'reserved',
    sessionId: undefined,
    workers: [],
  })
  await stopAuto('p', 't', autoRun('p', 't')!)
  expect(ipc.buildControl).toHaveBeenCalledWith('p', 't', { kind: 'cancel', requestId: 'reserved' })
  expect(polls).toBeGreaterThanOrEqual(2)
  expect(ipc.terminalStop).not.toHaveBeenCalledWith('builder-1')
  expect(autoRun('p', 't')).toMatchObject({ status: 'stopped' })
})

test.each(['retry', 'override', 'ask'] as const)(
  'incomplete extension validation: %s',
  async (action) => {
    load()
    const original = useStore.getState().extensions
    const id = 'lint:secrets'
    const requests: string[][] = []
    setCheckRunner(async ({ checks }) => {
      requests.push([...checks])
      if (requests.length === 1) throw new Error('private detail')
      return [{ id, status: 'passed', extensionId: 'lint', extensionName: 'Lint', text: '' }]
    })
    try {
      setRun({
        stage: 'validate',
        effort: 'light',
        autonomous: true,
        merge: { mode: action === 'ask' ? 'ask' : 'auto', destinationBranch: 'main' },
        reviewChecks: [id],
      })
      await withFollower(flush)
      const paused = autoRun('p', 't')!
      expect(paused.validationChecks).toMatchObject([
        { id, status: 'notRun', detail: 'Error: private detail' },
      ])
      const log = paused.log.map((l) => l.text).join('\n')
      expect(log).toContain('Validation incomplete: lint:secrets did not run')
      expect(log).not.toContain('Validation passed')
      expect(log).not.toContain('private detail')
      if (action === 'ask') {
        expect(paused.stage).toBe('review')
        expect(nextStep({ ...paused, stage: 'mergeGate' }).reason).toContain(
          'lint:secrets did not run',
        )
        return
      }
      expect(paused).toMatchObject({ stage: 'validate', status: 'paused', pauseKind: 'needsUser' })
      const current = snapshot({
        freshness: 'current',
        findings: findings(),
        workMark: paused.validationMark,
      })
      expect(mergeableHead(current, paused)).toBeUndefined()
      expect(inferStage(current, paused).stage).toBe('validate')
      if (action === 'retry') {
        const added = {
          id: 'new',
          enabled: true,
          errors: [],
          manifest: { contributes: { reviewChecks: [{ id: 'extra', title: 'Extra' }] } },
        } as unknown as Extension
        useStore.setState({ extensions: { extensions: [added], errors: [] } })
        await resumeAuto('p', 't')
        await withFollower(flush)
        expect(requests).toEqual([[id], [id]])
        expect(autoRun('p', 't')).toMatchObject({
          stage: 'review',
          validationChecks: [{ id, status: 'passed' }],
        })
        return
      }
      await skipStage('p', 't')
      const accepted = autoRun('p', 't')!
      expect(accepted).toMatchObject({ stage: 'review', validationOverridden: true })
      expect(mergeableHead(current, accepted)).toBe('abc')
      expect(
        mergeableHead(current, {
          ...accepted,
          validationChecks: [...accepted.validationChecks!, { id: 'lint:other', status: 'failed' }],
        }),
      ).toBeUndefined()
      const pending = {
        ...current,
        freshness: 'none' as const,
        findings: null,
        hasChanges: true,
      }
      expect(inferStage(pending, accepted).stage).toBe('review')
      expect(inferStage({ ...pending, workMark: 'edited' }, accepted).stage).toBe('validate')
      expect(inferStage({ ...current, workMark: 'edited' }, accepted).stage).toBe('validate')
      expect(inferStage(current, { ...accepted, validationHead: 'old' }).stage).toBe('validate')
      expect(
        mergeableHead(current, {
          ...accepted,
          validationChecks: undefined,
          validationOverridden: undefined,
        }),
      ).toBeUndefined()
    } finally {
      useStore.setState({ extensions: original })
      setCheckRunner(null)
    }
  },
)

test('acceptance requires the displayed pause and the validated revision', async () => {
  load()
  setRun({
    stage: 'validate',
    status: 'paused',
    pauseKind: 'needsUser',
    validationHead: 'abc',
    validationMark: 'before-edit',
    reviewChecks: ['lint:test'],
    validationChecks: [{ id: 'lint:test', status: 'notRun' }],
  })
  const displayed = autoRun('p', 't')!
  await expect(skipStage('p', 't')).rejects.toThrow('Retry validation')
  setRun({ ...displayed, pauseKind: 'interrupted' })
  await expect(skipStage('p', 't', 'lead', displayed)).rejects.toThrow('Auto changed')
  expect(autoRun('p', 't')?.stage).toBe('validate')
})

test('light retries keep passing actions for this revision and explain quarantine', async () => {
  load()
  const current = await autoSnapshot('p', 't', run())
  const id = 'lint:test'
  const report = {
    plan: {
      request: { kind: 'validateAffected' as const, componentId: 'a' },
      stages: [],
      skipped: [],
      sessions: ['ok'],
      task: 't',
    },
    results: [{ sessionId: 'ok', outcome: 'passed' as const, exitCode: 0 }],
  }
  setRun({
    stage: 'validate',
    effort: 'light',
    merge: { mode: 'auto', destinationBranch: 'main' },
    validation: [report],
    validationHead: current.source.head,
    validationMark: current.workMark,
    reviewChecks: [id],
    validationChecks: [{ id, status: 'notRun' }],
  })
  setCheckRunner(async () => [{ ...notRun(id, 'private'), reloadRequired: true }])
  try {
    await withFollower(flush)
    const paused = autoRun('p', 't')!
    expect(paused.reason).toContain('Reload extensions before retrying.')
    expect(paused.validation).toEqual([report])
  } finally {
    setCheckRunner(null)
  }
})

test('resuming incomplete validation respects discarded changes and current blockers', () => {
  const paused = run({
    stage: 'validate',
    status: 'paused',
    reviewChecks: ['a:x'],
    validationChecks: [{ id: 'a:x', status: 'notRun' }],
  })
  expect(inferStage(snapshot(), paused).stage).toBe('plan')
  const current = snapshot({
    hasChanges: true,
    freshness: 'current',
    findings: findings({ high: 1 }),
  })
  expect(inferStage(current, paused).stage).toBe('fix')
  expect(inferStage({ ...current, findings: findings() }, paused).stage).toBe('validate')
})

test('one skip advances a waiting Fix even when the follower pauses on exit', async () => {
  load()
  agent('needsInput', 1100)
  setRun({
    stage: 'fix',
    status: 'waitingOnYou',
    waitingFor: 'agentInput',
    sessionId: 's',
    sessionOwned: true,
    sessionStartedMs: 1000,
    turnSince: 1000,
  })
  vi.mocked(ipc.terminalStop).mockImplementation(async () => {
    useStore.setState({ sessions: { s: { ...useStore.getState().sessions.s, running: false } } })
    await flush()
    expect(autoRun('p', 't')?.status).toBe('paused')
  })
  await withFollower(async () => {
    await flush()
    await skipStage('p', 't')
    expect(ipc.terminalStop).toHaveBeenCalledWith('s')
    expect(autoRun('p', 't')?.stage).toBe('review')
  })
})

test('redirects retain failures without findings and retry failed light actions', async () => {
  load()
  setRun({
    status: 'paused',
    reviewChecks: ['a:x'],
    validationChecks: [{ id: 'a:x', status: 'failed' }],
  })
  await expect(redirectAuto('p', 't', autoRun('p', 't')!, 'mergeGate')).rejects.toThrow(
    'Resolve validation',
  )
  setRun({
    status: 'paused',
    effort: 'light',
    reviewChecks: ['a:x'],
    validation: [
      {
        plan: {
          request: { kind: 'validateAffected', componentId: 'a' },
          sessions: ['check'],
          stages: [],
          skipped: [],
          task: 't',
        },
        results: [{ sessionId: 'check', outcome: 'failed', exitCode: 1 }],
      },
    ],
  })
  await expect(redirectAuto('p', 't', autoRun('p', 't')!, 'mergeGate')).rejects.toThrow(
    'Resolve validation',
  )
  await redirectAuto('p', 't', autoRun('p', 't')!, 'validate')
  expect(autoRun('p', 't')).toMatchObject({
    revalidate: true,
    validationFindings: expect.any(String),
  })
})

test('Fix can use a recorded check failure when the summary is missing', async () => {
  load()
  useStore.setState({ sessionRecords: [reviewRecord('s', null, { running: false })] })
  setRun({
    status: 'paused',
    reviewChecks: ['a:x'],
    validationChecks: [{ id: 'a:x', status: 'failed' }],
  })
  await redirectAuto('p', 't', autoRun('p', 't')!, 'fix')
  expect(autoRun('p', 't')).toMatchObject({
    stage: 'fix',
    validationFindings: expect.stringContaining('a:x'),
  })
})

/** An Auto build whose sub-builders `presets` all stopped at their limit. */
async function limitedBuild(presets: ('codex' | 'claude')[]) {
  backupRun({ sessionId: undefined, sessionOwned: undefined, implementationRun: 'build' })
  const providers = await import('./orchestration')
  const { devices, sessionRecords } = useStore.getState()
  const preset = (id: string) => devices.find((d) => d.id === id)!
  const build = {
    id: 'build',
    state: 'paused',
    kind: 'implementation',
    coordinator: null,
    jobs: presets.map((id, i) => ({
      id: `job${i}`,
      state: 'failed',
      sessionId: `w${i}`,
      requestId: `launch${i}`,
      terminal: { id, name: id, command: preset(id).command, kind: 'agent' },
    })),
  } as unknown as import('./orchestration').ProviderRun
  vi.mocked(providers.providerRuns).mockResolvedValue([build])
  vi.mocked(providers.driveProviderRuns).mockResolvedValue([build])
  // As core does: a retried job waits to launch again.
  vi.mocked(providers.controlProviderRun)
    .mockReset()
    .mockImplementation(async (_project, _run, control) => {
      if (control.kind === 'retry')
        Object.assign(
          build.jobs.find((j) => j.id === control.job)!,
          {
            state: 'pending',
            sessionId: null,
          },
        )
      if (control.kind === 'resume') build.state = 'running'
      return build
    })
  useStore.setState({
    sessionRecords: presets.map((id, i) => ({
      ...sessionRecords[0],
      id: `w${i}`,
      requestIds: [`launch${i}`],
      metadata: {
        ...sessionRecords[0].metadata,
        device: id,
        name: id,
        command: preset(id).command,
      },
    })),
    sessions: Object.fromEntries(
      presets.map((id, i) => [
        `w${i}`,
        {
          running: true,
          startedMs: 1000,
          status: { agent: { state: 'idle', provider: id, limitStoppedMs: 1200 } },
        } as SessionState,
      ]),
    ),
  })
  const retries = () =>
    vi
      .mocked(providers.controlProviderRun)
      .mock.calls.flatMap(([, , c]) => (c.kind === 'retry' ? [[c.job, c.terminal?.device]] : []))
  return { retries }
}

test('jobs that stop together can move to the same backup', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  const { retries } = await limitedBuild(['codex', 'codex'])
  // Claude is the only other subscription, with two presets; both jobs take the first.
  await withFollower(async () => {
    await vi.waitFor(() => expect(retries()).toHaveLength(2))
  })
  expect(retries()).toEqual([
    ['job0', 'claude'],
    ['job1', 'claude'],
  ])
  expect(autoRun('p', 't')?.status).toBe('running')
})

test('one agent’s near reset does not hold back another whose reset is days away', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  const near = 2000 + 600_000
  const far = 2000 + 3 * 86_400_000
  const { retries } = await limitedBuild(['codex', 'claude'])
  const antigravity = {
    ...useStore.getState().devices[0],
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    adapter: 'antigravity' as const,
  }
  useStore.setState((s) => ({ devices: [...s.devices, antigravity] }))
  const usage = limitUsage(near)
  const spent = {
    ...usage,
    claude: {
      ...usage.codex,
      provider: 'claude',
      fiveHour: { ...usage.codex.fiveHour, resetsAtMs: far },
    },
  }
  useUsage.setState({ usage: spent as never })
  vi.mocked(ipc.usageRead).mockResolvedValue(spent as never)
  vi.mocked(ipc.agentProvider).mockImplementation(async (d) => d.adapter ?? 'codex')
  await withFollower(async () => {
    await vi.waitFor(() => expect(retries()).toHaveLength(1))
  })
  expect(retries()).toEqual([['job1', 'antigravity']])
})

test('stopping Auto while its limited jobs stop retries none of them', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  const { retries } = await limitedBuild(['codex'])
  vi.mocked(ipc.terminalStop).mockImplementationOnce(async () => {
    void pauseAuto('p', 't', 'Paused')
  })
  await withFollower(async () => {
    await vi.waitFor(() => expect(autoRun('p', 't')?.status).toBe('paused'))
    await flush()
  })
  expect(retries()).toEqual([])
})

test('a planner that saved its plan before its limit goes on to the build', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  backupRun({ stage: 'plan', planMark: 'old', plannerTurn: true, turnSince: 1100 })
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Finished plan', cut: false })
  const stages: string[] = []
  const unsubscribe = useStore.subscribe(() => {
    const run = autoRun('p', 't')
    if (run) stages.push(`${run.stage}:${run.status}`)
  })
  await withFollower(async () => {
    limitStoppedAgent(1200)
    await vi.waitFor(() => expect(autoRun('p', 't')?.stage).toBe('implement'))
  })
  unsubscribe()
  expect(stages).not.toContain('plan:paused')
  expect(autoRun('p', 't')?.handoffPlanner?.sessionId).toBe('s')
})

test.each([
  ['starts', false],
  ['can not start', true],
])('a reviewer at its limit beside one waiting for input: its backup %s', async (_, refused) => {
  vi.useFakeTimers()
  vi.setSystemTime(2000)
  backupReview(['lane'], ['other', 'codex'])
  const asking = reviewSession('needsInput')
  useStore.setState((s) => ({ sessions: { ...s.sessions, s: asking } }))
  setRun({
    ...autoRun('p', 't'),
    status: 'waitingOnYou',
    waitingFor: 'agentInput',
    inputSessionId: 's',
    observedWorking: true,
  })
  vi.mocked(jobs.startReviewAgent).mockReset()
  if (refused) vi.mocked(jobs.startReviewAgent).mockRejectedValue(new Error('No terminal'))
  else vi.mocked(jobs.startReviewAgent).mockResolvedValue('new-lane')
  await withFollower(async () => {
    await vi.waitFor(() =>
      expect(autoRun('p', 't')).toMatchObject(
        refused
          ? { status: 'paused', pauseKind: 'usage', limitedProviders: ['codex'] }
          : { laneSessions: [{ sessionId: 'new-lane' }] },
      ),
    )
  })
  if (refused) expect(autoRun('p', 't')?.reason).toContain('No terminal')
  else {
    // The other reviewer's question stays open, and the backup keeps running.
    expect(autoRun('p', 't')).toMatchObject({
      status: 'waitingOnYou',
      waitingFor: 'agentInput',
      inputSessionId: 's',
    })
    expect(ipc.terminalStop).not.toHaveBeenCalledWith('new-lane')
  }
})

test('an agent at its limit right after an answer is replaced, not waited on', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
  backupRun({
    status: 'waitingOnYou',
    waitingFor: 'agentInput',
    inputSessionId: 's',
    observedWorking: true,
  })
  const { implementPlannerPlan } = await import('./planHandoff')
  vi.mocked(implementPlannerPlan).mockReset()
  let atLaunch: AutoRun | null | undefined
  vi.mocked(implementPlannerPlan).mockImplementationOnce(async () => {
    atLaunch = autoRun('p', 't')
    return { sessionId: 'next', requestId: 'launch' }
  })
  await withFollower(async () => {
    limitStoppedAgent(1200)
    await vi.waitFor(() => expect(implementPlannerPlan).toHaveBeenCalled())
  })
  expect(vi.mocked(implementPlannerPlan).mock.calls[0][2]).toBe('claude')
  expect(atLaunch).toMatchObject({ status: 'running', stage: 'implement' })
  expect(atLaunch?.inputSessionId).toBeUndefined()
})

test.each([
  ['a stand-in', 'claude', 'custom'],
  ['the run’s own agent', 'codex', 'claude'],
])('changing %s held before launch keeps whose work it continues', async (_, held, next) => {
  const continuation = { agent: 'Codex', stage: 'Build', sinceMs: 1000 }
  backupRun({
    status: 'paused',
    pauseKind: 'usage',
    sessionId: undefined,
    sessionOwned: undefined,
    usageWait: { providers: [held as 'claude' | 'codex'], atMs: 9000 },
    backup: { agents: { codex: { device: held, continuation } }, tried: ['codex'] },
  })
  await resumeAutoWithAgent('p', 't', next)
  // The partial build isn't taken for a finished one either.
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', stage: 'implement' })
  const { backup } = autoRun('p', 't')!
  expect(Object.values(backup!.agents)).toEqual([{ device: next, continuation }])
})

test('resumeAutoWithAgent resolves an archived provider run through findProviderRun', async () => {
  const orch = await import('./orchestration')
  const archived = {
    id: 'archived-scan',
    projectId: 'p',
    task: 't',
    kind: 'scan' as const,
    state: 'paused' as const,
    goal: 'g',
    components: [],
    target: '/p',
    branch: 'b',
    sourceRevision: '1',
    integratedHead: '1',
    coordinator: null,
    workers: [],
    sealed: false,
    acceptedPartial: false,
    error: null,
    jobs: [
      {
        id: 'j1',
        preset: 'codex',
        terminal: { id: 'codex', name: 'Codex', kind: 'agent' as const, command: 'codex' },
        instructions: '',
        dependencies: [],
        components: [],
        task: 't',
        state: 'failed' as const,
        sessionId: 'scan-s',
        requestId: 'r1',
        worktree: null,
        branch: null,
        base: '1',
        commit: null,
        integratedHead: null,
        summary: null,
        report: null,
        error: 'limit',
        attempts: 1,
      },
    ],
  }
  useStore.setState((s) => ({
    sessionRecords: [
      ...s.sessionRecords,
      {
        id: 'scan-s',
        metadata: {
          projectId: 'p',
          projectName: 'P',
          projectRoot: '/p',
          componentId: 'a',
          terminalId: 'codex',
          name: 'Codex',
          kind: 'agent',
          device: 'codex',
        },
        spec: {
          id: 'scan-s',
          command: 'codex',
          cwd: '/p',
          env: {},
          readyWhen: '',
          service: false,
          notice: null,
          dirs: [],
        },
        snapshot: {
          generation: 1,
          data: [],
          end: 0,
          running: false,
          exitCode: 1,
          startedMs: 100,
          exitedMs: 200,
          truncated: false,
          notice: null,
          status: { agent: { limitStoppedMs: 200 } },
        },
        history: [],
        interrupted: false,
        requestIds: ['r1'],
      } as unknown as SessionRecord,
    ],
  }))
  backupRun({
    stage: 'scan',
    scanRound: 'archived-scan',
    scanners: ['codex'],
    status: 'paused',
    pauseKind: 'usage',
    limitedProviders: ['codex'],
  })
  vi.mocked(orch.providerRuns).mockResolvedValueOnce([])
  vi.mocked(orch.findProviderRun).mockResolvedValueOnce(archived)
  await resumeAutoWithAgent('p', 't', 'claude')
  expect(orch.findProviderRun).toHaveBeenCalledWith('p', 'archived-scan', [])
  expect(autoRun('p', 't')).toMatchObject({ status: 'running', scanners: ['claude'] })
})
