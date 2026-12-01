import { timelineOrder, type TimelineItem } from './simple'

/**
 * Chat's timeline: only the user's messages and the lead's replies from the project folder's
 * conversation. Chat shows no stage cards (plans, reviews, merges, next steps) or narration; the
 * lead reports each step and its result. Other agents' own replies stay in their terminals and the
 * Agents view; the lead relays them. The conversation reads the same whichever worktree is in focus.
 *
 * `leads` are the conversation's lead sessions: every agent that has led it, including the chat
 * agent the user picked before a team existed.
 */
export function leadThread({
  conversation,
  leads,
}: {
  conversation: readonly TimelineItem[]
  leads: ReadonlySet<string>
}): TimelineItem[] {
  return conversation
    .filter(
      (item) =>
        item.kind === 'agent' &&
        // The user's own messages always stay, whoever received them.
        (leads.has(item.sessionId) || item.entries.some((e) => e.kind === 'prompt')),
    )
    .sort(timelineOrder)
}
