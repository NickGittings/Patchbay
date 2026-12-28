import { expect, test } from 'vitest'
import { settledSessions } from './settledSessions'

test('only material session changes replace the projection', () => {
  const a = { running: true },
    b = { running: false }
  let last = settledSessions({ a, b })
  expect(settledSessions({ a: { ...a, activity: [], progress: [] }, b })).toBe(last)
  for (const change of [
    { generation: 1 },
    { replies: [] },
    { running: false, exitCode: 0 },
    { status: { active: true } as import('../types').SessionStatus },
  ]) {
    const next = settledSessions({ a: { ...a, ...change }, b })
    expect(next).not.toBe(last)
    expect(next.b).toBe(last.b)
    last = next
  }
  expect(settledSessions({ b })).toEqual({ b })
  expect(settledSessions({ a, b })).toEqual({ a, b })
})
