/** IDs and percentage constraints shared by Navigation's layouts. */
export const NAVIGATION_LAYOUT = 'App-1'
export const CHAT_LAYOUT = 'App-simple'
/** Where Navigation's collapsible panels remember their open sizes, in the project's `panels`. */
export const PANEL_OPEN_SIZES = 'App-open'
export const CHAT_OPEN_SIZES = 'App-simple-open'
export const CHAT_PANEL = 'App-simple-chat'
/** The Hierarchy panel older Navigation layouts still name. */
export const HIERARCHY_PANEL = 'App-pane-1'
export const CANVAS_PANEL = 'App-pane-2'
export const INSPECTOR_PANEL = 'App-pane-5'
export const CHAT_DEFAULT_SIZE = 35
/**
 * Chat's width bounds, like a split view's inspector: wide enough for the composer's controls, and
 * no wider than its centered reading column (46rem plus the thread's 1.25rem padding each side), so
 * the text moves with the divider instead of resting mid-panel while the panel keeps growing.
 */
export const CHAT_MIN_WIDTH = '28rem'
export const CHAT_MAX_WIDTH = '48.5rem'
/** The map keeps at least this much when a panel opens beside it. */
export const CANVAS_MIN_SIZE = 20

/** Convert a panel bound (percentage number, `%`, `px`, or `rem`) to a percentage of `axisSize`. */
export function panelBoundPercent(
  bound: number | string | undefined,
  axisSize: number,
  rootFontSize = 16,
): number | undefined {
  if (bound === undefined) return undefined
  if (typeof bound === 'number') return bound
  const match = /^([0-9]*\.?[0-9]+)(%|px|rem)$/.exec(bound.trim())
  if (!match) return undefined
  const value = Number(match[1])
  if (match[2] === '%') return value
  if (axisSize <= 0) return undefined
  const pixels = match[2] === 'rem' ? value * rootFontSize : value
  return Math.min(100, (pixels / axisSize) * 100)
}

/** The Inspector now lives beside the editor; reclaim its old slot in Navigation layouts. */
export function withoutInspector(layout: Record<string, number> | undefined) {
  if (!layout || !Object.hasOwn(layout, INSPECTOR_PANEL)) return layout
  const { [INSPECTOR_PANEL]: inspector, ...rest } = layout
  return { ...rest, [CANVAS_PANEL]: (rest[CANVAS_PANEL] ?? 0) + inspector }
}

/** Collapse a panel into a specific sibling without changing the other panels' sizes. */
export function collapsedInto(layout: Record<string, number>, id: string, fill: string) {
  if (!Object.hasOwn(layout, id) || !Object.hasOwn(layout, fill)) return undefined
  return { ...layout, [id]: 0, [fill]: layout[fill] + layout[id] }
}

/** Open a panel using only the space a specific sibling can spare above its own minimum. */
export function expandedFrom(
  layout: Record<string, number>,
  id: string,
  fill: string,
  size: number,
  minSize = 0,
  fillMinSize = CANVAS_MIN_SIZE,
) {
  if (!Object.hasOwn(layout, id) || !Object.hasOwn(layout, fill)) return undefined
  const spare = Math.max(layout[fill] - fillMinSize, 0)
  // Let the panel API redistribute siblings if the canvas cannot supply the minimum.
  if (layout[id] + spare < minSize) return undefined
  const delta = Math.min(Math.max(Math.max(size, minSize) - layout[id], 0), spare)
  return { ...layout, [id]: layout[id] + delta, [fill]: layout[fill] - delta }
}
