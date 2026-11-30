vi.mock('./workspace', () => ({ flushWorkspace: vi.fn(async () => {}) }))
import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import {
  MERGE_SCOPE,
  REVIEW_SCOPE,
  type AgentState,
  type Task,
  type ReviewFindings,
  type DeviceManifest,
  type Project,
  type SessionRecord,
  type Worktree,
} from '../types'

vi.mock('./ipc', () => ({
  gitWorktrees: vi.fn(async () => []),
  mergeAgentStart: vi.fn(),
  mergeConflicts: vi.fn(async () => []),
  mergeDestinationResolve: vi.fn(),
  mergeSourceChanges: vi.fn(async () => []),
  reviewAgentStart: vi.fn(),
}))
vi.mock('./tasks', () => ({ refreshTasks: vi.fn(async () => {}) }))
vi.mock('./sessions', () => ({ listenForTerminals: vi.fn(), reconcileFreshSessions: vi.fn() }))
const {
  gitWorktrees,
  mergeAgentStart,
  mergeConflicts,
  mergeDestinationResolve,
  mergeSourceChanges,
  reviewAgentStart,
} = await import('./ipc')
const { listenForTerminals, reconcileFreshSessions } = await import('./sessions')
const { defaultMergeDestination, mergeDestinations, reviewAgentRecords, startMerge } =
  await import('./reviewAgents')
const tree = (path: string, branch: string | undefined, current = false): Worktree => ({
  path,
  branch,
  current,
  main: current,
  head: 'abc',
})
const source = tree('/feature', 'feature')

test('Chat reviews an unchecked merge destination instead of a different task base', async () => {
  const { chatReviewBase } = await import('./reviewAgents')
  const open = tree('/feature', 'feature', true)
  const branches = ['feature', 'main', 'develop']
  const task = { worktree: open.path, base: 'develop' } as Task
  expect(chatReviewBase(open, [task], [open], branches)).toBe('main')
  expect(chatReviewBase(open, [], [open], branches)).toBe('main')
  expect(chatReviewBase(open, [task], [open], branches, 'develop')).toBe('develop')
  expect(chatReviewBase(open, [task], [open], branches, 'deleted')).toBe('main')
  expect(chatReviewBase(open, [task], [open], branches, 'feature')).toBe('main')
  expect(chatReviewBase(open, [task], [open], ['feature', 'develop'])).toBe('develop')
  expect(chatReviewBase(undefined, [], [], [])).toBeUndefined()
})

beforeEach(() => {
  vi.resetAllMocks()
  useStore.setState(useStore.getInitialState())
  vi.mocked(reconcileFreshSessions).mockResolvedValue(undefined)
})

test('destinations exclude the source, matching branch, and detached worktrees', () => {
  const trees = [
    source,
    tree('/same', 'feature'),
    tree('/detached', undefined),
    tree('/main', 'main', true),
  ]
  expect(mergeDestinations(source, trees).map((d) => d.branch)).toEqual(['main'])
  expect(defaultMergeDestination(source, trees)).toBe('main')
})

test('reviewing the open worktree requires an explicit destination choice', () => {
  const main = tree('/main', 'main', true)
  expect(defaultMergeDestination(main, [main, source])).toBe('')
  expect(defaultMergeDestination(source, [source, tree('/other', 'other')])).toBe('')
})

const record = (id: string, projectId: string, componentId: string, startedMs: number) =>
  ({
    id,
    metadata: { projectId, componentId },
    snapshot: { startedMs },
    history: [],
  }) as unknown as SessionRecord

test('merge sessions recover across view remounts and stay in their own project', () => {
  const records = [
    record('old', 'p', MERGE_SCOPE, 10),
    record('other-project', 'q', MERGE_SCOPE, 40),
    record('implementation', 'p', '@task', 50),
    record('new', 'p', MERGE_SCOPE, 30),
  ]
  expect(reviewAgentRecords(records, 'p').map((r) => r.id)).toEqual(['new', 'old'])
  expect(records[0].id).toBe('old')
})

test('launch uses the captured project and whole branch request, subscribes first, then recovers the record', async () => {
  const project = { projectId: 'captured-project' } as Project
  const request = {
    source: '/feature',
    sourceBranch: 'feature',
    destination: '/main',
    destinationBranch: 'main',
  }
  const device: DeviceManifest = {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    kind: 'agent',
    adapter: 'codex',
    category: 'agent',
    source: 'builtin',
  }
  vi.mocked(mergeAgentStart).mockResolvedValue('sid')
  expect(await startMerge({ project, request, device, requestId: 'request-id' })).toEqual({
    kind: 'started',
    request,
    sessionId: 'sid',
    requestId: 'request-id',
  })
  expect(mergeAgentStart).toHaveBeenCalledWith(
    project,
    request,
    {
      id: 'codex',
      name: 'Codex',
      command: 'codex',
      kind: 'agent',
      adapter: 'codex',
      device: 'codex',
    },
    'request-id',
  )
  expect(vi.mocked(listenForTerminals).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(mergeAgentStart).mock.invocationCallOrder[0],
  )
  expect(vi.mocked(reconcileFreshSessions).mock.invocationCallOrder[0]).toBeGreaterThan(
    vi.mocked(mergeAgentStart).mock.invocationCallOrder[0],
  )
})

test('launch errors reach the dialog without reporting a successful session', async () => {
  vi.mocked(mergeAgentStart).mockRejectedValue(new Error('source worktree has uncommitted changes'))
  await expect(
    startMerge({
      project: { projectId: 'p' } as Project,
      request: {
        source: '/feature',
        sourceBranch: 'feature',
        destination: '/main',
        destinationBranch: 'main',
      },
      device: {
        id: 'codex',
        name: 'Codex',
        command: 'codex',
        kind: 'agent',
        category: 'agent',
        source: 'builtin',
      },
      requestId: 'request',
    }),
  ).rejects.toThrow('uncommitted changes')
  expect(reconcileFreshSessions).not.toHaveBeenCalled()
})

test('merge runtime terminals do not enter the implementation task grid', async () => {
  const { taskTerminals } = await import('./taskTerminals')
  expect(
    taskTerminals(
      { rootTerminals: [], componentTerminals: [] },
      [],
      {
        merge: {
          projectId: 'p',
          taskId: null,
          componentId: MERGE_SCOPE,
          terminal: { id: 'merge', name: 'Merge', kind: 'agent', command: 'codex' },
        },
      },
      'p',
      null,
      { merge: { running: true } },
    ),
  ).toEqual([])
})

test('a stop event allows another merge despite an older running record snapshot', async () => {
  const { mergeDestinationRunning } = await import('./reviewAgents')
  const r = {
    ...record('merge', 'p', MERGE_SCOPE, 10),
    spec: { cwd: '/main' },
    snapshot: { running: true },
  } as SessionRecord
  expect(mergeDestinationRunning([r], {}, '/main')).toBe(true)
  expect(mergeDestinationRunning([r], { merge: { running: false } }, '/main')).toBe(false)
  expect(mergeDestinationRunning([r], { merge: { running: true } }, '/other')).toBe(false)
})

test('Review automatically selects only running merges and permits explicit finished selection', async () => {
  const { currentReviewAgentRecord } = await import('./reviewAgents')
  const done = {
    ...record('done', 'p', MERGE_SCOPE, 20),
    snapshot: { running: false },
  } as SessionRecord
  const running = {
    ...record('running', 'p', MERGE_SCOPE, 10),
    snapshot: { running: true },
  } as SessionRecord
  expect(currentReviewAgentRecord([done], {}, undefined)).toBeUndefined()
  expect(currentReviewAgentRecord([done, running], {}, undefined)).toBe(running)
  expect(
    currentReviewAgentRecord([done, running], { running: { running: false } }, undefined),
  ).toBeUndefined()
  expect(currentReviewAgentRecord([done], {}, 'done')).toBe(done)
})

test('review base prefers the matching task base then the open branch', async () => {
  const { defaultReviewBase } = await import('./reviewAgents')
  const task = { worktree: '/feature', base: 'release' } as Task
  expect(defaultReviewBase(source, [task], [tree('/main', 'main', true)])).toBe('release')
  expect(defaultReviewBase(source, [], [tree('/main', 'main', true)])).toBe('main')
  expect(
    defaultReviewBase(source, [{ ...task, missing: true }], [tree('/main', 'main', true)]),
  ).toBe('main')
  expect(defaultReviewBase(source, [], [])).toBe('')
})

test('local branches supply bases when no worktree or task names one', async () => {
  const { defaultReviewBase, reviewBases } = await import('./reviewAgents')
  const open = { ...source, current: true }
  const branches = ['feature', 'main', 'topic']
  expect(reviewBases(open, [], [open], branches)).toEqual(['main', 'topic'])
  expect(defaultReviewBase(open, [], [open], branches)).toBe('main')
  expect(defaultReviewBase(open, [], [open], ['feature', 'master'])).toBe('master')
  expect(defaultReviewBase(open, [], [open], ['feature', 'topic'])).toBe('')
})

test('a branch is never its own review base', async () => {
  const { defaultReviewBase, reviewBases } = await import('./reviewAgents')
  const open = { ...source, current: true }
  expect(defaultReviewBase(open, [], [open])).toBe('')
  const own = { worktree: source.path, base: source.branch } as Task
  expect(defaultReviewBase(source, [own], [tree('/main', 'main', true)])).toBe('main')
  expect(
    reviewBases(open, [{ base: 'release' } as Task], [open, tree('/main', 'main', false)]),
  ).toEqual(['main', 'release'])
})

test('saved review bases fall back after a branch is renamed or deleted', async () => {
  const { availableReviewBase } = await import('./reviewAgents')
  const worktrees = [source, tree('/main', 'main', true)]
  const tasks = [{ worktree: source.path, base: 'old-release' } as Task]
  expect(
    availableReviewBase(source, tasks, worktrees, ['feature', 'main', 'release'], 'release'),
  ).toBe('release')
  expect(
    availableReviewBase(source, tasks, worktrees, ['feature', 'main', 'release'], 'old-release'),
  ).toBe('main')
  // The task's old base must not become the fallback for deleted findings either.
  expect(availableReviewBase(source, tasks, worktrees, ['feature', 'main'], 'release')).toBe('main')
  const open = { ...source, current: true }
  expect(availableReviewBase(open, tasks, [open], ['feature', 'master'], 'release')).toBe('master')
  expect(availableReviewBase(open, tasks, [open], ['feature'], 'release')).toBeUndefined()
  expect(availableReviewBase(undefined, tasks, worktrees, ['main'], 'main')).toBeUndefined()
  expect(availableReviewBase(source, [], worktrees, ['feature', 'main'], 'feature')).toBe('main')
})

test('findings become stale for new HEADs, newer edits and unfinished review attempts', async () => {
  const { reviewState } = await import('./reviewAgents')
  const findings: ReviewFindings = {
    verdict: null,
    text: 'No findings',
    modifiedMs: 100,
    reviewedHead: 'abc',
    base: 'main',
    round: 'r',
    startedMs: 40,
    editedSinceStart: false,
    uncovered: false,
    truncated: false,
    reviewers: [],
  }
  expect(reviewState(null, source)).toBe('none')
  expect(reviewState(findings, source)).toBe('current')
  // Edited while the agent was reviewing, or after: the backend checks the whole worktree.
  expect(reviewState({ ...findings, editedSinceStart: true }, source)).toBe('stale')
  expect(reviewState(findings, { ...source, head: 'def' })).toBe('stale')
  expect(reviewState({ ...findings, reviewedHead: null }, source)).toBe('stale')
})

test('both job scopes recover together with explicit finished selection', async () => {
  const { currentReviewAgentRecord } = await import('./reviewAgents')
  const review = {
    ...record('review', 'p', REVIEW_SCOPE, 30),
    snapshot: { running: false, startedMs: 30 },
  } as SessionRecord
  const merge = {
    ...record('merge', 'p', MERGE_SCOPE, 10),
    snapshot: { running: true, startedMs: 10 },
  } as SessionRecord
  const records = reviewAgentRecords([merge, review, record('foreign', 'q', REVIEW_SCOPE, 40)], 'p')
  expect(records.map((r) => r.id)).toEqual(['review', 'merge'])
  expect(currentReviewAgentRecord(records, {}, undefined)).toBe(merge)
  expect(currentReviewAgentRecord(records, {}, 'review')).toBe(review)
})

test('review launch subscribes first and reconciles only successful starts', async () => {
  const { startReviewAgent } = await import('./reviewAgents')
  const project = { projectId: 'captured' } as Project
  const request = { worktree: '/feature', branch: 'feature', base: 'main' }
  const device = {
    id: 'claude',
    name: 'Claude',
    command: 'claude',
    adapter: 'claude',
  } as DeviceManifest
  vi.mocked(reviewAgentStart).mockResolvedValue('review')
  expect(await startReviewAgent(project, request, device, 'request')).toBe('review')
  expect(reviewAgentStart).toHaveBeenCalledWith(
    project,
    request,
    {
      id: 'claude',
      name: 'Claude',
      command: 'claude',
      adapter: 'claude',
      kind: 'agent',
      device: 'claude',
    },
    'request',
  )
  expect(vi.mocked(listenForTerminals).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(reviewAgentStart).mock.invocationCallOrder[0],
  )
  expect(vi.mocked(reconcileFreshSessions).mock.invocationCallOrder[0]).toBeGreaterThan(
    vi.mocked(reviewAgentStart).mock.invocationCallOrder[0],
  )
  vi.mocked(reviewAgentStart).mockRejectedValue(new Error('Unknown review base'))
  await expect(startReviewAgent(project, request, device, 'next')).rejects.toThrow(
    'Unknown review base',
  )
  expect(reconcileFreshSessions).toHaveBeenCalledTimes(1)
})

test('several reviewers start in lanes of one round; one alone keeps the single slot', async () => {
  const { startReviewAgents } = await import('./reviewAgents')
  const project = { projectId: 'captured' } as Project
  const request = { worktree: '/feature', branch: 'feature', base: 'main' }
  const agent = (id: string) => ({ id, name: id, command: id, adapter: id }) as DeviceManifest
  vi.mocked(reviewAgentStart).mockImplementation(async (_p, r) => `review-${r.lane ?? 'single'}`)
  const single = await startReviewAgents(project, request, [agent('claude')])
  expect(single).toMatchObject({
    started: [{ sessionId: 'review-single', lane: null }],
    errors: [],
  })
  // A single reviewer has no lane, but its round is still known, so Auto can recognise it.
  expect(vi.mocked(reviewAgentStart).mock.lastCall?.[1]).toEqual({
    ...request,
    round: single.round,
  })

  vi.mocked(reviewAgentStart).mockClear()
  vi.mocked(reviewAgentStart).mockImplementation(async (_p, r) => {
    if (r.lane === 'gone') throw new Error('Unknown preset')
    return `review-${r.lane}`
  })
  const started = await startReviewAgents(project, request, [
    agent('claude'),
    agent('gone'),
    agent('codex'),
  ])
  expect(started.started.map((r) => r.sessionId)).toEqual(['review-claude', 'review-codex'])
  expect(started.errors).toEqual(['gone: Error: Unknown preset'])
  const rounds = new Set(vi.mocked(reviewAgentStart).mock.calls.map(([, r]) => r.round))
  expect(rounds.size).toBe(1)
  expect([...rounds][0]).toBeTruthy()

  vi.mocked(reviewAgentStart).mockRejectedValue(new Error('Refused'))
  await expect(startReviewAgents(project, request, [agent('a'), agent('b')])).rejects.toThrow(
    'Refused',
  )
  await expect(startReviewAgents(project, request, [])).rejects.toThrow('Choose at least one')
})

test('only a live review in the same worktree blocks another review', async () => {
  const { reviewWorktreeRunning } = await import('./reviewAgents')
  const review = {
    ...record('review', 'p', REVIEW_SCOPE, 10),
    spec: { cwd: '/feature' },
    snapshot: { running: true },
  } as SessionRecord
  const merge = { ...review, metadata: { ...review.metadata, componentId: MERGE_SCOPE } }
  expect(reviewWorktreeRunning([merge], {}, '/feature')).toBe(false)
  expect(reviewWorktreeRunning([review], {}, '/feature')).toBe(true)
  expect(reviewWorktreeRunning([review], {}, '/other')).toBe(false)
  expect(reviewWorktreeRunning([review], { review: { running: false } }, '/feature')).toBe(false)
})

test('all reviewer launches begin before any reviewer launch resolves', async () => {
  const { startReviewAgents } = await import('./reviewAgents')
  const resolve: ((sid: string) => void)[] = []
  vi.mocked(reviewAgentStart).mockImplementation(() => new Promise((done) => resolve.push(done)))
  const pending = startReviewAgents(
    {} as Project,
    { worktree: '/feature', branch: 'feature', base: 'main' },
    ['a', 'b'].map((id) => ({ id, name: id }) as DeviceManifest),
  )
  for (let i = 0; i < 10; i++) await Promise.resolve()
  expect(reviewAgentStart).toHaveBeenCalledTimes(2)
  // Reply order must not change which reviewer Auto tracks first.
  resolve[1]('second')
  resolve[0]('first')
  expect((await pending).started.map((r) => r.sessionId)).toEqual(['first', 'second'])
})

test('only a review that reported or confirmed settling stops blocking the fix handoff', async () => {
  const { reviewWorktreeBusy } = await import('./reviewAgents')
  const review = {
    ...record('review', 'p', REVIEW_SCOPE, 10),
    spec: { cwd: '/feature' },
    snapshot: { running: true },
  } as SessionRecord
  const status = (
    active: boolean,
    agent?: AgentState,
    authoritative = true,
    lastOutputMs: number | null = null,
  ) => ({
    review: {
      running: true,
      status: {
        lastOutputMs,
        active,
        agent: agent
          ? { state: agent, sinceMs: 0, message: null, prompt: null, authoritative }
          : null,
        url: null,
        ready: false,
        healthy: null,
        stopped: false,
        seenMs: null,
      },
    },
  })
  expect(reviewWorktreeBusy([review], {}, '/feature')).toBe(true)
  expect(reviewWorktreeBusy([review], status(true), '/feature')).toBe(true)
  // Quiet without hooks may be thinking; the reviewer must exit.
  expect(reviewWorktreeBusy([review], status(false), '/feature')).toBe(true)
  expect(reviewWorktreeBusy([review], status(false, 'working'), '/feature')).toBe(true)
  // A permission prompt may lead to more writing.
  expect(reviewWorktreeBusy([review], status(false, 'needsInput'), '/feature')).toBe(true)
  // An unconfirmed or self-reported idle may be a stale report or an interrupt.
  expect(reviewWorktreeBusy([review], status(false, 'idle', false), '/feature')).toBe(true)
  expect(reviewWorktreeBusy([review], status(true, 'idle'), '/feature')).toBe(false)
  expect(reviewWorktreeBusy([review], status(false, 'review'), '/feature')).toBe(false)
  // The end of a turn is always reported, never inferred.
  expect(reviewWorktreeBusy([review], status(false, 'review', false), '/feature')).toBe(false)
  // Output well after a self-reported end of turn is a follow-up turn; hooks would report it.
  expect(reviewWorktreeBusy([review], status(false, 'review', false, 1000), '/feature')).toBe(false)
  expect(reviewWorktreeBusy([review], status(false, 'review', false, 5000), '/feature')).toBe(true)
  expect(reviewWorktreeBusy([review], status(false, 'review', true, 5000), '/feature')).toBe(false)
  expect(reviewWorktreeBusy([review], status(false, 'working'), '/other')).toBe(false)
  expect(reviewWorktreeBusy([review], { review: { running: false } }, '/feature')).toBe(false)
})

test('review scope belongs in Review and never in the implementation grid or dock', async () => {
  const { isReservedScope, isReviewAgentScope, showsInBuild, sessionView } =
    await import('../types')
  expect(isReservedScope(REVIEW_SCOPE)).toBe(true)
  expect(isReviewAgentScope(REVIEW_SCOPE)).toBe(true)
  expect(isReviewAgentScope(MERGE_SCOPE)).toBe(true)
  expect(showsInBuild(REVIEW_SCOPE)).toBe(false)
  expect(sessionView(REVIEW_SCOPE)).toBe('review')
  const { taskTerminals } = await import('./taskTerminals')
  expect(
    taskTerminals(
      { rootTerminals: [], componentTerminals: [] },
      [],
      {
        review: {
          projectId: 'p',
          taskId: null,
          componentId: REVIEW_SCOPE,
          terminal: { id: 'review', name: 'Review', kind: 'agent', command: 'claude' },
        },
      },
      'p',
      null,
      { review: { running: true } },
    ),
  ).toEqual([])
})

test('a review round subscribes and reconciles once, reporting a start the backend could not confirm', async () => {
  const { startReviewAgents } = await import('./reviewAgents')
  const requests: Record<string, string> = {}
  vi.mocked(reviewAgentStart).mockImplementation(
    async (_project, request, _terminal, requestId) => {
      requests[request.lane!] = requestId
      if (request.lane === 'lost') throw new Error('Reply lost')
      return 'confirmed'
    },
  )
  expect(
    await startReviewAgents(
      {} as Project,
      { worktree: '/feature', branch: 'feature', base: 'main' },
      ['ok', 'lost'].map((id) => ({ id, name: id }) as DeviceManifest),
    ),
  ).toEqual({
    started: [{ sessionId: 'confirmed', requestId: requests.ok, lane: 'ok' }],
    round: expect.any(String),
    errors: ['lost: Error: Reply lost'],
  })
  expect(requests.ok).not.toBe(requests.lost)
  expect(listenForTerminals).toHaveBeenCalledOnce()
  expect(reconcileFreshSessions).toHaveBeenCalledOnce()
  expect(vi.mocked(reconcileFreshSessions).mock.invocationCallOrder[0]).toBeGreaterThan(
    vi.mocked(reviewAgentStart).mock.invocationCallOrder[1],
  )
})

test('a failed reconcile preserves a successful start; no start at all rejects', async () => {
  const { startReviewAgents } = await import('./reviewAgents')
  const request = { worktree: '/feature', branch: 'feature', base: 'main' }
  const device = { id: 'codex', name: 'Codex' } as DeviceManifest
  vi.mocked(reviewAgentStart).mockRejectedValue(new Error('Reply lost'))
  await expect(startReviewAgents({} as Project, request, [device])).rejects.toThrow(
    'Codex: Error: Reply lost',
  )
  vi.mocked(reviewAgentStart).mockResolvedValue('started')
  vi.mocked(reconcileFreshSessions).mockRejectedValue(new Error('Snapshot unavailable'))
  const started = await startReviewAgents({} as Project, request, [device])
  expect(started).toMatchObject({ started: [{ sessionId: 'started' }], errors: [] })
})

test('a start still spawning when the backend looked is adopted once the round reconciles', async () => {
  const { startReviewAgents } = await import('./reviewAgents')
  let lost = ''
  vi.mocked(reviewAgentStart).mockImplementation(async (_p, request, _t, requestId) => {
    if (request.lane === 'slow') {
      lost = requestId
      throw new Error('Reply lost')
    }
    return 'fast'
  })
  vi.mocked(reconcileFreshSessions).mockImplementation(async () => {
    useStore.setState({
      sessionRecords: [{ id: 'slow-session', requestIds: ['older', lost] }] as SessionRecord[],
    })
  })
  const started = await startReviewAgents(
    {} as Project,
    { worktree: '/feature', branch: 'feature', base: 'main' },
    ['fast', 'slow'].map((id) => ({ id, name: id }) as DeviceManifest),
  )
  expect(started).toMatchObject({
    started: [
      { sessionId: 'fast', lane: 'fast' },
      { sessionId: 'slow-session', requestId: lost, lane: 'slow' },
    ],
    errors: [],
  })
})

test('feature in the primary worktree selects itself and local main without a checkout', async () => {
  const { initialMergeSelection } = await import('./reviewAgents')
  const open = tree('/project', 'feature', true)
  const branches = ['feature', 'main', 'master']
  expect(initialMergeSelection(open, [open], branches)).toEqual({
    source: '/project',
    destination: 'main',
  })
  expect(mergeDestinations(open, [open], branches)).toEqual([
    { branch: 'main', worktree: undefined },
    { branch: 'master', worktree: undefined },
  ])
  expect(defaultMergeDestination(open, [open], ['feature', 'master'])).toBe('master')
  expect(defaultMergeDestination(open, [open], ['feature', 'release'])).toBe('')
  expect(mergeDestinations(open, [open, tree('/stale', 'main')], [])).toEqual([])
  const other = tree('/other', 'release', true)
  expect(defaultMergeDestination(source, [source, other], branches.concat('release'))).toBe(
    'release',
  )
})

test('source changes keep eligible branches and replace invalid ones safely', async () => {
  const { reconcileMergeDestination } = await import('./reviewAgents')
  const main = tree('/main', 'main', true)
  const other = tree('/other', 'other')
  const trees = [main, source, other, tree('/detached', undefined), tree('/same', 'feature')]
  expect(reconcileMergeDestination(source, trees, 'other')).toBe('other')
  for (const invalid of ['feature', 'missing']) {
    expect(reconcileMergeDestination(source, trees, invalid)).toBe('main')
  }
  expect(reconcileMergeDestination(main, trees, 'main')).toBe('')
  expect(reconcileMergeDestination(source, [source, other], 'missing')).toBe('')
  expect(reconcileMergeDestination(source, trees, '')).toBe('')
  expect(reconcileMergeDestination(source, trees, 'main', ['feature', 'other'])).toBe('')
})

test('branch merge resolves on submit, refreshes tasks, and launches/tracks the concrete request', async () => {
  const { refreshTasks } = await import('./tasks')
  const project = { projectId: 'p' } as Project
  const open = tree('/project', 'feature', true)
  const request = {
    source: open.path,
    sourceBranch: 'feature',
    destination: '/project-main',
    destinationBranch: 'main',
  }
  const device = { id: 'agent', name: 'Agent', command: 'claude' } as DeviceManifest
  vi.mocked(mergeDestinationResolve).mockResolvedValue(request)
  vi.mocked(mergeAgentStart).mockResolvedValue('sid')
  expect(
    await startMerge({
      project,
      source: open,
      destinationBranch: 'main',
      device,
      requestId: 'request',
    }),
  ).toEqual({ kind: 'started', request, sessionId: 'sid', requestId: 'request' })
  expect(mergeDestinationResolve).toHaveBeenCalledWith(project, open.path, 'feature', 'main')
  expect(refreshTasks).toHaveBeenCalledWith('p')
  expect(mergeAgentStart).toHaveBeenCalledWith(project, request, expect.anything(), 'request')
  const { cleanupJobs } = await import('./mergeCleanup')
  expect(cleanupJobs()[0].request).toEqual(request)
  expect(useStore.getState().activeTask).toBeNull()
})

test('branch merge forwards the source changes the user agreed to commit', async () => {
  const project = { projectId: 'p' } as Project
  const open = tree('/project', 'feature', true)
  const commitSource = [' M file.txt']
  const device = { id: 'agent', name: 'Agent', command: 'claude' } as DeviceManifest
  const request = {
    commitSource,
    source: open.path,
    sourceBranch: 'feature',
    destination: '/project-main',
    destinationBranch: 'main',
  }
  vi.mocked(mergeDestinationResolve).mockResolvedValue(request)
  vi.mocked(mergeAgentStart).mockResolvedValue('sid')
  vi.mocked(mergeSourceChanges).mockResolvedValueOnce(commitSource)
  await startMerge({
    project,
    source: open,
    destinationBranch: 'main',
    device,
    requestId: 'request',
    commitSource,
  })
  expect(mergeDestinationResolve).toHaveBeenCalledWith(
    project,
    open.path,
    'feature',
    'main',
    commitSource,
  )
  expect(mergeAgentStart).toHaveBeenCalledWith(project, request, expect.anything(), 'request')
})

test('resolution failure refreshes data and never launches an agent', async () => {
  const { refreshTasks } = await import('./tasks')
  vi.mocked(mergeDestinationResolve).mockRejectedValue(
    new Error('Destination branch main no longer exists'),
  )
  await expect(
    startMerge({
      project: { projectId: 'p' } as Project,
      source,
      destinationBranch: 'main',
      device: {} as DeviceManifest,
      requestId: 'request',
    }),
  ).rejects.toThrow('no longer exists')
  expect(mergeAgentStart).not.toHaveBeenCalled()
  expect(refreshTasks).toHaveBeenCalledWith('p')
})

test('failed launch retries resolution and reuses its destination', async () => {
  const request = {
    source: source.path,
    sourceBranch: 'feature',
    destination: '/main',
    destinationBranch: 'main',
  }
  vi.mocked(mergeDestinationResolve).mockResolvedValue(request)
  vi.mocked(mergeAgentStart)
    .mockRejectedValueOnce(new Error('launch failed'))
    .mockResolvedValueOnce('sid')
  const options = {
    project: { projectId: 'p' } as Project,
    source,
    destinationBranch: 'main',
    device: {} as DeviceManifest,
    requestId: 'request',
  }
  await expect(startMerge(options)).rejects.toThrow('launch failed')
  expect(await startMerge(options)).toMatchObject({ kind: 'started', request })
  expect(mergeDestinationResolve).toHaveBeenCalledTimes(2)
})

test('a conflict check stops before resolving and names the heads it compared', async () => {
  const destination = { ...tree('/main', 'main'), head: 'main-head' }
  vi.mocked(gitWorktrees).mockResolvedValue([destination])
  vi.mocked(mergeConflicts).mockResolvedValue(['a.ts'])
  const open = { ...tree('/feature', 'feature', true), head: 'feature-head' }
  expect(
    await startMerge({
      project: { projectId: 'p' } as Project,
      source: open,
      destinationBranch: 'main',
      device: {} as DeviceManifest,
      checkConflicts: true,
    }),
  ).toEqual({
    kind: 'conflicts',
    paths: ['a.ts'],
    sourceHead: 'feature-head',
    destinationHead: 'main-head',
  })
  expect(mergeConflicts).toHaveBeenCalledWith('p', 'feature-head', 'main-head')
  expect(mergeDestinationResolve).not.toHaveBeenCalled()
  expect(mergeAgentStart).not.toHaveBeenCalled()
})

test('reporting uncommitted source changes returns them without launching', async () => {
  vi.mocked(mergeSourceChanges).mockResolvedValue([' M file.txt'])
  const open = tree('/feature', 'feature', true)
  const project = { projectId: 'p' } as Project
  expect(
    await startMerge({
      project,
      source: open,
      destinationBranch: 'main',
      device: {} as DeviceManifest,
      commitSource: 'report',
    }),
  ).toEqual({ kind: 'uncommitted', changes: [' M file.txt'] })
  expect(mergeSourceChanges).toHaveBeenCalledWith(project, '/feature', 'feature')
  expect(mergeConflicts).not.toHaveBeenCalled()
  expect(mergeDestinationResolve).not.toHaveBeenCalled()
  expect(mergeAgentStart).not.toHaveBeenCalled()
})

test('a pinned request skips resolving and keeps its head, cleanup and ownership', async () => {
  vi.mocked(mergeAgentStart).mockResolvedValue('sid')
  const request = {
    expectedSourceHead: 'abc',
    source: '/feature',
    sourceBranch: 'feature',
    destination: '/main',
    destinationBranch: 'main',
  }
  const project = { projectId: 'p' } as Project
  const brief = { goal: 'Ship' } as import('../types').AutoBrief
  await startMerge({
    project,
    request,
    device: {} as DeviceManifest,
    requestId: 'request',
    auto: { brief, cleanup: 'delete', ownershipId: 'owner' },
  })
  expect(mergeDestinationResolve).not.toHaveBeenCalled()
  expect(mergeAgentStart).toHaveBeenCalledWith(
    project,
    request,
    expect.anything(),
    'request',
    brief,
  )
  const { cleanupJobs } = await import('./mergeCleanup')
  expect(cleanupJobs().at(-1)).toMatchObject({
    request,
    choice: 'delete',
    auto: true,
    autoOwnershipId: 'owner',
  })
})

test('an approved list is dropped once the source was committed or cleaned meanwhile', async () => {
  const project = { projectId: 'p' } as Project
  const open = tree('/project', 'feature', true)
  vi.mocked(mergeSourceChanges).mockResolvedValueOnce([])
  vi.mocked(mergeDestinationResolve).mockResolvedValue({
    source: open.path,
    sourceBranch: 'feature',
    destination: '/main',
    destinationBranch: 'main',
  })
  vi.mocked(mergeAgentStart).mockResolvedValue('sid')
  await startMerge({
    project,
    source: open,
    destinationBranch: 'main',
    device: {} as DeviceManifest,
    commitSource: [' M a.ts'],
  })
  expect(mergeDestinationResolve).toHaveBeenCalledWith(project, open.path, 'feature', 'main')
})
