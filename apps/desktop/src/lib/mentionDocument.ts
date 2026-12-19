import { Schema, type Node } from 'prosemirror-model'
import type { Mention, SimpleUi } from './simpleUi'

export type MentionIdentity = Pick<Mention, 'id' | 'token' | 'kind'>
type Draft = Pick<SimpleUi, 'draft' | 'mentions'>

// A single multiline field. Each mention occupies one editor position, regardless
// of the length of its visible title or the token saved in the draft.
const schema = new Schema({
  nodes: {
    doc: { content: 'inline*', whitespace: 'pre' },
    text: { group: 'inline' },
    mention: {
      inline: true,
      group: 'inline',
      selectable: false,
      attrs: { id: {}, token: {}, kind: { default: null } },
      leafText: (node) => node.attrs.token,
      toDOM: (node) => ['span', node.attrs.token],
    },
  },
})

export function mentionNode({ id, token, kind }: MentionIdentity) {
  return schema.node('mention', { id, token, kind: kind ?? null })
}

export function editorDoc({ draft, mentions }: Draft) {
  const nodes: Node[] = []
  let at = 0
  for (const m of [...mentions].sort((a, b) => a.start - b.start)) {
    if (m.start < at || m.end > draft.length || !m.token || draft.slice(m.start, m.end) !== m.token)
      continue
    if (m.start > at) nodes.push(schema.text(draft.slice(at, m.start)))
    nodes.push(mentionNode(m))
    at = m.end
  }
  if (at < draft.length) nodes.push(schema.text(draft.slice(at)))
  return schema.node('doc', null, nodes)
}

export function editorDraft(doc: Node): Draft {
  let draft = ''
  const mentions: Mention[] = []
  doc.forEach((node) => {
    if (node.isText) draft += node.text
    else {
      const { id, token, kind } = node.attrs
      const start = draft.length
      draft += token
      mentions.push({ id, token, start, end: draft.length, ...(kind ? { kind } : {}) })
    }
  })
  return { draft, mentions }
}

export function editorPosition(doc: Node, offset: number) {
  let pos = offset
  doc.forEach((node, index) => {
    if (!node.isText && index < pos) pos = Math.max(index + 1, pos - node.attrs.token.length + 1)
  })
  return Math.max(0, Math.min(doc.content.size, pos))
}

export function draftOffset(doc: Node, position: number) {
  return doc.textBetween(0, position).length
}
