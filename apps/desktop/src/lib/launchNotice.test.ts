import { beforeEach, expect, test, vi } from 'vitest'

const state = {
  chatMode: false,
  view: 'navigation',
  project: { id: 'p' },
  sessionRecords: [] as { id: string }[],
  setMessage: vi.fn(),
}
vi.mock('../store', () => ({ useStore: { getState: () => state } }))
const reveal = vi.fn()
const chatDestination = vi.fn()
vi.mock('./attention', () => ({
  revealTerminal: (item: unknown) => reveal(item),
  terminalChatDestination: (record: unknown) => chatDestination(record),
}))
const { announceLaunch } = await import('./launchNotice')

beforeEach(() => {
  state.setMessage.mockClear()
  reveal.mockClear()
})

test.each([
  ['Navigation', false, 'navigation'],
  ['Chat', true, 'navigation'],
  ['Chat over a saved Build view', true, 'implementation'],
])('a launch from %s offers View in Build', (_, chatMode, view) => {
  Object.assign(state, { chatMode, view })
  const item = { sid: 'web-dev', componentId: 'web' }
  announceLaunch(item, 'web · dev')
  expect(state.setMessage).toHaveBeenCalledOnce()
  const [message, transient, action] = state.setMessage.mock.calls[0]
  expect(message).toBe('web · dev is running in Build.')
  expect(transient).toBe(true)
  expect(action).toMatchObject({ label: 'View in Build', projectId: 'p' })
  action.run()
  expect(reveal).toHaveBeenCalledWith(item)
})

test('a launch while Build is showing is not announced', () => {
  Object.assign(state, { chatMode: false, view: 'implementation' })
  announceLaunch({ sid: 'web-dev', componentId: 'web' }, 'web · dev')
  expect(state.setMessage).not.toHaveBeenCalled()
})

test('an agent Chat owns is offered as its terminal, not Build', () => {
  Object.assign(state, { chatMode: true, view: 'navigation', sessionRecords: [{ id: 'detect' }] })
  chatDestination.mockReturnValueOnce({ task: null })
  announceLaunch({ sid: 'detect', componentId: '@map' }, 'Detect')
  const [message, , action] = state.setMessage.mock.calls[0]
  expect(message).toBe('Detect is running.')
  expect(action.label).toBe('View terminal')
  state.sessionRecords = []
})
