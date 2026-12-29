import { expect, test } from 'vitest'
import { historyDays } from './historySettings'

test('history defaults to 30 days and accepts whole days or zero for forever', () => {
  expect(historyDays({})).toBe(30)
  for (const value of [-1, 1.5, '7', null, 213_503_982_335]) {
    expect(historyDays({ historyDays: value })).toBe(30)
  }
  for (const days of [0, 7, 30, 42, 213_503_982_334]) {
    expect(historyDays({ historyDays: days })).toBe(days)
  }
})
