import { confirmationKey, saveConfirmation, useLeadConfirm } from './leadConfirm'
import { beforeEach, expect, test, vi } from 'vitest'
const pending = vi.hoisted(() => vi.fn(() => false))
vi.mock('./limitSwitch', () => ({ switchPending: pending }))
const mergeRequest = vi.hoisted(() => ({
  source: '/p',
  sourceBranch: 'feature',
  destination: '/main',
  destinationBranch: 'main',
}))
vi.mock('./ipc', () => ({
  terminalSnapshot: vi.fn(async () => ({ running: true })),
  planRead: vi.fn(async () => ({ text: '', savedMs: null, cut: false })),
  gitWorktrees: vi.fn(async () => [{ path: '/p', branch: 'feature' }]),
  gitBranches: vi.fn(async () => ['feature', 'main']),
  mergeSourceChanges: vi.fn(async () => []),
  mergeOutcome: vi.fn(async () => 'merged'),
  reviewRead: vi.fn(async () => ({ text: 'Verdict: issues' })),
  reviewFixSelectionRead: vi.fn(async () => null),
  reviewFixSelectionWrite: vi.fn(async (_p, _b, sel) => sel),
  terminalStop: vi.fn(async () => {}),
}))
vi.mock('./sessions', () => ({ startTerminal: vi.fn(async () => 'launch') }))
vi.mock('./stageRecord', () => ({
  recordStageLaunch: vi.fn(async () => {}),
  refuseWhileAutoRuns: vi.fn(),
}))
vi.mock('./chatTeams', () => ({ controlTeam: vi.fn(async () => {}), readChatTeams: vi.fn() }))
const leadPrompts = vi.hoisted(() => [] as Record<string, unknown>[])
vi.mock('./agentRoles', () => ({
  assigned: vi.fn(() => []),
  roleDevice: vi.fn(() => ({ id: 'planner', name: 'Planner', kind: 'agent', command: 'claude' })),
}))
vi.mock('./simpleActions', () => ({ logSimple: vi.fn() }))
vi.mock('./chatHistory', () => ({
  loadChats: vi.fn(async () => []),
  useChatHistory: { getState: () => ({ chats: {} }) },
}))
vi.mock('./plan', () => ({
  agentDevices: vi.fn((devices: unknown[]) => devices),
  plannerDevice: vi.fn(() => undefined),
}))
vi.mock('./fixOwner', () => ({
  chooseFix: vi.fn(() => ({ device: undefined })),
  continueReview: vi.fn(() => false),
}))
vi.mock('./planHandoff', () => ({
  implementPlannerPlan: vi.fn(async () => ({ sessionId: 'build', requestId: 'launch' })),
}))
vi.mock('./reviewHandoff', () => ({
  fixReviewFindings: vi.fn(async () => ({ sessionId: 'fix', requestId: 'launch' })),
}))
vi.mock('./reviewGate', () => ({
  MergeNotReady: class MergeNotReady extends Error {},
  fixRefusal: vi.fn(() => undefined),
  reviewRecordForFix: vi.fn(() => ({
    id: 'reviewer',
    metadata: { componentId: '__review__' },
    spec: { cwd: '/p' },
  })),
}))
vi.mock('./reviewAgents', () => ({
  reviewWorktreeBusy: vi.fn(() => false),
  defaultMergeDestination: vi.fn(() => 'main'),
  mergeDestinationRunning: vi.fn(() => false),
  // Reports the source's uncommitted changes the way the real preflight does.
  startMerge: vi.fn(async (options: { commitSource?: unknown }) => {
    const { mergeSourceChanges } = await import('./ipc')
    const changes = await mergeSourceChanges({} as never, '', '')
    return options.commitSource === 'report' && changes.length
      ? { kind: 'uncommitted', changes }
      : { kind: 'started', request: mergeRequest, sessionId: 'merge', requestId: 'merge-launch' }
  }),
}))
vi.mock('./sessionList', async (original) => ({
  ...(await original<typeof import('./sessionList')>()),
  sessionTimeMs: vi.fn(() => 0),
}))
vi.mock('./launchStage', () => ({
  taskOfWorktree: vi.fn(() => null),
  requireMergeReadiness: vi.fn(async () => {}),
  planningAgent: vi.fn(() => 'planner'),
}))
vi.mock('../types', async (original) => ({
  ...(await original<typeof import('../types')>()),
  plannerChatTask: vi.fn(),
  plannerSessionId: vi.fn(() => 'plan'),
}))
vi.mock('../store', () => ({
  useStore: { getState: vi.fn() },
  projectOf: vi.fn(() => ({ projectId: 'p', components: [{ id: 'api' }] })),
  projectStateOf: vi.fn(() => ({ stories: [], taskWorkspaces: {} })),
  workspaceOf: vi.fn((_state: unknown, task: string | null) => ({
    rootTerminals: [],
    simple: { startedMs: 1, log: task === null ? leadPrompts : [] },
  })),
}))
vi.mock('./stories', () => ({
  findStory: vi.fn(async (_project: string, id: string) => ({ id, components: ['api'] })),
  storyComponents: vi.fn(() => ['api']),
  launchStoryPlanner: vi.fn(async () => 'story-launch'),
}))
import { useStore } from '../store'
import { PLAN_SCOPE, TASK_ROOT_SCOPE } from '../types'
import { controlTeam, readChatTeams, type ChatTeam } from './chatTeams'
import { roleDevice } from './agentRoles'
import {
  reviewRead,
  reviewFixSelectionRead,
  reviewFixSelectionWrite,
  gitWorktrees,
  mergeOutcome,
  mergeSourceChanges,
  planRead,
  terminalSnapshot,
  terminalStop,
} from './ipc'
import { leadPlanFile, settleLeadStage, startLeadStage } from './leadStages'
import { requireMergeReadiness } from './launchStage'
import { MergeNotReady, fixRefusal, reviewRecordForFix } from './reviewGate'
import { implementPlannerPlan } from './planHandoff'
import { fixReviewFindings } from './reviewHandoff'
import { mergeDestinationRunning, reviewWorktreeBusy, startMerge } from './reviewAgents'
import { startTerminal } from './sessions'
import { recordStageLaunch, refuseWhileAutoRuns } from './stageRecord'
import { logSimple } from './simpleActions'
import { launchStoryPlanner } from './stories'

const team = { id: 'team', projectId: 'p', task: 't1', target: '/p' } as ChatTeam
const request = (
  action: string,
  state = 'starting',
  result: string | null = null,
  settings: Record<string, unknown> = action === 'startMerge'
    ? { instruction: 'Merge when both are clean' }
    : {},
) =>
  ({ id: 'request', action, settings, state, result }) as NonNullable<ChatTeam['requests']>[number]
const running = request('startBuild', 'running', '{"sessionId":"build","startedMs":100}')
const withSessions = (sessions: unknown, devices: unknown[] = []) =>
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions,
    devices,
    agentRoles: {},
    workspaceSettings: {},
  } as unknown as ReturnType<typeof useStore.getState>)
const lastControl = () => vi.mocked(controlTeam).mock.lastCall?.[1]
const seedPrompt = (text: string) => {
  leadPrompts.push({
    id: `p-${leadPrompts.length + 1}`,
    atMs: leadPrompts.length + 1,
    kind: 'prompt',
    stage: 'plan',
    sessionId: 'lead',
    generation: 1,
    text,
    mentions: [],
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  leadPrompts.length = 0
  useLeadConfirm.setState({ entries: {} })
  seedPrompt('Merge when both are clean')
  seedPrompt('What is running?')
  withSessions({})
})

test('a build launches for the owning team and stays active on its agent', async () => {
  await startLeadStage(team, request('startBuild'))
  expect(vi.mocked(implementPlannerPlan).mock.calls[0][4]).toEqual({
    projectId: 'p',
    task: 't1',
    chatTeam: 'team',
  })
  expect(controlTeam).toHaveBeenCalledWith(
    team,
    expect.objectContaining({ kind: 'note', sessions: ['build'] }),
  )
  expect(lastControl()).toMatchObject({ kind: 'requestState', state: 'running' })
})

const ended = (id: string) =>
  withSessions({ [id]: { running: true, status: { agent: { state: 'review', sinceMs: 200 } } } })
const planning = request('startPlan', 'starting', null, { goal: 'Plan the importer' })
const planRun = request('startPlan', 'running', '{"sessionId":"plan","startedMs":100}')
const waiting = (id: string) =>
  withSessions({
    [id]: {
      running: true,
      status: { agent: { state: 'review', sinceMs: 200, backgroundWork: true } },
    },
  })
const mergeRun = request(
  'startMerge',
  'running',
  JSON.stringify({ sessionId: 'merge', startedMs: 100, merge: mergeRequest }),
)

test('a plan starts the plan role with the request in its briefing', async () => {
  await startLeadStage(team, planning)
  expect(startTerminal).toHaveBeenCalledWith(
    PLAN_SCOPE,
    'planner',
    't1',
    'p',
    expect.objectContaining({ kickoff: { kind: 'planRequest' }, planRequest: 'Plan the importer' }),
  )
  expect(lastControl()).toMatchObject({ kind: 'requestState', state: 'running' })
})

test('a plan for a story gives its planner the story briefing in the team worktree', async () => {
  await startLeadStage(team, request('startPlan', 'starting', null, { story: 's1' }))
  expect(launchStoryPlanner).toHaveBeenCalledExactlyOnceWith(
    'p',
    't1',
    'planner',
    { id: 's1', components: ['api'] },
    ['api'],
    undefined,
    undefined,
  )
  expect(startTerminal).not.toHaveBeenCalled()
  expect(lastControl()).toMatchObject({ kind: 'requestState', state: 'running' })
})

test("a story plan keeps the user's goal and treats no components as the story's", async () => {
  await startLeadStage(
    team,
    request('startPlan', 'starting', null, { story: 's1', goal: 'Skip CSV', components: [] }),
  )
  expect(launchStoryPlanner).toHaveBeenCalledExactlyOnceWith(
    'p',
    't1',
    'planner',
    { id: 's1', components: ['api'] },
    ['api'],
    'Skip CSV',
    undefined,
  )
})

test("a plan keeps only the lead's components still on the map", async () => {
  const components = (named: unknown) =>
    startLeadStage(
      team,
      request('startPlan', 'starting', null, { goal: 'Plan', components: named }),
    )
  await components(['api', 'gone'])
  expect(vi.mocked(startTerminal).mock.lastCall?.[4]?.components).toEqual(['api'])
  await components([])
  expect(vi.mocked(startTerminal).mock.lastCall?.[4]?.components).toBeUndefined()
})

test('a plan or merge without an agent preset says to choose one', async () => {
  vi.mocked(roleDevice).mockReturnValueOnce(undefined as unknown as ReturnType<typeof roleDevice>)
  await expect(startLeadStage(team, planning)).rejects.toThrow(
    'Choose an agent for the plan role first',
  )
  vi.mocked(roleDevice).mockReturnValueOnce(undefined as unknown as ReturnType<typeof roleDevice>)
  await expect(startLeadStage(team, request('startMerge'))).rejects.toThrow(
    'Choose an agent for the merge role first',
  )
  expect(startMerge).not.toHaveBeenCalled()
})

test('a plan never replaces a planner that is already running', async () => {
  withSessions({ plan: { running: true } })
  await expect(startLeadStage(team, planning)).rejects.toThrow('already running')
  expect(startTerminal).not.toHaveBeenCalled()
})

test('a finished planner reports whether it saved a plan', async () => {
  ended('plan')
  await settleLeadStage(team, planRun)
  expect(lastControl()).toMatchObject({ state: 'failed' })
  vi.mocked(planRead).mockResolvedValueOnce({ text: 'Plan', savedMs: 150, cut: false })
  await settleLeadStage(team, planRun)
  expect(lastControl()).toMatchObject({ state: 'completed' })
  // The lead works from the project folder, so it is pointed at this worktree's plan
  // without shell-specific syntax that breaks in PowerShell or cmd.
  expect(lastControl()).toMatchObject({
    result: expect.stringContaining('t1.md beside the file named by PATCHBAY_PLAN_FILE'),
  })
  expect(leadPlanFile('t1')).not.toContain('$(dirname')
  expect(leadPlanFile(null)).toBe('the file named by PATCHBAY_PLAN_FILE')
})

test('even a clean merge requires a citation', async () => {
  await expect(startLeadStage(team, request('startMerge', 'starting', null, {}))).rejects.toThrow(
    'instruction',
  )
  expect(startMerge).not.toHaveBeenCalled()
})

test('a merge to the default destination can cite earlier standing permission', async () => {
  await startLeadStage(team, request('startMerge'))
  expect(logSimple).toHaveBeenCalledWith(
    'p',
    null,
    expect.objectContaining({
      cited: 'Merge when both are clean',
      text: 'Merging (feature → main)',
    }),
  )
  expect(startMerge).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ lead: true, destinationBranch: 'main', commitSource: 'report' }),
  )
  expect(lastControl()).toMatchObject({ kind: 'requestState', state: 'running' })
})

test('a merge never joins one already running in its destination', async () => {
  vi.mocked(gitWorktrees).mockResolvedValueOnce([
    { path: '/p', branch: 'feature' },
    { path: '/main', branch: 'main' },
  ] as Awaited<ReturnType<typeof gitWorktrees>>)
  vi.mocked(mergeDestinationRunning).mockReturnValueOnce(true)
  await expect(startLeadStage(team, request('startMerge'))).rejects.toThrow('already running')
  expect(vi.mocked(mergeDestinationRunning).mock.calls[0][2]).toBe('/main')
  expect(startMerge).not.toHaveBeenCalled()
})

test('a merge that finished the task while launching is not an error', async () => {
  vi.mocked(terminalStop).mockClear()
  vi.mocked(readChatTeams).mockResolvedValueOnce([
    { ...team, requests: [request('startMerge', 'completed')] },
  ])
  vi.mocked(controlTeam)
    .mockResolvedValueOnce(team)
    .mockRejectedValueOnce(new Error('Request already claimed or finished'))
  await expect(startLeadStage(team, request('startMerge'))).resolves.toBeUndefined()
  expect(terminalStop).not.toHaveBeenCalled()
})

test('a stage Stop work failed while it launched stops the agent it started', async () => {
  vi.mocked(terminalStop).mockClear()
  vi.mocked(readChatTeams).mockResolvedValueOnce([
    { ...team, requests: [request('startBuild', 'failed')] },
  ])
  vi.mocked(controlTeam)
    .mockResolvedValueOnce(team)
    .mockRejectedValueOnce(new Error('Request already claimed or finished'))
  await expect(startLeadStage(team, request('startBuild'))).resolves.toBeUndefined()
  expect(terminalStop).toHaveBeenCalledWith('build')
})

test('a merge commits uncommitted changes only when they were approved', async () => {
  vi.mocked(mergeSourceChanges).mockResolvedValue([' M a.ts'])
  await expect(startLeadStage(team, request('startMerge'))).rejects.toThrow(' M a.ts')
  expect(recordStageLaunch).not.toHaveBeenCalled()
  await expect(
    startLeadStage(
      team,
      request('startMerge', 'starting', null, { destination: 'dev', commitSource: [' M a.ts'] }),
    ),
  ).rejects.toThrow('instruction')
  seedPrompt('Commit a.ts and merge into dev')
  saveConfirmation(confirmationKey(team, request('startMerge')), {
    source: 'feature',
    destination: 'dev',
    confirmed: true,
    cited: 'Commit a.ts and merge into dev',
  })
  await startLeadStage(
    team,
    request('startMerge', 'starting', null, {
      destination: 'dev',
      commitSource: [' M a.ts'],
      instruction: 'Commit a.ts and merge into dev',
    }),
  )
  expect(startMerge).toHaveBeenLastCalledWith(
    expect.objectContaining({ destinationBranch: 'dev', commitSource: [' M a.ts'] }),
  )
  expect(logSimple).toHaveBeenCalledWith(
    'p',
    null,
    expect.objectContaining({ cited: 'Commit a.ts and merge into dev' }),
  )
  vi.mocked(mergeSourceChanges).mockResolvedValue([])
})

test('a confirmed merge stays quiet and any other outcome wakes the lead', async () => {
  ended('merge')
  await settleLeadStage(team, mergeRun)
  expect(lastControl()).toMatchObject({ state: 'completed', passive: true })
  vi.mocked(mergeOutcome).mockResolvedValueOnce('notMerged')
  await settleLeadStage(team, mergeRun)
  expect(lastControl()).toMatchObject({ state: 'failed' })
  expect(lastControl()).not.toHaveProperty('passive')
})

test('a merge the review holds back is refused unless the user asked to merge anyway', async () => {
  vi.mocked(requireMergeReadiness).mockImplementationOnce(async (_p, _s, _d, force) => {
    if (!force)
      throw new MergeNotReady({
        ready: false,
        freshness: 'current',
        verdict: 'issues',
        reasons: ['2 issues.'],
      })
  })
  await expect(startLeadStage(team, request('startMerge'))).rejects.toThrow(
    'only if they ask to merge regardless',
  )
  expect(startMerge).not.toHaveBeenCalled()
  await expect(
    startLeadStage(team, request('startMerge', 'starting', null, { mergeAnyway: true })),
  ).rejects.toThrow('instruction')
  expect(startMerge).not.toHaveBeenCalled()
  seedPrompt('Merge anyway')
  await expect(
    startLeadStage(
      team,
      request('startMerge', 'starting', null, { mergeAnyway: true, instruction: 'Merge anyway' }),
    ),
  ).rejects.toThrow('confirm')
  saveConfirmation(confirmationKey(team, request('startMerge')), {
    source: 'feature',
    destination: 'main',
    confirmed: true,
    cited: 'Merge anyway',
  })
  await startLeadStage(
    team,
    request('startMerge', 'starting', null, {
      mergeAnyway: true,
      instruction: 'Merge anyway',
    }),
  )
  expect(vi.mocked(requireMergeReadiness).mock.calls.at(-1)?.[3]).toBe(true)
  expect(startMerge).toHaveBeenCalledOnce()
  expect(logSimple).toHaveBeenCalledWith(
    'p',
    null,
    expect.objectContaining({ cited: 'Merge anyway' }),
  )
})

test('preflightLeadMerge reports all read-only blockers together and rejects stale commitSource', async () => {
  const { preflightLeadMerge } = await import('./leadStages')
  vi.mocked(gitWorktrees).mockResolvedValueOnce([
    { path: '/p', branch: 'feature' },
    { path: '/main', branch: 'main' },
  ] as Awaited<ReturnType<typeof gitWorktrees>>)
  vi.mocked(mergeDestinationRunning).mockReturnValueOnce(true)
  vi.mocked(requireMergeReadiness).mockRejectedValueOnce(
    new MergeNotReady({
      ready: false,
      freshness: 'current',
      verdict: 'issues',
      reasons: ['2 issues.'],
    }),
  )
  vi.mocked(mergeSourceChanges).mockResolvedValueOnce([' M a.ts'])
  await expect(preflightLeadMerge(team, request('startMerge'))).rejects.toThrow(
    /already running[\s\S]*only if they ask to merge regardless[\s\S]* M a\.ts/,
  )
  vi.mocked(mergeSourceChanges).mockResolvedValueOnce([' M b.ts'])
  await expect(
    preflightLeadMerge(
      team,
      request('startMerge', 'starting', null, {
        commitSource: [' M a.ts'],
        instruction: 'Commit a.ts',
      }),
    ),
  ).rejects.toThrow(' M b.ts')
  vi.mocked(mergeSourceChanges).mockResolvedValueOnce([])
  await expect(
    preflightLeadMerge(
      team,
      request('startMerge', 'starting', null, {
        commitSource: [' M a.ts'],
        instruction: 'Commit a.ts',
      }),
    ),
  ).rejects.toThrow('without commitSource')
})

test('preflightLeadMerge leaves unknown destination worktrees as undefined for Auto checks', async () => {
  const { taskOfWorktree } = await import('./launchStage')
  const { preflightLeadMerge } = await import('./leadStages')
  vi.mocked(gitWorktrees).mockResolvedValueOnce([
    { path: '/p', branch: 'feature' },
    { path: '/external', branch: 'main' },
  ] as Awaited<ReturnType<typeof gitWorktrees>>)
  vi.mocked(taskOfWorktree).mockReturnValueOnce(undefined)
  vi.mocked(refuseWhileAutoRuns).mockImplementation((_projectId, task) => {
    if (task === null) throw new Error('Auto is running in the project folder.')
  })
  try {
    await expect(preflightLeadMerge(team, request('startMerge'))).resolves.toMatchObject({
      destination: 'main',
    })
    expect(refuseWhileAutoRuns).toHaveBeenCalledWith('p', 't1')
    expect(refuseWhileAutoRuns).toHaveBeenCalledWith('p', undefined)
  } finally {
    vi.mocked(refuseWhileAutoRuns).mockReset()
  }
})

test('preflightLeadMerge bounds oversized uncommitted file lists', async () => {
  const { preflightLeadMerge } = await import('./leadStages')
  const many = Array.from({ length: 2000 }, (_, i) => ` M src/deeply/nested/path/file-${i}.ts`)
  vi.mocked(mergeSourceChanges).mockResolvedValueOnce(many)
  let caught = ''
  try {
    await preflightLeadMerge(team, request('startMerge'))
  } catch (error) {
    caught = String(error)
  }
  expect(caught).toContain('2000 uncommitted changes')
  expect(caught).toContain('too many to list')
  expect(new TextEncoder().encode(caught).length).toBeLessThan(64 * 1024)
})

test('confirmed merge reuses its saved citation even after the prompt leaves the open chat', async () => {
  saveConfirmation(confirmationKey(team, request('startMerge')), {
    source: 'feature',
    destination: 'main',
    confirmed: true,
    cited: 'Earlier chat approval',
  })
  await startLeadStage(
    team,
    request('startMerge', 'starting', null, {
      mergeAnyway: true,
      instruction: 'Earlier chat approval',
    }),
  )
  expect(startMerge).toHaveBeenCalledOnce()
  expect(logSimple).toHaveBeenCalledWith(
    'p',
    null,
    expect.objectContaining({ cited: 'Earlier chat approval' }),
  )
})

test('a fix needs this branch reviewed here and something left to fix', async () => {
  vi.mocked(reviewRecordForFix).mockReturnValueOnce(undefined)
  await expect(startLeadStage(team, request('startFix'))).rejects.toThrow('Review this worktree')
  vi.mocked(fixRefusal).mockReturnValueOnce('The review found nothing to fix')
  await expect(startLeadStage(team, request('startFix'))).rejects.toThrow(
    'The review found nothing to fix. Tell the user.',
  )
  expect(fixReviewFindings).not.toHaveBeenCalled()
})

test('refusing an empty Fix scope leaves saved choices untouched', async () => {
  vi.mocked(reviewRead).mockResolvedValueOnce({
    reviewedHead: 'abc',
    round: 'r',
    items: [{ index: 1 }],
  } as NonNullable<Awaited<ReturnType<typeof reviewRead>>>)
  await expect(
    startLeadStage(team, request('startFix', 'starting', null, { findings: [] })),
  ).rejects.toThrow('All findings')
  expect(reviewFixSelectionWrite).not.toHaveBeenCalled()
  expect(fixReviewFindings).not.toHaveBeenCalled()
})
test('a stale skip outside the report does not prevent Fix', async () => {
  vi.mocked(reviewRead).mockResolvedValueOnce({
    reviewedHead: 'abc',
    round: 'r',
    items: [{ index: 1 }],
  } as NonNullable<Awaited<ReturnType<typeof reviewRead>>>)
  vi.mocked(reviewFixSelectionRead).mockResolvedValueOnce({
    commit: 'abc',
    round: 'r',
    findings: [{ index: 2, skip: true, note: '' }],
    comments: [],
  })
  await startLeadStage(team, request('startFix'))
  expect(fixReviewFindings).toHaveBeenCalledOnce()
})
test('a fix waits for a review that may still be writing', async () => {
  vi.mocked(reviewWorktreeBusy).mockReturnValueOnce(true)
  await expect(startLeadStage(team, request('startFix'))).rejects.toThrow('current review')
  expect(fixReviewFindings).not.toHaveBeenCalled()
})

test('a stage stays active while its agent works', async () => {
  withSessions({ build: { running: true, status: { agent: { state: 'working', sinceMs: 200 } } } })
  await settleLeadStage(team, running)
  expect(controlTeam).not.toHaveBeenCalled()
})

test('a turn from before the launch does not settle a stage', async () => {
  withSessions({
    build: {
      running: true,
      status: { agent: { state: 'review', sinceMs: 50, authoritative: true } },
    },
  })
  await settleLeadStage(team, running)
  expect(controlTeam).not.toHaveBeenCalled()
})

test('a stage completes when its agent ends a turn', async () => {
  withSessions({
    build: {
      running: true,
      status: { agent: { state: 'review', sinceMs: 200, authoritative: true } },
    },
  })
  await settleLeadStage(team, running)
  expect(lastControl()).toMatchObject({ state: 'completed' })
})

test('an agent that exited before any check still reports to the lead', async () => {
  withSessions({ build: { running: false } })
  await settleLeadStage(team, running)
  expect(lastControl()).toMatchObject({
    state: 'completed',
    result: expect.stringContaining('exited'),
  })
})

test.each(['startBuild', 'startFix'])(
  'a %s whose agent the lead closed fails with the reason, before the store shows its exit',
  async (action) => {
    withSessions({ build: { running: true } })
    await settleLeadStage(team, { ...running, action } as typeof running, 'usage limit')
    expect(lastControl()).toMatchObject({
      state: 'failed',
      passive: true,
      result: expect.stringContaining(
        'agent closed by the lead: usage limit. Its changes are kept',
      ),
    })
  },
)

test('a closed plan or merge agent still completes work it had finished', async () => {
  await settleLeadStage(team, planRun, 'usage limit')
  expect(lastControl()).toMatchObject({
    state: 'failed',
    passive: true,
    result: expect.stringContaining('before saving a plan: usage limit'),
  })
  vi.mocked(planRead).mockResolvedValueOnce({ text: 'Plan', savedMs: 150, cut: false })
  await settleLeadStage(team, planRun, 'usage limit')
  expect(lastControl()).toMatchObject({ state: 'completed', passive: true })
  await settleLeadStage(team, mergeRun, 'usage limit')
  expect(lastControl()).toMatchObject({ state: 'completed', passive: true })
  vi.mocked(mergeOutcome).mockResolvedValueOnce('conflicted' as never)
  await settleLeadStage(team, mergeRun, 'usage limit')
  expect(lastControl()).toMatchObject({
    state: 'failed',
    passive: true,
    result: expect.stringContaining('The lead closed its agent: usage limit.'),
  })
})

const limited = (id: string) =>
  withSessions({
    [id]: {
      running: true,
      status: { agent: { state: 'idle', sinceMs: 200, limitStoppedMs: 200 } },
    },
  })
test('a stage stopped at its usage limit reports it unless a switch is under way', async () => {
  limited('build')
  pending.mockReturnValueOnce(true)
  await settleLeadStage(team, running)
  expect(controlTeam).not.toHaveBeenCalled()
  await settleLeadStage(team, running)
  expect(lastControl()).toMatchObject({
    state: 'failed',
    result: expect.stringContaining('stopped at its usage limit'),
  })
})

test('a planner that saved its plan before its limit still completes', async () => {
  limited('plan')
  vi.mocked(planRead).mockResolvedValueOnce({ text: 'Plan', savedMs: 150, cut: false })
  await settleLeadStage(team, planRun)
  expect(lastControl()).toMatchObject({ state: 'completed' })
})

test('a stage whose session no longer exists fails', async () => {
  vi.mocked(terminalSnapshot).mockResolvedValueOnce(null)
  await settleLeadStage(team, running)
  expect(lastControl()).toMatchObject({ state: 'failed' })
})

test('the lead’s stages wait for an Auto run that owns the worktree', async () => {
  vi.mocked(refuseWhileAutoRuns).mockImplementationOnce(() => {
    throw new Error('Auto is running this worktree. Stop Auto or let it finish first.')
  })
  await expect(startLeadStage(team, request('startBuild'))).rejects.toThrow('Auto is running')
  expect(implementPlannerPlan).not.toHaveBeenCalled()
  expect(recordStageLaunch).not.toHaveBeenCalled()
})

test('the lead may still plan while Auto runs, as Chat and the Plan view may', async () => {
  vi.mocked(refuseWhileAutoRuns).mockImplementation(() => {
    throw new Error('Auto is running this worktree. Stop Auto or let it finish first.')
  })
  await startLeadStage(team, request('startPlan', 'starting', null, { goal: 'Next' }))
  expect(lastControl()).toMatchObject({ kind: 'requestState', state: 'running' })
  vi.mocked(refuseWhileAutoRuns).mockReset()
})

test('a stage whose model was refused fails with the reason instead of reporting a finished turn', async () => {
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [
      {
        id: 'build',
        metadata: {
          componentId: TASK_ROOT_SCOPE,
          name: 'Builder',
          kind: 'agent',
          adapter: 'codex',
          model: 'made-up',
        },
        spec: {},
      },
    ],
    sessions: {
      build: {
        running: true,
        startedMs: 100,
        status: {
          modelRejected: 'Not supported.',
          agent: { state: 'idle', authoritative: true, sinceMs: 200 },
        },
      },
    },
    devices: [],
    agentRoles: {},
    workspaceSettings: {},
  } as unknown as ReturnType<typeof useStore.getState>)
  await settleLeadStage(team, running)
  expect(lastControl()).toMatchObject({
    kind: 'requestState',
    state: 'failed',
    result: expect.stringMatching(/Builder can't use model ‘made-up’ \(Codex\): Not supported\./),
  })
})

test('a stage accepts a one-off agent and model and shows them in the result', async () => {
  const codex = {
    id: 'codex',
    name: 'Codex',
    kind: 'agent',
    command: 'codex',
    adapter: 'codex',
  }
  withSessions({}, [codex])
  await startLeadStage(
    team,
    request('startPlan', 'starting', null, {
      goal: 'Plan it',
      agent: 'codex',
      model: 'gpt-5-codex',
    }),
  )
  expect(startTerminal).toHaveBeenCalledWith(
    PLAN_SCOPE,
    'codex',
    't1',
    'p',
    expect.objectContaining({ modelOverride: 'gpt-5-codex' }),
  )
  expect(lastControl()).toMatchObject({
    kind: 'requestState',
    state: 'running',
    result: expect.stringContaining('"agentLabel":"Codex (gpt-5-codex)"'),
  })
})

test('startBuild with only a model uses the configured implement role, not the planner', async () => {
  const codex = {
    id: 'codex',
    name: 'Codex',
    kind: 'agent',
    command: 'codex',
    adapter: 'codex',
  }
  const claude = {
    id: 'claude',
    name: 'Claude',
    kind: 'agent',
    command: 'claude',
    adapter: 'claude',
  }
  withSessions({}, [claude, codex])
  vi.mocked(roleDevice).mockImplementationOnce(
    (_devices, _roles, role) =>
      (role === 'implement' ? codex : claude) as ReturnType<typeof roleDevice>,
  )
  await startLeadStage(team, request('startBuild', 'starting', null, { model: 'gpt-5-codex' }))
  expect(implementPlannerPlan).toHaveBeenCalledWith(
    'planner',
    undefined,
    undefined,
    'stay',
    expect.objectContaining({ projectId: 'p', task: 't1' }),
    undefined,
    expect.objectContaining({ id: 'codex', model: 'gpt-5-codex', modelOverride: true }),
  )
  expect(lastControl()).toMatchObject({
    kind: 'requestState',
    state: 'running',
    result: expect.stringContaining('"agentLabel":"Codex (gpt-5-codex)"'),
  })
})

test('background work keeps a stage running until its result exists', async () => {
  waiting('build')
  await settleLeadStage(team, running)
  waiting('plan')
  await settleLeadStage(team, planRun)
  waiting('merge')
  vi.mocked(mergeOutcome).mockResolvedValueOnce('notMerged')
  await settleLeadStage(team, mergeRun)
  expect(controlTeam).not.toHaveBeenCalled()

  await settleLeadStage(team, mergeRun)
  expect(lastControl()).toMatchObject({ state: 'completed' })
  waiting('plan')
  vi.mocked(planRead).mockResolvedValueOnce({ text: '# Plan', savedMs: 150, cut: false })
  await settleLeadStage(team, planRun)
  expect(lastControl()).toMatchObject({
    state: 'completed',
    result: expect.stringContaining('Plan saved'),
  })
})
