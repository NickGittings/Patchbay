import { expect, test, vi } from 'vitest'
import { emitTo, listen } from '@tauri-apps/api/event'
import { listenForEditorClose, registerEditorGuard } from './fileEditor'

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(), emitTo: vi.fn() }))

test('the pop-out answers quit requests before, during and after an editor mount', async () => {
  await listenForEditorClose()
  const [event, respond] = vi.mocked(listen).mock.calls[0]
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
