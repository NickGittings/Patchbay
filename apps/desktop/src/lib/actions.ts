import type { NoticeKind } from './notificationHistory'
import { taskActionState } from './taskActions'
import { useStore, type MessageAction } from '../store'
import {
  parseSessionId,
  sessionId,
  type ActionReport,
  type ActionRequest,
  type ComponentGroup,
  type GroupStop,
  type Project,
  type SessionState,
  type Task,
  type TerminalSpec,
} from '../types'
import { revealTerminal } from './attention'
import { shownInBuild } from './launchNotice'
import { graphActionRun, graphGroupStop, graphValidationCancel } from './ipc'
import { refreshSession, listenForTerminals } from './sessions'

/**
 * The checkouts (`null` for the main one) where any of `group`'s Development terminals run, from
 * the session state. Unless worktrees run in parallel, a start in another checkout moves it.
 */
export function stackRunningIn(
  group: ComponentGroup,
  members: { id: string; terminals: TerminalSpec[] }[],
  sessions: Record<string, SessionState | undefined>,
  checkouts: (string | null)[],
): (string | null)[] {
  return checkouts.filter((task) =>
    members
      .filter((m) => group.componentIds.includes(m.id))
      .some((m) =>
        m.terminals.some(
          (t) => t.action === 'development' && !!sessions[sessionId(m.id, t.id, task)]?.running,
        ),
      ),
  )
}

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
    // Its terminals tile in Build; unless its open tab shows them, offer the first failure, else the first
    // result that ran.
    const shown =
      report.results.find((r) => r.outcome === 'failed') ??
      report.results.find((r) => r.outcome !== 'stopped' && r.outcome !== 'cancelled')
    const tab = request.kind === 'startGroup' ? 'stack' : 'tests'
    const view: MessageAction | undefined =
      shown && !shownInBuild(useStore.getState(), shown.sessionId, tab)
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
              else {
                useStore.getState().setView('implementation')
                useStore.getState().showBuildTab(sid, tab)
              }
            },
          }
        : undefined
    const notes = [report.runtime, report.moved].filter(Boolean).join(' ')
    say(
      `${notes ? `${notes} ` : ''}${report.results.length} task(s), ${failed} failed${stopped ? `, ${stopped} stopped or not run` : ''}, ${report.plan.skipped.length} component(s) without configured tasks`,
      failed ? 'error' : 'success',
      view,
    )
  } catch (e) {
    say(String(e), 'error')
  }
}

/** "main" or the task's title, for a checkout (`null` for the project folder's own). */
export function checkoutName(tasks: Pick<Task, 'id' | 'title'>[], task: string | null) {
  if (!task) return 'main'
  return tasks.find((t) => t.id === task)?.title ?? task
}

/**
 * Whether `a` and `b` are the same checkout: the project folder is one, whether selected as main
 * (`null`) or as the task open there (`Task.current`).
 */
export function sameCheckout(
  tasks: Pick<Task, 'id' | 'current' | 'missing'>[],
  a: string | null,
  b: string | null,
) {
  if (a === b) return true
  const folder = tasks.find((t) => t.current && !t.missing)?.id
  const inFolder = (task: string | null) => task === null || task === folder
  return !!folder && inFolder(a) && inFolder(b)
}

/** The notice for a stack Stop in `here` ("main", a task's title). */
export function stopNotice(here: string, stop: GroupStop | null): [string, NoticeKind] {
  // A service of an older build answers nothing; it stopped what ran here.
  if (!stop) return ['Stack stopped', 'success']
  const elsewhere = stop.runningIn.join(', ')
  if (stop.stopped)
    return [
      elsewhere ? `Stack stopped. It still runs in ${elsewhere}.` : 'Stack stopped',
      'success',
    ]
  return [
    elsewhere
      ? `Nothing from this stack was running in ${here}. It runs in ${elsewhere}; switch there to stop it.`
      : `Nothing from this stack was running in ${here}.`,
    'info',
  ]
}

/**
 * Stops the group's environment in the active task's worktree, or with `everywhere`
 * in the project's own worktree and every task's (before deleting the group). A task removed
 * meanwhile has nothing left to stop. Resolves whether every stop succeeded.
 */
export async function stopGroup(groupId: string, everywhere = false) {
  const { project, activeTask, tasks } = useStore.getState()
  if (!project) return false
  const say = (message: string, kind: NoticeKind = 'info') => {
    if (useStore.getState().project?.id === project.id)
      useStore.getState().setMessage(message, false, undefined, kind)
  }
  if (!everywhere) {
    try {
      const stop = await graphGroupStop(groupId, activeTask ?? undefined, project.id)
      say(...stopNotice(checkoutName(tasks, activeTask), stop))
      return true
    } catch (e) {
      say(String(e), 'error')
      return false
    }
  }
  const errors: string[] = []
  let stopped = false
  for (const task of [null, ...tasks.map((t) => t.id)]) {
    try {
      const stop = await graphGroupStop(groupId, task ?? undefined, project.id)
      stopped ||= !stop || stop.stopped
    } catch (e) {
      // A task removed meanwhile can't be stopping anything.
      if (task && !useStore.getState().tasks.some((t) => t.id === task)) continue
      errors.push(`${checkoutName(tasks, task)}: ${String(e)}`)
    }
  }
  if (errors.length) {
    say(errors.join('\n'), 'error')
    return false
  }
  say(stopped ? 'Stack stopped' : 'Nothing from this stack was running', 'success')
  return true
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
