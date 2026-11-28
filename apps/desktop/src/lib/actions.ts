import type { NoticeKind } from './notificationHistory'
import { taskActionState } from './taskActions'
import { useStore, type MessageAction } from '../store'
import {
  parseSessionId,
  sessionId,
  type ActionReport,
  type ActionRequest,
  type Project,
} from '../types'
import { revealTerminal } from './attention'
import { inBuild } from './launchNotice'
import { graphActionRun, graphGroupStop, graphValidationCancel } from './ipc'
import { refreshSession, listenForTerminals } from './sessions'

/**
 * Run `request` in `task`'s worktree of `projectId` (`null` for its own), keeping the busy state
 * and report in that worktree. Rejects when the action can't run.
 */
export async function graphActionIn(
  projectId: string,
  task: string | null,
  project: Project,
  request: ActionRequest,
): Promise<ActionReport> {
  const patch = (change: Parameters<ReturnType<typeof useStore.getState>['patchTask']>[2]) =>
    useStore.getState().patchTask(projectId, task, change)
  patch({ graphActionBusy: true, graphAction: request, graphActionReport: null })
  try {
    await listenForTerminals()
    const report = await graphActionRun(project, request, task ?? undefined)
    patch({ graphActionReport: report })
    // Already-running terminals may predate this window's listener.
    await Promise.all(report.results.map((r) => refreshSession(r.sessionId)))
    return report
  } finally {
    patch(taskActionState(useStore.getState().taskActivities, projectId, task))
  }
}

/**
 * Runs in the active task's worktree, like every other terminal list. The result lands in the
 * project it ran for, even if another tab is active by then; messages only show while it is.
 */
export async function runGraphAction(request: ActionRequest) {
  const s = useStore.getState()
  if (s.graphActionBusy || !s.project) return
  const projectId = s.project.id
  const project = s.toProject()
  const task = s.activeTask ?? undefined
  const say = (message: string, kind: NoticeKind = 'info', action?: MessageAction) => {
    if (
      useStore.getState().project?.id === projectId &&
      useStore.getState().activeTask === (task ?? null)
    )
      useStore.getState().setMessage(message, false, action, kind)
  }
  say(request.kind === 'startGroup' ? 'Starting stack…' : 'Validating affected components…')
  try {
    const report = await graphActionIn(projectId, task ?? null, project, request)
    const count = (outcome: string) => report.results.filter((r) => r.outcome === outcome).length
    const failed = count('failed')
    const stopped = count('stopped') + count('cancelled')
    // Its terminals tile in Build; from anywhere else, offer the first failure, else the first
    // result that ran.
    const shown =
      report.results.find((r) => r.outcome === 'failed') ??
      report.results.find((r) => r.outcome !== 'stopped' && r.outcome !== 'cancelled')
    const view: MessageAction | undefined =
      shown && !inBuild(useStore.getState())
        ? {
            label: 'View in Build',
            projectId,
            run: () => {
              useStore.getState().setMessage('')
              // Resolved on click: its record may have arrived since. Until it has, the session id
              // is matched against the map's terminals in the worktree the action ran in.
              const sid = shown.sessionId
              const componentId =
                parseSessionId(sid).componentId ||
                project.components.find((c) =>
                  c.terminals.some(
                    (t) => sessionId(c.id, t.id, report.plan.task, projectId) === sid,
                  ),
                )?.id
              if (componentId) revealTerminal({ sid, componentId })
              else useStore.getState().setView('implementation')
            },
          }
        : undefined
    say(
      `${report.results.length} task(s), ${failed} failed${stopped ? `, ${stopped} stopped or not run` : ''}, ${report.plan.skipped.length} component(s) without configured tasks`,
      failed ? 'error' : 'success',
      view,
    )
  } catch (e) {
    say(String(e), 'error')
  }
}

/**
 * Stops the group's environment in the active task's worktree, or with `everywhere`
 * in the project's own worktree and every task's (before deleting the group).
 */
export async function stopGroup(groupId: string, everywhere = false) {
  const { project, activeTask, tasks } = useStore.getState()
  if (!project) return false
  const targets = everywhere ? [null, ...tasks.map((t) => t.id)] : [activeTask]
  const say = (message: string, kind: NoticeKind = 'info') => {
    if (useStore.getState().project?.id === project.id)
      useStore.getState().setMessage(message, false, undefined, kind)
  }
  try {
    for (const task of targets) await graphGroupStop(groupId, task ?? undefined, project.id)
    say('Stack stopped', 'success')
    return true
  } catch (e) {
    say(String(e), 'error')
    return false
  }
}

/** Stops the running validation; its report keeps the validators that already ran. */
export async function stopValidation() {
  try {
    const s = useStore.getState()
    await graphValidationCancel(s.project?.id, s.activeTask)
  } catch (e) {
    useStore.getState().setMessage(String(e), undefined, undefined, 'error')
  }
}
