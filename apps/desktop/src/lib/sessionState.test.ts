import { expect, test } from 'vitest'
import type { TerminalSnapshot } from '../types'
import { sessionFromSnapshot } from './sessionState'

const snapshot = (generation: number, running: boolean) =>
  ({
    generation,
    running,
    startedMs: generation,
    exitedMs: running ? null : generation + 1,
    exitCode: running ? null : 1,
    status: {},
    notice: null,
    truncated: false,
  }) as unknown as TerminalSnapshot

test('a listing marks only the run it lists interrupted', () => {
  const record = { interrupted: true, snapshot: snapshot(2, false) }
  expect(sessionFromSnapshot(undefined, snapshot(2, false), record).interrupted).toBe(true)
  // A reviewer relaunched after that listing is a newer, running run.
  expect(sessionFromSnapshot(undefined, snapshot(3, true), record).interrupted).toBeUndefined()
  expect(
    sessionFromSnapshot(undefined, snapshot(2, false), { interrupted: true, snapshot: null })
      .interrupted,
  ).toBeUndefined()
})

test('bootstrap readiness belongs to the snapshot generation', () => {
  const previous = sessionFromSnapshot(
    undefined,
    { ...snapshot(1, true), chatStartup: 'ready' },
    undefined,
  )
  expect(previous.chatStartup).toBe('ready')
  expect(
    sessionFromSnapshot(previous, { ...snapshot(2, true), chatStartup: 'pending' }, undefined)
      .chatStartup,
  ).toBe('pending')
  expect(sessionFromSnapshot(previous, snapshot(3, true), undefined).chatStartup).toBeUndefined()
})

test('progress comes from the snapshot and merges with live progress of the same run', () => {
  const entry = (turn: string, explore: number) => ({
    turn,
    counts: { explore, edit: 0, command: 0, task: 0, other: 0 },
    failed: 0,
    plan: null,
  })
  const first = sessionFromSnapshot(
    undefined,
    { ...snapshot(1, true), progress: [entry('a', 2)] },
    undefined,
  )
  expect(first.progress).toEqual([entry('a', 2)])
  // A live entry newer than the snapshot's stays.
  const live = { ...first, progress: [entry('a', 5)] }
  expect(
    sessionFromSnapshot(
      live,
      { ...snapshot(1, true), progress: [entry('a', 2), entry('b', 1)] },
      undefined,
    ).progress,
  ).toEqual([entry('a', 5), entry('b', 1)])
  // A newer run starts over, and a snapshot from before protocol 34 has none.
  expect(sessionFromSnapshot(live, snapshot(2, true), undefined).progress).toEqual([])
})
