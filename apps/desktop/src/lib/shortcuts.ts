import type { View } from '../types'
import { mod, shiftMod } from './platform'
import { railViews } from './rail'
import { PLACE_SWITCH_SHORTCUT } from './recentPlaces'

/** Where a shortcut works: anywhere in the main window, in Chat mode, or on the rail's panels. */
export type ShortcutScope = 'global' | 'chat' | 'rail'

export const SHORTCUT_IDS = {
  commands: 'commands',
  files: 'files',
  viewNavigation: 'view-navigation',
  viewPlan: 'view-plan',
  viewImplementation: 'view-implementation',
  viewReview: 'view-review',
  chatMode: 'chat-mode',
  previousPlace: 'previous-place',
  save: 'save',
  tutorial: 'tutorial',
  chatHistory: 'chat-history',
  closePanel: 'close-panel',
} as const

export type ShortcutId = (typeof SHORTCUT_IDS)[keyof typeof SHORTCUT_IDS]

export const VIEW_SHORTCUT_IDS: Record<View, ShortcutId> = {
  navigation: SHORTCUT_IDS.viewNavigation,
  plan: SHORTCUT_IDS.viewPlan,
  implementation: SHORTCUT_IDS.viewImplementation,
  review: SHORTCUT_IDS.viewReview,
}

export interface Shortcut {
  id: ShortcutId
  keys: string
  label: string
  scope: ShortcutScope
}

/** Display copy for the shortcuts the handlers own (Toolbar, UnifiedSearch, PlaceSwitcher, ChatMode,
 * WorkspaceRail, TutorialDialog, nativeMenus). Tooltips, Welcome, Search, the tutorial and hints
 * read these so the labels never drift. */
export const SHORTCUTS: Shortcut[] = [
  { id: SHORTCUT_IDS.commands, keys: `${shiftMod}P`, label: 'Search commands', scope: 'global' },
  { id: SHORTCUT_IDS.files, keys: `${mod}P`, label: 'Search files', scope: 'global' },
  ...railViews.map((v, i): Shortcut => ({
    id: VIEW_SHORTCUT_IDS[v.id],
    keys: `${mod}${i + 1}`,
    label: `${v.label} view`,
    scope: 'global',
  })),
  {
    id: SHORTCUT_IDS.chatMode,
    keys: `${mod}${railViews.length + 1}`,
    label: 'Enter or leave Chat mode',
    scope: 'global',
  },
  {
    id: SHORTCUT_IDS.previousPlace,
    keys: PLACE_SWITCH_SHORTCUT,
    label: 'Switch project or worktree (hold to pick)',
    scope: 'global',
  },
  { id: SHORTCUT_IDS.save, keys: `${mod}S`, label: 'Save map configuration', scope: 'global' },
  { id: SHORTCUT_IDS.tutorial, keys: `${mod}/`, label: 'Tutorial and shortcuts', scope: 'global' },
  { id: SHORTCUT_IDS.chatHistory, keys: `${mod}K`, label: 'Switch chats', scope: 'chat' },
  { id: SHORTCUT_IDS.closePanel, keys: 'Esc', label: 'Close the open tool panel', scope: 'rail' },
]

export const SCOPE_LABELS: Record<ShortcutScope, string> = {
  global: 'Everywhere',
  chat: 'Chat mode',
  rail: 'Tool panels',
}

export function shortcutKeys(id: ShortcutId) {
  const found = SHORTCUTS.find((s) => s.id === id)
  if (!found) throw new Error(`Unknown shortcut ${id}`)
  return found.keys
}
