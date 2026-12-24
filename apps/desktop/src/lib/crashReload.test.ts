import { confirmAction } from './confirm'
import { expect, test, vi } from 'vitest'
import { prepareCrashReload } from './crashReload'
import { guardEditorClose } from './fileEditor'
import { flushMapSaves } from './mapSave'
import { flushWorkspace } from './workspace'

vi.mock('./confirm', () => ({ confirmAction: vi.fn() }))
vi.mock('./fileEditor', () => ({ guardEditorClose: vi.fn() }))
vi.mock('./mapSave', () => ({ flushMapSaves: vi.fn() }))
vi.mock('./workspace', () => ({ flushWorkspace: vi.fn() }))

test('canceling after the save timeout still prevents reload', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(guardEditorClose).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
    )
    const allowed = prepareCrashReload(true)
    await vi.advanceTimersByTimeAsync(4000)
    expect(await allowed).toBe(false)
    expect(flushMapSaves).not.toHaveBeenCalled()
    expect(flushWorkspace).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

test('the workspace snapshot waits for the map save and shares its deadline', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(confirmAction).mockResolvedValueOnce(false)
    vi.mocked(guardEditorClose).mockResolvedValueOnce(true)
    vi.mocked(flushMapSaves).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(true), 2000)),
    )
    vi.mocked(flushWorkspace).mockImplementationOnce(() => new Promise(() => {}))
    const allowed = prepareCrashReload(true)
    await vi.advanceTimersByTimeAsync(1999)
    expect(flushWorkspace).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1001)
    expect(flushWorkspace).toHaveBeenCalledOnce()
    expect(await allowed).toBe(false)
    expect(confirmAction).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

test.each([
  { mapSaved: false, workspaceSaved: true, approved: false },
  { mapSaved: true, workspaceSaved: false, approved: true },
  { mapSaved: false, workspaceSaved: false, approved: false },
  { mapSaved: true, workspaceSaved: true, approved: false },
])('reload with %o', async ({ mapSaved, workspaceSaved, approved }) => {
  vi.clearAllMocks()
  vi.mocked(guardEditorClose).mockResolvedValueOnce(true)
  vi.mocked(flushMapSaves).mockResolvedValueOnce(mapSaved)
  if (workspaceSaved) vi.mocked(flushWorkspace).mockResolvedValueOnce(undefined)
  else vi.mocked(flushWorkspace).mockRejectedValueOnce(new Error('disk full'))
  vi.mocked(confirmAction).mockResolvedValue(approved)
  const saved = mapSaved && workspaceSaved
  expect(await prepareCrashReload(true)).toBe(saved || approved)
  expect(flushWorkspace).toHaveBeenCalledWith(true)
  expect(confirmAction).toHaveBeenCalledTimes(saved ? 0 : 1)
})
