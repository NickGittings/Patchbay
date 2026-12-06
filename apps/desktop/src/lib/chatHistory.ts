import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import type { AgentProvider, SessionState } from '../types'
import {
  boundedSimpleLog,
  entryOrder,
  visibleReply,
  type SimpleEntry,
  type SimpleState,
  type TimelineItem,
} from './simple'
import { shortTitle } from './shortTitle'

/**
 * A project's saved Chat conversations. One is active at a time (`SimpleState.chatId`), so the
 * project keeps one lead; switching saves the visible conversation and resumes the chosen one's
 * provider conversation. Core stores the document whole (`chat_history.rs`); this module owns
 * its schema and is the only caller of its commands.
 */
export const CHAT_HISTORY_VERSION = 1
/** Saved chats per project; the least recently used goes first, never the active one. */
export const CHAT_LIMIT = 30
/** Timeline item id prefix for read-only messages loaded from Chat history. */
export const SAVED_ITEM_PREFIX = 'saved:'
/** Cap each saved prompt and a chat's total prompt text so 30 chats stay well under core's 8 MiB limit. */
const SAVED_PROMPT_LIMIT = 16 * 1024
const SAVED_PROMPT_BUDGET = 128 * 1024
/** Keep serialized documents below core's 8 MiB cap (`chat_history::LIMIT`). */
const CHAT_DOCUMENT_LIMIT = 7 * 1024 * 1024

export interface SavedLead {
  sessionId: string
  conversation: string | null
  presetName: string
  adapter?: AgentProvider | null
}
export interface SavedChat {
  id: string
  /** The user's name for it; otherwise its first message names it. */
  title?: string
  createdMs: number
  updatedMs: number
  /** The lead that last held it, to resume its provider conversation. */
  lead?: SavedLead
  /** The user's messages and the lead's replies, up to its last save. */
  entries: SimpleEntry[]
  /** Saves already folded in (handoff ids and clears), so a retry appends nothing twice. */
  archivedFor: string[]
}
interface ChatHistoryDocument {
  version: typeof CHAT_HISTORY_VERSION
  chats: SavedChat[]
}

export const readChatHistory = (projectId: string) =>
  invoke<unknown>('chat_history_read', { projectId })
const writeChatHistory = (projectId: string, document: ChatHistoryDocument) =>
  invoke<void>('chat_history_write', { projectId, document })

interface ChatHistoryStore {
  chats: Record<string, SavedChat[]>
  /** Why the project's saved chats couldn't be read, if they couldn't. */
  errors: Record<string, string>
}
export const useChatHistory = create<ChatHistoryStore>(() => ({ chats: {}, errors: {} }))

const isEntry = (e: unknown): e is SimpleEntry => {
  if (!e || typeof e !== 'object') return false
  const entry = e as SimpleEntry
  if (typeof entry.id !== 'string' || !Number.isFinite(entry.atMs)) return false
  if (entry.kind === 'prompt') return typeof entry.text === 'string'
  return (
    entry.kind === 'reply' &&
    typeof entry.text === 'string' &&
    typeof entry.sessionId === 'string' &&
    Number.isSafeInteger(entry.generation) &&
    Number.isSafeInteger(entry.sequence)
  )
}

function boundedPromptText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const suffix = '\n\n[Message shortened]'
  const end = Math.max(0, limit - suffix.length)
  const last = text.charCodeAt(end - 1)
  const splitPair = last >= 0xd800 && last <= 0xdbff
  return text.slice(0, splitPair ? end - 1 : end) + suffix.slice(0, limit)
}

function boundedChatEntries(entries: SimpleEntry[]): SimpleEntry[] {
  let remaining = SAVED_PROMPT_BUDGET
  return boundedSimpleLog(entries)
    .reverse()
    .flatMap((entry): SimpleEntry[] => {
      if (entry.kind !== 'prompt') return [entry]
      if (!remaining) return []
      const text = boundedPromptText(entry.text, Math.min(SAVED_PROMPT_LIMIT, remaining))
      remaining -= text.length
      return [text === entry.text ? entry : { ...entry, text }]
    })
    .reverse()
}

/** Saved chats as this build reads them; anything malformed is dropped. */
export function restoredChats(value: unknown): SavedChat[] {
  const document = value as Partial<ChatHistoryDocument> | null
  if (document?.version !== CHAT_HISTORY_VERSION || !Array.isArray(document.chats)) return []
  return document.chats.flatMap((c): SavedChat[] => {
    if (
      !c ||
      typeof c.id !== 'string' ||
      !c.id ||
      !Number.isFinite(c.createdMs) ||
      !Number.isFinite(c.updatedMs) ||
      !Array.isArray(c.entries)
    )
      return []
    const lead =
      c.lead && typeof c.lead.sessionId === 'string' && typeof c.lead.presetName === 'string'
        ? {
            sessionId: c.lead.sessionId,
            conversation: typeof c.lead.conversation === 'string' ? c.lead.conversation : null,
            presetName: c.lead.presetName,
            adapter: c.lead.adapter ?? null,
          }
        : undefined
    return [
      {
        id: c.id,
        title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : undefined,
        createdMs: c.createdMs,
        updatedMs: c.updatedMs,
        lead,
        entries: boundedChatEntries(
          c.entries
            .filter(isEntry)
            .map((e) => (e.kind === 'prompt' ? { ...e, mentions: e.mentions ?? [] } : e)),
        ),
        archivedFor: Array.isArray(c.archivedFor)
          ? c.archivedFor.filter((m) => typeof m === 'string').slice(-32)
          : [],
      },
    ]
  })
}

/**
 * Parse a stored history document strictly: `null`/`undefined` means no file yet, while an
 * unknown version or malformed structure rejects so a writer never overwrites unread history.
 */
function parseStoredChats(value: unknown): SavedChat[] {
  if (value === null || value === undefined) return []
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('Saved chat history is unreadable; refusing to overwrite it.')
  const document = value as Partial<ChatHistoryDocument>
  if (document.version !== CHAT_HISTORY_VERSION)
    throw new Error(
      typeof document.version === 'number'
        ? `Chat history uses format version ${document.version}; update Patchbay before changing it.`
        : 'Saved chat history is unreadable; refusing to overwrite it.',
    )
  if (!Array.isArray(document.chats))
    throw new Error('Saved chat history is unreadable; refusing to overwrite it.')
  return restoredChats(document)
}

/** The title shown in Chat history: the user's, or the first message's first sentence. */
export function chatTitle(chat: Pick<SavedChat, 'title' | 'entries'>) {
  if (chat.title) return chat.title
  for (const e of chat.entries) if (e.kind === 'prompt' && e.text.trim()) return shortTitle(e.text)
  return 'New chat'
}

const queues = new Map<string, Promise<unknown>>()
/** Run read-modify-writes of a project's chats one at a time. */
function serialized<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(projectId) ?? Promise.resolve()).catch(() => {}).then(work)
  queues.set(projectId, result)
  return result
}

/** Read the project's saved chats into the cache. */
export async function loadChats(projectId: string) {
  try {
    const chats = parseStoredChats(await readChatHistory(projectId))
    useChatHistory.setState((s) => ({
      chats: { ...s.chats, [projectId]: chats },
      errors: Object.fromEntries(Object.entries(s.errors).filter(([id]) => id !== projectId)),
    }))
    return chats
  } catch (error) {
    useChatHistory.setState((s) => ({ errors: { ...s.errors, [projectId]: String(error) } }))
    throw error
  }
}

/** Apply `change` to the saved chats, write them, then cache them; rejects when unsaved. */
function updateChats(
  projectId: string,
  change: (chats: SavedChat[]) => SavedChat[] | null,
  active?: string,
) {
  return serialized(projectId, async () => {
    const current = parseStoredChats(await readChatHistory(projectId))
    const next = change(current)
    if (next === null) {
      useChatHistory.setState((s) => ({
        chats: { ...s.chats, [projectId]: current },
        errors: Object.fromEntries(Object.entries(s.errors).filter(([id]) => id !== projectId)),
      }))
      return current
    }
    const chats = withinDocumentLimit(evicted(next, active), active)
    await writeChatHistory(projectId, { version: CHAT_HISTORY_VERSION, chats })
    useChatHistory.setState((s) => ({
      chats: { ...s.chats, [projectId]: chats },
      errors: Object.fromEntries(Object.entries(s.errors).filter(([id]) => id !== projectId)),
    }))
    return chats
  })
}

const documentBytes = (chats: SavedChat[]) =>
  new TextEncoder().encode(JSON.stringify({ version: CHAT_HISTORY_VERSION, chats })).length

/** Drop oldest non-active chats if needed so the serialized document stays under core's limit. */
function withinDocumentLimit(chats: SavedChat[], active?: string) {
  const kept = [...chats]
  while (kept.length > 1 && documentBytes(kept) > CHAT_DOCUMENT_LIMIT) {
    const drop = kept.findLastIndex((c) => c.id !== active)
    if (drop < 0) break
    kept.splice(drop, 1)
  }
  return kept
}

/** Most recent first, at most `CHAT_LIMIT`, keeping `active` and dropping empty chats. */
function evicted(chats: SavedChat[], active?: string) {
  const sorted = chats
    .filter((c) => c.entries.length || c.title)
    .toSorted((a, b) => b.updatedMs - a.updatedMs)
  const kept = sorted.slice(0, CHAT_LIMIT)
  const pinned = sorted.find((c) => c.id === active)
  if (pinned && !kept.includes(pinned)) kept.splice(kept.length - 1, 1, pinned)
  return kept
}

/**
 * What the conversation shows now: the user's messages and its leads' replies after the last
 * clear, including replies not yet written to the log.
 */
export function liveEntries(
  simple: SimpleState | null | undefined,
  sessions: Record<string, SessionState>,
  leads: ReadonlySet<string>,
): SimpleEntry[] {
  if (!simple) return []
  const after = simple.clearBoundary?.atMs ?? -Infinity
  const logged = simple.log.filter(
    (e) =>
      e.atMs > after && (e.kind === 'prompt' || (e.kind === 'reply' && leads.has(e.sessionId))),
  )
  const seen = new Set(
    logged.flatMap((e) =>
      e.kind === 'reply' ? [`${e.sessionId}:${e.generation}:${e.sequence}`] : [],
    ),
  )
  const unlogged = [...leads].flatMap((sessionId): SimpleEntry[] => {
    const generation = sessions[sessionId]?.generation
    if (generation === undefined) return []
    return (sessions[sessionId]?.replies ?? []).flatMap((reply): SimpleEntry[] =>
      reply.atMs >= simple.startedMs &&
      visibleReply(simple, sessionId, generation, reply) &&
      !seen.has(`${sessionId}:${generation}:${reply.sequence}`)
        ? [
            {
              id: `reply:${sessionId}:${generation}:${reply.sequence}`,
              kind: 'reply',
              stage: 'plan',
              atMs: reply.atMs,
              sessionId,
              generation,
              sequence: reply.sequence,
              text: reply.text,
            },
          ]
        : [],
    )
  })
  return [...logged, ...unlogged].toSorted(entryOrder)
}

/** Every session that has led the conversation (`ChatMode`'s timeline leads). */
export function conversationLeads(
  simple: SimpleState | null | undefined,
  ...more: (string | undefined)[]
) {
  return new Set(
    [simple?.selectedAgent, ...(simple?.agentRuns ?? []).map((r) => r.sessionId), ...more].filter(
      (id): id is string => !!id,
    ),
  )
}

/**
 * Save the visible conversation into chat `chatId` before it is cleared. `mark` makes a retry
 * of the same clear append nothing. Nothing is written for an empty, unsaved chat. `opening`,
 * the chat that opens next, becomes the most recent and is never evicted.
 */
export async function archiveChat(
  projectId: string,
  {
    chatId,
    entries,
    lead,
    mark,
    opening,
    nowMs = Date.now(),
  }: {
    chatId: string
    entries: SimpleEntry[]
    lead?: SavedLead
    mark: string
    opening?: string
    nowMs?: number
  },
) {
  const cached = useChatHistory.getState().chats[projectId]
  const known = cached?.some((c) => c.id === chatId)
  if (!entries.length && !opening && !known && cached !== undefined) return
  await updateChats(
    projectId,
    (chats) => {
      if (chats.some((c) => c.archivedFor.includes(mark))) return null
      const existing = chats.find((c) => c.id === chatId)
      if (!entries.length && !existing) {
        if (!opening || !chats.some((c) => c.id === opening)) return null
        return chats.map((c) =>
          c.id === opening
            ? { ...c, updatedMs: nowMs + 1, archivedFor: [...c.archivedFor, mark].slice(-32) }
            : c,
        )
      }
      const ids = new Set(existing?.entries.map((e) => e.id))
      const chat: SavedChat = {
        id: chatId,
        title: existing?.title,
        createdMs: existing?.createdMs ?? entries[0]?.atMs ?? nowMs,
        updatedMs: entries.length ? nowMs : (existing?.updatedMs ?? nowMs),
        lead: lead ?? existing?.lead,
        entries: boundedChatEntries([
          ...(existing?.entries ?? []),
          ...entries.filter((e) => !ids.has(e.id)),
        ]),
        archivedFor: [...(existing?.archivedFor ?? []), mark].slice(-32),
      }
      return [chat, ...chats.filter((c) => c.id !== chatId)].map((c) =>
        c.id === opening && c.id !== chatId ? { ...c, updatedMs: nowMs + 1 } : c,
      )
    },
    opening,
  )
}

export const renameChat = (projectId: string, chatId: string, title: string, active?: string) =>
  updateChats(
    projectId,
    (chats) => chats.map((c) => (c.id === chatId ? { ...c, title: title.trim() || undefined } : c)),
    active,
  )

/** Forget a saved chat. Its provider conversation stays with the provider. */
export const deleteChat = (projectId: string, chatId: string, active?: string) =>
  updateChats(projectId, (chats) => chats.filter((c) => c.id !== chatId), active)

/** A saved chat's messages as timeline items, ahead of the live conversation. */
export function savedItems(chat: SavedChat | undefined): TimelineItem[] {
  if (!chat) return []
  const items: Extract<TimelineItem, { kind: 'agent' }>[] = []
  for (const entry of chat.entries.toSorted(entryOrder)) {
    const sessionId = entry.sessionId ?? 'you'
    const previous = items.at(-1)
    if (previous?.sessionId === sessionId) previous.entries.push(entry)
    else
      items.push({
        kind: 'agent',
        id: `${SAVED_ITEM_PREFIX}${chat.id}:${entry.id}`,
        atMs: entry.atMs,
        sessionId,
        entries: [entry],
      })
  }
  return items
}

/** A saved chat's sessions, so the timeline keeps their replies as the lead's. */
export const savedLeads = (chat: SavedChat | undefined) =>
  (chat?.entries ?? []).flatMap((e) => (e.kind === 'reply' ? [e.sessionId] : []))

/** Reference text for a lead that starts a saved chat without its provider conversation. */
export function savedContext(entries: readonly SimpleEntry[]) {
  return entries
    .filter((e) => e.kind === 'prompt' || e.kind === 'reply')
    .slice(-20)
    .map((e) => `${e.kind === 'prompt' ? 'User' : 'Lead'}: ${'text' in e ? e.text : ''}`)
    .join('\n\n')
    .slice(-16000)
}
