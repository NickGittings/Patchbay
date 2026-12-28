import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { closeProjectTab } from './project'
import { projectClose } from './ipc'
import { flushMapSaves } from './mapSave'
import { flushWorkspace } from './workspace'
import { closeComponentWindows } from './windows'
import { confirmAction } from './confirm'
import { isMainWindow } from './mainWindow'
import { getCurrentWindow } from '@tauri-apps/api/window'
import type { SessionRecord } from '../types'

vi.mock('./ipc', () => ({ projectClose: vi.fn() }))
vi.mock('./mapSave', () => ({ flushMapSaves: vi.fn() }))
vi.mock('./workspace', () => ({ flushWorkspace: vi.fn() }))
vi.mock('./windows', () => ({ closeComponentWindows: vi.fn() }))
vi.mock('./maintenance', () => ({ reviewRescan: vi.fn() }))
vi.mock('./confirm', () => ({ confirmAction: vi.fn() }))
vi.mock('./mainWindow', () => ({ isMainWindow: vi.fn(() => true), MAIN_WINDOW_LABEL: 'main' }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(isMainWindow).mockReturnValue(true)
  vi.mocked(confirmAction).mockResolvedValue(true)
  useStore.setState(useStore.getInitialState(), true)
  useStore.getState().loadProject({
    projectId: 'one',
    schemaVersion: 4,
    name: 'One',
    root: '/tmp/one',
    components: [],
    links: [],
    groups: [],
  })
  vi.mocked(flushMapSaves).mockResolvedValue(true)
  vi.mocked(flushWorkspace).mockResolvedValue(undefined)
})

test('saves maps, closes pop-outs and the backend, then removes the tab and persists it', async () => {
  vi.mocked(closeComponentWindows).mockImplementation(async () => {
    expect(flushMapSaves).toHaveBeenCalledWith('one')
    expect(useStore.getState().projects.one).toBeDefined()
  })
  vi.mocked(projectClose).mockImplementation(async () => {
    expect(closeComponentWindows).toHaveBeenCalledWith('one')
    expect(useStore.getState().projects.one).toBeDefined()
  })
  vi.mocked(flushWorkspace).mockImplementation(async () => {
    expect(projectClose).toHaveBeenCalledWith('one')
    expect(useStore.getState().projectOrder).toEqual([])
  })
  await closeProjectTab('one')
  expect(flushWorkspace).toHaveBeenCalledOnce()
})

test('preserves the tab and its recovery draft when the map cannot save', async () => {
  vi.mocked(flushMapSaves).mockResolvedValue(false)
  await closeProjectTab('one')
  expect(useStore.getState().projects.one).toBeDefined()
  expect(closeComponentWindows).not.toHaveBeenCalled()
  expect(projectClose).not.toHaveBeenCalled()
  expect(flushWorkspace).toHaveBeenCalledOnce()
  expect(useStore.getState().message).toContain('Map could not be saved')
})

test('handles a map-save rejection and persists the retained tab', async () => {
  vi.mocked(flushMapSaves).mockRejectedValue(new Error('map I/O failed'))
  await expect(closeProjectTab('one')).resolves.toBeUndefined()
  expect(useStore.getState().projects.one).toBeDefined()
  expect(flushWorkspace).toHaveBeenCalledOnce()
  expect(useStore.getState().message).toContain('map I/O failed')
})

test('keeps the tab available to retry when closing a pop-out fails', async () => {
  vi.mocked(closeComponentWindows).mockRejectedValue(new Error('window close failed'))
  await expect(closeProjectTab('one')).resolves.toBeUndefined()
  expect(useStore.getState().projects.one).toBeDefined()
  expect(projectClose).not.toHaveBeenCalled()
  expect(flushWorkspace).toHaveBeenCalledOnce()
  expect(useStore.getState().message).toContain('window close failed')
})

test('keeps the tab available to retry when backend cleanup fails', async () => {
  vi.mocked(projectClose).mockRejectedValueOnce(new Error('backend disconnected'))
  await expect(closeProjectTab('one')).resolves.toBeUndefined()
  expect(useStore.getState().projects.one).toBeDefined()
  expect(useStore.getState().projectOrder).toEqual(['one'])
  expect(flushWorkspace).toHaveBeenCalledOnce()
  expect(useStore.getState().message).toContain('Project close failed: Error: backend disconnected')
  // A retry releases the backend and removes the tab.
  vi.mocked(projectClose).mockResolvedValue(undefined)
  await closeProjectTab('one')
  expect(projectClose).toHaveBeenCalledTimes(2)
  expect(useStore.getState().projects.one).toBeUndefined()
})

test('reports a workspace-save rejection without an unhandled promise', async () => {
  vi.mocked(flushWorkspace).mockRejectedValue(new Error('workspace I/O failed'))
  await expect(closeProjectTab('one')).resolves.toBeUndefined()
  expect(useStore.getState().message).toContain('workspace I/O failed')
})

function projectSession(projectId = 'one'): SessionRecord {
  return {
    id: 'session',
    metadata: {
      projectId,
      projectRoot: '/tmp/one',
      projectName: 'One',
      componentId: 'app',
      terminalId: 'shell',
      name: 'Shell',
      kind: 'task',
      adapter: null,
      conversationId: null,
    },
    snapshot: null,
    interrupted: false,
    history: [],
    spec: { cwd: '/tmp/one', command: '' },
  }
}

test('canceling close with a running terminal leaves the project and windows untouched', async () => {
  useStore.setState({
    sessionRecords: [projectSession()],
    sessions: { session: { running: true } },
  })
  vi.mocked(confirmAction).mockResolvedValue(false)
  await closeProjectTab('one')
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining('Close One? 1 terminal will keep running'),
    }),
  )
  expect(useStore.getState().projects.one).toBeDefined()
  expect(flushMapSaves).not.toHaveBeenCalled()
  expect(closeComponentWindows).not.toHaveBeenCalled()
  expect(projectClose).not.toHaveBeenCalled()
  expect(flushWorkspace).not.toHaveBeenCalled()
})

test('confirming close detaches running work and removes its project tab', async () => {
  useStore.setState({
    sessionRecords: [projectSession()],
    sessions: { session: { running: true } },
  })
  await closeProjectTab('one')
  expect(confirmAction).toHaveBeenCalledOnce()
  expect(projectClose).toHaveBeenCalledWith('one')
  expect(useStore.getState().projects.one).toBeUndefined()
  expect(useStore.getState().sessions.session.running).toBe(true)
})

test('closing an inactive project checks that project for running work', async () => {
  const one = useStore.getState().toProject()
  useStore.getState().loadProject({ ...one, projectId: 'two', name: 'Two', root: '/tmp/two' })
  useStore.setState({ sessionRecords: [projectSession()] })
  vi.mocked(confirmAction).mockResolvedValue(false)
  await closeProjectTab('one')
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('Close One?') }),
  )
  expect(useStore.getState().projects.one).toBeDefined()
  expect(useStore.getState().activeProjectId).toBe('two')
})

test('terminals from another project do not require confirmation', async () => {
  useStore.setState({ sessionRecords: [projectSession('other')] })
  await closeProjectTab('one')
  expect(confirmAction).not.toHaveBeenCalled()
  expect(projectClose).toHaveBeenCalledWith('one')
})

test('the latest terminal exit takes precedence over an older live session record', async () => {
  useStore.setState({
    sessionRecords: [projectSession()],
    sessions: { session: { running: false } },
  })
  await closeProjectTab('one')
  expect(confirmAction).not.toHaveBeenCalled()
  expect(projectClose).toHaveBeenCalledWith('one')
})

test('flushes the workspace before destroying a dedicated project window', async () => {
  const order: string[] = []
  vi.mocked(isMainWindow).mockReturnValue(false)
  vi.mocked(flushWorkspace).mockImplementation(async () => {
    order.push('flush')
  })
  vi.mocked(getCurrentWindow).mockReturnValue({
    destroy: async () => {
      order.push('destroy')
    },
  } as unknown as ReturnType<typeof getCurrentWindow>)
  await closeProjectTab('one')
  expect(order).toEqual(['flush', 'destroy'])
})
