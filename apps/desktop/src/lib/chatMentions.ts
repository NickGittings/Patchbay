import type { Mention } from './simpleUi'

export const CHAT_EDITOR_CLASS = 'simple-editor'

/** Keyboard actions for a component popup; composition and modifier handling stay at the input. */
export function mentionKey(key: string, index: number, count: number) {
  if (!count) return
  if (key === 'Escape') return { index, dismissed: true }
  if (key === 'ArrowDown') return { index: (index + 1) % count, dismissed: false }
  if (key === 'ArrowUp') return { index: (index + count - 1) % count, dismissed: false }
}

/** Text typed beside a capsule must never complete its hidden token again. */
export function mentionQuery(draft: string, caret: number, mentions: readonly Mention[]) {
  const query = draft.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/)
  if (!query) return null
  const start = caret - query[1].length - 1
  return mentions.some((m) => m.start < caret && m.end > start) ? null : query
}
