import { expect, test, vi, afterEach } from 'vitest'
const mock = vi.hoisted(() => ({
  busy: false,
  cleaning: false,
  flushing: false,
  flushQueued: vi.fn(),
  activateProject: vi.fn(),
  show: vi.fn(),
  emit: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  error: vi.fn(),
  returnQueued: vi.fn(),
  dropSimpleUi: vi.fn(),
  destroy: vi.fn(),
}))
vi.mock('@tauri-apps/api/event', () => ({ emitTo: mock.emit, listen: vi.fn() }))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ destroy: mock.destroy, hide: vi.fn(), label: 'project-a' }),
  getAllWindows: async () => [],
}))
vi.mock('../store', () => ({
  useStore: {
    getState: () => ({
      projects: { a: {}, u: { unavailable: 'Missing' } },
      activateProject: mock.activateProject,
      closeProject: mock.close,
      setMessage: mock.error,
    }),
    setState: vi.fn(),
  },
}))
vi.mock('./ipc', () => ({
  workspaceWindowShow: mock.show,
  projectWindowOpen: mock.open,
  windowsProjects: async () => [
    { id: 'b', owner: 'project-b' },
    { id: 'c', owner: 'main', active: true },
    { id: 'd', owner: 'main', active: false },
    { id: 'e', owner: 'main', active: false, unavailable: true },
  ],
}))
vi.mock('./mainWorktree', () => ({ forgetMainWorktree: vi.fn() }))
vi.mock('./workspace', () => ({
  flushWorkspace: vi.fn(),
  QUIT_REQUEST_EVENT: 'patchbay://quit-request',
}))
vi.mock('./mapSave', () => ({ flushMapSaves: async () => true }))
vi.mock('./fileEditor', () => ({ guardEditorClose: async () => true }))
vi.mock('./sessions', () => ({ launchingProject: () => false }))
vi.mock('./auto', () => ({ drivingProject: () => mock.busy }))
vi.mock('./orchestration', () => ({ pollingProject: () => false }))
vi.mock('./mergeCleanup', () => ({ cleaningProject: () => mock.cleaning }))
vi.mock('./simpleQueue', () => ({
  flushingProject: () => mock.flushing,
  flushProjectQueued: mock.flushQueued,
}))
vi.mock('./simpleUi', () => ({
  returnProjectQueuedToDrafts: mock.returnQueued,
  dropProjectSimpleUi: mock.dropSimpleUi,
}))
import { showProject, releaseProject } from './projectWindows'
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  mock.busy = false
  mock.cleaning = false
  mock.flushing = false
})
test('switch locally or focus a dedicated window', async () => {
  await showProject('a')
  expect(mock.activateProject).toHaveBeenCalledWith('a')
  await showProject('b', true)
  expect(mock.show).toHaveBeenCalledWith('project-b')
  await showProject('u', true)
  expect(mock.open).not.toHaveBeenCalled()
})
test('project window focuses active main or asks main to release a background tab', async () => {
  vi.stubGlobal('location', { search: '?projectWindow=a' })
  await showProject('c')
  expect(mock.show).toHaveBeenCalledWith('main')
  await showProject('d')
  expect(mock.emit).toHaveBeenCalledWith('main', 'patchbay://move-project', 'd')
  mock.emit.mockClear()
  mock.show.mockClear()
  await showProject('e', true)
  expect(mock.show).toHaveBeenCalledWith('main')
  expect(mock.emit).not.toHaveBeenCalled()
})
test('returning a project explicitly shows main before destroying the window', async () => {
  vi.stubGlobal('location', { search: '?projectWindow=a' })
  const order: string[] = []
  mock.show.mockImplementation(async () => order.push('show'))
  mock.destroy.mockImplementation(async () => order.push('destroy'))
  await releaseProject('a', true)
  expect(order).toEqual(['show', 'destroy'])
  expect(mock.returnQueued).toHaveBeenCalledWith('a')
})
test('release waits for merge cleanup and clears moved project chat state without erasing storage', async () => {
  vi.useFakeTimers()
  mock.cleaning = true
  const release = releaseProject('a')
  await vi.dynamicImportSettled()
  expect(mock.open).not.toHaveBeenCalled()
  mock.cleaning = false
  await vi.advanceTimersByTimeAsync(200)
  await release
  expect(mock.returnQueued).toHaveBeenCalledWith('a')
  expect(mock.close).toHaveBeenCalledWith('a')
  expect(mock.dropSimpleUi).toHaveBeenCalledWith('a')
})
test('release waits for queued prompt flush and retries queued prompts on cancelled transfer', async () => {
  vi.useFakeTimers()
  mock.flushing = true
  const release = releaseProject('a')
  await vi.dynamicImportSettled()
  expect(mock.open).not.toHaveBeenCalled()
  mock.flushing = false
  await vi.advanceTimersByTimeAsync(200)
  await release
  expect(mock.close).toHaveBeenCalledWith('a')
  expect(mock.flushQueued).toHaveBeenCalledWith('a')
})
test.each([true, false])(
  'wait for the driver, preserving the tab on timeout %s',
  async (timeout) => {
    vi.useFakeTimers()
    mock.busy = true
    const release = releaseProject('a')
    await vi.dynamicImportSettled()
    expect(mock.open).not.toHaveBeenCalled()
    mock.busy = timeout
    await vi.advanceTimersByTimeAsync(15100)
    await release
    expect(mock.close).toHaveBeenCalledTimes(timeout ? 0 : 1)
    expect(mock.error).toHaveBeenCalledTimes(timeout ? 1 : 0)
  },
)
