import { usageResumeOf } from './usageResume'
import { create } from 'zustand'
import type { SessionState } from '../types'
import { savedBackups } from './agentBackups'

/** Prompts an agent that waited out its limit, in the conversation it already has. */
export const CONTINUE_PROMPT =
  'Your usage limit has reset. Continue the task you were working on from where you stopped. Check the current state of the worktree first, since files may have changed.'

/** What Patchbay is doing about agents that stopped at a usage limit, by `limitKey`. */
export const useLimits = create<{
  /** Switches under way. */
  busy: Record<string, true>
  /** When automatic mode continues an agent it kept waiting. */
  waits: Record<string, number>
  /** Automatic handling that ended without a replacement, and why; the user decides. */
  failed: Record<string, string>
  /** Stops already answered, whose stopped session may stay listed. */
  done: Record<string, true>
  /** The preset taking over from each session, until it runs, so no reviewer beside it does too. */
  reserved: Record<string, string>
}>(() => ({ busy: {}, waits: {}, failed: {}, done: {}, reserved: {} }))

/** One stop of one run of a session, so each is handled once. */
export const limitKey = (sid: string, session: Pick<SessionState, 'generation' | 'status'>) =>
  JSON.stringify([sid, session.generation ?? null, session.status?.agent?.limitStoppedMs ?? null])

let followingSince: number | undefined
export const setLimitsFollowed = (sinceMs: number | undefined) => {
  followingSince = sinceMs
}

/** Whether the agent is gone: nothing Patchbay does by itself may bring its work back. */
export const limitClosed = (session: Pick<SessionState, 'running' | 'status'>) =>
  !session.running && !!session.status?.stopped

/**
 * Whether automatic mode is dealing with this stop, or about to. A stop from before Patchbay
 * started is the user's to answer: they may have seen it and chosen to leave it. So is one whose
 * agent they stopped.
 */
export function limitPending(
  sid: string,
  session: Pick<SessionState, 'generation' | 'status' | 'running'>,
) {
  const stoppedMs = session.status?.agent?.limitStoppedMs
  const key = limitKey(sid, session)
  const { busy, waits, failed, done } = useLimits.getState()
  if (usageResumeOf(key) || stoppedMs == null || failed[key] || done[key]) return false
  // A switch under way stops the agent itself.
  if (busy[key]) return true
  if (limitClosed(session)) return false
  if (waits[key]) return true
  return (
    savedBackups().mode === 'auto' && followingSince !== undefined && stoppedMs >= followingSince
  )
}
