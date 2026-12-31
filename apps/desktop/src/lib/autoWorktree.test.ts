import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { AutoRun, Task } from '../types'

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('./ipc', () => ({
  gitBranches: vi.fn(async () => ['main', 'n']),
  gitReview: vi.fn(async () => ({ ahead: false, changes: {}, affected: [] })),
  gitWorktrees: vi.fn(async () => [
    { path: '/p', branch: 'main', head: 'a', current: true, main: true },
    { path: '/p-n', branch: 'n', head: 'a', current: false, main: false },
  ]),
  mergeOutcome: vi.fn(),
  // The saved plans, by task ('' for the project's).
  planRead: vi.fn(async (_projectId: string, task?: string) => ({
    text: plans.get(task ?? '') ?? '',
    cut: false,
  })),
  planWrite: vi.fn(
    async (_projectId: string, task: string | undefined, text: string, expected: string | null) => {
      if (expected !== null && (plans.get(task ?? '') ?? '') !== expected) return false
      plans.set(task ?? '', text)
      return true
    },
  ),
  proposalRead: vi.fn(async () => null),
  reviewRead: vi.fn(async () => null),
  taskActivate: vi.fn(async () => {}),
  taskAttach: vi.fn(),
  taskCreate: vi.fn(),
  taskList: vi.fn(),
}))
const plans = new Map<string, string>()
vi.mock('./git', () => ({ invalidateGitRefresh: vi.fn(), requestGitRefresh: vi.fn() }))
vi.mock('./sessions', () => ({
  startTerminal: vi.fn(),
  reconcileFreshSessions: vi.fn(async () => {}),
  listenForTerminals: vi.fn(),
  refreshSession: vi.fn(),
}))
vi.mock('./planHandoff', () => ({ implementPlannerPlan: vi.fn() }))
vi.mock('./reviewHandoff', () => ({ fixReviewFindings: vi.fn() }))
const { seedAutoTask } = await import('./autoWorktree')
const { autoDraftKey, autoDrafts, emptyAutoDraft } = await import('./autoDrafts')
const { createTask, attachTask } = await import('./tasks')
const { autoSnapshot } = await import('./auto')
const ipc = await import('./ipc')

const created: Task = {
  id: 'n',
  title: 'N',
  worktree: '/p-n',
  branch: 'n',
  components: [],
  notes: '',
  createdMs: 1,
  missing: false,
  current: false,
}
const run: AutoRun = {
  runId: '',
  status: 'running',
  stage: 'plan',
  goal: '',
  effort: 'standard',
  merge: { mode: 'ask', destinationBranch: '' },
  device: '',
  round: 0,
  log: [],
}
const folder = autoDraftKey('p', null)
const target = autoDraftKey('p', 'n')

const open = (id: string) =>
  useStore.getState().loadProject({
    projectId: id,
    root: `/${id}`,
    name: id.toUpperCase(),
    schemaVersion: 4,
    links: [],
    components: [],
  })

beforeEach(() => {
  vi.clearAllMocks()
  autoDrafts.clear()
  plans.clear()
  plans.set('', '# Planned goal\n\nDo the work.')
  useStore.setState(useStore.getInitialState())
  open('p')
  useStore.setState({ restoring: false })
  vi.mocked(ipc.taskCreate).mockResolvedValue(created)
  vi.mocked(ipc.taskList).mockResolvedValue([created])
})

test("a worktree from Auto's prompt starts with its own plan", async () => {
  // Outside Plan, as the dialog is in Navigation, the prompt still copies the plan.
  expect(useStore.getState().view).toBe('navigation')
  // The goal the dialog filled in from the current plan neither names nor seeds the worktree.
  seedAutoTask(folder, 'Planned goal', true)
  expect(useStore.getState().newTask).toMatchObject({ title: undefined, goal: undefined })
  let goal = ''
  const panel = useStore.subscribe((s, prev) => {
    // The panel's first snapshot already sees the copy.
    if (s.utilityPanel === 'auto' && prev.utilityPanel !== 'auto')
      void autoSnapshot('p', 'n', run, true).then((snapshot) => (goal = snapshot.goal))
  })
  await createTask({ title: 'N', branch: 'n', components: [] })
  panel()
  expect(useStore.getState().activeTask).toBe('n')
  expect(plans.get('n')).toBeUndefined()
  expect(autoDrafts.has(target)).toBe(false)
  expect(useStore.getState().utilityPanel).toBe('auto')
  await vi.waitFor(() => expect(goal).toBe('N'))
})

test("attaching a worktree from Auto's prompt copies no plan", async () => {
  vi.mocked(ipc.taskAttach).mockResolvedValue(created)
  seedAutoTask(folder, '')
  await attachTask('/p-n', [])
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect((await autoSnapshot('p', 'n', run, true)).goal).toBe('N')
})

test('a typed goal seeds the dialog goal, not its name, and moves to its draft', async () => {
  autoDrafts.set(folder, { ...emptyAutoDraft(), overrides: { maxRounds: 5 }, destination: 'main' })
  seedAutoTask(folder, '  Typed goal\nmore  ')
  expect(useStore.getState().newTask).toMatchObject({ title: undefined, goal: 'Typed goal\nmore' })
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(autoDrafts.has(folder)).toBe(false)
  expect(autoDrafts.get(target)).toMatchObject({
    overrides: { maxRounds: 5 },
    goal: 'Typed goal\nmore',
    destination: undefined,
  })
})

test("an existing worktree's own draft is kept, and so is the project folder's", async () => {
  const own = { ...emptyAutoDraft(), goal: 'Its own goal' }
  autoDrafts.set(target, own)
  autoDrafts.set(folder, { ...emptyAutoDraft(), goal: 'Folder goal' })
  seedAutoTask(folder, 'Folder goal')
  vi.mocked(ipc.taskAttach).mockResolvedValue(created)
  await attachTask('/p-n', [])
  expect(autoDrafts.get(target)).toBe(own)
  expect(autoDrafts.get(folder)?.goal).toBe('Folder goal')
})

test('the Auto panel opens only while the new worktree is still the active one', async () => {
  open('q')
  useStore.getState().activateProject('p')
  vi.mocked(ipc.taskCreate).mockImplementation(async () => {
    useStore.getState().activateProject('q')
    return created
  })
  seedAutoTask(folder, 'Goal')
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(useStore.getState().project?.id).toBe('q')
  expect(useStore.getState().utilityPanel).toBeNull()
  // The worktree still has the plan in its own project.
  expect(plans.get('n')).toBeUndefined()
})

test('a story draft keeps its pending link while moving into a new Auto worktree', async () => {
  autoDrafts.set(folder, {
    ...emptyAutoDraft(),
    goal: 'Story goal',
    story: 'story1',
    stories: ['story1', 'story2'],
  })
  seedAutoTask(folder, 'Story goal')
  await createTask({ title: 'N', branch: 'n', components: [] })
  expect(autoDrafts.get(target)).toMatchObject({
    goal: 'Story goal',
    story: 'story1',
    stories: ['story1', 'story2'],
  })
  expect(autoDrafts.has(folder)).toBe(false)
})

test('after a plan conflict Auto follows the plan that was kept, also once it is edited', async () => {
  vi.mocked(ipc.planWrite).mockImplementationOnce(async () => {
    plans.set('n', '# Newer plan\n')
    return false
  })
  seedAutoTask(folder, 'Typed goal')
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Typed goal')
  expect(plans.get('n')).toBe('# Newer plan\n')
  expect(autoDrafts.has(target)).toBe(false)
  expect(useStore.getState().unsavedGoal).toEqual({ title: 'N', goal: 'Typed goal' })
  plans.set('n', '# Edited plan')
  expect((await autoSnapshot('p', 'n', run, true)).goal).toBe('# Edited plan')
})

test('a kept plan too long to read whole is never copied into the Auto draft', async () => {
  autoDrafts.set(folder, { ...emptyAutoDraft(), goal: 'Typed goal', overrides: { maxRounds: 5 } })
  vi.mocked(ipc.taskAttach).mockResolvedValue(created)
  vi.mocked(ipc.planRead).mockResolvedValueOnce({ text: 'Typed goal', cut: true })
  seedAutoTask(folder, 'Typed goal')
  await attachTask('/p-n', [], 'N', 'Typed goal')
  expect(autoDrafts.get(target)).toMatchObject({ goal: undefined, overrides: { maxRounds: 5 } })
  expect(useStore.getState().unsavedGoal).toEqual({ title: 'N', goal: 'Typed goal' })
})

test('a goal edited in the New worktree dialog reaches the Auto draft', async () => {
  seedAutoTask(folder, 'Typed goal')
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Edited goal')
  expect(plans.get('n')).toBe('Edited goal\n')
  expect(autoDrafts.get(target)?.goal).toBe('Edited goal')
})

test('a goal typed only in the New worktree dialog leaves Auto inferring from the plan', async () => {
  seedAutoTask(folder, 'Planned goal', true)
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Fix login')
  expect(autoDrafts.has(target)).toBe(false)
  plans.set('n', '# Expanded plan\n\nMore work.')
  expect((await autoSnapshot('p', 'n', run, true)).goal).toContain('Expanded plan')
})

test('a goal that was cleared or not saved does not bring back the one typed in Auto', async () => {
  const own = { ...emptyAutoDraft(), goal: 'Typed goal', overrides: { maxRounds: 5 } }
  autoDrafts.set(folder, own)
  seedAutoTask(folder, 'Typed goal')
  await createTask({ title: 'N', branch: 'n', components: [] }, '')
  expect(autoDrafts.get(target)).toMatchObject({ goal: undefined, overrides: { maxRounds: 5 } })

  autoDrafts.clear()
  seedAutoTask(folder, 'Typed goal')
  vi.mocked(ipc.planWrite).mockRejectedValueOnce(new Error('disk full'))
  await createTask({ title: 'N', branch: 'n', components: [] }, 'Edited goal')
  expect(autoDrafts.has(target)).toBe(false)
  expect(useStore.getState().unsavedGoal).toMatchObject({ goal: 'Edited goal' })
})
