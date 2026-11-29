import { expect, test, vi } from 'vitest'

vi.mock('./ipc', () => ({ terminalDetach: vi.fn(async () => {}) }))
const ipc = await import('./ipc')
const { authorityHolds, detachViewer } = await import('./terminalAuthority')

test('a hidden viewer keeps authority while a write still holds it', async () => {
  authorityHolds.set('held', 1)
  await detachViewer('held')
  expect(ipc.terminalDetach).not.toHaveBeenCalled()
  authorityHolds.delete('held')
  await detachViewer('held')
  expect(ipc.terminalDetach).toHaveBeenCalledWith('held')
})
