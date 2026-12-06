import { LEAD_RECIPIENT, type SessionRecord, type SessionState } from '../types'
import { activityLabel, turnSteps } from './activity'
import { SAVED_ITEM_PREFIX } from './chatHistory'
import { workerStatus } from './chatProgress'
import type { ChatTeam } from './chatTeams'
import type { ProviderJob, ProviderRun } from './orchestration'
import { shortTitle } from './shortTitle'
import {
  entryOrder,
  timelineOrder,
  type SimpleEntry,
  type SimpleState,
  type TimelineItem,
} from './simple'
import { stripQuickPrefix } from './simpleComposer'

type PromptEntry = Extract<SimpleEntry, { kind: 'prompt' }>
type ReplyEntry = Extract<SimpleEntry, { kind: 'reply' }>
type FilesItem = Extract<TimelineItem, { kind: 'files' }>
type AgentItem = Extract<TimelineItem, { kind: 'agent' }>

/** Resolve a reply's provider turn id from the entry itself or the live session's reply window. */
function replyTurnId(
  entry: ReplyEntry,
  sessions?: Record<string, SessionState>,
): string | undefined {
  if (entry.turn) return entry.turn
  const session = sessions?.[entry.sessionId]
  if (session?.generation !== entry.generation) return undefined
  return session.replies?.find((r) => r.sequence === entry.sequence)?.turn ?? undefined
}

/** Find the lead inbox message delivering a task job's report, to read its `deliveredTurn`. */
function taskReportMessage(team: ChatTeam | undefined, job: ProviderJob) {
  return team?.messages.find(
    (m) =>
      m.recipient === LEAD_RECIPIENT &&
      m.assignment === job.id &&
      (m.id === `report-${job.requestId}` || m.sender === job.id),
  )
}

/** Build live `files` timeline items from completed quick-task jobs belonging to the open chat. */
function liveTaskFiles({
  team,
  runs,
  simple,
  openChatId,
}: {
  team?: ChatTeam
  runs?: readonly ProviderRun[]
  simple?: SimpleState | null
  openChatId?: string
}): FilesItem[] {
  if (!team || !runs?.length) return []
  const after = simple?.clearBoundary?.atMs ?? -Infinity
  const items: FilesItem[] = []
  for (const run of runs) {
    if (run.chatTeam !== team.id) continue
    for (const job of run.jobs) {
      if (job.resultKind !== 'task' || job.state !== 'complete') continue
      const outputs = job.outputs ?? []
      if (!outputs.length) continue
      const req = team.requests?.find((r) => r.action === 'startTask' && r.id === job.id)
      if (req?.chatId && openChatId && req.chatId !== openChatId) continue
      const atMs = job.reportedMs ?? 0
      if (atMs <= after) continue
      const msg = taskReportMessage(team, job)
      items.push({
        kind: 'files',
        id: `files:${job.id}`,
        atMs,
        taskId: job.id,
        paths: [...outputs],
        summary: job.summary ?? undefined,
        promptId: req?.promptId ?? undefined,
        deliveredTurn: msg?.deliveredTurn ?? undefined,
      })
    }
  }
  return items
}

interface FlatEntry {
  entry: PromptEntry | ReplyEntry
  sessionId: string
  record?: SessionRecord
  saved: boolean
  origId: string
}

/**
 * Fold each `quick: true` prompt into one collapsible `quickTask` timeline item holding:
 * - the prompt
 * - the lead's reply in that prompt's turn
 * - the task agent's status while it runs
 * - the produced file cards
 * - the lead's reply in the turn its result was delivered into (`deliveredTurn`)
 * Unrelated lead replies stay outside the group in normal chronological order.
 */
export function quickGroups({
  items,
  team,
  runs,
  sessions,
  records,
  openChatId,
}: {
  items: readonly TimelineItem[]
  team?: ChatTeam
  runs?: readonly ProviderRun[]
  sessions?: Record<string, SessionState>
  records?: readonly SessionRecord[]
  openChatId?: string
}): TimelineItem[] {
  const flat: FlatEntry[] = []
  const fileItems: FilesItem[] = []
  const otherItems: TimelineItem[] = []

  for (const item of items) {
    if (item.kind === 'agent') {
      const saved = item.id.startsWith(SAVED_ITEM_PREFIX)
      for (const entry of item.entries) {
        if (entry.kind === 'prompt' || entry.kind === 'reply') {
          flat.push({
            entry,
            sessionId: item.sessionId,
            record: item.record,
            saved,
            origId: item.id,
          })
        }
      }
    } else if (item.kind === 'files') {
      fileItems.push(item)
    } else {
      otherItems.push(item)
    }
  }

  flat.sort((a, b) => entryOrder(a.entry, b.entry))

  const quickIndices: number[] = []
  for (let i = 0; i < flat.length; i++) {
    const e = flat[i].entry
    if (e.kind === 'prompt' && e.quick) quickIndices.push(i)
  }
  if (!quickIndices.length) return [...items].sort(timelineOrder)

  const teamTaskJobs = new Map<string, ProviderJob>()
  if (team && runs) {
    for (const run of runs) {
      if (run.chatTeam !== team.id) continue
      for (const job of run.jobs) {
        if (job.resultKind === 'task') teamTaskJobs.set(job.id, job)
      }
    }
  }

  const reqForPrompt = (promptId: string) =>
    team?.requests?.find(
      (r) =>
        r.action === 'startTask' &&
        r.promptId === promptId &&
        (!r.chatId || !openChatId || r.chatId === openChatId),
    )

  interface GroupPlan {
    promptIndex: number
    prompt: PromptEntry
    leadRecord?: SessionRecord
    leadSessionId?: string
    req?: NonNullable<ChatTeam['requests']>[number]
    job?: ProviderJob
    filesItem?: FilesItem
    deliveredTurn?: string
    promptReplyIndex?: number
    relayReplyIndex?: number
  }

  const plans: GroupPlan[] = quickIndices.map((promptIndex) => {
    const item = flat[promptIndex]
    const prompt = item.entry as PromptEntry
    const req = reqForPrompt(prompt.id)
    const job = req ? teamTaskJobs.get(req.id) : undefined
    const filesItem = fileItems.find(
      (f) => f.promptId === prompt.id || (req !== undefined && f.taskId === req.id),
    )
    const msg = job ? taskReportMessage(team, job) : undefined
    const deliveredTurn = msg?.deliveredTurn ?? filesItem?.deliveredTurn ?? undefined
    return {
      promptIndex,
      prompt,
      leadRecord: item.record,
      leadSessionId: item.sessionId,
      req,
      job,
      filesItem,
      deliveredTurn,
    }
  })

  const claimedEntries = new Set<number>(quickIndices)
  const claimedFiles = new Set<FilesItem>()
  for (const plan of plans) {
    if (plan.filesItem) claimedFiles.add(plan.filesItem)
  }

  // Reserve all deliveredTurns so a relay reply is never misattributed as a prompt-turn reply.
  const relayTurns = new Set(plans.flatMap((p) => (p.deliveredTurn ? [p.deliveredTurn] : [])))

  // First pass: attribute relay replies strictly by `deliveredTurn`.
  for (const plan of plans) {
    if (!plan.deliveredTurn) continue
    for (let i = plan.promptIndex + 1; i < flat.length; i++) {
      if (claimedEntries.has(i)) continue
      const candidate = flat[i].entry
      if (candidate.kind !== 'reply') continue
      if (replyTurnId(candidate, sessions) === plan.deliveredTurn) {
        plan.relayReplyIndex = i
        plan.leadRecord ??= flat[i].record
        claimedEntries.add(i)
        break
      }
    }
  }

  // Second pass: attribute each quick prompt's immediate lead reply in its prompt turn.
  for (const plan of plans) {
    for (let i = plan.promptIndex + 1; i < flat.length; i++) {
      const candidate = flat[i].entry
      if (candidate.kind === 'prompt') break
      if (claimedEntries.has(i)) continue
      const turn = replyTurnId(candidate, sessions)
      if (turn && relayTurns.has(turn)) continue
      // Without a recorded deliveredTurn, don't pull a reply from after the task reported.
      if (!plan.deliveredTurn && plan.filesItem && candidate.atMs > plan.filesItem.atMs) break
      plan.promptReplyIndex = i
      plan.leadRecord ??= flat[i].record
      claimedEntries.add(i)
      break
    }
  }

  const leadSession = team?.lead.sessionId ? sessions?.[team.lead.sessionId] : undefined
  const leadWorking = !!leadSession?.running && leadSession.status?.agent?.state === 'working'

  const groupItems: TimelineItem[] = plans.map((plan) => {
    const promptReply =
      plan.promptReplyIndex !== undefined
        ? (flat[plan.promptReplyIndex].entry as ReplyEntry)
        : undefined
    const relayReply =
      plan.relayReplyIndex !== undefined
        ? (flat[plan.relayReplyIndex].entry as ReplyEntry)
        : undefined
    const files =
      plan.job?.state === 'complete'
        ? (plan.job.outputs ?? plan.filesItem?.paths ?? [])
        : (plan.filesItem?.paths ?? [])
    const summary = plan.job?.summary ?? plan.filesItem?.summary ?? undefined

    let running = false
    let status: string | undefined
    let failed: string | undefined
    if (plan.job) {
      const wStatus = workerStatus(plan.job, sessions ?? {})
      running = wStatus !== 'complete' && wStatus !== 'failed'
      if (wStatus === 'failed') {
        failed = plan.job.error ?? 'Task failed'
        status = 'failed'
      } else if (wStatus === 'working' && plan.job.sessionId) {
        const taskSession = sessions?.[plan.job.sessionId]
        const taskRecord = records?.find((r) => r.id === plan.job!.sessionId)
        const step = turnSteps(taskSession).at(-1)
        status = step ? activityLabel(step, taskRecord?.spec.cwd) : 'Working…'
      } else if (running) {
        status =
          wStatus === 'awaiting input'
            ? 'Waiting for your answer'
            : wStatus === 'starting'
              ? 'Starting…'
              : 'Queued…'
      }
    } else if (plan.req) {
      running = ['queued', 'waiting', 'starting', 'running'].includes(plan.req.state)
      if (plan.req.state === 'failed') {
        failed = plan.req.result ?? 'Task failed'
        status = 'failed'
      } else if (running) {
        status = 'Starting…'
      }
    } else if (!plan.filesItem && !promptReply && leadWorking) {
      running = true
      status = 'Starting…'
    }

    const stripped = stripQuickPrefix(plan.prompt.text)
    const title = stripped ? shortTitle(stripped) : 'Quick task'
    return {
      kind: 'quickTask',
      id: `quick:${plan.prompt.id}`,
      atMs: plan.prompt.atMs,
      title,
      running,
      status,
      failed,
      taskId: plan.job?.id ?? plan.req?.id ?? plan.filesItem?.taskId,
      taskSessionId: plan.job?.sessionId ?? undefined,
      prompt: plan.prompt,
      promptReply,
      files,
      relayReply,
      summary,
      leadRecord: plan.leadRecord,
      leadSessionId: plan.leadSessionId,
    }
  })

  // Rebuild remaining non-grouped entries into consecutive agent items.
  const remainingAgents: AgentItem[] = []
  for (let i = 0; i < flat.length; i++) {
    if (claimedEntries.has(i)) continue
    const item = flat[i]
    const prev = remainingAgents.at(-1)
    const prevSaved = prev?.id.startsWith(SAVED_ITEM_PREFIX) ?? false
    if (prev && prev.sessionId === item.sessionId && prevSaved === item.saved) {
      prev.entries.push(item.entry)
    } else {
      remainingAgents.push({
        kind: 'agent',
        id: item.saved ? `${SAVED_ITEM_PREFIX}ungrouped:${item.entry.id}` : item.entry.id,
        atMs: item.entry.atMs,
        record: item.record,
        sessionId: item.sessionId,
        entries: [item.entry],
      })
    }
  }

  const remainingFiles = fileItems.filter((f) => !claimedFiles.has(f))

  return [...otherItems, ...remainingAgents, ...remainingFiles, ...groupItems].sort(timelineOrder)
}

/**
 * Chat's timeline: the user's messages, the lead's replies, completed quick-task file cards,
 * and collapsible quick-task groups from the project folder's conversation. Chat shows no stage
 * cards (plans, reviews, merges, next steps) or narration; the lead reports each step and its
 * result. Other agents' own replies stay in their terminals and the Agents view; the lead relays
 * them. The conversation reads the same whichever worktree is in focus.
 *
 * `leads` are the conversation's lead sessions: every agent that has led it, including the chat
 * agent the user picked before a team existed.
 */
export function leadThread({
  conversation,
  leads,
  saved = [],
  team,
  runs,
  sessions,
  records,
  simple,
  openChatId,
}: {
  conversation: readonly TimelineItem[]
  leads: ReadonlySet<string>
  saved?: readonly TimelineItem[]
  team?: ChatTeam
  runs?: readonly ProviderRun[]
  sessions?: Record<string, SessionState>
  records?: readonly SessionRecord[]
  simple?: SimpleState | null
  openChatId?: string
}): TimelineItem[] {
  const liveFiles = liveTaskFiles({ team, runs, simple, openChatId })
  const liveFileTaskIds = new Set(liveFiles.map((f) => f.taskId))
  const keptSaved = saved.filter(
    (item) => !(item.kind === 'files' && liveFileTaskIds.has(item.taskId)),
  )
  const liveConversation = conversation.filter(
    (item) =>
      (item.kind === 'agent' &&
        // The user's own messages always stay, whoever received them.
        (leads.has(item.sessionId) || item.entries.some((e) => e.kind === 'prompt'))) ||
      (item.kind === 'files' && !liveFileTaskIds.has(item.taskId)),
  )
  const combined = [...keptSaved, ...liveConversation, ...liveFiles].sort(timelineOrder)
  return quickGroups({
    items: combined,
    team,
    runs,
    sessions,
    records,
    openChatId,
  })
}
