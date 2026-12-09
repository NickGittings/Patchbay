import type { CSSProperties } from 'react'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'

/** Opens the tutorial window; `detail` is the tab to show. */
export const TUTORIAL_EVENT = 'patchbay:open-tutorial'
export const HINTS_KEY = 'patchbay.hints'

/** Open modal dialogs and overlays that block new shortcuts or hints. */
export const OPEN_DIALOG_SELECTOR =
  'dialog[open], [role="dialog"]:not([aria-hidden="true"]):not([hidden]), [role="alertdialog"]:not([aria-hidden="true"]):not([hidden]), .extension-overlay'

/** Any dialog, menu, search dropdown or footer popover that should pause first-use hints. */
export const HINT_BUSY_SELECTOR = `${OPEN_DIALOG_SELECTOR}, [role="menu"]:not([hidden]), .search-results, .footer-popover`

export type TutorialTab = 'flow' | 'shortcuts'
export function openTutorial(tab: TutorialTab = 'flow') {
  window.dispatchEvent(new CustomEvent<TutorialTab>(TUTORIAL_EVENT, { detail: tab }))
}

/** Matches Cmd/Ctrl+/ across keyboard layouts (including layouts where `/` requires Shift). */
export function isTutorialShortcut(
  e: Pick<
    KeyboardEvent,
    | 'defaultPrevented'
    | 'isComposing'
    | 'metaKey'
    | 'ctrlKey'
    | 'shiftKey'
    | 'altKey'
    | 'key'
    | 'code'
  >,
) {
  if (e.defaultPrevented || e.isComposing || !(e.metaKey || e.ctrlKey) || e.altKey) return false
  return e.key === '/' || (!e.shiftKey && e.code === 'Slash')
}

export interface PlaceCheck {
  project: { id: string } | null
  projectOrder: readonly string[]
  projects: Record<string, { state?: unknown } | undefined>
  tasks: readonly { current?: boolean; missing?: boolean }[]
}

/** True when ⌃Tab has another loaded project or non-main, existing worktree to switch to. */
export function hasOtherPlace(state: PlaceCheck) {
  const openProjects = state.projectOrder.filter(
    (id) => state.project?.id === id || !!state.projects[id]?.state,
  )
  return openProjects.length > 1 || state.tasks.some((t) => !t.current && !t.missing)
}

export type HintId = 'rail' | 'chat' | 'places'
export type HintSide = 'right' | 'above' | 'below'
export interface HintContext {
  project: boolean
  chatMode: boolean
  /** More than one project or worktree to switch between. */
  places: boolean
  /** A dialog, menu, popover or the restore screen is up: hints wait. */
  busy: boolean
}

/** First-use hints in the order they can appear; each shows once, at the moment it applies. */
export const HINTS: {
  id: HintId
  applies: (c: HintContext) => boolean
  anchor: string
  tab: TutorialTab
}[] = [
  { id: 'rail', applies: (c) => c.project && !c.chatMode, anchor: '.workspace-rail', tab: 'flow' },
  { id: 'chat', applies: (c) => c.project && c.chatMode, anchor: '.simple-composer', tab: 'flow' },
  { id: 'places', applies: (c) => c.project && c.places, anchor: '.top-bar', tab: 'shortcuts' },
]

export function nextHint(context: HintContext, seen: readonly string[], enabled: boolean) {
  if (!enabled || context.busy) return null
  return HINTS.find((h) => !seen.includes(h.id) && h.applies(context))?.id ?? null
}

const HINT_EDGE = 16
const HINT_MAX_WIDTH = 300

/** Where a hint bubble sits beside its anchor, clamped to keep the bubble inside the window. */
export function placeHint(
  rect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>,
  side: HintSide,
  viewport: { width: number; height: number },
): CSSProperties | null {
  if (!rect.width || !rect.height) return null
  const maxLeft = Math.max(HINT_EDGE, viewport.width - HINT_MAX_WIDTH - HINT_EDGE)
  if (side === 'right')
    return {
      left: Math.max(HINT_EDGE, Math.min(rect.right + 10, maxLeft)),
      top: Math.max(HINT_EDGE, rect.top + 12),
    }
  if (side === 'above')
    return {
      left: Math.max(HINT_EDGE, Math.min(rect.left + HINT_EDGE, maxLeft)),
      bottom: Math.max(HINT_EDGE, viewport.height - rect.top + 10),
    }
  return { right: HINT_EDGE, top: Math.max(HINT_EDGE, rect.bottom + 10) }
}

const storage = createJSONStorage(() => ({
  getItem: (key: string) => {
    try {
      return globalThis.window?.localStorage?.getItem(key) ?? null
    } catch {
      return null
    }
  },
  setItem: (key: string, value: string) => {
    try {
      globalThis.window?.localStorage?.setItem(key, value)
    } catch {
      /* Keep the choice for this window when storage is unavailable. */
    }
  },
  removeItem: (key: string) => {
    try {
      globalThis.window?.localStorage?.removeItem(key)
    } catch {
      /* Storage may be disabled. */
    }
  },
}))

interface HintsState {
  seen: string[]
  enabled: boolean
}
export const useHints = create<HintsState>()(
  persist((): HintsState => ({ seen: [], enabled: !globalThis.window?.__patchbaySmokeRun }), {
    name: HINTS_KEY,
    storage,
  }),
)
export function dismissHint(id: HintId) {
  useHints.setState((s) => (s.seen.includes(id) ? s : { seen: [...s.seen, id] }))
}
export function setHintsEnabled(enabled: boolean) {
  useHints.setState({ enabled })
}
export function resetHints() {
  useHints.setState({ seen: [], enabled: true })
}
