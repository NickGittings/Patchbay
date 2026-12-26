import { requireDeviceAuth } from './providerAuth'
import { projectStateOf, useStore } from '../store'
import {
  TASK_ROOT_SCOPE,
  sessionId,
  type FixSelection,
  type AutoBrief,
  type DeviceManifest,
  type SessionRecord,
} from '../types'
import { flushFixSelection } from './fixSelection'
import { reviewFixSelectionWrite, reviewFixSelectionRead, reviewFixTask, reviewRead } from './ipc'
import { assigned, roleDevice } from './agentRoles'
import { chooseFix, continueReview } from './fixOwner'
import { agentDevices } from './plan'
import { startTerminal } from './sessions'
import { reviewWorktreeBusy } from './review'
import { refuseWhileAutoRuns } from './workBlocker'
import { refreshTasks } from './tasks'
import type { HandoffTarget } from './planHandoff'

/**
 * Launch an implementation agent in the reviewed worktree to address its findings, continuing one
 * reviewer's conversation where the service can (`chooseFix`), else a fresh one. The backend
 * resolves the worktree, branch and task from the review session's own record, and refuses a fix
 * it wouldn't launch before anything here changes. Auto passes its brief, preset and the reviewer
 * it already chose, since it checks that agent's sign-in and usage first. Returns the launched
 * session's id, the launch request that started its run, and the task it works in.
 */
export async function fixReviewFindings(
  record: SessionRecord,
  auto?: AutoBrief,
  deviceId?: string,
  presentation: 'stay' | 'follow' = 'follow',
  target?: HandoffTarget,
  change?: { previous: FixSelection | null; next: FixSelection },
  agentOverride?: DeviceManifest,
) {
  const projectId = target?.projectId ?? useStore.getState().project?.id
  if (!projectId) throw new Error('Open a project first')
  if (projectId !== record.metadata.projectId) throw new Error('Open the reviewed project first')
  // Auto may fix validation failures beside a clean review and ignores manual Fix selections.
  // A proposed scope can re-include previously skipped findings. Only consult the
  // old scope for comments, which the lead always preserves.
  const task = await reviewFixTask(
    record.id,
    projectId,
    !!auto,
    !auto && (!change || change.next.comments.length > 0),
  )
  if (target && task !== target.task) throw new Error('The reviewed worktree changed')
  // The task may come from the CLI or another window, or its worktree may have come back, since
  // the list was loaded; the backend just checked it exists.
  if (task !== null && !projectStateOf(projectId)?.tasks.some((t) => t.id === task && !t.missing))
    await refreshTasks(projectId)
  const branch = record.metadata.branch
  // Without readable findings the given reviewer stands for its round.
  const findings = auto || !branch ? null : await reviewRead(projectId, branch).catch(() => null)
  const s = useStore.getState()
  const state = projectStateOf(projectId)
  if ((!target && s.project?.id !== projectId) || !state)
    throw new Error('Open the reviewed project first')
  // Auto's fix agent, else the global fix role, else the agent of the reviewer that continues.
  const agents = agentDevices(s.devices)
  const continues = target?.continueReview ?? continueReview(s.workspaceSettings)
  const { owner, device: ownDevice } = auto
    ? { owner: record, device: agents.find((d) => d.id === deviceId) }
    : chooseFix({
        anchor: record,
        records: s.sessionRecords,
        findings,
        devices: s.devices,
        continues,
        chosen:
          agentOverride ??
          agents.find((d) => d.id === deviceId) ??
          assigned(s.devices, s.agentRoles, 'fix')[0],
      })
  const device = {
    ...(ownDevice ?? roleDevice(s.devices, s.agentRoles, 'fix')),
    ...target?.takeover,
  }
  if (target?.takeover?.backupModel) delete device.modelOverride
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
  let rollback: (() => Promise<void>) | undefined
  if (change) {
    const { previous, next } = change
    if (!branch || findings?.reviewedHead !== next.commit || findings.round !== next.round)
      throw new Error('The review changed before Fix could start')
    const read = () => reviewFixSelectionRead(projectId, branch, next.commit, next.round)
    await flushFixSelection(projectId, branch, next.commit, next.round)
    if (JSON.stringify(await read()) !== JSON.stringify(previous))
      throw new Error('The Fix selection changed before launch')
    const saved = await reviewFixSelectionWrite(projectId, branch, next)
    rollback = async () => {
      const current = await read()
      const expected = saved.findings.length || saved.comments.length ? saved : null
      if (JSON.stringify(current) === JSON.stringify(expected))
        await reviewFixSelectionWrite(
          projectId,
          branch,
          previous ?? { ...next, findings: [], comments: [] },
        )
    }
  }
  const id = switched.addRootTerminal(device, target, 'fix')
  const latest = switched.sessionRecords.find((r) => r.id === owner.id) ?? owner
  let requestId: string | undefined
  try {
    requestId = await startTerminal(TASK_ROOT_SCOPE, id, task, projectId, {
      kickoff: { kind: 'fixFindings', reviewSession: owner.id },
      fix: {
        reviewer: owner.id,
        generation: switched.sessions[owner.id]?.generation ?? latest.snapshot?.generation ?? null,
        continueReview: continues,
      },
      auto,
      ...(target?.takeover ? { takeover: target.takeover } : {}),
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
    await rollback?.()
    throw e
  }
  // The agent runs either way; follow it only if the user stayed in its worktree.
  const started = sessionId(TASK_ROOT_SCOPE, id, task, projectId)
  const after = useStore.getState()
  if (after.project?.id === projectId && after.activeTask === task && presentation === 'follow') {
    after.setView('implementation')
    after.showBuildTab(started, 'agents')
  }
  return { sessionId: started, requestId, task }
}
