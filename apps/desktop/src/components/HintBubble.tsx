import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import { SHORTCUT_IDS, VIEW_SHORTCUT_IDS, shortcutKeys } from '../lib/shortcuts'
import { railViews } from '../lib/rail'
import {
  dismissHint,
  hasOtherPlace,
  HINT_BUSY_SELECTOR,
  HINTS,
  nextHint,
  openTutorial,
  placeHint,
  useHints,
  type HintId,
  type HintSide,
} from '../lib/onboarding'

const COPY: Record<HintId, { side: HintSide; body: ReactNode }> = {
  rail: {
    side: 'right',
    body: (
      <>
        Switch views with <kbd>{shortcutKeys(SHORTCUT_IDS.viewNavigation)}</kbd>–
        <kbd>{shortcutKeys(VIEW_SHORTCUT_IDS[railViews[railViews.length - 1].id])}</kbd>. Chat mode
        runs the same work as one conversation: <kbd>{shortcutKeys(SHORTCUT_IDS.chatMode)}</kbd>.
      </>
    ),
  },
  chat: {
    side: 'above',
    body: (
      <>
        Ask the lead to plan, build, review, fix or merge, or to queue Auto runs that do all of it.
        The Full views stay one key away (<kbd>{shortcutKeys(SHORTCUT_IDS.viewNavigation)}</kbd>),
        and <kbd>{shortcutKeys(SHORTCUT_IDS.chatHistory)}</kbd> switches chats.
      </>
    ),
  },
  places: {
    side: 'below',
    body: (
      <>
        <kbd>{shortcutKeys(SHORTCUT_IDS.previousPlace)}</kbd> jumps back to the previous project or
        worktree. Keep holding to pick another.
      </>
    ),
  },
}

/** Where the bubble sits beside its anchor, or null while the anchor isn't on screen. */
function place(id: HintId, selector: string, side: HintSide): CSSProperties | null {
  if (id === 'rail' && document.querySelector('.utility-panel')) return null
  const rect = document.querySelector(selector)?.getBoundingClientRect()
  if (!rect) return null
  return placeHint(rect, side, { width: window.innerWidth, height: window.innerHeight })
}

const uiBusy = () => !!document.querySelector(HINT_BUSY_SELECTOR)

/** One first-use hint at a time, beside the part of the window it's about. */
export default function HintBubble() {
  const { project, chatMode, places } = useStore(
    useShallow((s) => ({
      project: !!s.project && !s.restoring,
      chatMode: s.chatMode,
      places: hasOtherPlace(s),
    })),
  )
  const seen = useHints((s) => s.seen)
  const enabled = useHints((s) => s.enabled)
  const candidate = nextHint({ project, chatMode, places, busy: false }, seen, enabled)
  const [layout, setLayout] = useState<{ id: HintId; style: CSSProperties } | null>(null)
  useEffect(() => {
    if (!candidate) return
    const update = () => {
      const id = nextHint({ project, chatMode, places, busy: uiBusy() }, seen, enabled)
      const style = id && place(id, HINTS.find((h) => h.id === id)!.anchor, COPY[id].side)
      setLayout((old) => {
        if (!id || !style) return null
        // Keep the same object while nothing moved, so the poll doesn't re-render.
        if (old?.id === id && JSON.stringify(old.style) === JSON.stringify(style)) return old
        return { id, style }
      })
    }
    update()
    // Anchors mount, move and resize with panels and dialogs; a light poll follows them.
    const timer = setInterval(update, 500)
    window.addEventListener('resize', update)
    return () => {
      clearInterval(timer)
      window.removeEventListener('resize', update)
    }
  }, [candidate, project, chatMode, places, seen, enabled])
  if (!candidate || !layout || layout.id !== candidate) return null
  const { id, style } = layout
  const tab = HINTS.find((h) => h.id === id)!.tab
  return createPortal(
    <div className="hint-bubble" data-side={COPY[id].side} style={style} role="status">
      <p>{COPY[id].body}</p>
      <div className="hint-bubble-actions">
        <button
          onClick={() => {
            dismissHint(id)
            openTutorial(tab)
          }}
        >
          Learn more
        </button>
        <button className="primary" onClick={() => dismissHint(id)}>
          Got it
        </button>
      </div>
    </div>,
    document.body,
  )
}
