import { expect, test } from 'vitest'
import {
  AUTO_DEFAULTS,
  formatEffectiveDefaults,
  keptMergeGateFields,
  mergeImportedAutoDefaults,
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

test('imported auto defaults cannot weaken severity floor or validation for local auto-merge', () => {
  expect(
    mergeImportedAutoDefaults(
      { severityFloor: 'low', validate: true },
      { effort: 'light', maxRounds: 2, severityFloor: 'critical', validate: false },
    ),
  ).toEqual({ effort: 'light', maxRounds: 2, severityFloor: 'low', validate: true })
  expect(
    keptMergeGateFields(
      { severityFloor: 'low', validate: true },
      { effort: 'light', severityFloor: 'critical', validate: false },
    ),
  ).toEqual(['severityFloor', 'validate'])

  // Lowering effort alone must not weaken inherited floor or validation.
  expect(mergeImportedAutoDefaults({ effort: 'thorough' }, { effort: 'light' })).toEqual({
    effort: 'light',
    severityFloor: 'low',
    validate: true,
  })
  // Empty/null imports cannot drop stricter local settings or Full view's stricter default.
  expect(mergeImportedAutoDefaults({ severityFloor: 'medium', validate: true }, null)).toEqual({
    severityFloor: 'medium',
    validate: true,
  })
  expect(mergeImportedAutoDefaults({}, { effort: 'light' })).toEqual({
    effort: 'light',
    severityFloor: 'medium',
    validate: true,
  })
  // Stricter or unrelated imports pass through without adding extra fields.
  expect(mergeImportedAutoDefaults({}, { maxRounds: 2 })).toEqual({ maxRounds: 2 })
  expect(
    mergeImportedAutoDefaults(
      { severityFloor: 'high', validate: false },
      { severityFloor: 'medium', validate: true },
    ),
  ).toEqual({ severityFloor: 'medium', validate: true })
  expect(
    keptMergeGateFields(
      { severityFloor: 'high', validate: false },
      { severityFloor: 'medium', validate: true },
    ),
  ).toEqual([])
  // Unknown keys inside autoDefaults (such as chatAutoMerge) are dropped.
  expect(
    mergeImportedAutoDefaults(
      { severityFloor: 'high' },
      { chatAutoMerge: false, severityFloor: 'critical' },
    ),
  ).toEqual({ severityFloor: 'high' })
})
