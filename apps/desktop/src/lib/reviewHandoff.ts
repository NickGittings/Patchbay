import { requireDeviceAuth } from './providerAuth'
import { projectStateOf, useStore } from '../store'
import { TASK_ROOT_SCOPE, sessionId, type AutoBrief, type SessionRecord } from '../types'
import { reviewFixTask } from './ipc'
import { roleDevice } from './agentRoles'
import { agentDevices } from './plan'
import { withModel } from './agentModels'
import { startTerminal } from './sessions'
import { reviewWorktreeBusy } from './review'
import { refuseWhileAutoRuns } from './workBlocker'
import { refreshTasks } from './tasks'
import type { HandoffTarget } from './planHandoff'

/**
 * Launch a fresh implementation agent in the reviewed worktree to address its findings. The
 * backend resolves the worktree, branch and task from the review session's own record, and refuses
 * a fix it wouldn't launch before anything here changes. Auto passes its brief and preset. Returns
 * the launched session's id, the launch request that started its run, and the task it works in.
 */
export async function fixReviewFindings(
  record: SessionRecord,
  auto?: AutoBrief,
  deviceId?: string,
  presentation: 'stay' | 'follow' = 'follow',
  target?: HandoffTarget,
) {
  const projectId = target?.projectId ?? useStore.getState().project?.id
  if (!projectId) throw new Error('Open a project first')
  if (projectId !== record.metadata.projectId) throw new Error('Open the reviewed project first')
  // Auto may fix validation failures beside a clean review; anyone else needs findings to fix.
  const task = await reviewFixTask(record.id, projectId, !!auto)
  if (target && task !== target.task) throw new Error('The reviewed worktree changed')
  // The task may come from the CLI or another window, or its worktree may have come back, since
  // the list was loaded; the backend just checked it exists.
  if (task !== null && !projectStateOf(projectId)?.tasks.some((t) => t.id === task && !t.missing))
    await refreshTasks(projectId)
  const s = useStore.getState()
  const state = projectStateOf(projectId)
  if ((!target && s.project?.id !== projectId) || !state)
    throw new Error('Open the reviewed project first')
  // Auto's fix agent, else the global fix role, else the reviewer's provider: session records
  // keep the preset's command but not its id, so match by adapter.
  const agents = agentDevices(s.devices)
  const device =
    (deviceId && agents.find((d) => d.id === deviceId)) ||
    roleDevice(
      s.devices,
      s.agentRoles,
      'fix',
      agents.find((d) => d.adapter === record.metadata.adapter),
    )
  const selectedTask = s.activeTask
  await requireDeviceAuth(device, projectId, task)
  const current = useStore.getState()
  if ((!target && current.project?.id !== projectId) || !projectStateOf(projectId))
    throw new Error('Open the reviewed project first')
  if (!target && current.activeTask !== selectedTask)
    throw new Error('The selected worktree changed')
  if (!auto) {
    refuseWhileAutoRuns(projectId, task)
    if (reviewWorktreeBusy(current.sessionRecords, current.sessions, record.spec.cwd))
      throw new Error('Wait for the current review to finish before fixing its findings.')
  }
  const previous = current.activeTask
  // Exact: a `null` here means no task holds the project folder, so nothing to redirect to.
  if (!target && previous !== task) current.setActiveTask(task, true)
  const switched = useStore.getState()
  if (!target && switched.activeTask !== task)
    throw new Error("Couldn't switch to the reviewed worktree")
  const id = switched.addRootTerminal(withModel(device, 'fix'), target)
  let requestId: string | undefined
  try {
    requestId = await startTerminal(TASK_ROOT_SCOPE, id, task, projectId, {
      kickoff: { kind: 'fixFindings', reviewSession: record.id },
      auto,
      chatTeam: target?.chatTeam,
    })
  } catch (e) {
    // Leave nothing behind for a fix that didn't start, unless the user moved on meanwhile.
    const failed = useStore.getState()
    if (target) {
      failed.removeTaskTerminal(TASK_ROOT_SCOPE, id, target)
    } else if (failed.project?.id === projectId && failed.activeTask === task) {
      failed.removeTaskTerminal(TASK_ROOT_SCOPE, id)
      if (previous !== task) failed.setActiveTask(previous, true)
    }
    throw e
  }
  // The agent runs either way; follow it only if the user stayed in its worktree.
  const after = useStore.getState()
  if (after.project?.id === projectId && after.activeTask === task && presentation === 'follow')
    after.setView('implementation')
  return { sessionId: sessionId(TASK_ROOT_SCOPE, id, task, projectId), requestId, task }
}
