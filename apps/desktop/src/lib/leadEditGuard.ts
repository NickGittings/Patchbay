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
  startedMs: number
  baseline: WorktreeFingerprint | null
  explained: boolean
  lastEditTool?: string
  notifiedLead?: boolean
  lastActivitySeq: number
  checking: boolean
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

const statusPath = (entry: string) => entry.slice(3).trim()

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
  return { headChanged, changedPaths: [...changed].sort() }
}

function projectFolderTeam(projectId: string): ChatTeam | undefined {
  return useChatTeams.getState().teams[projectId]?.find((t) => t.task === null)
}

/**
 * Whether another legitimate writer is active in the project folder (`project.root`), explaining
 * file or HEAD changes during a lead turn.
 */
export function isOtherWriterActive(projectId: string, leadSessionId: string): boolean {
  const state = projectStateOf(projectId)
  const project = projectOf(projectId)
  if (!state || !project) return false
  const store = useStore.getState()
  const rootAuto = workspaceOf(state, null).auto
  if (rootAuto && rootAuto.status === 'running') return true
  if (workspaceOf(state, null).graphActionBusy) return true
  return store.sessionRecords.some((record) => {
    if (record.id === leadSessionId || record.metadata.projectId !== projectId) return false
    const running = store.sessions[record.id]?.running ?? record.snapshot?.running ?? false
    if (!running) return false
    // Any other live session running inside the project folder explains edits there.
    return record.metadata.task === null || record.spec.cwd === project.root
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

function formatEditNotice(
  headChanged: boolean,
  changedPaths: string[],
  editTool?: string,
): string {
  const parts: string[] = []
  if (headChanged) parts.push('HEAD moved')
  if (changedPaths.length) {
    const sample = changedPaths.slice(0, 3).join(', ')
    const extra = changedPaths.length > 3 ? `, +${changedPaths.length - 3} more` : ''
    parts.push(`${changedPaths.length === 1 ? 'file' : 'files'} changed (${sample}${extra})`)
  }
  const what = parts.length ? parts.join(' and ') : 'edit tool invoked'
  const toolNote = editTool ? ` (lead hook reported ${editTool})` : ''
  return `Project ${what} during the lead's turn${toolNote} while no builder, merge, or Auto run was active. Review in Changes or enable Read-only lead in Settings.`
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
  if (notifyLead) {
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
 * (or immediately if a lead hook reports an edit tool).
 */
export async function checkLeadEditGuard(projectId: string): Promise<void> {
  const team = projectFolderTeam(projectId)
  if (!team) {
    activeTurns.delete(projectId)
    return
  }
  const sid = team.lead.sessionId
  const session = useStore.getState().sessions[sid]
  const record = useStore.getState().sessionRecords.find((r) => r.id === sid)
  const running = session?.running ?? record?.snapshot?.running ?? false
  const generation = session?.generation ?? record?.snapshot?.generation ?? team.lead.generation
  const state = session?.status?.agent?.state ?? record?.snapshot?.status?.agent?.state
  const working = running && state === 'working'
  const activity = session?.activity ?? record?.snapshot?.activity ?? []
  const maxSeq = activity.reduce((max, step) => Math.max(max, step.sequence), 0)
  const current = activeTurns.get(projectId)

  if (working && (!current || current.sessionId !== sid || current.generation !== generation)) {
    const turn: ActiveTurn = {
      sessionId: sid,
      generation,
      startedMs: Date.now(),
      baseline: null,
      explained: isOtherWriterActive(projectId, sid),
      lastActivitySeq: maxSeq,
      checking: false,
    }
    activeTurns.set(projectId, turn)
    turn.baseline = await gitWorktreeFingerprint(projectId).catch(() => null)
    return
  }

  if (!current) return

  if (isOtherWriterActive(projectId, sid)) {
    current.explained = true
  }

  const projectRoot = projectOf(projectId)?.root ?? ''
  const editStep = findLeadEditTool(activity, current.lastActivitySeq, projectRoot)
  if (maxSeq > current.lastActivitySeq) current.lastActivitySeq = maxSeq
  if (editStep && !current.lastEditTool) {
    current.lastEditTool = editStep.tool
    if (!current.explained) {
      current.notifiedLead = true
      await emitAlert(projectId, team, false, [], editStep.tool, true)
    }
  }

  if (!working && !current.checking) {
    current.checking = true
    activeTurns.delete(projectId)
    if (!current.baseline || current.explained) return
    const after = await gitWorktreeFingerprint(projectId).catch(() => null)
    if (!after) return
    const { headChanged, changedPaths } = diffFingerprints(current.baseline, after)
    if (headChanged || changedPaths.length > 0) {
      await emitAlert(
        projectId,
        team,
        headChanged,
        changedPaths,
        current.lastEditTool,
        !current.notifiedLead,
      )
    }
  }
}

/** Test helper to clear tracked turns between unit tests. */
export function resetLeadEditGuardForTests() {
  activeTurns.clear()
  useLeadEditAlerts.setState({ alerts: {} })
}
