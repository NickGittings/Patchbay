import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type { SessionRecord, SessionState } from '../types'
import { LEAD_HOME_TASK } from './chatHome'
export interface Mention {
  id: string
  token: string
  start: number
  end: number
  /** A story board item rather than a map component; saved drafts without it name components. */
  kind?: 'story'
}
export interface SimpleDiff {
  componentId: string
  path: string
  line?: number
}
export interface QueuedPrompt {
  sessionId: string
  generation: number
  text: string
  draft: string
  mentions: Mention[]
  stage: import('./simple').SimpleStage
  atMs: number
}
export interface SimpleUi {
  unconfirmed?: {
    sessionId: string
    generation: number
    text: string
    stage: import('./simple').SimpleStage
    mentions: string[]
    atMs: number
    /** The recipient's turn when the message was written (`null` for none): only a later turn's prompt can confirm it. */
    previousTurnId?: string | null
    /** Lead notes the message carried, settled once it counts as sent. */
    noteIds?: string[]
  }
  connection?: 'Connecting…' | 'Restoring context…'
  chatPreset?: string
  dismissedAssignments?: string[]
  coordinationReset?: boolean
  inputRequests?: import('./chat').ChatInputRequest[]
  pendingAction?: boolean
  pendingWorkflow?: boolean
  draft: string
  mentions: Mention[]
  diff: SimpleDiff | null
  changes: boolean
  /** The Agents tab is open in Chat or Full Navigation; unset until a tab is chosen (`agentsShown`). */
  agents?: boolean
  queued?: QueuedPrompt
  terminal: 'closed' | 'user' | 'input'
  terminalSession?: { id: string; generation?: number; pinned?: boolean }
  /** The terminal panel fills Chat instead of the composer's place. Not persisted. */
  terminalMaximized?: boolean
  /** Chat history fills Chat, listing saved chats or previewing one (`preview`). Not persisted. */
  history?: { preview?: string }
  inputRequest?: string
  /** Last send/command error for the composer, shown in ChatStatusTray. Not persisted. */
  composerError?: {
    text: string
    kind?: import('./chatTeams').ChatFailureKind
    command?: boolean
  }
  /** Provider whose usage was spent on the last send attempt. Not persisted. */
  limitTried?: string | null
}

/**
 * Whether the Agents tab covers the canvas. Chat opens on Agents until another tab is chosen;
 * Navigation opens on the Map. Choices are remembered for the session only (`partialize`).
 */
export function agentsShown(ui: Pick<SimpleUi, 'agents' | 'changes'> | undefined, chat: boolean) {
  return (ui?.agents ?? chat) && !(chat && !!ui?.changes)
}

/** Append a draft without losing the identity or positions of its selected scope tokens. */
export function appendDraft(
  first: Pick<SimpleUi, 'draft' | 'mentions'>,
  second: Pick<SimpleUi, 'draft' | 'mentions'>,
) {
  const separator = first.draft && second.draft ? '\n\n' : ''
  const offset = first.draft.length + separator.length
  return {
    draft: first.draft + separator + second.draft,
    mentions: [
      ...first.mentions,
      ...second.mentions.map((m) => ({ ...m, start: m.start + offset, end: m.end + offset })),
    ],
  }
}

/**
 * Typing only guesses that work resumed. Keep the question's terminal until hooks confirm it.
 * A new input wait takes the drawer even from a terminal View pinned.
 */
export function inputDrawer(
  ui: SimpleUi,
  asking: SessionRecord | undefined,
  sessions: Record<string, SessionState>,
  recordIds: readonly string[],
): SimpleUi {
  // View explicitly selects a terminal, including settled runs, until the user hides it. A pin
  // whose record is gone renders nothing, so it closes rather than holding the drawer.
  const pin = ui.terminal === 'user' && ui.terminalSession?.pinned ? ui.terminalSession : undefined
  if (pin && !recordIds.includes(pin.id))
    ui = { ...ui, terminal: 'closed', terminalSession: undefined, terminalMaximized: false }
  const pinned = pin && ui.terminalSession === pin
  if (!pinned && ui.terminal !== 'closed' && ui.terminalSession) {
    const session = sessions[ui.terminalSession.id]
    if (
      session?.running &&
      session.generation === ui.terminalSession.generation &&
      !session.status?.stopped &&
      (session.status?.agent?.state === 'needsInput' || !session.status?.agent?.authoritative)
    )
      return ui
  }
  const session = asking && sessions[asking.id]
  const request = asking && `${asking.id}:${session?.generation}:${session?.status?.agent?.sinceMs}`
  if (asking && request !== ui.inputRequest) {
    return {
      ...ui,
      inputRequest: request,
      terminal: ui.terminal === 'user' ? 'user' : 'input',
      terminalSession: { id: asking.id, generation: session?.generation },
    }
  }
  if (pinned) return ui
  if (ui.terminal === 'input')
    return { ...ui, terminal: 'closed', terminalSession: undefined, terminalMaximized: false }
  return ui.terminalSession ? { ...ui, terminalSession: undefined } : ui
}
export const emptySimpleUi = (): SimpleUi => ({
  draft: '',
  mentions: [],
  diff: null,
  changes: false,
  terminal: 'closed',
})
export const simpleKey = (projectId: string | undefined, task: string | null) =>
  JSON.stringify([projectId ?? '', task])
/**
 * Before one conversation per project, each worktree's Chat kept its own draft. Fold those saved
 * drafts (queued prompts are saved as drafts) into their project's conversation once, so nothing
 * typed there goes missing. A folded worktree keeps no draft, so folding again changes nothing.
 */
export function foldWorktreeDrafts(worktrees: Record<string, SimpleUi>) {
  const folded = { ...worktrees }
  for (const [key, ui] of Object.entries(worktrees)) {
    const [project, task] = JSON.parse(key) as [string, string | null]
    if (task === LEAD_HOME_TASK || !ui.draft.trim()) continue
    const home = simpleKey(project, LEAD_HOME_TASK)
    folded[home] = {
      ...emptySimpleUi(),
      ...folded[home],
      ...appendDraft(folded[home] ?? emptySimpleUi(), ui),
    }
    folded[key] = { ...ui, draft: '', mentions: [] }
  }
  return folded
}
const DRAFT_KEY = 'patchbay.chat-drafts'
const partializeEntry = (ui: SimpleUi): SimpleUi => ({
  ...emptySimpleUi(),
  ...appendDraft(ui, ui.queued ?? { draft: '', mentions: [] }),
  unconfirmed: ui.unconfirmed,
  dismissedAssignments: ui.dismissedAssignments,
})
let lastDrafts: Record<string, SimpleUi> = {}
export function refreshProjectDrafts(id: string) {
  try {
    const saved = JSON.parse(globalThis.window?.localStorage?.getItem(DRAFT_KEY) ?? 'null')?.state
      ?.worktrees
    if (!saved) return
    const folded = foldWorktreeDrafts(saved)
    const current = { ...useSimpleUi.getState().worktrees }
    const nextLast = { ...lastDrafts }
    for (const key of Object.keys(current)) if (JSON.parse(key)[0] === id) delete current[key]
    for (const key of Object.keys(nextLast)) if (JSON.parse(key)[0] === id) delete nextLast[key]
    for (const [key, ui] of Object.entries(folded)) {
      if (JSON.parse(key)[0] === id) {
        current[key] = ui
        nextLast[key] = partializeEntry(saved[key] ?? ui)
      }
    }
    lastDrafts = nextLast
    useSimpleUi.setState({ worktrees: current })
  } catch {
    /* Storage may be disabled. */
  }
}
export const useSimpleUi = create<{
  worktrees: Record<string, SimpleUi>
  patch: (key: string, patch: Partial<SimpleUi>) => void
}>()(
  persist(
    (set) => ({
      worktrees: {},
      patch: (key, patch) =>
        set((s) => ({
          worktrees: {
            ...s.worktrees,
            [key]: { ...emptySimpleUi(), ...s.worktrees[key], ...patch },
          },
        })),
    }),
    {
      name: DRAFT_KEY,
      merge: (persisted, current) => {
        const saved = (persisted as { worktrees?: Record<string, SimpleUi> } | null)?.worktrees
        if (!saved) return current
        const folded = foldWorktreeDrafts(saved)
        lastDrafts = Object.fromEntries(
          Object.entries(saved).map(([key, ui]) => [key, partializeEntry(ui)]),
        )
        return { ...current, worktrees: folded }
      },
      storage: createJSONStorage(() => ({
        getItem: (key) => {
          try {
            return globalThis.window?.localStorage?.getItem(key) ?? null
          } catch {
            return null
          }
        },
        setItem: (key, value) => {
          try {
            const storage = globalThis.window?.localStorage
            const doc = JSON.parse(value)
            const latest = JSON.parse(storage?.getItem(key) ?? 'null')?.state?.worktrees ?? {}
            const next = doc.state.worktrees
            for (const id of new Set([...Object.keys(lastDrafts), ...Object.keys(next)])) {
              if (JSON.stringify(lastDrafts[id]) !== JSON.stringify(next[id])) latest[id] = next[id]
            }
            lastDrafts = next
            doc.state.worktrees = latest
            storage?.setItem(key, JSON.stringify(doc))
          } catch {
            /* Keep the in-memory draft if storage is full. */
          }
        },
        removeItem: (key) => {
          try {
            globalThis.window?.localStorage?.removeItem(key)
          } catch {
            /* Storage may be disabled. */
          }
        },
      })),
      partialize: (state) => ({
        worktrees: Object.fromEntries(
          Object.entries(state.worktrees).map(([key, ui]) => [key, partializeEntry(ui)]),
        ),
      }),
    },
  ),
)
/** Return any queued prompt to the composer draft without dropping existing draft text or mentions. */
export function returnQueuedToDraft(key: string) {
  const ui = useSimpleUi.getState().worktrees[key]
  if (!ui?.queued) return false
  useSimpleUi.getState().patch(key, {
    queued: undefined,
    ...appendDraft(ui, ui.queued),
  })
  return true
}
/** Return any queued prompt for a project to its composer draft without dropping existing text. */
export function returnProjectQueuedToDrafts(projectId: string) {
  for (const [key, ui] of Object.entries(useSimpleUi.getState().worktrees)) {
    if (ui.queued && JSON.parse(key)[0] === projectId) returnQueuedToDraft(key)
  }
}
/** Drop in-memory Chat state for a moved project without erasing its stored draft. */
export function dropProjectSimpleUi(projectId: string) {
  const { worktrees } = useSimpleUi.getState()
  const nextLast = { ...lastDrafts }
  for (const key of Object.keys(nextLast))
    if (JSON.parse(key)[0] === projectId) delete nextLast[key]
  const kept = Object.entries(worktrees).filter(([key]) => JSON.parse(key)[0] !== projectId)
  lastDrafts = nextLast
  if (kept.length !== Object.keys(worktrees).length)
    useSimpleUi.setState({ worktrees: Object.fromEntries(kept) })
}
/** Clear drafts and transient Chat state for removed worktrees. */
export function forgetSimpleUi(
  projectId: string,
  drop: (task: string | null) => boolean = () => true,
) {
  const { worktrees } = useSimpleUi.getState()
  const kept = Object.entries(worktrees).filter(([key]) => {
    const [project, task] = JSON.parse(key) as [string, string | null]
    return project !== projectId || !drop(task)
  })
  if (kept.length !== Object.keys(worktrees).length)
    useSimpleUi.setState({ worktrees: Object.fromEntries(kept) })
}

export const EMPTY_SIMPLE_UI = emptySimpleUi()
/** Window event asking ChatStatusTray to expand and focus a hidden control (e.g. a worker Retry button). */
export const REVEAL_TRAY_ROW_EVENT = 'patchbay:reveal-tray-row'
/** Shows a session in Chat's terminal drawer until the user hides it. */
export function pinChatTerminal(key: string, id: string, generation: number | undefined) {
  useSimpleUi.getState().patch(key, {
    terminal: 'user',
    terminalSession: { id, generation, pinned: true },
    history: undefined,
  })
}
/**
 * Opens Chat history in place of the conversation. Closes a user-opened terminal drawer so the
 * two never show together, while keeping an active agent input drawer ready to return on close.
 */
export function openChatHistory(key: string) {
  const current = useSimpleUi.getState().worktrees[key]
  useSimpleUi.getState().patch(key, {
    history: {},
    ...(current?.terminal === 'input'
      ? {}
      : { terminal: 'closed', terminalSession: undefined, terminalMaximized: false }),
  })
}
