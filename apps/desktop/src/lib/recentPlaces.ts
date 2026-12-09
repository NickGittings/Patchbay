import { projectStateOf, switchTaskWorkspace, useStore } from '../store'
import type { Task } from '../types'
import { invalidateGitRefresh, requestGitRefresh } from './git'
import { isMac } from './platform'

/** How hints spell the switcher's shortcut on this platform. */
export const PLACE_SWITCH_SHORTCUT = isMac ? '⌃Tab' : 'Ctrl+Tab'

/** A project and one of its worktrees: `task` null is the project folder. */
export interface Place {
  projectId: string
  task: string | null
}

/** One row of the ⌃Tab switcher. */
export interface PlaceRow extends Place {
  key: string
  project: string
  worktree: string
  branch?: string
  current: boolean
}

type Open = {
  id: string
  name: string
  activeTask: string | null
  tasks: readonly Pick<Task, 'id' | 'title' | 'branch' | 'missing' | 'current'>[]
}

/** Most recent first; the first entry is where the user is now. */
let recent: Place[] = []

/** The task id `task` stands for: null and the main worktree's task are one place. */
function canonical(open: Open, task: string | null) {
  return task ?? open.tasks.find((t) => t.current && !t.missing)?.id ?? null
}

const keyOf = (projectId: string, task: string | null) => `${projectId}\u0000${task ?? ''}`

/**
 * Switcher rows: recent places first, then the active project's other worktrees, then the other
 * open projects where they were left. Closed projects and missing worktrees drop out.
 */
export function placeRows(
  history: readonly Place[],
  open: readonly Open[],
  activeProjectId: string | null,
): PlaceRow[] {
  const byId = new Map(open.map((p) => [p.id, p]))
  const rows: PlaceRow[] = []
  const seen = new Set<string>()
  const add = (projectId: string, task: string | null) => {
    const project = byId.get(projectId)
    if (!project) return
    const id = canonical(project, task)
    const found = id ? project.tasks.find((t) => t.id === id) : undefined
    if (id && (!found || found.missing)) return
    const key = keyOf(projectId, id)
    if (seen.has(key)) return
    seen.add(key)
    rows.push({
      key,
      projectId,
      // Keep the visited task (including null for the project folder's own workspace) unless
      // the project itself is already on the main worktree task.
      task: task ?? (project.activeTask === id ? id : null),
      project: project.name,
      worktree: found?.current ? 'Main worktree' : (found?.title ?? 'Project folder'),
      branch: found?.branch,
      current:
        projectId === activeProjectId && id === canonical(project, project.activeTask ?? null),
    })
  }
  const active = activeProjectId ? byId.get(activeProjectId) : undefined
  if (active) add(active.id, active.activeTask)
  for (const place of history) add(place.projectId, place.task)
  if (active) {
    // List explicit tasks before the project folder so an unvisited main worktree keeps its id.
    for (const task of active.tasks) add(active.id, task.id)
    add(active.id, null)
  }
  for (const project of open) add(project.id, project.activeTask)
  return rows
}

/** Step `by` rows from `index`, wrapping around. */
export function stepPlace(index: number, by: number, length: number) {
  return length ? (((index + by) % length) + length) % length : 0
}

/** Starting row when opening the switcher: skip the current place, or start at an end without one. */
export function initialPlaceIndex(rows: readonly PlaceRow[], by: 1 | -1) {
  const current = rows.findIndex((row) => row.current)
  if (current >= 0) return stepPlace(current, by, rows.length)
  return by > 0 ? 0 : Math.max(0, rows.length - 1)
}

/** Move `place` to the front of `history`, keeping at most `limit` entries. */
export function remember(history: readonly Place[], place: Place, limit = 30): Place[] {
  return [
    place,
    ...history.filter((p) => p.projectId !== place.projectId || p.task !== place.task),
  ].slice(0, limit)
}

function openProjects(): Open[] {
  const s = useStore.getState()
  return s.projectOrder.flatMap((id) => {
    const entry = s.projects[id]
    const state = projectStateOf(id, s)
    if (!entry || !state) return []
    return [{ id, name: entry.name, activeTask: state.activeTask, tasks: state.tasks ?? [] }]
  })
}

/** The switcher's rows for the store as it is now. */
export function currentPlaceRows() {
  return placeRows(recent, openProjects(), useStore.getState().activeProjectId)
}

/** Track where the user goes, for ⌃Tab. The main window calls this once. */
export function followRecentPlaces() {
  const note = (s = useStore.getState()) => {
    if (!s.restoring && s.activeProjectId && s.project?.id === s.activeProjectId)
      recent = remember(recent, { projectId: s.activeProjectId, task: s.activeTask })
  }
  note()
  const unsubscribe = useStore.subscribe((s, previous) => {
    if (
      (previous.restoring && !s.restoring) ||
      s.activeProjectId !== previous.activeProjectId ||
      s.activeTask !== previous.activeTask
    )
      note(s)
  })
  return () => {
    unsubscribe()
    recent = []
  }
}

/** Open `place`: its project's tab, then its worktree. */
export function goToPlace(place: Place) {
  const s = useStore.getState()
  if (s.activeProjectId === place.projectId) {
    s.setActiveTask(place.task, true)
    return
  }
  const state = projectStateOf(place.projectId, s)
  const switched = state ? switchTaskWorkspace(state, place.task, true) : undefined
  const changedTask = !!switched && 'activeTask' in switched
  if (changedTask) {
    invalidateGitRefresh(place.projectId)
    s.patchProject(place.projectId, { ...switched, gitChanges: {}, repos: {} })
  }
  s.activateProject(place.projectId)
  if (changedTask) void requestGitRefresh(place.projectId)
}

/** Return to the place before this one, as a quick ⌃Tab tap does. */
export function goToPreviousPlace() {
  const previous = currentPlaceRows().find((row) => !row.current)
  if (previous) goToPlace(previous)
}
