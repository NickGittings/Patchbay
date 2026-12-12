import { projectStateOf } from '../store'
import type { Task, Worktree } from '../types'

/**
 * Where work ran, for a result the lead relays: it works in several worktrees, so each result
 * names its worktree and branch. Empty in the project folder.
 */
export function stageWhere(target: { projectId: string; task: string | null }) {
  if (!target.task) return ''
  const task = projectStateOf(target.projectId)?.tasks?.find((t) => t.id === target.task)
  if (!task) return ` in worktree ${target.task}`
  return ` in worktree ${task.id} “${task.title}”${task.branch ? ` (branch ${task.branch})` : ''}`
}

/** A worktree's short name for chips and cards: its title, else the project folder. */
export function worktreeName(task: Pick<Task, 'title'> | undefined) {
  return task?.title ?? 'Project folder'
}

/**
 * `title · branch`, the label that tells the user which worktree an agent or result is in. `task`
 * can be the path of one of `worktrees` that has no task: its folder names it.
 */
export function worktreeChip(
  tasks: readonly Pick<Task, 'id' | 'title' | 'branch'>[],
  task: string | null | undefined,
  projectBranch?: string | null,
  worktrees?: readonly Pick<Worktree, 'path' | 'branch'>[],
) {
  const found = task ? tasks.find((t) => t.id === task) : undefined
  const untracked = task && !found ? worktrees?.find((w) => w.path === task) : undefined
  const branch = task ? (found ?? untracked)?.branch : projectBranch
  const name = task
    ? (found?.title ?? untracked?.path.split(/[\\/]/).pop() ?? task)
    : 'Project folder'
  return {
    name,
    branch: branch ?? undefined,
    label: `${name}${branch ? ` · ${branch}` : ''}`,
  }
}
