import { shallow } from 'zustand/shallow'
import type { SessionState } from '../types'

type Sessions = Record<string, SessionState>
type Settled = Record<string, Omit<SessionState, 'activity' | 'progress'>>
let previous: Sessions = {}
let settled: Settled = {}

/** Share one projection across subscribers, preserving references through tool events. */
export function settledSessions(sessions: Sessions): Settled {
  if (sessions === previous) return settled
  let next = settled
  for (const id of Object.keys(sessions)) {
    if (sessions[id] === previous[id]) continue
    const { activity: _activity, progress: _progress, ...value } = sessions[id]
    if (shallow(value, settled[id])) continue
    if (next === settled) next = { ...settled }
    next[id] = value
  }
  for (const id of Object.keys(previous)) {
    if (id in sessions) continue
    if (next === settled) next = { ...settled }
    delete next[id]
  }
  previous = sessions
  settled = next
  return settled
}
