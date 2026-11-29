import { terminalDetach } from './ipc'

/**
 * Writes holding this window's terminal authority, per session (`withTerminalAuthority`). This
 * window has one viewer per session, so the first of two overlapping holds to end, or a viewer
 * hidden meanwhile, would otherwise hand authority back while the other still writes.
 */
export const authorityHolds = new Map<string, number>()
/** Hand back this window's authority for `sid` unless a write still holds it. */
export const detachViewer = (sid: string) =>
  authorityHolds.has(sid) ? Promise.resolve() : terminalDetach(sid)
