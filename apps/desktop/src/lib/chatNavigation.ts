export interface ReplyMarker {
  id: string
  atMs: number
}
export function chatReplyId(reply: { sessionId: string; generation: number; sequence: number }) {
  return JSON.stringify([reply.sessionId, reply.generation, reply.sequence])
}
export interface ChatFollow {
  following: boolean
  unread: number
  sinceMs: number
  seen: Set<string>
}
export function initialFollow(replies: ReplyMarker[], now = Date.now()): ChatFollow {
  return { following: true, unread: 0, sinceMs: now, seen: new Set(replies.map((r) => r.id)) }
}
export function receiveReplies(state: ChatFollow, replies: ReplyMarker[]): ChatFollow {
  const fresh = replies.filter((r) => !state.seen.has(r.id) && r.atMs >= state.sinceMs)
  return {
    ...state,
    unread: state.following ? 0 : state.unread + fresh.length,
    seen: new Set([...state.seen, ...replies.map((r) => r.id)]),
  }
}
export function followScroll(state: ChatFollow, atBottom: boolean): ChatFollow {
  return { ...state, following: atBottom, unread: atBottom ? 0 : state.unread }
}

interface ReadingPosition {
  boundary: string
  state: ChatFollow
  anchor?: { id: string; offset: number }
}
const positions = new Map<string, ReadingPosition>()
export function rememberFollow(scope: string, position: ReadingPosition) {
  positions.set(scope, position)
}
export function restoreFollow(
  scope: string,
  boundary: string,
  replies: ReplyMarker[],
): ReadingPosition {
  const saved = positions.get(scope)
  return saved?.boundary === boundary
    ? { ...saved, state: receiveReplies(saved.state, replies) }
    : { boundary, state: initialFollow(replies) }
}
export function forgetFollow(scope: string) {
  positions.delete(scope)
}
