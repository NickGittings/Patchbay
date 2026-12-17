import type { AutoRun } from '../types'
import { useStore, type TaskWorkspace } from '../store'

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

// Local authorization only. Keep out of the portable settings allowlist.
export const AUTO_WAKE = 'autoWake'
export type WakePreference = 'ask' | 'always' | 'never'
export function wakePreference(settings = useStore.getState().workspaceSettings): WakePreference {
  const value = settings?.[AUTO_WAKE]
  return value === 'always' || value === 'never' ? value : 'ask'
}

export function offersUsageWake(run: AutoRun, now = Date.now(), preference = wakePreference()) {
  return (
    run.status === 'paused' &&
    run.pauseKind === 'usage' &&
    !run.stopPending &&
    !run.usageChoice &&
    !!run.usageWait &&
    run.usageWait.atMs > now &&
    preference === 'ask'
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
