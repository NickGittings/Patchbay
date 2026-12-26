import { projectOf, projectStateOf } from '../store'
import { worktreeTask } from './discardChange'

// A successful editor or Git operation can explain a change between two Git snapshots.
const revisions = new Map<string, number>()
export const projectWriteRevision = (projectId: string) => revisions.get(projectId) ?? 0

/** Note a write in the project folder; writes in another worktree don't count. */
export function recordProjectWrite(projectId: string | undefined) {
  if (projectId) revisions.set(projectId, projectWriteRevision(projectId) + 1)
}

/** Whether a Git command's `worktree` (omitted for the open one) is the project folder. */
export function inProjectFolder(projectId: string | undefined, worktree?: string): boolean {
  if (!projectId) return false
  const state = projectStateOf(projectId)
  const root = projectOf(projectId)?.root
  if (!state || !root) return false
  const task = worktree
    ? worktreeTask(state.tasks, worktree, root, worktree)
    : (state.activeTask ?? null)
  // A task whose branch is checked out in the project folder works there too.
  return task === null || !!state.tasks.find((t) => t.id === task)?.current
}

// Watcher signals that a project's files or Git state changed.
let everyProject = 0
const changes = new Map<string, number>()
export const gitChangeRevision = (projectId: string) => everyProject + (changes.get(projectId) ?? 0)

/** Note a Git change event, which without a project may concern any of them. */
export function recordGitChange(projectId?: string | null) {
  if (projectId) changes.set(projectId, (changes.get(projectId) ?? 0) + 1)
  else everyProject += 1
}
