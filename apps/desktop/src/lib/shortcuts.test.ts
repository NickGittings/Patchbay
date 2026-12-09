import { describe, expect, it, vi } from 'vitest'

vi.mock('../store', () => ({ useStore: { getState: () => ({}), setState: () => {} } }))
const { SHORTCUT_IDS, SHORTCUTS, shortcutKeys } = await import('./shortcuts')

describe('shortcut registry', () => {
  it('gives every shortcut a unique id and covers every named id', () => {
    const ids = SHORTCUTS.map((s) => s.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(ids)).toEqual(new Set(Object.values(SHORTCUT_IDS)))
  })

  it('never binds one key combination twice in a scope', () => {
    const seen = new Set<string>()
    for (const s of SHORTCUTS) {
      const key = `${s.scope}:${s.keys}`
      expect(seen.has(key), key).toBe(false)
      seen.add(key)
    }
  })

  it('numbers the views before Chat mode', () => {
    expect(shortcutKeys(SHORTCUT_IDS.viewNavigation).endsWith('1')).toBe(true)
    expect(shortcutKeys(SHORTCUT_IDS.chatMode).endsWith('5')).toBe(true)
  })
})
