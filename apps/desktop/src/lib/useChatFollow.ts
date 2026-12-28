import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  followScroll,
  restoreFollow,
  rememberFollow,
  receiveReplies,
  type ReplyMarker,
} from './chatNavigation'

/** Longest a Jump to latest's smooth scroll is given before scrolling counts as the reader's. */
const JUMP_SETTLE_MS = 1000

/** Finish finite entrance animations inside `el` so layout reads see settled positions. */
export function finishAnimations(el: HTMLElement | null) {
  for (const animation of el?.getAnimations?.({ subtree: true }) ?? []) {
    if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish()
  }
}

export function useChatFollow(
  scope: string,
  boundary: string,
  replies: ReplyMarker[],
  contentKey: string,
) {
  const threadRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState(() => restoreFollow(scope, boundary, replies).state)
  const anchor = useRef<{ id: string; offset: number }>(undefined)
  const restoring = useRef(false)
  const writingRestore = useRef(false)
  const sawRestoreScroll = useRef(false)
  const restoreScrollTop = useRef<number>(undefined)
  const onRevealRef = useRef<() => void>(() => {})
  const clearRestore = () => {
    restoring.current = false
    restoreScrollTop.current = undefined
  }
  const restoreAnchor = (el: HTMLDivElement) => {
    if (!anchor.current) return
    const saved = anchor.current
    const entry = [...el.querySelectorAll<HTMLElement>('[data-chat-entry]')].find(
      (item) => item.dataset.chatEntry === saved.id,
    )
    if (!entry) {
      clearRestore()
      return
    }
    // A new workflow stage may have folded the section the reader was viewing.
    const section = entry.closest<HTMLDetailsElement>('details.simple-section')
    if (section) section.open = true
    const delta = entry.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset
    if (delta !== 0) {
      const before = el.scrollTop
      writingRestore.current = true
      sawRestoreScroll.current = false
      try {
        el.scrollTop += delta
      } finally {
        writingRestore.current = false
      }
      if (sawRestoreScroll.current) restoreScrollTop.current = undefined
      else if (el.scrollTop !== before) restoreScrollTop.current = el.scrollTop
    }
  }
  const current = useRef(state)
  const repliesKey = JSON.stringify(replies)
  const previous = useRef<{
    scope: string
    boundary: string
    repliesKey: string
    contentKey: string
  }>(undefined)
  // True from a Jump to latest until the smooth scroll lands or the reader takes over, so the
  // scroll events on the way down don't count as the reader leaving the bottom.
  const jumping = useRef(false)
  const jumpTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const settleJump = () => {
    if (!jumping.current) return
    jumping.current = false
    clearTimeout(jumpTimer.current)
    const el = threadRef.current
    if (el && current.current.following) el.scrollTop = el.scrollHeight
  }
  const update = (next: typeof state) => {
    current.current = next
    rememberFollow(scope, { boundary, state: next, anchor: anchor.current })
    setState(next)
  }
  const syncScroll = (el: HTMLDivElement) => {
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 70
    if (jumping.current) {
      if (!bottom) return
      jumping.current = false
      clearTimeout(jumpTimer.current)
    }
    if (bottom) anchor.current = undefined
    else {
      const top = el.getBoundingClientRect().top
      const entry = [...el.querySelectorAll<HTMLElement>('[data-chat-entry]')].find(
        (item) => item.getBoundingClientRect().bottom > top,
      )
      if (entry)
        anchor.current = {
          id: entry.dataset.chatEntry!,
          offset: entry.getBoundingClientRect().top - top,
        }
    }
    update(followScroll(current.current, bottom))
  }
  const jump = () => {
    clearRestore()
    anchor.current = undefined
    update(followScroll(current.current, true))
    const el = threadRef.current
    if (!el) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    jumping.current = !reduced
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
    // A cancelled or never-run smooth scroll must not leave the reader's scrolling ignored.
    clearTimeout(jumpTimer.current)
    if (!reduced) jumpTimer.current = setTimeout(settleJump, JUMP_SETTLE_MS)
  }
  useLayoutEffect(() => {
    const el = threadRef.current
    if (!el) return
    const takeOver = () => {
      jumping.current = false
      clearTimeout(jumpTimer.current)
      clearRestore()
    }
    el.addEventListener('wheel', takeOver, { passive: true })
    el.addEventListener('pointerdown', takeOver)
    el.addEventListener('keydown', takeOver)
    el.addEventListener('scrollend', settleJump)
    return () => {
      el.removeEventListener('wheel', takeOver)
      el.removeEventListener('pointerdown', takeOver)
      el.removeEventListener('keydown', takeOver)
      el.removeEventListener('scrollend', settleJump)
      clearTimeout(jumpTimer.current)
    }
  }, [])
  // Layout effects keep the bottom in place before the browser paints a new reply or scope.
  useLayoutEffect(() => {
    onRevealRef.current = () => {
      jumping.current = false
      clearTimeout(jumpTimer.current)
      clearRestore()
      const el = threadRef.current
      if (el) syncScroll(el)
    }
    const last = previous.current
    // Callers may rebuild the marker array on every render; only changed content needs layout.
    if (
      last?.scope === scope &&
      last.boundary === boundary &&
      last.repliesKey === repliesKey &&
      last.contentKey === contentKey
    )
      return
    const changed = last?.scope !== scope || last.boundary !== boundary
    previous.current = { scope, boundary, repliesKey, contentKey }
    if (changed) {
      jumping.current = false
      clearTimeout(jumpTimer.current)
      const saved = restoreFollow(scope, boundary, replies)
      anchor.current = saved.anchor
      restoring.current = !!saved.anchor
      restoreScrollTop.current = undefined
      update(saved.state)
    } else update(receiveReplies(current.current, replies))
    const el = threadRef.current
    // Finish entrance animations before measuring so returning chats don't drift by their offset.
    if (changed && el) finishAnimations(el)
    if (current.current.following) {
      anchor.current = undefined
      el?.scrollTo({ top: el.scrollHeight })
    } else if (el && anchor.current) {
      restoreAnchor(el)
    }
  })
  useLayoutEffect(() => {
    const el = threadRef.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      // Apply the first panel measurement before paint, including when switching projects.
      if (restoring.current) restoreAnchor(el)
      else if (current.current.following && !jumping.current) el.scrollTop = el.scrollHeight
    })
    // Observe content changes (disclosures and drawer resizing) as well as panel resizing.
    observer.observe(el)
    for (const child of el.children) observer.observe(child)
    return () => observer.disconnect()
  }, [contentKey])
  const onReveal = useCallback(() => onRevealRef.current(), [])
  return {
    threadRef,
    following: state.following,
    unread: state.unread,
    jump,
    onReveal,
    onScroll: () => {
      const el = threadRef.current
      if (!el) return
      if (writingRestore.current) {
        sawRestoreScroll.current = true
        return
      }
      if (restoring.current) {
        if (
          restoreScrollTop.current !== undefined &&
          Math.abs(el.scrollTop - restoreScrollTop.current) < 1
        ) {
          restoreScrollTop.current = undefined
          return
        }
        clearRestore()
      }
      syncScroll(el)
    },
  }
}
