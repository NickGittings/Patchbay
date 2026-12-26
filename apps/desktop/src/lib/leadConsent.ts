import { projectStateOf, workspaceOf } from '../store'
import { LEAD_HOME_TASK } from './chatHome'
import { useChatHistory } from './chatHistory'
import type { ChatTeam } from './chatTeams'
import { displayPromptText, type SimpleEntry } from './simple'

export interface VerifiedConsent {
  cited: string
  entryId: string
  atMs: number
}

const CITED_LIMIT = 200

/** Normalize line endings and outer whitespace before matching a cited user message. */
export function normalizeConsentText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

/** Excerpt a cited user message for display beside the action in Chat or Auto logs. */
export function citedExcerpt(text: string, limit = CITED_LIMIT): string {
  const oneLine = normalizeConsentText(text).replace(/\s+/g, ' ')
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine
}

/**
 * All user prompt entries belonging to `team`'s current conversation:
 * - entries in `simple.log` strictly after `simple.clearBoundary?.atMs`
 * - if `simple.chatId` is set, entries in that active `SavedChat` from `chatHistory`
 * Answers the user gave on the lead's question cards are entries too (`logLeadAnswers`).
 * Never includes prompts from before Clear or from other saved chats.
 */
function conversationPrompts(team: ChatTeam): Extract<SimpleEntry, { kind: 'prompt' }>[] {
  const state = projectStateOf(team.projectId)
  const simple = state ? workspaceOf(state, LEAD_HOME_TASK).simple : undefined
  const after = simple?.clearBoundary?.atMs ?? -Infinity
  const live = (simple?.log ?? []).filter(
    (e): e is Extract<SimpleEntry, { kind: 'prompt' }> => e.kind === 'prompt' && e.atMs > after,
  )
  const saved = simple?.chatId
    ? (useChatHistory
        .getState()
        .chats[team.projectId]?.find((chat) => chat.id === simple.chatId)
        ?.entries.filter(
          (e): e is Extract<SimpleEntry, { kind: 'prompt' }> => e.kind === 'prompt',
        ) ?? [])
    : []
  const byId = new Map<string, Extract<SimpleEntry, { kind: 'prompt' }>>()
  for (const entry of [...saved, ...live]) byId.set(entry.id, entry)
  return [...byId.values()].sort((a, b) => a.atMs - b.atMs)
}

/**
 * Verify that `instruction` matches a user message from this conversation (not only the latest
 * prompt, and across lead restarts/generations within the same conversation).
 */
export function verifyLeadConsent(
  team: ChatTeam,
  instruction: unknown,
  actionLabel: string,
): VerifiedConsent {
  const quoted = typeof instruction === 'string' ? normalizeConsentText(instruction) : ''
  if (!quoted) {
    throw new Error(
      `${actionLabel} needs "instruction" quoting a user message from this conversation.`,
    )
  }
  const prompts = conversationPrompts(team)
  const matched = prompts.findLast((entry) => {
    const raw = normalizeConsentText(entry.text)
    const displayed = normalizeConsentText(displayPromptText(entry.text))
    return raw === quoted || displayed === quoted
  })
  if (!matched) {
    throw new Error(
      `${actionLabel} needs "instruction" quoting an exact user message from this conversation.`,
    )
  }
  return {
    // An answer such as "Yes" means little without what it answered.
    cited: matched.question
      ? `${citedExcerpt(matched.question)} ${citedExcerpt(matched.text)}`
      : citedExcerpt(displayPromptText(matched.text)),
    entryId: matched.id,
    atMs: matched.atMs,
  }
}
