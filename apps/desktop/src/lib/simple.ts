import type {
  AutoRun,
  AutoStage,
  PlanText,
  Review,
  ReviewFindings,
  SessionRecord,
  SessionState,
  Verdict,
} from '../types'
import {
  SET_AUTO_STAGE,
  MAP_SCOPE,
  MERGE_SCOPE,
  PLAN_SCOPE,
  REVIEW_SCOPE,
  plannerChatTask,
} from '../types'
import { agentChatTask } from './agentChats'
import { sessionTimeMs } from './sessionList'
import { shortTitle } from './shortTitle'
import { CANVAS_PANEL, CHAT_PANEL, HIERARCHY_PANEL } from './panelLayout'

export const SIMPLE_STAGES = ['plan', 'build', 'review', 'merge'] as const
export type SimpleStage = (typeof SIMPLE_STAGES)[number]
export const SIMPLE_ROLE_LABEL: Record<SimpleStage, string> = {
  plan: 'Planner',
  build: 'Builder',
  review: 'Reviewer',
  merge: 'Merge agent',
}

export const AUTO_CONTROL = 'autoControl'
export const SIMPLE_ACTIONS = [
  'plan',
  'implement',
  'review',
  'fix',
  'merge',
  'validate',
  'autopilot',
  'resume',
  'scope',
  'newConversation',
  'pauseAuto',
  'resumeAuto',
  'stopAuto',
  'mergeApproval',
  'skipStage',
  SET_AUTO_STAGE,
  AUTO_CONTROL,
  'selectAgent',
  'handoff',
] as const
export type SimpleAction = (typeof SIMPLE_ACTIONS)[number]
/** Where a stage was started: Chat, the regular Plan/Review views, the chat's lead, or Auto. */
export const SIMPLE_ORIGINS = ['chat', 'manual', 'lead', 'auto'] as const
export type SimpleOrigin = (typeof SIMPLE_ORIGINS)[number]
interface EntryBase {
  id: string
  atMs: number
  stage: SimpleStage
  sessionId?: string
  generation?: number
}
export type SimpleEntry = EntryBase &
  (
    | {
        kind: 'prompt'
        text: string
        mentions: string[]
        /** The lead's question this answers, when it was given on a question card. */
        question?: string
      }
    | {
        kind: 'reply'
        sessionId: string
        generation: number
        sequence: number
        text: string
        /** Provider turn identity, when reported. */
        turn?: string | null
        /** Whether the turn ended in a provider error rather than an assistant reply. */
        failed?: boolean
      }
    | {
        kind: 'files'
        taskId: string
        paths: string[]
        summary?: string
        /** `summary` is an excerpt saved to fit Chat history; the run's job keeps the full report. */
        shortened?: true
        text?: string
      }
    | {
        kind: 'action'
        action: SimpleAction
        /** Where the stage started; the lead decides what follows its own. */
        origin?: SimpleOrigin
        /** Older logs' mark for a lead launch; `launchOrigin` reads it. */
        byLead?: boolean
        /** The Auto run that launched it. */
        autoRunId?: string
        text?: string
        mentions?: string[]
        request?: import('../types').MergeRequest
        /** What the lead asked a planner for, so a replacement plans the same request. */
        goal?: string
        /** The components the lead named for a planner. */
        components?: string[]
        /** The branch a review compares with, so a replacement reviews the same range. */
        base?: string
        /** The review round, which tells reviewers that belong together from a later review. */
        round?: string
        /** Excerpt of the user message cited as consent for this sensitive lead action. */
        cited?: string
      }
  )
export interface SimpleState {
  coordinationHandoff?: string
  selectedAgent?: string
  /** The saved chat this conversation continues (`chatHistory.ts`); clearing starts another. */
  chatId?: string

  startedMs: number
  log: SimpleEntry[]
  /** `SIMPLE_VERSION` once saved by a build whose claims name their run; older logs migrate. */
  version?: number
  /** Launch ownership of shared agents, retained even when Chat is disabled. */
  agentRuns?: { sessionId: string; generation: number }[]
  transferredFrom?: string
  transferTarget?: string
  clearBoundary?: {
    atMs: number
    runs: { sessionId: string; generation: number; sequence: number }[]
  }
  /** Text-free facts needed by workflow controls after clearing visible history. */
  retainedWorkflow?: SimpleEntry[]
  /** The main checkout's last-seen branch, so a return to main is noticed across restarts. */
  branch?: string
  /** Stage work at or before this time belongs to a finished branch and no longer counts. */
  workflowResetMs?: number
  /** A return to main whose plan or lead reset still has to be retried. */
  branchReset?: BranchReset
  /** Leads whose Build tile the user closed, with the run it showed; their records stay. */
  closedLeads?: { sessionId: string; generation: number }[]
}
/** Closed lead tiles kept per worktree. */
const CLOSED_LEADS = 20
export const withClosedLead = (
  simple: SimpleState,
  sessionId: string,
  generation: number,
): SimpleState => ({
  ...simple,
  closedLeads: [
    ...(simple.closedLeads ?? []).filter((c) => c.sessionId !== sessionId),
    { sessionId, generation },
  ].slice(-CLOSED_LEADS),
})
/** Whether the user closed the tile of this run of a lead; a later run shows one again. */
export const leadTileClosed = (
  simple: SimpleState | null | undefined,
  sessionId: string,
  generation: number | undefined,
) =>
  !!simple?.closedLeads?.some((c) => c.sessionId === sessionId && (generation ?? 0) <= c.generation)
export const BRANCH_RESET_STEPS = ['plan', 'lead'] as const
export type BranchResetStep = (typeof BRANCH_RESET_STEPS)[number]
export interface BranchReset {
  from: string
  atMs: number
  /** The reset before this one: merges started after it worked the branch that just finished. */
  sinceMs?: number
  pending: BranchResetStep[]
}

/** Whether something that happened at `atMs` came before the last workflow reset. */
export const beforeReset = (simple: SimpleState | null | undefined, atMs: number | undefined) =>
  simple?.workflowResetMs !== undefined && (atMs ?? 0) <= simple.workflowResetMs

/**
 * Findings last written before the last workflow reset belong to a finished branch. A reviewer
 * still running at the reset writes its verdict after it, so that verdict counts.
 */
export const findingsBeforeReset = (
  simple: SimpleState | null | undefined,
  findings: Pick<ReviewFindings, 'startedMs' | 'modifiedMs'> | null | undefined,
) => beforeReset(simple, findings ? Math.max(findings.startedMs ?? 0, findings.modifiedMs ?? 0) : 0)

/** An Auto run that ended before the last workflow reset belongs to a finished branch. */
export const autoBeforeReset = (
  auto: Pick<AutoRun, 'status' | 'log'> | null | undefined,
  simple: SimpleState | null | undefined,
) =>
  !!auto &&
  ['done', 'stopped', 'failed'].includes(auto.status) &&
  beforeReset(simple, auto.log.at(-1)?.atMs ?? 0)
export const SIMPLE_VERSION = 2

/** Logs from before origins name Chat or its lead, the only flows that logged launches then. */
export const launchOrigin = (entry: Extract<SimpleEntry, { kind: 'action' }>): SimpleOrigin =>
  entry.origin ?? (entry.byLead ? 'lead' : 'chat')

export const workflowLog = (simple: SimpleState | null | undefined) =>
  [...(simple?.retainedWorkflow ?? []), ...(simple?.log ?? [])].toSorted(entryOrder)

export function visibleReply(
  simple: SimpleState | null | undefined,
  sid: string,
  generation: number,
  reply: { atMs: number; sequence: number },
) {
  const boundary = simple?.clearBoundary
  if (!boundary) return true
  if (reply.atMs <= boundary.atMs) return false
  return !boundary.runs.some(
    (r) =>
      r.sessionId === sid &&
      (generation < r.generation || (generation === r.generation && reply.sequence <= r.sequence)),
  )
}

export function clearedSimple(
  simple: SimpleState,
  sessions: Record<string, SessionState>,
  atMs: number,
): SimpleState {
  const runs = new Map((simple.clearBoundary?.runs ?? []).map((r) => [r.sessionId, r]))
  for (const [sessionId, s] of Object.entries(sessions)) {
    if (s.generation === undefined) continue
    const sequence = Math.max(0, ...(s.replies ?? []).map((r) => r.sequence))
    const old = runs.get(sessionId)
    if (
      !old ||
      old.generation < s.generation ||
      (old.generation === s.generation && old.sequence < sequence)
    )
      runs.set(sessionId, { sessionId, generation: s.generation, sequence })
  }
  for (const e of simple.log)
    if (e.kind === 'reply') {
      const old = runs.get(e.sessionId)
      if (
        !old ||
        old.generation < e.generation ||
        (old.generation === e.generation && old.sequence < e.sequence)
      )
        runs.set(e.sessionId, {
          sessionId: e.sessionId,
          generation: e.generation,
          sequence: e.sequence,
        })
    }
  return boundedSimple({
    ...simple,
    log: [],
    clearBoundary: { atMs, runs: [...runs.values()] },
    retainedWorkflow: workflowFacts(workflowLog(simple)),
  })
}

/**
 * Text-free workflow facts that claim runs and mark stages, so claims and stage boundaries
 * survive when their entries leave the log. `entries` is in `entryOrder`.
 */
function workflowFacts(entries: SimpleEntry[]): SimpleEntry[] {
  const facts = new Map<string, SimpleEntry>()
  for (const e of entries) {
    if (e.kind === 'reply' || e.kind === 'files') continue
    const fact =
      e.kind === 'prompt'
        ? { ...e, text: '', mentions: [], question: undefined }
        : { ...e, text: undefined, mentions: undefined }
    const key = `${e.kind}:${e.kind === 'action' ? e.action : ''}:${e.sessionId}:${e.generation}`
    // Keep the first planning boundary as well as the latest delivery/launch fact.
    if (e.stage === 'plan' && !facts.has(`start:${key}`)) facts.set(`start:${key}`, fact)
    facts.set(key, fact)
  }
  const kept = [...new Map([...facts.values()].map((e) => [e.id, e])).values()].toSorted(entryOrder)
  if (kept.length <= SIMPLE_NON_REPLY_LIMIT) return kept
  // Bounded like the log: the newest facts, plus the first planning boundary.
  const newest = kept.slice(-SIMPLE_NON_REPLY_LIMIT)
  const first = kept.find((e) => e.stage === 'plan')
  return first && !newest.includes(first) ? [first, ...newest.slice(1)] : newest
}

/** Entries that start, resume or prompt a run, the only ones that may claim it. */
const CLAIMING_ACTIONS: readonly SimpleAction[] = [
  'plan',
  'implement',
  'review',
  'fix',
  'merge',
  'resume',
]
const claimsRun = (e: SimpleEntry) =>
  e.kind === 'prompt' || (e.kind === 'action' && CLAIMING_ACTIONS.includes(e.action))

/**
 * Whether this chat launched, resumed or prompted that run of a shared planner. Only such entries
 * naming the run's generation claim it: one without a generation claims no run, never every later
 * one, and Auto controls claim none.
 */
export function ownsPlanner(
  simple: SimpleState | null | undefined,
  sessionId: string,
  generation: number | undefined,
) {
  return (
    generation !== undefined &&
    (!!simple?.agentRuns?.some((r) => r.sessionId === sessionId && r.generation === generation) ||
      !!workflowLog(simple).some(
        (e) => claimsRun(e) && e.sessionId === sessionId && e.generation === generation,
      ))
  )
}

/** Reapplying old snapshots trims the same oldest text, without persisting per-run cursors. */
export function boundedSimple(simple: SimpleState): SimpleState {
  const visible = simple.log.filter((e) =>
    e.kind === 'reply'
      ? visibleReply(simple, e.sessionId, e.generation, e)
      : !simple.clearBoundary || e.atMs > simple.clearBoundary.atMs,
  )
  const log = boundedSimpleLog(visible)
  // Prompts and actions past the log limit keep their workflow facts, as clearing does.
  const kept = new Set(log.map((e) => e.id))
  const overflow = visible.filter((e) => e.kind !== 'reply' && !kept.has(e.id))
  return {
    ...simple,
    startedMs: simple.startedMs,
    log,
    ...(overflow.length
      ? {
          retainedWorkflow: workflowFacts(
            [...(simple.retainedWorkflow ?? []), ...overflow].toSorted(entryOrder),
          ),
        }
      : {}),
    version: SIMPLE_VERSION,
    ...(simple.agentRuns?.length ? { agentRuns: simple.agentRuns } : {}),
  }
}

/** Chronological, replies after other entries at the same time, then by journal identity. */
export const entryOrder = (a: SimpleEntry, b: SimpleEntry) =>
  a.atMs - b.atMs ||
  Number(a.kind === 'reply') - Number(b.kind === 'reply') ||
  (a.kind === 'reply' && b.kind === 'reply'
    ? a.sessionId.localeCompare(b.sessionId) ||
      a.generation - b.generation ||
      a.sequence - b.sequence
    : 0)

export const SIMPLE_REPLY_LIMIT = 16 * 1024
export const SIMPLE_REPLY_BUDGET = 128 * 1024
const SIMPLE_NON_REPLY_LIMIT = 200

export function boundedReplyText(
  text: string,
  limit: number,
  suffix = '\n\n[Reply shortened]',
): string {
  if (text.length <= limit) return text
  const end = Math.max(0, limit - suffix.length)
  const last = text.charCodeAt(end - 1)
  const splitPair = last >= 0xd800 && last <= 0xdbff
  return text.slice(0, splitPair ? end - 1 : end) + suffix.slice(0, limit)
}

/** Keep recent prompts, actions and reply text within their worktree's history limits. */
export function boundedSimpleLog(log: SimpleEntry[]): SimpleEntry[] {
  let remaining = SIMPLE_REPLY_BUDGET
  let nonReplies = SIMPLE_NON_REPLY_LIMIT
  return log
    .toSorted(entryOrder)
    .reverse()
    .flatMap((entry): SimpleEntry[] => {
      if (entry.kind !== 'reply') return nonReplies-- > 0 ? [entry] : []
      if (!remaining) return []
      const text = boundedReplyText(entry.text, Math.min(SIMPLE_REPLY_LIMIT, remaining))
      remaining -= text.length
      return [text === entry.text ? entry : { ...entry, text }]
    })
    .reverse()
}

/**
 * Logs saved before `SIMPLE_VERSION` have entries that started or resumed a session (resume above
 * all) without naming its run. Each such entry claims the run of that session's next entry naming
 * one (a prompt or a reply the chat persisted), the run it led into; with none after it, it claims
 * no run. Other entries, Auto controls included, never gain a run. `log` is in `entryOrder`.
 */
function withLegacyGenerations(log: SimpleEntry[]): SimpleEntry[] {
  const next = new Map<string, number>()
  return log
    .toReversed()
    .map((entry) => {
      if (!entry.sessionId) return entry
      if (Number.isSafeInteger(entry.generation)) next.set(entry.sessionId, entry.generation!)
      else if (claimsRun(entry) && next.has(entry.sessionId))
        return { ...entry, generation: next.get(entry.sessionId) } as SimpleEntry
      return entry
    })
    .reverse()
}

/** An action's origin as this build writes it: `byLead` becomes `lead`, unknown values drop. */
function restoredAction(entry: Extract<SimpleEntry, { kind: 'action' }>): SimpleEntry {
  const { byLead, origin, autoRunId, base, goal, components, round, cited, ...rest } = entry
  const known = SIMPLE_ORIGINS.includes(origin as SimpleOrigin) ? origin : undefined
  const restored = known ?? (byLead === true ? 'lead' : undefined)
  return {
    ...rest,
    ...(restored ? { origin: restored } : {}),
    ...(typeof autoRunId === 'string' ? { autoRunId } : {}),
    ...(typeof base === 'string' ? { base } : {}),
    ...(typeof goal === 'string' ? { goal } : {}),
    ...(typeof round === 'string' ? { round } : {}),
    ...(typeof cited === 'string' ? { cited } : {}),
    ...(Array.isArray(components) && components.every((id) => typeof id === 'string')
      ? { components }
      : {}),
  }
}

export function restoredReply(entry: Extract<SimpleEntry, { kind: 'reply' }>): SimpleEntry {
  const { turn, failed, ...rest } = entry
  return {
    ...rest,
    ...(typeof turn === 'string' && turn ? { turn } : {}),
    ...(failed === true ? { failed: true } : {}),
  }
}

/** Old layouts start empty. Saved histories are trimmed to the current limits. */
export function restoredSimple(value: unknown): SimpleState | null {
  if (!value || typeof value !== 'object') return null
  const state = value as SimpleState
  if (!Number.isFinite(state.startedMs) || !Array.isArray(state.log)) return null
  const seen = new Set<string>()
  const replies = new Set<string>()
  const restored: SimpleState = {
    startedMs: state.startedMs,
    coordinationHandoff:
      typeof state.coordinationHandoff === 'string' ? state.coordinationHandoff : undefined,
    selectedAgent: typeof state.selectedAgent === 'string' ? state.selectedAgent : undefined,
    chatId: typeof state.chatId === 'string' && state.chatId ? state.chatId : undefined,
    transferredFrom: typeof state.transferredFrom === 'string' ? state.transferredFrom : undefined,
    transferTarget: typeof state.transferTarget === 'string' ? state.transferTarget : undefined,
    branch: typeof state.branch === 'string' && state.branch ? state.branch : undefined,
    workflowResetMs: Number.isFinite(state.workflowResetMs) ? state.workflowResetMs : undefined,
    branchReset:
      state.branchReset &&
      typeof state.branchReset.from === 'string' &&
      Number.isFinite(state.branchReset.atMs) &&
      Array.isArray(state.branchReset.pending)
        ? {
            from: state.branchReset.from,
            atMs: state.branchReset.atMs,
            sinceMs: Number.isFinite(state.branchReset.sinceMs)
              ? state.branchReset.sinceMs
              : undefined,
            pending: BRANCH_RESET_STEPS.filter((step) => state.branchReset!.pending.includes(step)),
          }
        : undefined,
    closedLeads: Array.isArray(state.closedLeads)
      ? state.closedLeads.filter(
          (c) => !!c && typeof c.sessionId === 'string' && Number.isSafeInteger(c.generation),
        )
      : undefined,
    clearBoundary:
      state.clearBoundary &&
      Number.isFinite(state.clearBoundary.atMs) &&
      Array.isArray(state.clearBoundary.runs)
        ? {
            atMs: state.clearBoundary.atMs,
            runs: state.clearBoundary.runs.filter(
              (r) =>
                !!r &&
                typeof r.sessionId === 'string' &&
                Number.isSafeInteger(r.generation) &&
                r.generation >= 0 &&
                Number.isSafeInteger(r.sequence) &&
                r.sequence >= 0,
            ),
          }
        : undefined,
    retainedWorkflow: Array.isArray(state.retainedWorkflow)
      ? state.retainedWorkflow.flatMap((e) =>
          e &&
          typeof e.id === 'string' &&
          Number.isFinite(e.atMs) &&
          SIMPLE_STAGES.includes(e.stage) &&
          (e.kind === 'prompt' || (e.kind === 'action' && SIMPLE_ACTIONS.includes(e.action)))
            ? [
                e.kind === 'prompt'
                  ? { ...e, text: '', mentions: [], question: undefined }
                  : restoredAction({ ...e, text: undefined, mentions: undefined }),
              ]
            : [],
        )
      : undefined,
    agentRuns: Array.isArray(state.agentRuns)
      ? state.agentRuns.filter(
          (r) =>
            r &&
            typeof r.sessionId === 'string' &&
            Number.isSafeInteger(r.generation) &&
            r.generation >= 0,
        )
      : undefined,
    log: state.log
      .filter((entry) => {
        if (
          !entry ||
          typeof entry.id !== 'string' ||
          seen.has(entry.id) ||
          !Number.isFinite(entry.atMs) ||
          !SIMPLE_STAGES.includes(entry.stage)
        )
          return false
        const valid =
          entry.kind === 'prompt'
            ? typeof entry.text === 'string' &&
              Array.isArray(entry.mentions) &&
              entry.mentions.every((id) => typeof id === 'string') &&
              (entry.question === undefined || typeof entry.question === 'string')
            : entry.kind === 'reply'
              ? typeof entry.sessionId === 'string' &&
                Number.isSafeInteger(entry.generation) &&
                entry.generation >= 0 &&
                Number.isSafeInteger(entry.sequence) &&
                entry.sequence > 0 &&
                typeof entry.text === 'string' &&
                !replies.has(`${entry.sessionId}:${entry.generation}:${entry.sequence}`)
              : entry.kind === 'files'
                ? typeof entry.taskId === 'string' &&
                  Array.isArray(entry.paths) &&
                  entry.paths.every((p) => typeof p === 'string')
                : entry.kind === 'action' && SIMPLE_ACTIONS.includes(entry.action)
        if (valid) {
          seen.add(entry.id)
          if (entry.kind === 'reply')
            replies.add(`${entry.sessionId}:${entry.generation}:${entry.sequence}`)
        }
        return valid
      })
      .map((entry) => {
        if (entry.kind === 'action') return restoredAction(entry)
        if (entry.kind === 'reply') return restoredReply(entry)
        return entry
      })
      .toSorted(entryOrder),
  }
  // Assign legacy runs before bounding, so entries moved to retained facts keep their claims.
  return boundedSimple(
    state.version === SIMPLE_VERSION
      ? restored
      : { ...restored, log: withLegacyGenerations(restored.log) },
  )
}
export interface SimpleWorktree {
  projectId: string
  task: string | null
  path: string
  branch?: string | null
}
export interface SimpleSnapshot {
  records: readonly SessionRecord[]
  sessions: Record<string, SessionState>
  simple: SimpleState | null
  auto: AutoRun | null
  plan?: PlanText
  acceptedPlan?: PlanText
  proposal?: import('../types').PlannerProposal | null
  review?: Review
  findings?: import('../types').ReviewFindings | null
  createdMs?: number
  /** The session of this worktree's coordinating lead. */
  lead?: string
}

/** Reconciliation has this long to claim a launch before it falls back to the usual actions. */
export const LAUNCH_RECORD_GRACE_MS = 30_000
/** A launch waits briefly for its run, even when an older run still occupies the session slot. */
export function pendingLaunch(
  snapshot: SimpleSnapshot,
  records: readonly SessionRecord[],
  now = Date.now(),
) {
  const launch = workflowLog(snapshot.simple).findLast(
    (e) =>
      e.kind === 'action' &&
      ['plan', 'implement', 'fix', 'review', 'merge'].includes(e.action) &&
      e.sessionId &&
      !beforeReset(snapshot.simple, e.atMs),
  )
  if (launch?.kind !== 'action' || now - launch.atMs >= LAUNCH_RECORD_GRACE_MS) return undefined
  const record = records.find((r) => r.id === launch.sessionId)
  const generation = record && (snapshot.sessions[record.id] ?? record.snapshot)?.generation
  // A later run supersedes this launch. A launch with no confirmed generation names no run.
  return !record ||
    launch.generation === undefined ||
    generation === undefined ||
    generation < launch.generation
    ? launch
    : undefined
}
export const recordStage = (record: SessionRecord): SimpleStage =>
  record.metadata.componentId === PLAN_SCOPE
    ? 'plan'
    : record.metadata.componentId === REVIEW_SCOPE
      ? 'review'
      : record.metadata.componentId === MERGE_SCOPE
        ? 'merge'
        : 'build'

/** A selected merge also belongs to the chat that launched this specific run and request. */
export function ownsMerge(
  simple: SimpleState | null | undefined,
  record: SessionRecord,
  generation = record.snapshot?.generation,
) {
  return (
    record.metadata.componentId === MERGE_SCOPE &&
    generation !== undefined &&
    !!workflowLog(simple).some(
      (e) =>
        e.kind === 'action' &&
        e.action === 'merge' &&
        e.sessionId === record.id &&
        e.generation === generation &&
        e.request?.source === record.spec.merge_source &&
        e.request?.destination === record.spec.cwd,
    )
  )
}

/** Planners are shared; merges also belong to the chat that selected their request. */
export function relatedSession(
  record: SessionRecord,
  worktree: SimpleWorktree,
  generation = record.snapshot?.generation,
  simple?: SimpleState | null,
) {
  if (record.metadata.projectId !== worktree.projectId || record.metadata.kind !== 'agent')
    return false
  if (record.metadata.componentId === MAP_SCOPE)
    return agentChatTask(record, generation) === worktree.task
  if (record.metadata.componentId === PLAN_SCOPE)
    return record.metadata.task ? plannerChatTask(record.metadata.task) === worktree.task : true
  if (record.metadata.componentId === MERGE_SCOPE)
    return (
      record.spec.merge_source === worktree.path ||
      ownsMerge(simple, record, generation) ||
      (!!worktree.branch && record.metadata.branch === worktree.branch)
    )
  if (record.metadata.componentId === REVIEW_SCOPE) return record.spec.cwd === worktree.path
  return (record.metadata.task ?? null) === worktree.task
}

const stageSessionTime = (record: SessionRecord) =>
  record.snapshot?.startedMs ?? record.history.at(-1)?.startedMs ?? sessionTimeMs(record)

/** The Simple role an Auto stage belongs to. */
export const simpleStageOf = (stage: AutoStage | undefined): SimpleStage =>
  stage === 'plan' || stage === 'scan'
    ? 'plan'
    : stage === 'merge' || stage === 'mergeGate' || stage === 'done'
      ? 'merge'
      : stage === 'review'
        ? 'review'
        : 'build'

/** Start of this planning attempt, rather than a follow-up message within its turn. */
export function planningStarted(snapshot: SimpleSnapshot, worktree?: SimpleWorktree) {
  return Math.max(planAttemptStarted(snapshot, worktree), snapshot.simple?.workflowResetMs ?? 0)
}
function planAttemptStarted(snapshot: SimpleSnapshot, worktree?: SimpleWorktree) {
  const log = workflowLog(snapshot.simple)
  const start = log
    .filter(
      (e) =>
        e.stage === 'plan' && (e.kind === 'prompt' || (e.kind === 'action' && e.action === 'plan')),
    )
    .at(-1)
  if (start) {
    const first = log.find(
      (e) =>
        e.stage === 'plan' &&
        e.sessionId === start.sessionId &&
        e.generation === start.generation &&
        (e.kind === 'prompt' || e.kind === 'action'),
    )
    const record = snapshot.records.find((r) => r.id === start.sessionId)
    const atMs = first?.atMs ?? start.atMs
    return start.generation !== undefined &&
      record?.snapshot?.generation !== undefined &&
      record.snapshot.generation !== start.generation
      ? Math.max(atMs, record.snapshot.startedMs)
      : atMs
  }
  if (snapshot.simple?.transferredFrom || worktree?.task === null) return 0
  return snapshot.createdMs ?? snapshot.simple?.startedMs ?? 0
}
export type TimelineItem =
  | {
      kind: 'agent'
      id: string
      idPrefix?: string
      atMs: number
      record?: SessionRecord
      sessionId: string
      entries: SimpleEntry[]
    }
  | {
      kind: 'line'
      id: string
      atMs: number
      text: string
      /** Excerpt of the user message cited as consent for this action. */
      cited?: string
      action?: SimpleAction
      stage?: SimpleStage
    }
  | { kind: 'plan'; id: string; atMs: number; text: string; stale: boolean }
  | { kind: 'result'; id: string; atMs: number; result: 'review' | 'merge'; summary?: string }
  | {
      kind: 'files'
      id: string
      atMs: number
      taskId: string
      paths: string[]
      summary?: string
    }

const LEGACY_QUICK_PREFIX = '[Quick task]'

/** Strip the legacy `[Quick task]` prefix from previously saved prompts for titles and bubbles. */
export function displayPromptText(text: string): string {
  const trimmed = text.trimStart()
  if (
    trimmed.startsWith(LEGACY_QUICK_PREFIX) &&
    /^\s/.test(trimmed.slice(LEGACY_QUICK_PREFIX.length))
  ) {
    const body = trimmed.slice(LEGACY_QUICK_PREFIX.length).trimStart()
    if (body) return body
  }
  return text
}

const actionText = (entry: Extract<SimpleEntry, { kind: 'action' }>) =>
  ({
    plan: `Planning${entry.text ? ` ${entry.text}` : ''}…`,
    implement: entry.text ? `Build · ${entry.text}` : 'Building…',
    review: 'Reviewing…',
    fix: entry.text ? `Fix · ${entry.text}` : 'Fixing findings…',
    merge: 'Checking and merging…',
    validate: 'Running validation…',
    autopilot: 'Auto started.',
    resume: 'Agent resumed.',
    scope: 'Scope updated.',
    newConversation: 'New conversation started with the current Patchbay briefing.',
    pauseAuto: 'Auto paused.',
    resumeAuto: 'Auto resumed.',
    stopAuto: 'Auto stopped.',
    mergeApproval: 'Merge approved.',
    skipStage: entry.text ?? 'Stage skipped.',
    setAutoStage: entry.text ?? 'Auto stage changed.',
    autoControl: entry.text ?? 'Auto updated.',
    selectAgent: entry.text ?? 'Chat agent selected.',
    handoff: entry.text ?? 'Agent handoff prepared.',
  })[entry.action]

/** The shared planner's current run belongs to the chats that launched or prompted it. */
export function foreignPlanner(
  record: SessionRecord,
  sessions: SimpleSnapshot['sessions'],
  simple: SimpleState | null | undefined,
) {
  const session = sessions[record.id] ?? record.snapshot
  return (
    recordStage(record) === 'plan' &&
    !record.metadata.task &&
    (!ownsPlanner(simple, record.id, session?.generation) || !session?.running)
  )
}

/**
 * A finished stage agent that last worked before the last workflow reset, on a branch that is
 * gone. Running agents still count, as do ones that replied after it, such as a reviewer that was
 * mid-run, and agents on the map, which outlive a chat's stages.
 */
function resetRecord(snapshot: SimpleSnapshot, record: SessionRecord) {
  if (record.metadata.componentId === MAP_SCOPE) return false
  const session = snapshot.sessions[record.id] ?? record.snapshot
  const lastWorkedMs = Math.max(
    session?.startedMs ?? stageSessionTime(record) ?? 0,
    session?.replies?.at(-1)?.atMs ?? 0,
  )
  return !session?.running && beforeReset(snapshot.simple, lastWorkedMs)
}

/** One chronological conversation. Replies use journal identity, never terminal text. */
export function thread(snapshot: SimpleSnapshot, worktree: SimpleWorktree) {
  const records = snapshot.records
    .filter(
      (r) =>
        relatedSession(
          r,
          worktree,
          (snapshot.sessions[r.id] ?? r.snapshot)?.generation,
          snapshot.simple,
        ) && !resetRecord(snapshot, r),
    )
    .sort(
      (a, b) => (stageSessionTime(a) ?? 0) - (stageSessionTime(b) ?? 0) || a.id.localeCompare(b.id),
    )
  let log = [...(snapshot.simple?.log ?? [])]
  const seen = new Set(
    log.flatMap((e) =>
      e.kind === 'reply' ? [`${e.sessionId}:${e.generation}:${e.sequence}`] : [],
    ),
  )
  for (const record of records) {
    const session = snapshot.sessions[record.id] ?? record.snapshot
    const generation = session?.generation
    if (generation === undefined) continue
    for (const reply of session?.replies ?? []) {
      const key = `${record.id}:${generation}:${reply.sequence}`
      if (
        seen.has(key) ||
        !visibleReply(snapshot.simple, record.id, generation, reply) ||
        reply.atMs < (snapshot.simple?.startedMs ?? snapshot.createdMs ?? 0)
      )
        continue
      if (
        recordStage(record) === 'plan' &&
        !record.metadata.task &&
        !ownsPlanner(snapshot.simple, record.id, generation)
      )
        continue
      seen.add(key)
      log.push({
        id: `reply:${key}`,
        kind: 'reply',
        stage: recordStage(record),
        atMs: reply.atMs,
        sessionId: record.id,
        generation,
        sequence: reply.sequence,
        text: reply.text,
        ...(reply.turn ? { turn: reply.turn } : {}),
        ...(reply.failed ? { failed: true as const } : {}),
      })
    }
  }
  log = boundedSimple({ ...(snapshot.simple ?? { startedMs: snapshot.createdMs ?? 0 }), log }).log
  const foreign = new Set(
    records.filter((r) => foreignPlanner(r, snapshot.sessions, snapshot.simple)).map((r) => r.id),
  )
  // The lead talks with the user between stages, so its turns advance none, unless this run was
  // itself launched for a stage and then adopted as the lead.
  const stageActions = ['plan', 'implement', 'review', 'fix', 'merge']
  const leadGeneration =
    snapshot.lead === undefined
      ? undefined
      : (snapshot.sessions[snapshot.lead] ?? records.find((r) => r.id === snapshot.lead)?.snapshot)
          ?.generation
  const leadStageRuns = new Set(
    workflowLog(snapshot.simple).flatMap((e) =>
      snapshot.lead !== undefined &&
      e.kind === 'action' &&
      stageActions.includes(e.action) &&
      e.sessionId === snapshot.lead
        ? [e.generation]
        : [],
    ),
  )
  const lead = leadStageRuns.has(leadGeneration) ? undefined : snapshot.lead
  const workflow = records.filter((r) => r.metadata.componentId !== MAP_SCOPE && r.id !== lead)
  const latest =
    workflow.filter((r) => recordStage(r) !== 'plan' || !!r.metadata.task).at(-1) ?? workflow.at(-1)
  let stage = latest ? recordStage(latest) : 'plan'
  const action = workflowLog(snapshot.simple)
    .filter(
      (e) =>
        (snapshot.lead === undefined ||
          e.sessionId !== snapshot.lead ||
          leadStageRuns.has(e.generation)) &&
        ((e.kind === 'action' && stageActions.includes(e.action)) || e.kind === 'prompt') &&
        !beforeReset(snapshot.simple, e.atMs),
    )
    .at(-1)
  if (action && action.atMs >= (latest ? (stageSessionTime(latest) ?? 0) : 0)) stage = action.stage
  if (snapshot.auto && !['stopped', 'failed', 'done'].includes(snapshot.auto.status))
    stage = simpleStageOf(snapshot.auto.stage)
  const start = planningStarted(snapshot, worktree)
  const plan =
    (snapshot.proposal?.savedMs ?? 0) > (snapshot.plan?.savedMs ?? 0)
      ? { text: snapshot.proposal!.plan, savedMs: snapshot.proposal!.savedMs }
      : snapshot.plan
  const currentPlan = !!plan?.text.trim() && (plan.savedMs ?? 0) >= start
  const items: TimelineItem[] = []
  const planTime = plan?.savedMs ?? 0
  const planItem: TimelineItem | undefined =
    plan?.text.trim() &&
    (!snapshot.simple?.clearBoundary || planTime > snapshot.simple.clearBoundary.atMs)
      ? { kind: 'plan', id: 'plan', atMs: planTime, text: plan.text, stale: !currentPlan }
      : undefined
  let planInserted = false
  const planning = new Set<string>()
  for (const entry of log) {
    if (planItem && !planInserted && entry.atMs >= planTime) {
      items.push(planItem)
      planInserted = true
    }
    if (
      entry.stage === 'plan' &&
      (entry.kind === 'prompt' || (entry.kind === 'action' && entry.action === 'plan'))
    ) {
      const run = `${entry.sessionId}:${entry.generation}`
      if (entry.kind === 'prompt' && !planning.has(run))
        items.push({
          kind: 'line',
          id: `planning:${entry.id}`,
          atMs: entry.atMs - 0.1,
          text: 'Planning…',
          action: 'plan',
          stage: 'plan',
        })
      planning.add(run)
    }
    if (entry.kind === 'action') {
      items.push({
        kind: 'line',
        id: entry.id,
        atMs: entry.atMs,
        text: actionText(entry),
        ...(entry.cited ? { cited: entry.cited } : {}),
        action: entry.action,
        stage: entry.stage,
      })
      continue
    }
    if (entry.kind === 'files') {
      items.push({
        kind: 'files',
        id: entry.id,
        atMs: entry.atMs,
        taskId: entry.taskId,
        paths: entry.paths,
        summary: entry.summary,
      })
      continue
    }
    const sid = entry.sessionId ?? 'you'
    const previous = items.at(-1)
    if (previous?.kind === 'agent' && previous.sessionId === sid) previous.entries.push(entry)
    else
      items.push({
        kind: 'agent',
        id: entry.id,
        atMs: entry.atMs,
        record: records.find((r) => r.id === sid),
        sessionId: sid,
        entries: [entry],
      })
  }
  for (const record of records) {
    if (items.some((i) => i.kind === 'agent' && i.sessionId === record.id)) continue
    if (foreign.has(record.id)) continue
    if (
      snapshot.simple?.clearBoundary &&
      (stageSessionTime(record) ?? 0) <= snapshot.simple.clearBoundary.atMs
    )
      continue
    items.push({
      kind: 'agent',
      id: `agent:${record.id}`,
      atMs: stageSessionTime(record) ?? start,
      record,
      sessionId: record.id,
      entries: [],
    })
  }
  if (planItem && !planInserted) items.push(planItem)
  for (const result of ['review', 'merge'] as const) {
    const r = records.filter((r) => recordStage(r) === result).at(-1)
    if (
      r &&
      (!snapshot.simple?.clearBoundary ||
        (snapshot.sessions[r.id]?.status?.agent?.sinceMs ?? stageSessionTime(r) ?? 0) >
          snapshot.simple.clearBoundary.atMs)
    )
      items.push({
        kind: 'result',
        id: result,
        atMs: snapshot.sessions[r.id]?.status?.agent?.sinceMs ?? stageSessionTime(r) ?? start,
        result,
        summary:
          result === 'review' && snapshot.findings?.verdict
            ? verdictSummary(snapshot.findings.verdict)
            : undefined,
      })
  }
  items.sort(timelineOrder)
  return { stage, planReady: currentPlan, records, foreign, items, planningStarted: start, lead }
}

/** Chat's timeline order: by time, a plan or files item ahead of an agent on a tie, then by id. */
export function timelineOrder(a: TimelineItem, b: TimelineItem) {
  const rank = (item: TimelineItem) => (item.kind === 'plan' ? 0 : item.kind === 'files' ? 1 : 2)
  return a.atMs - b.atMs || rank(a) - rank(b) || a.id.localeCompare(b.id)
}

/** A review's counts without the zeros, e.g. `1 high, 2 low`; `clean` when nothing was found. */
export function verdictSummary(verdict: Verdict) {
  const found = Object.entries(verdict.counts)
    .filter(([, count]) => count > 0)
    .map(([severity, count]) => `${count} ${severity}`)
  return found.length ? found.join(', ') : verdict.clean ? 'clean' : 'issues'
}

export interface SimpleSection {
  id: string
  stage: SimpleStage | 'fix'
  title: string
  summary: string
  atMs: number
  items: TimelineItem[]
}

/** Keep artifacts with their chronological stage; only the newest section stays expanded. */
export function sections(
  items: readonly TimelineItem[],
  records: readonly SessionRecord[],
): SimpleSection[] {
  const result: SimpleSection[] = []
  for (const item of items) {
    const current = result.at(-1)
    const action =
      item.kind === 'line' &&
      item.action &&
      ['plan', 'implement', 'fix', 'review', 'merge'].includes(item.action)
    const record =
      item.kind === 'agent'
        ? (item.record ?? records.find((r) => r.id === item.sessionId))
        : undefined
    const stage =
      action && item.kind === 'line'
        ? item.action === 'fix'
          ? 'fix'
          : (item.stage ?? 'plan')
        : record?.metadata.componentId === MAP_SCOPE
          ? (current?.stage ?? 'plan')
          : record
            ? recordStage(record)
            : item.kind === 'agent'
              ? item.entries[0]?.stage
              : undefined
    const sameStage = current?.stage === stage || (current?.stage === 'fix' && stage === 'build')
    // Several review lanes share one step. Explicit repeated actions still begin a new attempt,
    // except when an immediately preceding launch line has no agent or artifact yet.
    const launchOnly = current?.items.every((i) => i.kind === 'line')
    if (!current || (action && !(sameStage && launchOnly)) || (stage && !sameStage)) {
      const nextStage = stage ?? (item.kind === 'result' ? item.result : 'plan')
      result.push({
        id: item.id,
        stage: nextStage,
        title: SIMPLE_ROLE_LABEL[nextStage === 'fix' ? 'build' : nextStage],
        summary: '',
        atMs: item.atMs,
        items: [item],
      })
    } else current.items.push(item)
  }
  for (const section of result) {
    const plan = section.items.find((i) => i.kind === 'plan')
    const review = section.items.findLast((i) => i.kind === 'result' && i.result === 'review')
    const reply = section.items
      .flatMap((i) => (i.kind === 'agent' ? i.entries : []))
      .findLast((e) => e.kind === 'reply')
    section.summary =
      section.stage === 'plan' && plan?.kind === 'plan'
        ? shortTitle(
            plan.text
              .split('\n')
              .find((line) => line.trim())
              ?.replace(/^#+\s*/, '') ?? '',
          )
        : section.stage === 'review' && review?.kind === 'result' && review.summary
          ? review.summary
          : reply?.kind === 'reply'
            ? shortTitle(reply.text)
            : ''
    section.atMs = section.items.at(-1)?.atMs ?? section.atMs
  }
  return result
}

/** Input waits take priority; otherwise Send and the drawer follow the current role. */
export function selectRecipient(
  records: readonly SessionRecord[],
  sessions: Record<string, SessionState>,
  stage: SimpleStage,
  override?: string,
  /** Shared planner runs this chat never used (`thread`'s `foreign`): their questions aren't its. */
  foreign: ReadonlySet<string> = new Set(),
) {
  const eligible = records.filter((r) => r.metadata.kind === 'agent')
  const asking = [...eligible]
    .reverse()
    .find(
      (r) =>
        !foreign.has(r.id) &&
        sessions[r.id]?.running &&
        !sessions[r.id]?.disconnected &&
        sessions[r.id]?.status?.agent?.state === 'needsInput',
    )
  if (asking) return asking
  const explicit = eligible.find((r) => r.id === override)
  if (explicit) return explicit
  const stageRecords = eligible.filter(
    (r) => r.metadata.componentId !== MAP_SCOPE && recordStage(r) === stage,
  )
  return (
    [...stageRecords].reverse().find((r) => sessions[r.id]?.running ?? r.snapshot?.running) ??
    stageRecords.at(-1)
  )
}

/** Add the collapsed chat slot to pre-Simple Navigation layouts without changing their sizes. */
export function simplePanelLayout(layout: Record<string, number> | undefined) {
  return layout && !Object.hasOwn(layout, CHAT_PANEL) ? { ...layout, [CHAT_PANEL]: 0 } : layout
}

/** Navigation layouts from before the Hierarchy panel went: the canvas takes its width. */
export function withoutHierarchy(layout: Record<string, number> | undefined) {
  if (!layout || !Object.hasOwn(layout, HIERARCHY_PANEL)) return layout
  const { [HIERARCHY_PANEL]: hierarchy, ...rest } = layout
  return { ...rest, [CANVAS_PANEL]: (rest[CANVAS_PANEL] ?? 0) + hierarchy }
}
