import { expect, test, vi } from 'vitest'

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: vi.fn(async () => '0.1.0'),
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({
    current: '0.1.0',
    latest: '0.2.0',
    available: true,
    notesUrl: 'https://github.com/NickGittings/Patchbay/releases/tag/v0.2.0',
    checkedMs: 1000,
  })),
}))

const {
  CHECK_INTERVAL_MS,
  RELEASES_URL,
  UPDATE_CHECK_SETTING,
  invalidateStaleUpdateCache,
  isUpdateDue,
  safeReleaseNotesUrl,
  shouldShowUpdateNotice,
  updateCheckEnabled,
  useUpdates,
} = await import('./updates')

test('update check defaults to enabled and respects explicit opt-out', () => {
  expect(updateCheckEnabled({})).toBe(true)
  expect(updateCheckEnabled({ [UPDATE_CHECK_SETTING]: true })).toBe(true)
  expect(updateCheckEnabled({ [UPDATE_CHECK_SETTING]: false })).toBe(false)
})

test('daily cache timing and dismissal gating behave properly', () => {
  const sample = {
    current: '0.1.0',
    latest: '0.2.0',
    available: true,
    notesUrl: 'https://github.com/NickGittings/Patchbay/releases/tag/v0.2.0',
    checkedMs: 5000,
  }
  expect(isUpdateDue(null, 5000)).toBe(true)
  expect(isUpdateDue(sample, 5000 + CHECK_INTERVAL_MS - 1)).toBe(false)
  expect(isUpdateDue(sample, 5000 + CHECK_INTERVAL_MS - 1, '0.1.0')).toBe(false)
  expect(isUpdateDue(sample, 5000 + CHECK_INTERVAL_MS - 1, '0.2.0')).toBe(true)
  expect(isUpdateDue(sample, 5000 + CHECK_INTERVAL_MS)).toBe(true)
  useUpdates.setState({ result: sample, dismissedVersion: '0.2.0' })
  expect(invalidateStaleUpdateCache('0.1.0')).toBe(false)
  expect(useUpdates.getState().result).toEqual(sample)
  expect(invalidateStaleUpdateCache('0.2.0')).toBe(true)
  expect(useUpdates.getState().result).toBeNull()
  expect(useUpdates.getState().dismissedVersion).toBe('0.2.0')
  expect(shouldShowUpdateNotice({}, { result: sample, dismissedVersion: null })).toBe(true)
  expect(shouldShowUpdateNotice({}, { result: sample, dismissedVersion: '0.2.0' })).toBe(false)
  expect(
    shouldShowUpdateNotice(
      { [UPDATE_CHECK_SETTING]: false },
      { result: sample, dismissedVersion: null },
    ),
  ).toBe(false)
  expect(
    shouldShowUpdateNotice(
      {},
      { result: { ...sample, latest: '0.3.0' }, dismissedVersion: '0.2.0' },
    ),
  ).toBe(true)
})

test('release notes url rejects untrusted destinations', () => {
  expect(safeReleaseNotesUrl('https://github.com/NickGittings/Patchbay/releases/tag/v0.2.0')).toBe(
    'https://github.com/NickGittings/Patchbay/releases/tag/v0.2.0',
  )
  expect(safeReleaseNotesUrl('https://evil.example/Patchbay')).toBe(RELEASES_URL)
  expect(safeReleaseNotesUrl('https://github.com:8080/NickGittings/Patchbay/releases/tag/v1')).toBe(
    RELEASES_URL,
  )
  expect(safeReleaseNotesUrl('javascript:alert(1)')).toBe(RELEASES_URL)
})
