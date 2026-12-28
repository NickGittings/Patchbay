import type { NotificationLink, NotificationToast, ToastPosition } from '../types'
import type { Notice } from './notificationHistory'

/** A link as one line of the toast's combined text: its heading, then its message. */
const linkText = (entry: NotificationLink) =>
  [entry.heading, entry.message].filter(Boolean).join(' — ')

/** Distinct key for toast merging: wake offers stay separate from their session's regular alerts. */
const notificationLinkKey = (entry: NotificationLink) =>
  entry.limit ? `limit\0${entry.limit}` : entry.sid

export const matchesNotificationSession = (entry: NotificationLink, sid: string, limit?: string) =>
  entry.sid === sid && (limit === undefined ? !entry.limit : entry.limit === limit)

export function mergeNotificationToast(
  current: NotificationToast | null,
  incoming: NotificationToast | null,
): NotificationToast | null {
  if (!incoming) return null
  if (!current?.sessions.length) {
    // A notice without links (a usage warning, a native hint) stays above the links that follow.
    if (!current || !incoming.sessions.length || incoming.notice) return incoming
    return {
      ...incoming,
      kind: current.kind,
      heading: current.heading,
      notice: current.notice ?? current.message,
      ...(current.noticeId ? { noticeId: current.noticeId } : {}),
    }
  }
  // A notice without links stays above the unread agent links until explicitly dismissed.
  if (!incoming.sessions.length) {
    const links = current.sessions.every((entry) => entry.message !== undefined)
      ? current.sessions.map(linkText).join('\n')
      : current.message
    return {
      ...(incoming.kind ? { kind: incoming.kind } : {}),
      ...(incoming.heading ? { heading: incoming.heading } : {}),
      notice: incoming.notice ?? incoming.message,
      ...(incoming.noticeId ? { noticeId: incoming.noticeId } : {}),
      message: links,
      sessions: current.sessions,
    }
  }
  const sessions = new Map(
    current.sessions.map((entry) => [
      notificationLinkKey(entry),
      { ...entry, message: entry.message ?? current.message },
    ]),
  )
  for (const entry of incoming.sessions)
    sessions.set(notificationLinkKey(entry), {
      ...entry,
      message: entry.message ?? incoming.message,
    })
  const entries = [...sessions.values()]
  const notice = incoming.notice ?? current.notice
  const noticeId = incoming.notice ? incoming.noticeId : current.noticeId
  return {
    ...(notice ? { notice } : {}),
    ...(noticeId ? { noticeId } : {}),
    ...((incoming.kind ?? current.kind) ? { kind: incoming.kind ?? current.kind } : {}),
    ...((incoming.heading ?? current.heading)
      ? { heading: incoming.heading ?? current.heading }
      : {}),
    message: entries.map(linkText).join('\n'),
    sessions: entries,
  }
}

export function removeNotificationSession(
  current: NotificationToast | null,
  sid: string,
  limit?: string,
): NotificationToast | null {
  if (!current?.sessions.some((entry) => matchesNotificationSession(entry, sid, limit)))
    return current
  const sessions = current.sessions.filter(
    (entry) => !matchesNotificationSession(entry, sid, limit),
  )
  return sessions.length
    ? {
        ...current,
        message: sessions
          .map((entry) => (entry.message === undefined ? current.message : linkText(entry)))
          .join('\n'),
        sessions,
      }
    : current.notice
      ? {
          message: current.notice,
          sessions: [],
          ...(current.noticeId ? { noticeId: current.noticeId } : {}),
          ...(current.kind ? { kind: current.kind } : {}),
          ...(current.heading ? { heading: current.heading } : {}),
        }
      : null
}

export function removeNotificationNotice(
  current: NotificationToast | null,
  id: string,
): NotificationToast | null {
  if (current?.noticeId !== id) return current
  return current.sessions.length ? { message: current.message, sessions: current.sessions } : null
}

/** The link's label or message: name the project only when it isn't the active one. */
export function notificationLinkLabel(link: NotificationLink, activeProjectId: string | null) {
  return link.project && link.project.id !== activeProjectId
    ? `${link.label} · ${link.project.name}`
    : link.label
}

/** Visible toast cards: one per notice or link, newest last, at most `max`. */
export function addToastCards(
  cards: Notice[],
  incoming: Notice[],
  max = MAX_TOAST_CARDS,
): Notice[] {
  const ids = new Set(incoming.map((card) => card.id))
  return [...cards.filter((card) => !ids.has(card.id)), ...incoming].slice(-max)
}

export function removeToastCards(cards: Notice[], drop: (card: Notice) => boolean): Notice[] {
  return cards.some(drop) ? cards.filter((card) => !drop(card)) : cards
}

export const MAX_TOAST_CARDS = 5

/** The corner toast cards use; `auto` moves them to the top in Chat so the composer stays clear. */
export function toastPlacement(
  position: ToastPosition,
  chat: boolean,
): Exclude<ToastPosition, 'auto'> {
  if (position !== 'auto') return position
  return chat ? 'top-right' : 'bottom-right'
}
