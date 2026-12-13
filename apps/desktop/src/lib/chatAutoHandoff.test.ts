import { expect, test } from 'vitest'
import type { SessionState } from '../types'
import { chatAutoHandoff } from './chatAutoHandoff'

const busy = {
  running: true,
  generation: 1,
  status: { agent: { state: 'working', authoritative: true, sinceMs: 1 } },
} as unknown as SessionState
const lead = { id: 'lead', name: 'Lead', session: busy }

test('a busy lead holds up the handoff only where it works', () => {
  expect(chatAutoHandoff({}, lead, true)?.message).toBe(
    'Wait for Lead’s turn to finish before handing off to Auto.',
  )
  expect(chatAutoHandoff({}, lead, true, true)).toBeUndefined()
})

test('a replacement waiting on a forgotten lead asks for a message', () => {
  expect(
    chatAutoHandoff({ coordinationReset: true } as never, undefined, true, false, true),
  ).toEqual({
    message: 'Send a message to restore the lead before handing off to Auto.',
    composer: true,
  })
})

test('messages queued for a lead working elsewhere leave another worktree free', () => {
  expect(chatAutoHandoff({ queued: true } as never, lead, true)?.queued).toBe(true)
  expect(chatAutoHandoff({ queued: true } as never, lead, true, true)).toBeUndefined()
  // A pending send or a lost connection still waits, wherever the agent works.
  expect(chatAutoHandoff({ pendingAction: true } as never, lead, true, true)?.message).toBe(
    'Wait for the Chat message or agent request to finish.',
  )
})
