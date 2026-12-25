import { shortTitle } from './shortTitle'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { simpleKey, useSimpleUi } from './simpleUi'
import { PROJECT_DRAFT, plannerSessionId, type Task } from '../types'

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('./ipc', () => ({
  taskUpdate: vi.fn(),
  taskList: vi.fn(),
  taskActivate: vi.fn(async () => {}),
  reviewPrune: vi.fn(async () => {}),
  taskCreate: vi.fn(),
  taskAttach: vi.fn(),
  taskRemove: vi.fn(async () => true),
  planTransferPending: vi.fn(async () => null),
  planTransfer: vi.fn(async () => {}),
  planRead: vi.fn(async () => ({ text: '', cut: false })),
  planWrite: vi.fn(async () => true),
}))
vi.mock('./git', () => ({ invalidateGitRefresh: vi.fn(), requestGitRefresh: vi.fn() }))
vi.mock('./workspace', () => ({ flushWorkspace: vi.fn(async () => {}) }))
vi.mock('./sessions', () => ({
  launching: vi.fn(() => false),
  reconcileFreshSessions: vi.fn(async () => {}),
}))
const {
  attachTask,
  branchFor,
  cancelNewTask,
  createTask,
  followActiveTask,
  seedNewTask,
  refreshTasks,
  removeTask,
} = await import('./tasks')
const { autoDraftKey, autoDrafts, emptyAutoDraft } = await import('./autoDrafts')
const {
  planTransfer,
  planRead,
  planWrite,
  taskActivate,
  taskAttach,
  taskCreate,
  taskUpdate,
  taskList,
  taskRemove,
} = await import('./ipc')
const { reconcileFreshSessions } = await import('./sessions')

let stop: (() => void) | undefined
beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  stop?.()
  stop = undefined
  vi.useRealTimers()
  cancelNewTask()
})

function removalProject(activeTask: string | null = 't') {
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    links: [],
    components: [],
  })
  const task = { id: 't', title: 'T', components: [] } as unknown as Task
  useStore.getState().setTasks([task])
  useStore.getState().setActiveTask(activeTask)
  // The backend still lists a task it refused to remove.
  vi.mocked(taskList).mockResolvedValue([task])
}

test.each([true, false])(
  'removal (%s) refreshes tasks and sessions after it succeeds',
  async (remove) => {
    removalProject()
    await removeTask('t', remove)
    expect(taskRemove).toHaveBeenCalledWith('t', remove, 'p')
    expect(vi.mocked(taskRemove).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(reconcileFreshSessions).mock.invocationCallOrder[0],
    )
    expect(useStore.getState().activeTask).toBeNull()
    expect(useStore.getState().message).toBeFalsy()
  },
)

test('a new task listing prunes removed worktree drafts and a project close keeps the rest', async () => {
  removalProject()
  useSimpleUi.setState({ worktrees: {} })
  const keys = [
    simpleKey('p', 't'),
    simpleKey('p', null),
    simpleKey('p', PROJECT_DRAFT),
    simpleKey('other', 't'),
  ]
  for (const key of keys) useSimpleUi.getState().patch(key, { draft: key })
  vi.mocked(taskList).mockResolvedValueOnce([])
  await refreshTasks('p')
  expect(Object.keys(useSimpleUi.getState().worktrees)).toEqual(keys.slice(1))
  // Closing a project keeps its drafts and queued prompts for when it reopens.
  useStore.getState().closeProject('p')
  expect(Object.keys(useSimpleUi.getState().worktrees)).toEqual(keys.slice(1))
  useSimpleUi.setState({ worktrees: {} })
})

test('a refused removal keeps the active worktree and still refreshes tasks', async () => {
  removalProject()
  vi.mocked(taskRemove).mockRejectedValueOnce(new Error('dirty worktree'))
  await expect(removeTask('t', true)).rejects.toThrow('dirty worktree')
  expect(reconcileFreshSessions).not.toHaveBeenCalled()
  expect(useStore.getState().activeTask).toBe('t')
  expect(taskList).toHaveBeenCalledWith('p')
})

test('a failed session refresh does not fail a successful removal', async () => {
  removalProject()
  vi.mocked(reconcileFreshSessions).mockRejectedValueOnce(new Error('disconnected'))
  await expect(removeTask('t', true)).resolves.toBeUndefined()
})

test('sessions the backend could not forget are reported', async () => {
  removalProject()
  vi.mocked(taskRemove).mockResolvedValueOnce(false)
  await removeTask('t', true)
  expect(useStore.getState().message).toMatch(/could not be cleared/)
})

test('cancelling the worktree dialog clears its pending follow-up', async () => {
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    links: [],
    components: [],
  })
  const task: Task = {
    id: 't',
    title: 'T',
    worktree: '/t',
    branch: 't',
    components: [],
    notes: '',
    createdMs: 1,
    missing: false,
    current: false,
  }
  vi.mocked(taskCreate).mockResolvedValue(task)
  vi.mocked(taskList).mockResolvedValue([task])
  const then = vi.fn()
  seedNewTask(then, { title: 'Optimize tokens' })
  expect(useStore.getState().newTask?.title).toBe('Optimize tokens')
  cancelNewTask()
  expect(useStore.getState().newTask).toBeNull()
  await createTask({ title: 'T', branch: 't', components: [] })
  expect(useStore.getState().activeTask).toBe('t')
  expect(then).not.toHaveBeenCalled()
  seedNewTask(then)
  await createTask({ title: 'T', branch: 't', components: [] })
  expect(then).toHaveBeenCalledExactlyOnceWith(task, 'p', undefined)
})

test('a worktree switch the backend failed to take is sent again after a pause', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    links: [],
    components: [],
  })
  const task = { id: 't', title: 'T', worktree: '/t', branch: 't', components: [], notes: '' }
  useStore.getState().setTasks([{ ...task, createdMs: 1, missing: false, current: false }])
  vi.mocked(taskActivate).mockRejectedValueOnce(new Error('busy'))
  stop = followActiveTask()
  useStore.getState().setActiveTask('t')
  await vi.waitFor(() => expect(taskActivate).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(useStore.getState().message).toBe('Error: busy'))
  // Store changes right after the failure, such as terminal status, don't flood the backend.
  useStore.setState({ highlighted: [] })
  await Promise.resolve()
  expect(taskActivate).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(5000)
  useStore.setState({ highlighted: ['x'] })
  await vi.waitFor(() => expect(taskActivate).toHaveBeenCalledTimes(2))
  expect(taskActivate).toHaveBeenLastCalledWith('t', 'p')
})

test('rapid highlights write only the latest scope without listing worktrees again', async () => {
  vi.useFakeTimers()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    links: [],
    components: [
      {
        id: 'web',
        name: 'Web',
        path: '.',
        kind: 'app',
        notes: '',
        position: { x: 0, y: 0 },
        terminals: [],
      },
    ],
  })
  const task: Task = {
    id: 't',
    title: 'T',
    worktree: '/t',
    branch: 't',
    components: [],
    notes: '',
    createdMs: 1,
    missing: false,
    current: false,
  }
  useStore.getState().setTasks([task])
  useStore.getState().setActiveTask('t')
  vi.mocked(taskUpdate).mockResolvedValue({ ...task, components: ['web'] })
  stop = followActiveTask()
  useStore.setState({ highlighted: ['web'] })
  await vi.advanceTimersByTimeAsync(150)
  useStore.setState({ highlighted: [] })
  await vi.advanceTimersByTimeAsync(150)
  useStore.setState({ highlighted: ['web'] })
  expect(taskUpdate).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(250)
  expect(taskUpdate).toHaveBeenCalledTimes(1)
  expect(taskUpdate).toHaveBeenCalledWith('t', { components: ['web'] }, 'p')
  expect(taskList).not.toHaveBeenCalled()
  expect(useStore.getState().tasks[0].components).toEqual(['web'])
})

test("removing a worktree drops its Auto draft, not the project folder's", async () => {
  removalProject()
  autoDrafts.set(autoDraftKey('p', 't'), emptyAutoDraft())
  autoDrafts.set(autoDraftKey('p', null), emptyAutoDraft())
  await removeTask('t', true)
  expect(autoDrafts.has(autoDraftKey('p', 't'))).toBe(false)
  expect(autoDrafts.has(autoDraftKey('p', null))).toBe(true)
})

test('a worktree title shortens to its first sentence', () => {
  expect(shortTitle('Fix trends nutrition graphs. When navigating between timeframes it is')).toBe(
    'Fix trends nutrition graphs…',
  )
  expect(shortTitle('Fix login')).toBe('Fix login')
  expect(shortTitle('Fix login.')).toBe('Fix login')
  // No word cap: the toolbar truncates, so titles differing late stay distinguishable.
  expect(shortTitle('Add a settings page for every user role')).toBe(
    'Add a settings page for every user role',
  )
  expect(shortTitle('Fix login bug in auth')).not.toBe(shortTitle('Fix login bug in billing'))
  expect(shortTitle('v1.2 release: notes')).toBe('v1.2 release: notes')
  expect(shortTitle('WIP: login flow')).toBe('WIP: login flow')
  expect(shortTitle('Fix login; then deploy it today')).toBe('Fix login; then deploy it today')
  // Abbreviations don't end a sentence; a capital after the stop does.
  expect(shortTitle('Fix e.g. caching')).toBe('Fix e.g. caching')
  expect(shortTitle('Fix i.e. the cache. Then ship')).toBe('Fix i.e. the cache…')
  expect(shortTitle('U.S. tariffs page')).toBe('U.S. tariffs page')
  expect(shortTitle('Fix bug in U.S. Tariffs page')).toBe('Fix bug in U.S. Tariffs page')
  expect(shortTitle('Fix U.S. Tariffs page. Then ship')).toBe('Fix U.S. Tariffs page…')
  expect(shortTitle('...')).toBe('...')
  expect(shortTitle('? Why')).toBe('? Why')
  expect(shortTitle('? Why? Then explain')).toBe('? Why…')
  expect(shortTitle('')).toBe('')
  expect(shortTitle('Fix login. then deploy')).toBe('Fix login. then deploy')
  expect(shortTitle('Fix  login')).toBe('Fix login')
  expect(shortTitle('Ship it?!')).toBe('Ship it')
  expect(shortTitle('Ship it?! Then rest')).toBe('Ship it…')
  expect(shortTitle('Fix login\n\n')).toBe('Fix login')
  expect(shortTitle('Fix login\nwith details')).toBe('Fix login…')
  expect(shortTitle('Add a settings  page.')).toBe('Add a settings page')
})

test('a removal that succeeded is cleaned up even when refreshing the list fails', async () => {
  removalProject()
  autoDrafts.set(autoDraftKey('p', 't'), emptyAutoDraft())
  vi.mocked(taskList).mockRejectedValue(new Error('offline'))
  await expect(removeTask('t', true)).resolves.toBeUndefined()
  expect(autoDrafts.has(autoDraftKey('p', 't'))).toBe(false)
  expect(useStore.getState().activeTask).toBeNull()
})

const fresh = { id: 'n', title: 'N', components: [] } as unknown as Task

test('a new worktree receives its project draft before its follow-up', async () => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue({ text: '# Plan', cut: false })
  const then = vi.fn()
  seedNewTask(then, { copyPlan: true })
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(useStore.getState().activeTask).toBe('n')
  expect(planTransfer).toHaveBeenCalledWith('p', 'n', false)
  expect(planTransfer).toHaveBeenCalledWith('p', 'n', true)
  // Only into a worktree that has no plan yet.
  expect(planWrite).not.toHaveBeenCalled()
  expect(then).toHaveBeenCalledExactlyOnceWith(fresh, 'p', undefined)
  expect(vi.mocked(planTransfer).mock.invocationCallOrder.at(-1)!).toBeLessThan(
    then.mock.invocationCallOrder[0],
  )
})

test('an attached worktree, or one not asked to copy, keeps its own plan', async () => {
  removalProject(null)
  vi.mocked(planRead).mockResolvedValue({ text: '# Plan', cut: false })
  vi.mocked(taskAttach).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  seedNewTask(undefined, { copyPlan: true })
  await attachTask('/p-n', [])
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  // Outside Plan, and in Plan too: only the caller decides.
  useStore.getState().setView('plan')
  seedNewTask()
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(planRead).not.toHaveBeenCalled()
  expect(planWrite).not.toHaveBeenCalled()
})

test.each([
  ['empty', { text: '  \n', cut: false }],
  ['cut', { text: '# Long plan', cut: true }],
])('an %s project plan is not copied', async (_, plan) => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue(plan)
  seedNewTask(undefined, { copyPlan: true })
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(planWrite).not.toHaveBeenCalled()
})

test('a failed copy keeps the new worktree and says so', async () => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue({ text: '# Plan', cut: false })
  vi.mocked(planTransfer).mockRejectedValueOnce(new Error('disk full'))
  const then = vi.fn()
  seedNewTask(then, { copyPlan: true })
  await expect(createTask({ title: 'N', branch: 'n', components: [] })).rejects.toThrow('disk full')
  expect(useStore.getState().activeTask).toBe('n')
  expect(then).not.toHaveBeenCalled()
  expect(planTransfer).not.toHaveBeenCalledWith('p', 'n', true)
})

test('a goal becomes the plan of a new or attached worktree that has none', async () => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskAttach).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue({ text: ' \n', cut: false })
  seedNewTask()
  await createTask({ title: 'N', branch: 'n', components: [] }, '  Fix the login flow\n')
  expect(planWrite).toHaveBeenCalledExactlyOnceWith('p', 'n', 'Fix the login flow\n', ' \n')
  vi.mocked(planWrite).mockClear()
  await attachTask('/p-n', [], 'N', 'Attach goal')
  expect(planWrite).toHaveBeenCalledExactlyOnceWith('p', 'n', 'Attach goal\n', ' \n')
  vi.mocked(planWrite).mockClear()
  await createTask({ title: 'N', branch: 'n', components: [] }, '   ')
  expect(planWrite).not.toHaveBeenCalled()
})

test.each([
  ['saved', { text: '# Plan', cut: false }],
  ['cut', { text: '# Long', cut: true }],
])('a goal never replaces a %s plan', async (_, plan) => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue(plan)
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Goal')
  expect(planWrite).not.toHaveBeenCalled()
  expect(useStore.getState().unsavedGoal).toEqual({ title: 'N', goal: 'Goal' })
})

test('a goal matching the existing plan is not reported', async () => {
  removalProject(null)
  vi.mocked(taskAttach).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue({ text: 'Goal\n', cut: false })
  await attachTask('/p-n', [], 'N', ' Goal ')
  expect(planWrite).not.toHaveBeenCalled()
  expect(useStore.getState().unsavedGoal).toBeNull()
})

test('a plan saved during the goal write is kept and the whole goal is shown', async () => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead)
    .mockResolvedValueOnce({ text: '', cut: false })
    .mockResolvedValueOnce({ text: '# Newer plan', cut: false })
  vi.mocked(planWrite).mockResolvedValueOnce(false)
  const then = vi.fn()
  seedNewTask(then)
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Goal\n\nwith details')
  expect(planWrite).toHaveBeenCalledOnce()
  expect(useStore.getState().unsavedGoal).toEqual({ title: 'N', goal: 'Goal\n\nwith details' })
  expect(then).toHaveBeenCalledExactlyOnceWith(fresh, 'p', '# Newer plan')
})

test('a plan still blank after a conflict is written once more, then reported', async () => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  const blanks = () =>
    vi
      .mocked(planRead)
      .mockResolvedValueOnce({ text: '', cut: false })
      .mockResolvedValue({ text: '\n', cut: false })
  blanks()
  vi.mocked(planWrite).mockResolvedValueOnce(false)
  const then = vi.fn()
  seedNewTask(then)
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Goal')
  expect(vi.mocked(planWrite).mock.calls).toEqual([
    ['p', 'n', 'Goal\n', ''],
    ['p', 'n', 'Goal\n', '\n'],
  ])
  expect(useStore.getState().unsavedGoal).toBeNull()
  expect(then).toHaveBeenCalledExactlyOnceWith(fresh, 'p', 'Goal')

  vi.mocked(planWrite).mockClear().mockResolvedValueOnce(false).mockResolvedValueOnce(false)
  blanks()
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Goal')
  expect(planWrite).toHaveBeenCalledTimes(2)
  expect(useStore.getState().unsavedGoal).toMatchObject({
    goal: 'Goal',
    error: expect.stringContaining('kept changing'),
  })
})

test('a goal is written after a draft transfer, and a failure keeps it on screen', async () => {
  removalProject(null)
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  vi.mocked(planRead).mockResolvedValue({ text: '', cut: false })
  vi.mocked(planWrite).mockRejectedValueOnce(new Error('disk full'))
  const then = vi.fn()
  seedNewTask(then, { copyPlan: true })
  await expect(createTask({ title: 'N', branch: 'n', components: [] }, 'Goal')).resolves.toEqual(
    fresh,
  )
  expect(vi.mocked(planTransfer).mock.invocationCallOrder.at(-1)!).toBeLessThan(
    vi.mocked(planWrite).mock.invocationCallOrder[0],
  )
  expect(then).toHaveBeenCalledExactlyOnceWith(fresh, 'p', undefined)
  expect(useStore.getState().unsavedGoal).toEqual({
    title: 'N',
    goal: 'Goal',
    error: 'Error: disk full',
  })
})

test('a stale task list keeps the Chat draft of a worktree created after it was requested', async () => {
  removalProject()
  useSimpleUi.setState({ worktrees: {} })
  useSimpleUi.getState().patch(simpleKey('p', 'new'), { draft: 'keep me' })
  vi.mocked(taskList).mockResolvedValueOnce([])
  await refreshTasks('p')
  expect(useSimpleUi.getState().worktrees[simpleKey('p', 'new')]?.draft).toBe('keep me')
  useSimpleUi.setState({ worktrees: {} })
})

test('a worktree that left the task list takes its Auto draft along', async () => {
  removalProject()
  autoDrafts.set(autoDraftKey('p', 't'), emptyAutoDraft())
  autoDrafts.set(autoDraftKey('p', 'gone'), emptyAutoDraft())
  autoDrafts.set(autoDraftKey('p', null), emptyAutoDraft())
  autoDrafts.set(autoDraftKey('q', 'gone'), emptyAutoDraft())
  await refreshTasks('p')
  expect(autoDrafts.has(autoDraftKey('p', 't'))).toBe(true)
  expect(autoDrafts.has(autoDraftKey('p', 'gone'))).toBe(false)
  expect(autoDrafts.has(autoDraftKey('p', null))).toBe(true)
  expect(autoDrafts.has(autoDraftKey('q', 'gone'))).toBe(true)
})

test('branch names from titles stay short', () => {
  expect(branchFor('Fix login bug')).toBe('fix-login-bug')
  const branch = branchFor('Make the planner hand its plan over '.repeat(10))
  expect(branch.length).toBeLessThanOrEqual(60)
  expect(branch).not.toMatch(/^[-./]|[-./]$/)
})

test('a task list asked for before a later one is never applied', async () => {
  removalProject()
  let answer!: (tasks: Task[]) => void
  vi.mocked(taskList).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  const stale = refreshTasks('p')
  // A worktree created meanwhile is listed by the later request, and gets a draft.
  const listed = [{ id: 't', components: [] }, fresh] as unknown as Task[]
  vi.mocked(taskList).mockResolvedValueOnce(listed)
  await refreshTasks('p')
  autoDrafts.set(autoDraftKey('p', 'n'), { ...emptyAutoDraft(), goal: 'Typed goal' })
  answer([{ id: 't', components: [] } as unknown as Task])
  await stale
  expect(useStore.getState().tasks.map((t) => t.id)).toEqual(['t', 'n'])
  expect(autoDrafts.get(autoDraftKey('p', 'n'))?.goal).toBe('Typed goal')
})

test('an earlier request waits for the latest list before returning', async () => {
  removalProject()
  let answer!: (tasks: Task[]) => void
  vi.mocked(taskList).mockResolvedValueOnce([])
  vi.mocked(taskList).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  let done = false
  const earlier = refreshTasks('p').then(() => (done = true))
  const latest = refreshTasks('p')
  await new Promise((resolve) => setTimeout(resolve))
  expect(done).toBe(false)
  answer([fresh])
  await Promise.all([earlier, latest])
  expect(useStore.getState().tasks.map((t) => t.id)).toEqual(['n'])
})

test("a later request's failure still lets an earlier list land", async () => {
  removalProject()
  let answer!: (tasks: Task[]) => void
  vi.mocked(taskList).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
  const earlier = refreshTasks('p', { requireSuccess: true })
  vi.mocked(taskList).mockRejectedValueOnce(new Error('transient'))
  const later = refreshTasks('p', { requireSuccess: true, quiet: true })
  const failed = expect(later).rejects.toThrow('transient')
  await failed
  answer([fresh])
  await earlier
  expect(useStore.getState().tasks.map((t) => t.id)).toEqual(['n'])
})

test('leaving a worktree marks its finished actions seen in the same update', () => {
  removalProject(null)
  const activity = (id: string, task: string | null, state: string) =>
    ({ id, projectId: 'p', task, state }) as unknown as import('../types').TaskActivity
  useStore.setState({
    taskActivities: {
      a: activity('a', null, 'finished'),
      b: activity('b', null, 'running'),
      c: activity('c', 't', 'failed'),
    },
  })
  const seenInListener: string[][] = []
  const unsubscribe = useStore.subscribe((s) => seenInListener.push(s.seenActivities))
  useStore.getState().setActiveTask('t')
  unsubscribe()
  // One update, already holding the left worktree's finished action; not the others'.
  expect(seenInListener).toEqual([['a']])
  // Leaving the task in turn marks its own.
  useStore.getState().setActiveTask(null)
  expect(useStore.getState().seenActivities).toEqual(['a', 'c'])
})

test('draft handoff carries conversation, clear boundary and story, persists before cleanup, and leaves sibling history alone', async () => {
  removalProject(null)
  const { transferProjectDraft } = await import('./tasks')
  const { flushWorkspace } = await import('./workspace')
  const simple = {
    startedMs: 1,
    log: [],
    clearBoundary: { atMs: 50, runs: [{ sessionId: 'old', generation: 1, sequence: 4 }] },
  }
  useStore.getState().patchTask('p', PROJECT_DRAFT, {
    simple,
    planStory: 'story',
    planStoryTerminal: 'codex',
    planActive: 'codex',
    highlighted: ['web'],
  })
  const original = { startedMs: 10, log: [] }
  useStore.getState().patchTask('p', null, { simple: original })
  vi.mocked(planTransfer).mockImplementation(async (_pid, task, finish) => {
    if (finish) {
      expect(task).toBe('t')
      expect(flushWorkspace).toHaveBeenCalledWith(true)
      expect(useStore.getState().taskWorkspaces[PROJECT_DRAFT].simple).toMatchObject({
        ...simple,
        transferTarget: 't',
      })
    }
  })
  await transferProjectDraft('p', 't')
  expect(useStore.getState().taskWorkspaces.t).toMatchObject({
    simple: { ...simple, transferredFrom: PROJECT_DRAFT },
    planStory: 'story',
    planActive: 'codex',
    highlighted: ['web'],
  })
  expect(useStore.getState().taskWorkspaces[PROJECT_DRAFT].simple).toMatchObject({
    log: [],
    clearBoundary: { atMs: expect.any(Number) },
  })
  expect(useStore.getState().simple).toEqual(original)
})

test('draft handoff refuses a live planner and cancellation leaves no pending transfer', async () => {
  removalProject(null)
  const sid = plannerSessionId('claude', 'p', PROJECT_DRAFT)
  useStore.setState({ sessions: { [sid]: { running: true } } })
  seedNewTask(undefined, { copyPlan: true })
  await expect(createTask({ title: 'N', branch: 'n', components: [] })).rejects.toThrow(
    'stop the project draft planner',
  )
  expect(taskCreate).not.toHaveBeenCalled()
  cancelNewTask()
  vi.mocked(taskCreate).mockResolvedValue(fresh)
  vi.mocked(taskList).mockResolvedValue([fresh])
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(planTransfer).not.toHaveBeenCalled()
})

test('a failed history save preserves the source and allows the exact handoff to be retried', async () => {
  removalProject(null)
  const { transferProjectDraft } = await import('./tasks')
  const { flushWorkspace } = await import('./workspace')
  const simple = { startedMs: 1, log: [] }
  useStore.getState().patchTask('p', PROJECT_DRAFT, { simple, planStory: 'story' })
  vi.mocked(flushWorkspace).mockRejectedValueOnce(new Error('history disk full'))
  vi.mocked(planTransfer).mockResolvedValue(undefined)
  await expect(transferProjectDraft('p', 't')).rejects.toThrow('history disk full')
  expect(planTransfer).not.toHaveBeenCalledWith('p', 't', true)
  expect(useStore.getState().taskWorkspaces[PROJECT_DRAFT].simple).toMatchObject({
    ...simple,
    transferTarget: 't',
  })
  await transferProjectDraft('p', 't')
  expect(useStore.getState().taskWorkspaces.t.simple).toMatchObject(simple)
  expect(useStore.getState().taskWorkspaces[PROJECT_DRAFT].simple).toMatchObject({
    log: [],
    clearBoundary: { atMs: expect.any(Number) },
  })
})

test('retrying a handoff preserves new messages already written in the destination', async () => {
  removalProject(null)
  const { transferProjectDraft } = await import('./tasks')
  const source = { startedMs: 1, log: [], transferTarget: 't' }
  useStore.getState().patchTask('p', PROJECT_DRAFT, { simple: source })
  useStore.getState().patchTask('p', 't', {
    simple: {
      startedMs: 1,
      transferredFrom: PROJECT_DRAFT,
      log: [
        {
          id: 'new',
          atMs: 100,
          kind: 'prompt',
          stage: 'plan',
          text: 'New destination message',
          mentions: [],
        },
      ],
    },
  })
  await expect(transferProjectDraft('p', 't')).rejects.toThrow('destination conversation changed')
  expect(useStore.getState().taskWorkspaces.t.simple?.log[0]).toMatchObject({
    text: 'New destination message',
  })
  expect(useStore.getState().taskWorkspaces[PROJECT_DRAFT].simple).toEqual(source)
  expect(planTransfer).not.toHaveBeenCalled()
})
