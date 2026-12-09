import { describe, expect, it } from 'vitest'
import { collapseDiff, lineDiff } from './textDiff'

const render = (before: string, after: string) =>
  lineDiff(before, after).map((l) => `${{ same: ' ', add: '+', remove: '-' }[l.kind]}${l.text}`)

describe('lineDiff', () => {
  it('shows only what changed between shared lines', () => {
    expect(render('a\nb\nc', 'a\nB\nc')).toEqual([' a', '-b', '+B', ' c'])
    expect(render('a\nc', 'a\nb\nc')).toEqual([' a', '+b', ' c'])
  })
  it('treats a new file as all additions', () => {
    expect(render('', 'x\ny')).toEqual(['+x', '+y'])
  })
  it('rebuilds both sides exactly', () => {
    const before = 'one\ntwo\nthree\nfour\nfive'
    const after = 'zero\none\nthree\nFOUR\nfive\nsix'
    const lines = lineDiff(before, after)
    const side = (skip: string) =>
      lines
        .filter((l) => l.kind !== skip)
        .map((l) => l.text)
        .join('\n')
    expect(side('add')).toBe(before)
    expect(side('remove')).toBe(after)
  })
  it('collapses unchanged runs so deep edits stay visible', () => {
    const before = Array.from({ length: 2500 }, (_, i) => `line ${i}`).join('\n')
    const after = `${before}\nadded at bottom`
    const rows = collapseDiff(lineDiff(before, after), 2)
    expect(rows[0]).toEqual({ kind: 'skip', count: 2498 })
    expect(rows[rows.length - 1]).toEqual({ kind: 'add', text: 'added at bottom' })
    expect(rows.length).toBe(4)
  })
})
