import { expect, test, vi, afterEach } from 'vitest'
const mock = vi.hoisted(() => ({
  busy: false,
  activateProject: vi.fn(),
  show: vi.fn(),
  emit: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  error: vi.fn(),
}))
vi.mock('@tauri-apps/api/event', () => ({ emitTo: mock.emit }))
vi.mock('../store', () => ({
  useStore: {
    getState: () => ({
      projects: { a: {} },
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
  ],
}))
vi.mock('./mainWorktree', () => ({ forgetMainWorktree: vi.fn() }))
vi.mock('./workspace', () => ({ flushWorkspace: vi.fn() }))
vi.mock('./mapSave', () => ({ flushMapSaves: async () => true }))
vi.mock('./fileEditor', () => ({ guardEditorClose: async () => true }))
vi.mock('./sessions', () => ({ launchingProject: () => false }))
vi.mock('./auto', () => ({ drivingProject: () => mock.busy }))
vi.mock('./orchestration', () => ({ pollingProject: () => false }))
import { showProject, releaseProject } from './projectWindows'
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  mock.busy = false
})
test('switch locally or focus a dedicated window', async () => {
  await showProject('a')
  expect(mock.activateProject).toHaveBeenCalledWith('a')
  await showProject('b', true)
  expect(mock.show).toHaveBeenCalledWith('project-b')
})
test('project window focuses active main or asks main to release a background tab', async () => {
  vi.stubGlobal('location', { search: '?projectWindow=a' })
  await showProject('c')
  expect(mock.show).toHaveBeenCalledWith('main')
  await showProject('d')
  expect(mock.emit).toHaveBeenCalledWith('main', 'patchbay://move-project', 'd')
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
