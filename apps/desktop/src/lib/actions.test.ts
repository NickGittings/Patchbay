import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { ActionReport, Task } from '../types'
vi.mock('./ipc', () => ({
  graphActionRun: vi.fn(),
  graphGroupStop: vi.fn(),
  graphValidationCancel: vi.fn(),
}))
vi.mock('./sessions', () => ({
  listenForTerminals: vi.fn(async () => {}),
  refreshSession: vi.fn(async () => {}),
  reconcileSessions: vi.fn(),
}))
const { graphActionRun, graphGroupStop } = await import('./ipc')
const { runGraphAction, sameCheckout, stopGroup, stopNotice } = await import('./actions')
const taskOf = (id: string): Task => ({
  id,
  title: id,
  worktree: `/p-${id}`,
  branch: id,
  components: ['web'],
  notes: '',
  createdMs: 1,
  missing: false,
  current: false,
})
beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'P',
    schemaVersion: 4,
    links: [],
    components: [],
  })
  useStore.getState().setTasks([taskOf('one'), taskOf('two')])
  useStore.getState().setActiveTask('one')
})
test('an asynchronous action completes in its launch task after a tab switch', async () => {
  let resolve!: (report: ActionReport) => void
  vi.mocked(graphActionRun).mockReturnValueOnce(new Promise((done) => (resolve = done)))
  const request = { kind: 'validateAffected' as const, componentId: 'web' }
  const running = runGraphAction(request)
  await vi.waitFor(() => expect(graphActionRun).toHaveBeenCalled())
  expect(graphActionRun).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p' }),
    request,
    'one',
  )
  useStore.getState().setActiveTask('two')
  const message = useStore.getState().message
  const report: ActionReport = {
    plan: { task: 'one', request, stages: [], sessions: [], skipped: ['web'] },
    results: [],
  }
  resolve(report)
  await running
  expect(useStore.getState().graphActionReport).toBeNull()
  expect(useStore.getState().graphActionBusy).toBe(false)
  expect(useStore.getState().message).toBe(message)
  useStore.getState().setActiveTask('one')
  expect(useStore.getState().graphActionReport).toEqual(report)
  expect(useStore.getState().graphActionBusy).toBe(false)
})
test('an asynchronous failure cannot overwrite the newly selected task message', async () => {
  let reject!: (error: Error) => void
  vi.mocked(graphActionRun).mockReturnValueOnce(new Promise((_, fail) => (reject = fail)))
  const running = runGraphAction({ kind: 'startGroup', groupId: 'dev' })
  await vi.waitFor(() => expect(graphActionRun).toHaveBeenCalled())
  useStore.getState().setActiveTask('two')
  useStore.getState().setMessage('Current task')
  reject(new Error('Old task failed'))
  await running
  expect(useStore.getState().message).toBe('Current task')
  useStore.getState().setActiveTask('one')
  expect(useStore.getState().graphActionBusy).toBe(false)
})
test('a start that moved the stack says which worktree it stopped', async () => {
  const request = { kind: 'startGroup' as const, groupId: 'dev' }
  vi.mocked(graphActionRun).mockResolvedValueOnce({
    plan: { task: 'one', request, stages: [], sessions: [], skipped: [] },
    results: [],
    moved: 'Stopped Local stack in two and started it here.',
  })
  await runGraphAction(request)
  expect(useStore.getState().message).toMatch(
    /^Stopped Local stack in two and started it here\. 0 task\(s\)/,
  )
})
test('stopping where nothing ran says so and names where the stack runs', async () => {
  vi.mocked(graphGroupStop).mockResolvedValueOnce({ stopped: false, runningIn: ['two'] })
  expect(await stopGroup('dev')).toBe(true)
  expect(graphGroupStop).toHaveBeenCalledWith('dev', 'one', 'p')
  expect(useStore.getState().message).toBe(
    'Nothing from this stack was running in one. It runs in two; switch there to stop it.',
  )
  vi.mocked(graphGroupStop).mockResolvedValueOnce({ stopped: true, runningIn: [] })
  await stopGroup('dev')
  expect(useStore.getState().message).toBe('Stack stopped')
})
test('stop notices cover every outcome', () => {
  expect(stopNotice('main', null)).toEqual(['Stack stopped', 'success'])
  expect(stopNotice('main', { stopped: true, runningIn: ['b'] })).toEqual([
    'Stack stopped. It still runs in b.',
    'success',
  ])
  expect(stopNotice('main', { stopped: false, runningIn: [] })).toEqual([
    'Nothing from this stack was running in main.',
    'info',
  ])
})
test('deleting a stack skips a worktree removed meanwhile and still succeeds', async () => {
  vi.mocked(graphGroupStop).mockImplementation(async (_group, task) => {
    if (task === 'two') {
      useStore.getState().setTasks([taskOf('one')])
      throw new Error('There is no task two')
    }
    return { stopped: task === 'one', runningIn: [] }
  })
  expect(await stopGroup('dev', true)).toBe(true)
  expect(graphGroupStop).toHaveBeenCalledTimes(3)
  expect(useStore.getState().message).toBe('Stack stopped')
})
test('the project folder is one checkout as main or as the task open there', () => {
  const tasks = [
    { ...taskOf('here'), current: true },
    { ...taskOf('gone'), current: true, missing: true },
    taskOf('other'),
  ]
  expect(sameCheckout(tasks, null, 'here')).toBe(true)
  expect(sameCheckout(tasks, 'here', null)).toBe(true)
  expect(sameCheckout(tasks, null, 'other')).toBe(false)
  expect(sameCheckout(tasks, null, 'gone')).toBe(false)
  expect(sameCheckout([taskOf('other')], null, 'other')).toBe(false)
})
test('graph action notices suppress View in Build on the matching tab even before session metadata arrives', async () => {
  useStore.getState().setView('implementation')
  useStore.getState().setBuildTab('stack')
  const start = { kind: 'startGroup' as const, groupId: 'dev' }
  vi.mocked(graphActionRun).mockResolvedValueOnce({
    plan: { task: 'one', request: start, stages: [['web']], sessions: ['unseen-dev'], skipped: [] },
    results: [{ sessionId: 'unseen-dev', outcome: 'passed', exitCode: 0, message: '' }],
  })
  await runGraphAction(start)
  expect(useStore.getState().messageAction).toBeNull()

  // On another tab, View in Build is offered and opens the action's tab even without metadata.
  useStore.getState().setBuildTab('agents')
  const validate = { kind: 'validateAffected' as const, componentId: 'web' }
  vi.mocked(graphActionRun).mockResolvedValueOnce({
    plan: {
      task: 'one',
      request: validate,
      stages: [['web']],
      sessions: ['unseen-test'],
      skipped: [],
    },
    results: [{ sessionId: 'unseen-test', outcome: 'failed', exitCode: 1, message: 'boom' }],
  })
  await runGraphAction(validate)
  const action = useStore.getState().messageAction
  expect(action?.label).toBe('View in Build')
  action?.run()
  expect(useStore.getState().buildTab).toBe('tests')
})
