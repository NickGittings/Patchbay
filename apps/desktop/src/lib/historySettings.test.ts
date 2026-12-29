import { expect, test } from 'vitest'
import { historyDayOptions, historyDays } from './historySettings'

test('history defaults to 30 days and accepts whole days or zero for forever', () => {
  expect(historyDays({})).toBe(30)
  for (const value of [-1, 1.5, '7', null, 213_503_982_335]) {
    expect(historyDays({ historyDays: value })).toBe(30)
  }
  for (const days of [0, 7, 30, 42, 213_503_982_334]) {
    expect(historyDays({ historyDays: days })).toBe(days)
  }
})

test('offers 7, 30 and 90 days, plus an already saved other value', () => {
  for (const saved of [0, 7, 30, 90]) expect(historyDayOptions(saved)).toEqual([7, 30, 90])
  expect(historyDayOptions(180)).toEqual([7, 30, 90, 180])
})
