import type { AgentQuestion, SessionRecord, SessionState, UserQuestion } from '../types'
import type { ChatTeam } from './chatTeams'
import { profileHookProvider } from './agentProfiles'

/** Selection never follows a workflow stage or another agent's input wait. */
export function chatRecipient(records: readonly SessionRecord[], selected?: string) {
  return records.find((r) => r.id === selected && r.metadata.kind === 'agent')
}

/**
 * A pending replacement of a lead whose record was forgotten that either only restarts it or
 * failed to launch: nothing settles it until the next message or a picked agent launches a lead,
 * so it must hold neither.
 */
export function awaitsForgottenLead(team: ChatTeam | undefined, records: readonly SessionRecord[]) {
  const reset = team?.reset
  return (
    !!reset &&
    (reset.launch ? reset.phase === 'failed' : reset.nextSession === team.lead.sessionId) &&
    !records.some((r) => r.id === reset.nextSession || r.id === team.lead.sessionId)
  )
}

/** Mirrors core `bootstrap_failed`: its internal chat bootstrap turn ended in an error or limit. */
export function bootstrapFailed(session: SessionState | undefined) {
  if (!session?.running || session.chatStartup !== 'pending') return false
  if (session.status?.modelRejected) return true
  const agent = session.status?.agent
  return (
    !!agent?.authoritative &&
    agent.state === 'idle' &&
    (!!agent.message || agent.limitStoppedMs != null)
  )
}

/** Shared by the timeline, terminal status and Agents canvas, including message-less limits. */
export function bootstrapFailureText(session: SessionState | undefined) {
  if (!bootstrapFailed(session)) return undefined
  return (
    session?.status?.modelRejected ||
    session?.status?.agent?.message ||
    'Usage limit reached during lead startup.'
  )
}

/** Mirrors core `replaceable`: no turn is left to protect on this session. */
function replaceableSession(session: SessionState | undefined) {
  if (!session?.running) return true
  if (limitStopped(session) || bootstrapFailed(session)) return true
  const agent = session.status?.agent
  return (
    !session.disconnected &&
    !session.interrupted &&
    session.chatStartup !== 'pending' &&
    session.status?.context?.compaction !== 'compacting' &&
    !session.status?.stopped &&
    !!agent?.authoritative &&
    !agent.approvalPending &&
    (agent.state === 'idle' || agent.state === 'review')
  )
}

/**
 * Only the next message settles the pending replacement: a forgotten lead's, or a new conversation
 * that paused or stopped work holds while the lead has no turn to protect. Mirrors core
 * `continue_lead`, so neither locks the composer.
 */
export function awaitsMessage(
  team: ChatTeam | undefined,
  records: readonly SessionRecord[],
  sessions: Record<string, SessionState>,
) {
  if (awaitsForgottenLead(team, records)) return true
  if (!team?.reset?.clearHistory) return false
  const { reset } = team
  if (
    team.state === 'running' ||
    reset.phase === 'launching' ||
    (reset.launch && reset.phase === 'queued')
  )
    return false
  if (!replaceableSession(sessions[team.lead.sessionId])) return false
  if (!reset.launch && reset.nextSession !== team.lead.sessionId) {
    if (!records.some((r) => r.id === reset.nextSession)) return false
    if (!replaceableSession(sessions[reset.nextSession])) return false
  }
  return true
}

export function chatAutoActive(status: string | undefined) {
  return status === 'running' || status === 'waitingOnYou'
}

export function chatBusy(session: SessionState | undefined) {
  return (
    !!session?.running &&
    (!session.status?.agent?.authoritative ||
      session.status.agent.state === 'working' ||
      session.status.agent.state === 'needsInput')
  )
}

/**
 * A chat recipient's provider, read from its launch (a Claude profile's own `claude:<profile>`, else
 * the recorded adapter), the same for the composer's usage warnings and the limit notice; `null`
 * for neither Claude nor Codex, which can never report a ready prompt.
 */
export function recipientProvider(record: SessionRecord) {
  return profileHookProvider(record.spec.command) ?? record.metadata.adapter ?? null
}

/** Its last turn ended on a usage limit, so another prompt would only fail again. */
export function limitStopped(session: Pick<SessionState, 'status'> | null | undefined) {
  return session?.status?.agent?.limitStoppedMs != null
}

export interface ChatInputRequest {
  sessionId: string
  generation: number
  sinceMs: number
  /** The provider's whole question, when its question tool asked it. */
  questions?: UserQuestion[]
}

/** Keep the input host while typing invalidates status, until a hook confirms it closed. */
export function chatInputRequests(
  records: readonly SessionRecord[],
  sessions: Record<string, SessionState>,
  previous: readonly ChatInputRequest[] = [],
): ChatInputRequest[] {
  return records.flatMap((record) => {
    const session = sessions[record.id]
    if (!session?.running || session.disconnected || session.generation === undefined) return []
    const report = session.status?.agent
    const old = previous.find(
      (r) => r.sessionId === record.id && r.generation === session.generation,
    )
    if (old && !report?.authoritative && report?.state !== 'idle') return [old]
    if (report?.state !== 'needsInput') return []
    const request: ChatInputRequest = {
      sessionId: record.id,
      generation: session.generation,
      sinceMs: report.sinceMs,
    }
    if (report.questions?.length) request.questions = report.questions
    return [request]
  })
}

/**
 * Input requests plus the questions a hook is holding for Chat whose session doesn't report an
 * input wait: Codex keeps an approval `working` through its automatic-review grace, and the card
 * must claim its question before then. An interrupted turn or an ended agent shows none.
 */
export function withOfferedQuestions(
  requests: readonly ChatInputRequest[],
  offered: Record<string, AgentQuestion>,
  records: readonly SessionRecord[],
  sessions: Record<string, SessionState>,
): ChatInputRequest[] {
  const waiting = new Set(requests.map((r) => r.sessionId))
  const extra = Object.values(offered).flatMap((question) => {
    const session = sessions[question.sessionId]
    const agent = session?.status?.agent
    if (
      waiting.has(question.sessionId) ||
      !records.some((r) => r.id === question.sessionId) ||
      !session?.running ||
      session.generation === undefined ||
      (question.generation !== null && question.generation !== session.generation) ||
      // The turn that asked was interrupted, or the agent ended: its hook waits on nothing.
      // Dropping the card hands the question back, which ends that wait. A stopped turn's
      // hook is gone already, so a question held after one is a live request.
      (!!agent?.authoritative && ['idle', 'ended'].includes(agent.state))
    )
      return []
    waiting.add(question.sessionId)
    return [
      {
        sessionId: question.sessionId,
        generation: session.generation,
        sinceMs: question.deadlineMs,
      },
    ]
  })
  return extra.length ? [...requests, ...extra] : [...requests]
}
