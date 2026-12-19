import { expect, test } from 'vitest'
import { EditorState } from 'prosemirror-state'
import { draftOffset, editorDoc, editorDraft, editorPosition } from './mentionDocument'

const saved = {
  draft: '🙂 @abc\n@abc!',
  mentions: [
    { id: 'one', kind: 'story' as const, token: '@abc', start: 3, end: 7 },
    { id: 'two', token: '@abc', start: 8, end: 12 },
  ],
}

test('draft tokens round-trip as atomic mentions even with identical labels and reversed insertion order', () => {
  const doc = editorDoc({ ...saved, mentions: [...saved.mentions].reverse() })
  expect(editorDraft(doc)).toEqual(saved)
  expect(doc.content.size).toBe(7)
  for (let i = 0; i <= 7; i++) expect(editorPosition(doc, draftOffset(doc, i))).toBe(i)
  expect(draftOffset(doc, 4)).toBe(7)
})

test('editing beside a capsule preserves its identity and deleting it shifts later references', () => {
  const state = EditorState.create({ doc: editorDoc(saved) })
  const tr = state.tr.insertText(',', 4)
  expect(editorDraft(tr.doc).mentions[0]).toEqual(saved.mentions[0])
  expect(editorDraft(tr.delete(3, 4).doc)).toEqual({
    draft: '🙂 ,\n@abc!',
    mentions: [{ id: 'two', token: '@abc', start: 5, end: 9 }],
  })
})

test('literal and stale tokens stay plain text', () => {
  expect(editorDraft(editorDoc({ ...saved, draft: '🙂 @xyz\n@def!' })).mentions).toEqual([])
})
