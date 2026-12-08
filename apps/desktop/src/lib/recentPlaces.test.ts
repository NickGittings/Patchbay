import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore } from '../store'
import type { Project, Task } from '../types'

vi.mock('./git', () => ({ invalidateGitRefresh: vi.fn(), requestGitRefresh: vi.fn() }))

const { invalidateGitRefresh, requestGitRefresh } = await import('./git')
const {
  currentPlaceRows,
  followRecentPlaces,
  goToPlace,
  initialPlaceIndex,
  placeRows,
  remember,
  stepPlace,
} = await import('./recentPlaces')

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id,
  title: `Task ${id}`,
  worktree: `/p-${id}`,
  branch: `branch-${id}`,
  components: [],
  notes: '',
  createdMs: 1,
  missing: false,
  current: false,
  ...extra,
})

const alpha = {
  id: 'a',
  name: 'Alpha',
  activeTask: 't1',
  tasks: [task('main', { current: true, title: 'alpha', branch: 'main' }), task('t1'), task('t2')],
}
const beta = { id: 'b', name: 'Beta', activeTask: null, tasks: [] }

const keys = (rows: ReturnType<typeof placeRows>) =>
  rows.map((r) => `${r.projectId}:${r.task ?? '-'}`)

const project = (id: string, name: string): Project => ({
  projectId: id,
  name,
  root: `/${id}`,
  schemaVersion: 4,
  links: [],
  components: [],
})

let stop: (() => void) | undefined
beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState(useStore.getInitialState())
})
afterEach(() => {
  stop?.()
  stop = undefined
})

describe('placeRows', () => {
  it('puts the current place first, then recent places, other worktrees and other projects', () => {
    const rows = placeRows(
      [
        { projectId: 'a', task: 't1' },
        { projectId: 'b', task: null },
        { projectId: 'a', task: 'main' },
      ],
      [alpha, beta],
      'a',
    )
    expect(keys(rows)).toEqual(['a:t1', 'b:-', 'a:main', 'a:t2'])
    expect(rows[0].current).toBe(true)
    expect(rows.slice(1).every((r) => !r.current)).toBe(true)
  })

  it('deduplicates the project folder and main worktree while keeping a visited null task', () => {
    const rows = placeRows(
      [
        { projectId: 'a', task: null },
        { projectId: 'a', task: 'main' },
      ],
      [{ ...alpha, activeTask: null }],
      'a',
    )
    expect(keys(rows)).toEqual(['a:-', 'a:t1', 'a:t2'])
    expect(rows[0]).toMatchObject({
      key: 'a\u0000main',
      task: null,
      current: true,
      worktree: 'Main worktree',
      branch: 'main',
    })
  })

  it('keeps null for returning to the project folder when a main worktree task exists', () => {
    const rows = placeRows(
      [
        { projectId: 'a', task: 't1' },
        { projectId: 'a', task: null },
      ],
      [alpha],
      'a',
    )
    expect(keys(rows)).toEqual(['a:t1', 'a:-', 'a:t2'])
    expect(rows[1]).toMatchObject({ task: null, current: false, worktree: 'Main worktree' })
  })

  it('uses the main worktree task id when unvisited or when a background project is already on it', () => {
    const unvisited = placeRows([], [alpha], 'a')
    expect(keys(unvisited)).toEqual(['a:t1', 'a:main', 'a:t2'])

    const reconciled = placeRows(
      [
        { projectId: 'b', task: null },
        { projectId: 'a', task: null },
      ],
      [{ ...alpha, activeTask: 'main' }, beta],
      'b',
    )
    expect(keys(reconciled)).toEqual(['b:-', 'a:main'])
  })

  it('drops closed projects and missing or removed worktrees', () => {
    const rows = placeRows(
      [
        { projectId: 'gone', task: null },
        { projectId: 'a', task: 'removed' },
        { projectId: 'a', task: 't2' },
      ],
      [{ ...alpha, tasks: [...alpha.tasks.slice(0, 2), task('t2', { missing: true })] }],
      'a',
    )
    expect(keys(rows)).toEqual(['a:t1', 'a:main'])
  })

  it('labels a project with no main worktree task as its folder', () => {
    const rows = placeRows([], [beta, alpha], 'b')
    expect(rows[0]).toMatchObject({ projectId: 'b', task: null, worktree: 'Project folder' })
    expect(keys(rows)).toEqual(['b:-', 'a:t1'])
  })
})

describe('initialPlaceIndex', () => {
  it('steps from the current row when present', () => {
    const rows = placeRows([], [alpha, beta], 'a')
    expect(initialPlaceIndex(rows, 1)).toBe(1)
    expect(initialPlaceIndex(rows, -1)).toBe(rows.length - 1)
  })

  it('starts at the first or last row when the active project has no row', () => {
    const rows = placeRows([], [alpha, beta], 'unloaded')
    expect(rows.every((r) => !r.current)).toBe(true)
    expect(initialPlaceIndex(rows, 1)).toBe(0)
    expect(initialPlaceIndex(rows, -1)).toBe(rows.length - 1)
    expect(initialPlaceIndex([], 1)).toBe(0)
  })
})

describe('remember', () => {
  it('moves a revisited place to the front without duplicating it', () => {
    const history = [
      { projectId: 'a', task: 't1' },
      { projectId: 'b', task: null },
    ]
    expect(remember(history, { projectId: 'b', task: null })).toEqual([
      { projectId: 'b', task: null },
      { projectId: 'a', task: 't1' },
    ])
  })

  it('keeps at most the limit', () => {
    const history = [1, 2, 3].map((n) => ({ projectId: `p${n}`, task: null }))
    expect(remember(history, { projectId: 'p0', task: null }, 2)).toHaveLength(2)
  })
})

describe('stepPlace', () => {
  it('wraps both ways', () => {
    expect(stepPlace(0, 1, 3)).toBe(1)
    expect(stepPlace(2, 1, 3)).toBe(0)
    expect(stepPlace(0, -1, 3)).toBe(2)
    expect(stepPlace(0, 1, 0)).toBe(0)
  })
})

describe('followRecentPlaces and goToPlace', () => {
  it('ignores restoration transitions and records once restoring finishes', () => {
    useStore.setState({ restoring: true })
    stop = followRecentPlaces()
    const s = useStore.getState()
    s.loadProject(project('a', 'Alpha'))
    s.setTasks([task('t1'), task('t2')])
    s.setActiveTask('t1')
    s.loadProject(project('b', 'Beta'))
    s.setTasks([task('b1')])
    s.setActiveTask('b1')
    s.activateProject('a')
    useStore.setState({ restoring: false })
    // Restoration did not leave (a, null) or (b, null) in history ahead of Alpha's other worktree.
    expect(keys(currentPlaceRows())).toEqual(['a:t1', 'a:t2', 'a:-', 'b:b1'])
  })

  it('clears and refreshes Git badges only when switching another project to a different worktree', () => {
    useStore.setState({ restoring: false })
    const s = useStore.getState()
    s.loadProject(project('a', 'Alpha'))
    s.setTasks([task('a1'), task('a2')])
    s.setActiveTask('a1')
    s.setGitStatus({ changes: { web: 2 }, repos: {} })
    s.loadProject(project('b', 'Beta'))
    stop = followRecentPlaces()

    // Switching to Alpha on its already-active worktree preserves cached Git status.
    goToPlace({ projectId: 'a', task: 'a1' })
    expect(useStore.getState().activeProjectId).toBe('a')
    expect(useStore.getState().activeTask).toBe('a1')
    expect(useStore.getState().gitChanges).toEqual({ web: 2 })
    expect(invalidateGitRefresh).not.toHaveBeenCalled()
    expect(requestGitRefresh).not.toHaveBeenCalled()

    // Switching from Beta directly to a different worktree of Alpha clears and refreshes Git.
    goToPlace({ projectId: 'b', task: null })
    goToPlace({ projectId: 'a', task: 'a2' })
    expect(useStore.getState().activeProjectId).toBe('a')
    expect(useStore.getState().activeTask).toBe('a2')
    expect(useStore.getState().gitChanges).toEqual({})
    expect(invalidateGitRefresh).toHaveBeenCalledWith('a')
    expect(requestGitRefresh).toHaveBeenCalledWith('a')
  })

  it('returns to the null project folder workspace even when a current main task exists', () => {
    useStore.setState({ restoring: false })
    const s = useStore.getState()
    s.loadProject(project('a', 'Alpha'))
    s.setTasks([task('main', { current: true }), task('t1')])
    s.setActiveTask(null, true)
    stop = followRecentPlaces()
    s.setActiveTask('t1')

    const previous = currentPlaceRows().find((r) => !r.current)
    expect(previous?.task).toBeNull()
    goToPlace(previous!)
    expect(useStore.getState().activeTask).toBeNull()
  })
})
