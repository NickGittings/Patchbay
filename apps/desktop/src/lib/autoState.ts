import type { AutoRun } from '../types'
import type { TaskWorkspace } from '../store'

/** Active workspaces live at the top level; the saved copy can be stale. */
type AutoState = {
  activeTask?: string | null
  auto?: AutoRun | null
  taskWorkspaces?: Record<string, TaskWorkspace>
}

export function autoWorkspace<T extends AutoState>(state: T | undefined, task: string | null) {
  return (state?.activeTask ?? null) === task ? state : state?.taskWorkspaces?.[task ?? '']
}

/** Include restored runs even before the task list has loaded. */
export function autoRuns(state: AutoState) {
  return [
    state.activeTask ?? null,
    ...Object.keys(state.taskWorkspaces ?? {}).map((id) => id || null),
  ]
    .filter((task, index, tasks) => tasks.indexOf(task) === index)
    .flatMap((task) => {
      const run = autoWorkspace(state, task)?.auto
      return run ? [{ task, run }] : []
    })
}

export function offersUsageWake(run: AutoRun, now = Date.now()) {
  return (
    run.status === 'paused' &&
    run.pauseKind === 'usage' &&
    !run.stopPending &&
    !run.usageChoice &&
    !!run.usageWait &&
    run.usageWait.atMs > now
  )
}

export function sameAutoRun(expected: AutoRun, current: AutoRun | null | undefined) {
  return (
    current?.runId === expected.runId &&
    current.status === expected.status &&
    current.stage === expected.stage &&
    current.pausedMs === expected.pausedMs &&
    current.branch === expected.branch
  )
}
