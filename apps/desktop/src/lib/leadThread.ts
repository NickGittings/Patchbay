import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'
import { timelineOrder, type SimpleState, type TimelineItem } from './simple'

type FilesItem = Extract<TimelineItem, { kind: 'files' }>

/** Build live `files` timeline items from completed task jobs belonging to the open chat. */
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
      items.push({
        kind: 'files',
        id: `files:${job.id}`,
        atMs,
        taskId: job.id,
        paths: [...outputs],
        summary: job.summary ?? undefined,
      })
    }
  }
  return items
}

/**
 * Chat's timeline: the user's messages, the lead's replies, and completed task file cards from the
 * project folder's conversation. Chat shows no stage cards (plans, reviews, merges, next steps) or
 * narration; the lead reports each step and its result. Other agents' own replies stay in their
 * terminals and the Agents view; the lead relays them. The conversation reads the same whichever
 * worktree is in focus.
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
  simple,
  openChatId,
}: {
  conversation: readonly TimelineItem[]
  leads: ReadonlySet<string>
  saved?: readonly TimelineItem[]
  team?: ChatTeam
  runs?: readonly ProviderRun[]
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
  return [...keptSaved, ...liveConversation, ...liveFiles].sort(timelineOrder)
}
