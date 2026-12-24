import { expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { errorDetails, logError } from './errorLog'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

test('details identify the window, source, error stack and React stack', () => {
  const error = new Error('broken')
  const details = errorDetails({ source: 'Canvas', error, componentStack: 'at View' })
  for (const text of ['Window: main', 'Canvas', 'broken', error.stack!, 'at View'])
    expect(details).toContain(text)
  expect(errorDetails({ source: 'IPC', error: 'denied' })).toContain('denied')
  expect(errorDetails({ source: 'IPC', error: { id: 3 } })).toContain('{"id":3}')
})

test('only repeats within ten seconds are suppressed', async () => {
  vi.useFakeTimers()
  try {
    const report = { source: 'Canvas', error: 'failed' }
    await logError(report)
    await logError(report)
    await logError({ ...report, source: 'Chat' })
    expect(invoke).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(10000)
    await logError(report)
    expect(invoke).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

test('log failures do not reject', async () => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(invoke).mockRejectedValueOnce('disk full')
  await expect(logError({ source: 'window', error: 'oops' })).resolves.toBeUndefined()
  expect(spy).toHaveBeenCalled()
  spy.mockRestore()
})
