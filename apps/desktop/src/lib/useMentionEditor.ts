import { useLayoutEffect, useRef, type RefObject } from 'react'
import { EditorView, type NodeViewConstructor } from 'prosemirror-view'
import { EditorState, TextSelection } from 'prosemirror-state'
import { history, redo, undo, closeHistory } from 'prosemirror-history'
import { keymap } from 'prosemirror-keymap'
import { deleteSelection, selectAll } from 'prosemirror-commands'
import 'prosemirror-view/style/prosemirror.css'
import { withImages } from './simpleComposer'
import { useStore } from '../store'
import { EMPTY_SIMPLE_UI, useSimpleUi, type SimpleUi, type Mention } from './simpleUi'
import { draftOffset, editorDoc, editorDraft, editorPosition, mentionNode } from './mentionDocument'

const capsule: NodeViewConstructor = (node, view, getPos) => {
  const { id, kind } = node.attrs
  const dom = document.createElement('button')
  dom.type = 'button'
  dom.className = 'simple-mention'
  dom.contentEditable = 'false'
  const render = () => {
    const { stories, nodes } = useStore.getState()
    const story = kind === 'story' ? stories.find((s) => s.id === id) : undefined
    const title =
      kind === 'story' ? (story?.title ?? id) : (nodes.find((n) => n.id === id)?.data.name ?? id)
    dom.setAttribute('aria-label', 'Remove ' + title)
    dom.replaceChildren()
    if (kind === 'story') {
      const dot = document.createElement('i')
      dot.className = 'story-dot ' + (story?.kind ?? 'story')
      dom.append(dot)
    }
    dom.append(title + ' ×')
  }
  render()
  const unsubscribe = useStore.subscribe((s, prev) => {
    if (kind === 'story' ? s.stories !== prev.stories : s.nodes !== prev.nodes) render()
  })
  dom.onmousedown = (e) => e.preventDefault()
  dom.onclick = () => {
    const at = getPos()
    if (at === undefined) return
    view.dispatch(view.state.tr.delete(at, at + 1))
    view.focus()
  }
  return { dom, destroy: unsubscribe, stopEvent: () => true, ignoreMutation: () => true }
}

const plugins = [
  history(),
  keymap({
    Backspace: deleteSelection,
    Delete: deleteSelection,
    'Mod-z': undo,
    'Mod-y': redo,
    'Shift-Mod-z': redo,
    'Mod-a': selectAll,
  }),
]

function initialState(doc: ReturnType<typeof editorDoc>) {
  return EditorState.create({
    doc,
    plugins,
    selection: TextSelection.create(doc, doc.content.size),
  })
}

export function useMentionEditor(
  input: RefObject<HTMLDivElement | null>,
  scope: string,
  { draft, mentions }: SimpleUi,
  setCaret: (offset: number) => void,
) {
  const editor = useRef<EditorView | null>(null)
  useLayoutEffect(() => {
    const initial = useSimpleUi.getState().worktrees[scope] ?? EMPTY_SIMPLE_UI
    const view = new EditorView(
      { mount: input.current! },
      {
        state: initialState(editorDoc(initial)),
        nodeViews: { mention: capsule },
        handlePaste(view, event) {
          const text = event.clipboardData?.getData('text/plain')
          if (text)
            view.dispatch(view.state.tr.insertText(text.replace(/\r\n?/g, '\n')).scrollIntoView())
          return true
        },
        dispatchTransaction(tr) {
          const state = view.state.apply(tr)
          view.updateState(state)
          setCaret(draftOffset(state.doc, state.selection.from))
          if (tr.docChanged) useSimpleUi.getState().patch(scope, editorDraft(state.doc))
        },
      },
    )
    editor.current = view
    setCaret(initial.draft.length)
    return () => {
      editor.current = null
      view.destroy()
    }
  }, [scope, input, setCaret])
  // Replacing a draft (send, restore, switch chat) starts a fresh undo history.
  useLayoutEffect(() => {
    const view = editor.current!
    const doc = editorDoc({ draft, mentions })
    if (view.state.doc.eq(doc)) return
    view.updateState(initialState(doc))
    setCaret(draft.length)
  }, [draft, mentions, setCaret])

  function insertMention(
    start: number,
    end: number,
    mention: Pick<Mention, 'id' | 'kind' | 'token'>,
  ) {
    const view = editor.current!
    const { doc, tr } = view.state
    const from = editorPosition(doc, start)
    closeHistory(tr).replaceWith(from, editorPosition(doc, end), mentionNode(mention))
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, from + 1)).scrollIntoView())
    view.dispatch(closeHistory(view.state.tr))
    view.focus()
  }
  return { editor, insertMention }
}

export function insertImages(view: EditorView, draft: string, paths: string[]) {
  const pos = view.state.selection.from
  const at = draftOffset(view.state.doc, pos)
  const next = withImages(draft, at, paths)
  const inserted = next.draft.slice(at, at + next.draft.length - draft.length)
  const tr = view.state.tr.insertText(inserted, pos, pos)
  view.dispatch(
    tr.setSelection(TextSelection.create(tr.doc, pos + next.caret - at)).scrollIntoView(),
  )
}
