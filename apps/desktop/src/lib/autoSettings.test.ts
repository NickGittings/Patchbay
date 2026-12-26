import { expect, test } from 'vitest'
import {
  AUTO_DEFAULTS,
  formatEffectiveDefaults,
  normalizeAutoDefaults,
  readAutoDefaults,
  resolveAutoDefaults,
} from './autoSettings'

test('defaults stay identical to mode presets until explicitly set', () => {
  const full = resolveAutoDefaults({}, false)
  expect(full.effort).toBe('standard')
  expect(full.overrides).toEqual({})
  expect(full.effective).toMatchObject({ maxRounds: 3, severityFloor: 'medium', validate: true })

  const chat = resolveAutoDefaults({}, true)
  expect(chat.effort).toBe('light')
  expect(chat.overrides).toEqual({})
  expect(chat.effective).toMatchObject({ maxRounds: 1, severityFloor: 'high', validate: false })
})

test('explicit app-wide defaults resolve across both modes and ignore invalid entries', () => {
  const settings = {
    [AUTO_DEFAULTS]: {
      effort: 'thorough',
      maxRounds: 2,
      severityFloor: 'critical',
      validate: false,
    },
  }
  expect(resolveAutoDefaults(settings, true)).toMatchObject({
    effort: 'thorough',
    overrides: { maxRounds: 2, severityFloor: 'critical', validate: false },
    effective: { maxRounds: 2, severityFloor: 'critical', validate: false },
  })
  expect(
    formatEffectiveDefaults('thorough', {
      maxRounds: 2,
      severityFloor: 'critical',
      validate: false,
    }),
  ).toBe('Thorough · 2 fix rounds · critical · Validation off')

  expect(
    readAutoDefaults({
      [AUTO_DEFAULTS]: {
        effort: 'ultra',
        maxRounds: 999,
        severityFloor: 'extreme',
        validate: 'yes',
      },
    }),
  ).toEqual({})
  expect(normalizeAutoDefaults({ maxRounds: -1, validate: true })).toEqual({ validate: true })
})
