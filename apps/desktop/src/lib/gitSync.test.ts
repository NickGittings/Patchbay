import { beforeEach, expect, test, vi } from 'vitest'
import { create } from 'zustand'
import type { SyncStatus, View } from '../types'

vi.mock('../store', () => ({
  useStore: create(() => ({
    project: { id: 'one', root: '/repo' },
    activeTask: null as string | null,
    tasks: [
      { id: 'task', current: false, worktree: '/wt' },
      { id: 'here', current: true, worktree: '/repo' },
    ],
    nodes: [],
    chatMode: false,
    view: 'plan' as View,
    sessionRecords: [] as unknown[],
    sessions: {} as Record<string, { running: boolean }>,
    setView: (view: View) => store.setState({ view }),
    setMessage: vi.fn(),
  })),
}))
vi.mock('./ipc', () => ({
  gitCommit: vi.fn(),
  gitSync: vi.fn(),
  gitSyncStatus: vi.fn(),
  gitHistory: vi.fn(),
}))
vi.mock('./confirm', () => ({ confirmAction: vi.fn() }))
vi.mock('./git', () => ({ componentPaths: () => [], requestGitRefresh: vi.fn() }))
vi.mock('./windows', () => ({
  absolutePath: (root: string, path: string) => (path.startsWith('/') ? path : `${root}/${path}`),
}))
vi.mock('./tasks', () => ({ activeWorktree: () => undefined, refreshTasks: vi.fn() }))

const { useStore: store } = await import('../store')
const { gitCommit, gitSync, gitSyncStatus } = await import('./ipc')
const { confirmAction } = await import('./confirm')
const { requestGitRefresh } = await import('./git')
const {
  refreshSyncStatus,
  runCommit,
  useCommitDrafts,
  runSync,
  markCommitShown,
  pickCommit,
  showCommit,
  syncKey,
  useCommitChoice,
  useGitSync,
  useSyncScope,
} = await import('./gitSync')
const { useSimpleUi, simpleKey } = await import('./simpleUi')

const scope = { projectId: 'one', repo: '/repo' }
const status = (ahead: number, behind: number): SyncStatus => ({
  branch: 'main',
  upstream: 'origin/main',
  missingUpstream: null,
  remote: 'origin',
  ahead,
  behind,
  lastFetchMs: null,
  pushTo: 'origin/main',
  pushRefused: null,
  unpushed: ahead,
  pushBehind: behind,
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
const record = (task: string | null, componentId = 'app') => ({
  id: `s-${task}-${componentId}`,
  metadata: { projectId: 'one', task, componentId },
  snapshot: { running: true },
})

beforeEach(() => {
  vi.clearAllMocks()
  useCommitDrafts.setState({}, true)
  useGitSync.setState({}, true)
  useCommitChoice.setState({ choice: null, shown: 0 })
  useSyncScope.setState({ repos: null })
  store.setState({ sessionRecords: [], sessions: {}, chatMode: false, view: 'plan' } as never)
  vi.mocked(confirmAction).mockResolvedValue(true)
})

test('an older status reply never replaces a newer one', async () => {
  const first = deferred<SyncStatus>()
  vi.mocked(gitSyncStatus).mockReturnValueOnce(first.promise).mockResolvedValueOnce(status(2, 0))
  const older = refreshSyncStatus(scope)
  await refreshSyncStatus(scope)
  first.resolve(status(1, 0))
  await older
  expect(useGitSync.getState()[syncKey(scope)].status?.ahead).toBe(2)
})

test('pull asks before changing files under terminals running in the worktree', async () => {
  store.setState({ sessionRecords: [record(null), record('task')] } as never)
  vi.mocked(confirmAction).mockResolvedValue(false)
  expect(await runSync(scope, 'pull')).toBe(false)
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('1 terminal is running') }),
  )
  expect(gitSync).not.toHaveBeenCalled()
})

test('push needs no confirmation and refreshes Git state afterwards', async () => {
  store.setState({ sessionRecords: [record(null)] } as never)
  vi.mocked(gitSync).mockResolvedValue(status(0, 0))
  expect(await runSync(scope, 'push')).toBe(true)
  expect(confirmAction).not.toHaveBeenCalled()
  expect(gitSync).toHaveBeenCalledWith([], '/repo', 'push', undefined, 'one')
  expect(requestGitRefresh).toHaveBeenCalledWith('one')
  expect(useGitSync.getState()[syncKey(scope)]).toMatchObject({ status: status(0, 0) })
  expect(useGitSync.getState()[syncKey(scope)].busy).toBeUndefined()
})

test('a failed action keeps the last status and records its error', async () => {
  useGitSync.setState({ [syncKey(scope)]: { status: status(1, 1) } })
  vi.mocked(gitSync).mockRejectedValue('diverged')
  expect(await runSync(scope, 'pull', { quiet: true })).toBe(false)
  expect(useGitSync.getState()[syncKey(scope)]).toMatchObject({
    status: status(1, 1),
    error: 'diverged',
  })
  // The Git refresh after a failure re-reads status; that must not hide the action's error.
  vi.mocked(gitSyncStatus).mockResolvedValue(status(1, 1))
  await refreshSyncStatus(scope)
  expect(useGitSync.getState()[syncKey(scope)].error).toBe('diverged')
})

test('terminals of a task checked out in the project folder count for its pull', async () => {
  store.setState({ sessionRecords: [record('here')] } as never)
  vi.mocked(confirmAction).mockResolvedValue(false)
  expect(await runSync(scope, 'pull')).toBe(false)
  expect(confirmAction).toHaveBeenCalled()
})

test('an action started while the pull dialog was open keeps the pull from running', async () => {
  store.setState({ sessionRecords: [record(null)] } as never)
  const answer = deferred<boolean>()
  vi.mocked(confirmAction).mockReturnValue(answer.promise)
  const fetched = deferred<SyncStatus>()
  vi.mocked(gitSync).mockReturnValueOnce(fetched.promise)
  const pull = runSync(scope, 'pull')
  const fetch = runSync(scope, 'fetch', { quiet: true })
  answer.resolve(true)
  expect(await pull).toBe(false)
  expect(gitSync).toHaveBeenCalledTimes(1)
  expect(useGitSync.getState()[syncKey(scope)].busy).toBe('fetch')
  fetched.resolve(status(0, 0))
  await fetch
  expect(useGitSync.getState()[syncKey(scope)].busy).toBeUndefined()
})

test('a chosen commit opens in Review, or in Chat when Chat mode is on', () => {
  const selection = { repo: '/repo', commit: { hash: 'a' } } as never
  showCommit(selection)
  expect(store.getState().view).toBe('review')
  expect(useCommitChoice.getState().choice).toEqual({
    projectId: 'one',
    worktree: undefined,
    selection,
  })
  store.setState({ chatMode: true, view: 'navigation' } as never)
  const key = simpleKey('one', null)
  useSimpleUi.getState().patch(key, { agents: true })
  showCommit(selection)
  expect(store.getState().view).toBe('navigation')
  expect(useSimpleUi.getState().worktrees[key]).toMatchObject({ changes: true, agents: false })
})

test('clicking the chosen commit again goes back to the current changes', () => {
  const selection = { repo: '/repo', commit: { hash: 'a' } } as never
  pickCommit(selection)
  expect(useCommitChoice.getState().choice?.selection).toBe(selection)
  // While no pane shows it, a click on it opens it again instead of closing it.
  const again = { repo: '/repo', commit: { hash: 'a' } } as never
  pickCommit(again)
  expect(useCommitChoice.getState().choice?.selection).toBe(again)
  const unmount = markCommitShown()
  pickCommit({ repo: '/repo', commit: { hash: 'a' } } as never)
  expect(useCommitChoice.getState().choice).toBeNull()
  pickCommit(selection)
  const other = { repo: '/repo', commit: { hash: 'b' } } as never
  pickCommit(other)
  expect(useCommitChoice.getState().choice?.selection).toBe(other)
  // A file of the chosen commit keeps it open.
  const file = { repo: '/repo', commit: { hash: 'b' }, path: 'x' } as never
  pickCommit(file)
  expect(useCommitChoice.getState().choice?.selection).toBe(file)
  unmount()
  expect(useCommitChoice.getState().shown).toBe(0)
})

test('pulling another repository on the map counts the terminals inside it, from any task', async () => {
  const external = { projectId: 'one', repo: '/ext' }
  useSyncScope.setState({ repos: ['/repo', '/ext'] })
  store.setState({
    nodes: [
      { id: 'app', data: { path: '.' } },
      { id: 'lib', data: { path: '/ext/lib' } },
    ],
    sessionRecords: [record(null), record('task', 'lib')],
  } as never)
  vi.mocked(confirmAction).mockResolvedValue(false)
  expect(await runSync(external, 'pull')).toBe(false)
  expect(confirmAction).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining('1 terminal is running in this repository'),
    }),
  )
  store.setState({ sessionRecords: [record(null)] } as never)
  vi.mocked(gitSync).mockResolvedValue(status(0, 0))
  expect(await runSync(external, 'pull', { quiet: true })).toBe(true)
  expect(confirmAction).toHaveBeenCalledTimes(1)
})

const files = [{ path: 'a', kind: 'modified' as const }]
const draft = { message: 'test', paths: ['a'] }
test('commit asks before taking changes from running terminals', async () => {
  store.setState({ sessionRecords: [record(null)] } as never)
  vi.mocked(confirmAction).mockResolvedValue(false)
  expect(await runCommit(scope, files, 'test')).toBe(false)
  expect(confirmAction).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Commit' }))
  expect(gitCommit).not.toHaveBeenCalled()
})
test('commit failures keep the draft and report Git errors separately', async () => {
  useCommitDrafts.setState({ [syncKey(scope)]: draft })
  vi.mocked(gitCommit).mockRejectedValueOnce('hook refused')
  expect(await runCommit(scope, files, 'test')).toBe(false)
  expect(useCommitDrafts.getState()[syncKey(scope)]).toEqual(draft)
  expect(useGitSync.getState()[syncKey(scope)].commitError).toBe('hook refused')
})
test('commit clears its draft and refreshes status without pushing', async () => {
  useCommitDrafts.setState({ [syncKey(scope)]: draft })
  vi.mocked(gitSyncStatus).mockResolvedValue(status(1, 0))
  expect(await runCommit(scope, files, 'test')).toBe(true)
  expect(useCommitDrafts.getState()[syncKey(scope)]).toEqual({ message: '', paths: [] })
  expect(gitCommit).toHaveBeenCalledWith([], scope.repo, files, 'test', undefined, 'one')
  expect(gitSync).not.toHaveBeenCalled()
  expect(requestGitRefresh).toHaveBeenCalledWith('one')
  expect(useGitSync.getState()[syncKey(scope)].status?.ahead).toBe(1)
})
test('commit waits for sync to finish', async () => {
  useGitSync.setState({ [syncKey(scope)]: { busy: 'pull' } })
  expect(await runCommit(scope, files, 'test')).toBe(false)
  expect(gitCommit).not.toHaveBeenCalled()
})

test('a sync started during confirmation blocks the commit', async () => {
  store.setState({ sessionRecords: [record(null)] } as never)
  const answer = deferred<boolean>()
  vi.mocked(confirmAction).mockReturnValueOnce(answer.promise)
  const pending = runCommit(scope, files, 'test')
  useGitSync.setState({ [syncKey(scope)]: { busy: 'fetch' } })
  answer.resolve(true)
  expect(await pending).toBe(false)
  expect(gitCommit).not.toHaveBeenCalled()
})
