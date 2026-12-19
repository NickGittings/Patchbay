export interface MentionPlacement {
  left: number
  top: number
  maxHeight: number
  placement: 'above' | 'below'
}

const GAP = 6
const EDGE = 4
/** Tallest the list grows: seven 28px rows and its padding. */
export const MENTION_MAX_HEIGHT = 7 * 28 + 8

/**
 * Places the mention popover over the line holding the `@`: above it when it fits there,
 * otherwise below when it fits, otherwise on the roomier side with its height capped to that room.
 * It stays inside the composer horizontally. Coordinates are relative to the popover's positioning
 * box; `bounds.top` and `bounds.bottom` are the clipping ancestor's edges in the same space.
 * `popover.height` is the list's natural height, before any cap.
 */
export function placeMention({
  caret,
  lineHeight,
  popover,
  bounds,
}: {
  caret: { left: number; top: number }
  lineHeight: number
  popover: { width: number; height: number }
  bounds: { width: number; top: number; bottom: number }
}): MentionPlacement {
  const height = Math.min(popover.height, MENTION_MAX_HEIGHT)
  const roomAbove = caret.top - GAP - EDGE - bounds.top
  const belowTop = caret.top + lineHeight + GAP
  const roomBelow = bounds.bottom - EDGE - belowTop
  const placement =
    roomAbove >= height || (roomBelow < height && roomAbove >= roomBelow) ? 'above' : 'below'
  const maxHeight = Math.max(0, Math.min(height, placement === 'above' ? roomAbove : roomBelow))
  const maxLeft = Math.max(0, bounds.width - popover.width)
  return {
    left: Math.min(Math.max(0, caret.left - EDGE), maxLeft),
    top: placement === 'above' ? caret.top - GAP - maxHeight : belowTop,
    maxHeight,
    placement,
  }
}

/** The nearest ancestor that clips overflow, whose top edge limits room above the popover. */
export function clippingAncestor(element: HTMLElement) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (getComputedStyle(node).overflowY !== 'visible') return node
  }
  return document.documentElement
}

export function samePlacement(a: MentionPlacement | undefined, b: MentionPlacement) {
  return (
    !!a &&
    a.left === b.left &&
    a.top === b.top &&
    a.maxHeight === b.maxHeight &&
    a.placement === b.placement
  )
}
