import { gitChangeRevision, projectWriteRevision } from './projectWrites'
import { create } from 'zustand'
import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import { gitWorktreeFingerprint, type WorktreeFingerprint } from './ipc'
import { controlTeam, useChatTeams, type ChatTeam } from './chatTeams'
import { requestGitRefresh } from './git'
import { logSimple } from './simpleActions'
import { AUTO_CONTROL } from './simple'
import type { Activity } from '../types'

const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'notebookedit',
  'multiedit',
  'patch',
  'apply_patch',
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace_editor',
])

export interface LeadEditAlert {
  id: string
  projectId: string
  atMs: number
  message: string
  headChanged: boolean
  changedPaths: string[]
  editTool?: string
}

interface ActiveTurn {
  sessionId: string
  generation: number
  baseline: Promise<WorktreeFingerprint | null>
  working: boolean
  explained: boolean
  lastEditTool?: string
  lastActivitySeq: number
  reportTime?: number
  writes: number
  /** The watcher's change signals seen when the baseline was requested. */
  changes: number
  integrations: string
  /** When the baseline last matched the project folder. */
  sampledAt: number
}

export const useLeadEditAlerts = create<{
  alerts: Record<string, LeadEditAlert | undefined>
  dismiss: (projectId: string) => void
}>((set) => ({
  alerts: {},
  dismiss: (projectId) =>
    set((s) => {
      const next = { ...s.alerts }
      delete next[projectId]
      return { alerts: next }
    }),
}))

const activeTurns = new Map<string, ActiveTurn>()

/** Each project's fingerprint read under way, so reads never overlap. */
const scans = new Map<string, Promise<WorktreeFingerprint | null>>()

/** Read the project folder's fingerprint, after any read already under way. */
function scan(projectId: string): Promise<WorktreeFingerprint | null> {
  const read = () => gitWorktreeFingerprint(projectId).catch(() => null)
  const pending = scans.get(projectId)
  const next = (pending ? pending.then(read) : read()).finally(() => {
    if (scans.get(projectId) === next) scans.delete(projectId)
  })
  scans.set(projectId, next)
  return next
}

const statusPath = (entry: string) => entry.slice(3)

export function diffFingerprints(
  before: WorktreeFingerprint,
  after: WorktreeFingerprint,
): { headChanged: boolean; changedPaths: string[] } {
  const headChanged = before.head !== after.head
  const beforeSet = new Set(before.entries)
  const afterSet = new Set(after.entries)
  const changed = new Set<string>()
  for (const entry of after.entries) {
    if (!beforeSet.has(entry)) changed.add(statusPath(entry))
  }
  for (const entry of before.entries) {
    if (!afterSet.has(entry)) changed.add(statusPath(entry))
  }
  for (const [path, signal] of Object.entries(after.signals ?? {})) {
    if (before.signals?.[path] !== signal) changed.add(path)
  }
  return { headChanged, changedPaths: [...changed].sort() }
}

function projectFolderTeam(projectId: string): ChatTeam | undefined {
  return useChatTeams.getState().teams[projectId]?.find((t) => t.task === null)
}

/**
 * Whether another legitimate writer is active in the project folder (`project.root`), explaining
 * file or HEAD changes during a lead turn.
 */
export function isOtherWriterActive(
  projectId: string,
  leadSessionId: string,
  since = Date.now(),
): boolean {
  const state = projectStateOf(projectId)
  const project = projectOf(projectId)
  if (!state || !project) return false
  const store = useStore.getState()
  const rootAuto = workspaceOf(state, null).auto
  if (rootAuto && rootAuto.status === 'running') return true
  if (workspaceOf(state, null).graphActionBusy) return true
  return store.sessionRecords.some((record) => {
    if (record.id === leadSessionId || record.metadata.projectId !== projectId) return false
    if (
      record.metadata.kind !== 'agent' ||
      (record.metadata.task != null && record.spec.cwd !== project.root)
    )
      return false
    const session = store.sessions[record.id] ?? record.snapshot
    const report = session?.status?.agent
    return (
      !!(session?.running && report?.state === 'working') ||
      !!(report && report.sinceMs > since) ||
      !!session?.activity?.some(
        (step) => step.atMs > since && (step.kind === 'edit' || step.kind === 'command'),
      )
    )
  })
}

function targetInsideRoot(target: string | null, root: string): boolean {
  if (!target) return true
  const trimmed = target.trim()
  if (!trimmed) return true
  const isAbs = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
  if (!isAbs) return true
  const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '')
  const normTarget = norm(trimmed)
  const normRoot = norm(root)
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`)
}

function findLeadEditTool(
  activity: readonly Activity[] | undefined,
  afterSeq: number,
  projectRoot: string,
): { seq: number; tool: string } | undefined {
  let found: { seq: number; tool: string } | undefined
  for (const step of activity ?? []) {
    if (step.sequence <= afterSeq) continue
    if (EDIT_TOOLS.has(step.tool.toLowerCase()) && targetInsideRoot(step.target, projectRoot)) {
      found = { seq: step.sequence, tool: step.tool }
    }
  }
  return found
}

function formatEditNotice(headChanged: boolean, changedPaths: string[], editTool?: string): string {
  const parts: string[] = []
  if (headChanged) parts.push('HEAD moved')
  if (changedPaths.length) {
    const sample = changedPaths.slice(0, 3).join(', ')
    const extra = changedPaths.length > 3 ? `, +${changedPaths.length - 3} more` : ''
    parts.push(`${changedPaths.length === 1 ? 'file' : 'files'} changed (${sample}${extra})`)
  }
  const what = parts.length ? parts.join(' and ') : 'edit tool invoked'
  const toolNote = editTool ? ` (lead hook reported ${editTool})` : ''
  return `Project ${what} during the lead's turn${toolNote}. Review in Changes.`
}

async function emitAlert(
  projectId: string,
  team: ChatTeam,
  headChanged: boolean,
  changedPaths: string[],
  editTool?: string,
  notifyLead = true,
) {
  const message = formatEditNotice(headChanged, changedPaths, editTool)
  const alert: LeadEditAlert = {
    id: crypto.randomUUID(),
    projectId,
    atMs: Date.now(),
    message,
    headChanged,
    changedPaths,
    ...(editTool ? { editTool } : {}),
  }
  useLeadEditAlerts.setState((s) => ({ alerts: { ...s.alerts, [projectId]: alert } }))
  logSimple(projectId, null, {
    kind: 'action',
    action: AUTO_CONTROL,
    stage: 'build',
    origin: 'lead',
    text: message,
  })
  await requestGitRefresh(projectId).catch(() => {})
  if (editTool && notifyLead) {
    await controlTeam(team, {
      kind: 'note',
      id: `lead-edit-${alert.id}`.slice(0, 80),
      text: `Notice: ${message} Do not edit project files directly; delegate changes to an agent.`,
      sessions: [],
    }).catch(() => {})
  }
}

/**
 * Check the project folder's lead turn state; call whenever sessions, store state, or teams
 * update. Captures a Git fingerprint when a lead turn starts and compares it when the turn ends
 * (or immediately if a lead hook reports an edit tool). While the lead is idle its baseline is read
 * again only after something may have changed the folder, or right before a prompt.
 */
export async function checkLeadEditGuard(projectId: string, beforePrompt?: string): Promise<void> {
  const team = projectFolderTeam(projectId)
  if (!team) {
    activeTurns.delete(projectId)
    return
  }
  const sid = team.lead.sessionId
  if (beforePrompt && beforePrompt !== sid) return
  const session = useStore.getState().sessions[sid]
  const record = useStore.getState().sessionRecords.find((r) => r.id === sid)
  const running = session?.running ?? record?.snapshot?.running ?? false
  const generation = session?.generation ?? record?.snapshot?.generation ?? team.lead.generation
  const state = session?.status?.agent?.state ?? record?.snapshot?.status?.agent?.state
  const working = running && state === 'working'
  const activity = session?.activity ?? record?.snapshot?.activity ?? []
  const maxSeq = activity.reduce((max, step) => Math.max(max, step.sequence), 0)
  const previous = activeTurns.get(projectId)
  const sameSession = previous?.sessionId === sid && previous.generation === generation
  const report = session?.status?.agent ?? record?.snapshot?.status?.agent
  const runs = (useChatTeams.getState().runs[projectId] ?? []).filter((run) => !run.task)
  const integrations = JSON.stringify(
    runs
      .flatMap((run) =>
        run.jobs.filter((job) => job.integratedHead).map((job) => [job.id, job.integratedHead]),
      )
      .sort(),
  )
  const writes = projectWriteRevision(projectId)
  const changes = gitChangeRevision(projectId)
  const sample = (baseline: ActiveTurn['baseline']): ActiveTurn => ({
    sessionId: sid,
    generation,
    baseline,
    working,
    explained: false,
    lastActivitySeq: maxSeq,
    reportTime: report?.sinceMs,
    integrations,
    writes,
    changes,
    sampledAt: Date.now(),
  })
  // First idle hydration includes historical activity. Subsequent idle-to-idle changes
  // can be complete turns, even when no poll saw the working state.
  const advanced =
    sameSession &&
    (maxSeq > previous.lastActivitySeq ||
      (report?.sinceMs !== undefined && report.sinceMs !== previous.reportTime))
  if (!working && !previous?.working && !advanced) {
    if (running || beforePrompt) {
      if (sameSession && !beforePrompt) {
        // The next check looks again once this read is done.
        if (scans.has(projectId)) return
        const wrote = isOtherWriterActive(projectId, sid, previous.sampledAt)
        const writing = isOtherWriterActive(projectId, sid)
        if (
          previous.changes === changes &&
          previous.writes === writes &&
          previous.integrations === integrations &&
          (!wrote || writing)
        ) {
          // Still current, so work that ended before now can't explain a later turn's changes.
          if (!wrote) previous.sampledAt = Date.now()
          return
        }
      }
      const idle = sample(scan(projectId))
      activeTurns.set(projectId, idle)
      if (beforePrompt) await idle.baseline
    } else activeTurns.delete(projectId)
    return
  }
  const turn = sameSession ? previous : sample(scan(projectId))
  const cursor = sameSession ? previous.lastActivitySeq : 0
  const edit = findLeadEditTool(activity, cursor, projectOf(projectId)?.root ?? '')
  turn.explained ||=
    isOtherWriterActive(projectId, sid, turn.sampledAt) ||
    turn.writes !== writes ||
    turn.integrations !== integrations ||
    runs.some((run) => run.jobs.some((job) => job.state === 'integrating')) ||
    activity.some((step) => step.sequence > cursor && /\bteam-integrate\b/.test(step.target ?? ''))
  turn.generation = generation
  turn.working = working
  turn.lastActivitySeq = maxSeq
  turn.reportTime = report?.sinceMs
  const direct = edit && !turn.lastEditTool
  if (edit) turn.lastEditTool = edit.tool
  if (working) {
    activeTurns.set(projectId, turn)
    if (direct) await emitAlert(projectId, team, false, [], edit.tool)
    return
  }
  // Publish the next idle sample before awaiting either snapshot. Concurrent polls
  // cannot consume the same turn or lose a still-pending baseline.
  const next = sample(scan(projectId))
  activeTurns.set(projectId, next)
  const [before, after] = await Promise.all([turn.baseline, next.baseline])
  if (turn.explained && !turn.lastEditTool) return
  const diff =
    before && after ? diffFingerprints(before, after) : { headChanged: false, changedPaths: [] }
  if (direct || diff.headChanged || diff.changedPaths.length) {
    await emitAlert(
      projectId,
      team,
      diff.headChanged,
      diff.changedPaths,
      turn.lastEditTool,
      !!direct,
    )
  }
}

/** Test helper to clear tracked turns between unit tests. */
export function resetLeadEditGuardForTests() {
  activeTurns.clear()
  scans.clear()
  useLeadEditAlerts.setState({ alerts: {} })
}
