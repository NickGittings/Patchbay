import { usageResumes } from './usageResume'
import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { projectStateOf, useStore } from '../store'
import { autoRuns, wakePreference } from './autoState'
import { logUsageWake } from './auto'

type Deadlines = Record<string, number>
type Report = { registered: Deadlines; errors: Record<string, string> }
export type WakeHelperStatus = 'ready' | 'approval' | 'absent' | 'unsupported' | 'native'
const syncWakes = (desired: Deadlines, setup: boolean) =>
  invoke<Report>('sync_auto_wakes', { desired, setup })
export const wakeHelper = (remove = false, setup = false) =>
  invoke<WakeHelperStatus>('auto_wake_helper', { remove, setup })
export const useWake = create<Report>(() => ({ registered: {}, errors: {} }))

/** Whether becoming ready should re-sync: only when errors or unregistered wakes remain. */
export function needsWakeResync(
  status: WakeHelperStatus,
  wake: Report = useWake.getState(),
  pending: readonly { id: string; atMs: number }[] = pendingWakes(),
) {
  return (
    status === 'ready' &&
    (Object.keys(wake.errors).length > 0 || pending.some((w) => wake.registered[w.id] !== w.atMs))
  )
}

export function pendingWakes(state = useStore.getState(), now = Date.now()) {
  if (wakePreference(state.workspaceSettings) === 'never') return []
  const auto = state.projectOrder.flatMap((projectId) => {
    const project = projectStateOf(projectId, state)
    return project
      ? autoRuns(project).flatMap(({ task, run }) => {
          const choice = run.usageChoice
          const trigger = run.resumeTrigger
          return run.status === 'paused' &&
            run.pauseKind === 'usage' &&
            typeof choice === 'object' &&
            trigger?.kind === 'usage' &&
            trigger.atMs > now &&
            !run.stopPending
            ? [
                {
                  projectId,
                  projectName: project.project?.name ?? projectId,
                  worktree: task
                    ? project.tasks.find((t) => t.id === task)?.title || run.branch || task
                    : 'Project folder',
                  task,
                  run,
                  id: choice.wakeId,
                  atMs: trigger.atMs,
                },
              ]
            : []
        })
      : []
  })
  const agents = Object.values(usageResumes(state.workspaceSettings)).flatMap(
    ({ projectId, choice, sid, atMs }) => {
      if (typeof choice !== 'object' || atMs <= now || !state.projectOrder.includes(projectId))
        return []
      const record = state.sessionRecords?.find((r) => r.id === sid)
      return [
        {
          projectId,
          projectName: projectStateOf(projectId, state)?.project?.name ?? projectId,
          worktree: record?.metadata.name ?? 'Agent',
          task: record?.metadata.task ?? null,
          run: undefined,
          id: choice.wakeId,
          atMs,
        },
      ]
    },
  )
  return [...auto, ...agents]
}

let refresh: ((setup: boolean) => Promise<void>) | undefined
export function retryWake(setup = true) {
  return refresh ? refresh(setup) : Promise.resolve()
}

/** Serialize full snapshots so a cancellation during authorization always wins. */
export function followAutoWake() {
  let disposed = false
  let busy = false
  let pending = false
  let setup = false
  let verify = true
  let previous = ''
  let owners = pendingWakes()
  let waiters: (() => void)[] = []
  const flushWaiters = (batch = waiters.splice(0)) => {
    for (const resolve of batch) resolve()
  }
  const sync = async () => {
    if (busy) return
    if (disposed || useStore.getState().restoring) {
      flushWaiters()
      return
    }
    pending = false
    const batch = waiters.splice(0)
    const requests = pendingWakes()
    const desired = Object.fromEntries(requests.map((r) => [r.id, r.atMs]))
    const signature = JSON.stringify(desired)
    if (!verify && previous === signature) {
      flushWaiters(batch)
      return
    }
    const install = setup
    setup = verify = false
    previous = signature
    busy = true
    const old = useWake.getState()
    let report: Report
    try {
      report = await syncWakes(desired, install)
    } catch (e) {
      report = {
        registered: {},
        errors: Object.fromEntries(
          [...new Set([...Object.keys(desired), ...Object.keys(old.registered), 'sync'])].map(
            (id) => [id, String(e)],
          ),
        ),
      }
    } finally {
      busy = false
    }
    if (disposed) {
      flushWaiters(batch)
      return
    }
    const current = pendingWakes()
    const live = new Set(current.map((r) => r.id))
    useWake.setState(report)
    flushWaiters(batch)
    for (const { projectId, task, run, id, atMs } of current) {
      if (!run || desired[id] !== atMs) continue
      const error = report.errors[id]
      if (error && old.errors[id] !== error)
        logUsageWake(projectId, task, run, 'Wake unavailable: ' + error)
      else if (report.registered[id] === atMs && old.registered[id] !== atMs)
        logUsageWake(projectId, task, run, 'Wake scheduled for ' + new Date(atMs).toLocaleString())
    }
    for (const { projectId, task, id, atMs, run: owner } of owners) {
      if (!owner || live.has(id) || desired[id] || !old.registered[id]) continue
      const state = projectStateOf(projectId)
      const run = state && autoRuns(state).find((r) => r.task === task)?.run
      if (
        run &&
        run.runId === owner.runId &&
        run.pausedMs === owner.pausedMs &&
        run.status === 'paused' &&
        run.pauseKind === 'usage' &&
        (!run.resumeTrigger || report.errors[id])
      )
        logUsageWake(
          projectId,
          task,
          run,
          report.errors[id]
            ? 'Wake cancellation failed: ' + report.errors[id]
            : atMs > Date.now()
              ? 'Wake cancelled'
              : 'Wake deadline reached',
        )
    }
    owners = requests
    const unmatched = [
      ...new Set(
        Object.entries(report.errors)
          .filter(([id, error]) => !desired[id] && old.errors[id] !== error)
          .map(([, error]) => error),
      ),
    ]
    if (unmatched.length)
      useStore
        .getState()
        .setMessage(
          'Could not reconcile scheduled wakes. Retry in Settings → Auto. ' + unmatched.join(' '),
          undefined,
          undefined,
          'error',
        )
    if (pending) queue()
  }
  function queue() {
    pending = true
    if (busy) return
    queueMicrotask(() => {
      if (pending) void sync()
    })
  }
  refresh = (install) => {
    setup ||= install
    verify = true
    return new Promise<void>((resolve) => {
      waiters.push(resolve)
      queue()
    })
  }
  const stop = useStore.subscribe((s, p) => {
    if (
      s.workspaceSettings !== p.workspaceSettings ||
      s.restoring !== p.restoring ||
      s.projectOrder !== p.projectOrder ||
      s.auto !== p.auto ||
      s.projects !== p.projects ||
      s.taskWorkspaces !== p.taskWorkspaces ||
      s.project !== p.project ||
      s.activeTask !== p.activeTask
    )
      queue()
  })
  const focus = () => {
    if (owners.length || pendingWakes().length || Object.keys(useWake.getState().errors).length > 0)
      void refresh?.(false)
  }
  // A wake need not focus the window. Recheck after a suspended timer or an elapsed deadline.
  let last = Date.now()
  const timer = setInterval(() => {
    const now = Date.now()
    if (now - last > 15000) focus()
    else if (owners.some((owner) => owner.atMs <= now)) queue()
    last = now
  }, 5000)
  globalThis.window?.addEventListener('focus', focus)
  queue()
  return () => {
    disposed = true
    refresh = undefined
    flushWaiters()
    stop()
    clearInterval(timer)
    globalThis.window?.removeEventListener('focus', focus)
  }
}
