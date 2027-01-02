import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => 'applied') }))
import { projectOf, useStore } from '../store'
import type { ChangedFile, Task } from '../types'
import { gitBranchAction, gitDiscardChange, gitCommit, gitSync } from './ipc'
import { projectWriteRevision } from './projectWrites'

const task = (id: string, worktree: string, current = false) =>
  ({ id, title: id, worktree, components: [], current, missing: false }) as unknown as Task
const file = { path: 'a.ts', kind: 'modified' } as unknown as ChangedFile

/** Whether `run` counted as a write in the project folder. */
async function counted(run: () => Promise<unknown>) {
  const before = projectWriteRevision('p')
  await run()
  return projectWriteRevision('p') !== before
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState())
  // The project is a folder inside its repository `/repo`.
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/repo/app',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({ tasks: [task('wt', '/wt'), task('here', '/repo', true)] })
})

const actions = {
  commit: (worktree?: string) => gitCommit([], worktree ?? '/repo', [file], 'test', worktree, 'p'),
  pull: (worktree?: string) => gitSync([], worktree ?? '/repo', 'pull', worktree, 'p'),
  discard: (worktree?: string) => gitDiscardChange(projectOf('p')!, file, worktree, 'token'),
  branch: (worktree?: string) =>
    gitBranchAction('p', 'head', 'main', { kind: 'switch', branch: 'x' }, worktree),
}

test.each(Object.entries(actions))(
  '%s counts as a project write only in the project folder',
  async (_, run) => {
    expect(await counted(() => run())).toBe(true)
    expect(await counted(() => run('/repo'))).toBe(true)
    expect(await counted(() => run('/wt'))).toBe(false)
    // An omitted worktree is the open one.
    useStore.setState({ activeTask: 'here' })
    expect(await counted(() => run())).toBe(true)
    useStore.setState({ activeTask: 'wt' })
    expect(await counted(() => run())).toBe(false)
  },
)

test('reads, pushes, commits and pulls of another repository are not project writes', async () => {
  expect(await counted(() => gitDiscardChange(projectOf('p')!, file))).toBe(false)
  expect(await counted(() => gitSync([], '/repo', 'push', undefined, 'p'))).toBe(false)
  expect(await counted(() => gitCommit([], '/other', [file], 'test', undefined, 'p'))).toBe(false)
  expect(await counted(() => gitSync([], '/other', 'pull', undefined, 'p'))).toBe(false)
})
