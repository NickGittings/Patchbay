import { expect, test, vi } from 'vitest'
import { emitTo, listen } from '@tauri-apps/api/event'
import { listenForEditorClose, registerEditorGuard } from './fileEditor'

const windowListen = vi.fn()
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(), emitTo: vi.fn() }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: windowListen }),
}))

test('the pop-out answers quit requests scoped to its window before, during and after an editor mount', async () => {
  await listenForEditorClose()
  expect(listen).not.toHaveBeenCalled()
  const [event, respond] = windowListen.mock.calls[0]
  expect(event).toBe('patchbay://editor-close-request')
  const request = { event, id: 1, payload: { requester: 'main', reply: 'reply' } }
  await respond(request)
  const unregister = registerEditorGuard(async () => false)
  await respond(request)
  unregister()
  await respond(request)
  expect(vi.mocked(emitTo).mock.calls).toEqual([
    ['main', 'reply', true],
    ['main', 'reply', false],
    ['main', 'reply', true],
  ])
})
