import { SET_AUTO_STAGE } from '../types'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'
import { AUTO_CONTROL, timelineOrder, type SimpleState, type TimelineItem } from './simple'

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
      if (!outputs.length && !job.summary?.trim()) continue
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
 * Chat's timeline: the user's messages, the lead's replies, and completed task responses from the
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
      (item.kind === 'line' && (item.action === SET_AUTO_STAGE || item.action === AUTO_CONTROL)) ||
      (item.kind === 'files' && !liveFileTaskIds.has(item.taskId)),
  )
  const items = [...keptSaved, ...liveConversation, ...liveFiles]
  const files = items.filter((item) => item.kind === 'files').sort(timelineOrder)
  if (!files.length) return items.sort(timelineOrder)

  // Both thread and savedItems group consecutive turns before live task reports are known.
  // Split only where a report interrupts a group, keeping files first on a timestamp tie.
  const result: TimelineItem[] = []
  for (const item of items) {
    if (item.kind !== 'agent' || item.entries.length < 2) {
      result.push(item)
      continue
    }
    const { entries } = item
    let start = 0
    for (const file of files) {
      if (file.atMs <= entries[start].atMs) continue
      if (file.atMs > entries[entries.length - 1].atMs) break
      let end = start + 1
      while (entries[end].atMs < file.atMs) end++
      result.push(agentSlice(item, start, end))
      start = end
    }
    result.push(start ? agentSlice(item, start, entries.length) : item)
  }
  return result.sort(timelineOrder)
}

function agentSlice(
  item: Extract<TimelineItem, { kind: 'agent' }>,
  start: number,
  end: number,
): TimelineItem {
  const entries = item.entries.slice(start, end)
  const prefix = item.idPrefix ?? ''
  return { ...item, id: prefix + entries[0].id, atMs: entries[0].atMs, entries }
}
