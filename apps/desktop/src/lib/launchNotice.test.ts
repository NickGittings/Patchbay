import { beforeEach, expect, test, vi } from 'vitest'

const state = {
  chatMode: false,
  view: 'navigation',
  buildTab: 'all',
  nodes: [{ id: 'web', data: { name: 'Web', terminals: [] } }],
  rootTerminals: [],
  runtimeTerminals: {} as Record<string, unknown>,
  project: { id: 'p' },
  activeTask: null as string | null,
  sessionRecords: [] as { id: string }[],
  setMessage: vi.fn(),
  keepTerminal: vi.fn(),
}
vi.mock('../store', () => ({ useStore: { getState: () => state } }))
const reveal = vi.fn()
const chatDestination = vi.fn()
vi.mock('./attention', () => ({
  revealTerminal: (item: unknown) => reveal(item),
  terminalChatDestination: (record: unknown) => chatDestination(record),
}))
const { announceLaunch, announceStart } = await import('./launchNotice')

beforeEach(() => {
  state.setMessage.mockClear()
  state.keepTerminal.mockClear()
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

test('a launch into a tab that is not open is announced', () => {
  Object.assign(state, {
    chatMode: false,
    view: 'implementation',
    buildTab: 'agents',
    runtimeTerminals: {
      'web-dev': { componentId: 'web', terminal: { id: 'dev', command: 'vite', kind: 'task' } },
    },
  })
  const launch = () => announceLaunch({ sid: 'web-dev', componentId: 'web' }, 'web · dev')
  launch()
  expect(state.setMessage).toHaveBeenCalledOnce()
  state.buildTab = 'stack'
  launch()
  // An agent's session may not be listed yet, but its tab is known.
  state.buildTab = 'agents'
  announceLaunch({ sid: 'new', componentId: '@map' }, 'Detect', { kind: 'agent' })
  expect(state.setMessage).toHaveBeenCalledOnce()
  Object.assign(state, { buildTab: 'all', runtimeTerminals: {} })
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

test('a request for a run already going says so instead of Started', () => {
  Object.assign(state, { chatMode: false, view: 'navigation' })
  announceLaunch({ sid: 'detect', componentId: '@map' }, 'Detect', { already: true })
  const [message, , , kind, heading] = state.setMessage.mock.calls[0]
  expect(message).toBe('Detect is already running in Build.')
  expect(kind).toBe('info')
  expect(heading).toBe('Already running')
})

test('an agent started in Chat before its record arrives names no place', () => {
  Object.assign(state, { chatMode: true, view: 'navigation', sessionRecords: [] })
  announceLaunch({ sid: 'web-claude', componentId: 'web' }, 'Web · Claude', { kind: 'agent' })
  const [message, , action] = state.setMessage.mock.calls[0]
  expect(message).toBe('Web · Claude is running.')
  expect(action.label).toBe('View terminal')
})

test('a launch that finishes after a switch to another worktree keeps its tile but is not toasted', async () => {
  Object.assign(state, {
    chatMode: false,
    view: 'navigation',
    project: { id: 'p' },
    activeTask: null,
  })
  let finish!: (started: boolean) => void
  const done = announceStart(
    new Promise<boolean>((resolve) => (finish = resolve)),
    { sid: 'web-dev', componentId: 'web' },
    'Web · Dev',
  )
  state.activeTask = 'other'
  finish(true)
  await done
  expect(state.keepTerminal).toHaveBeenCalledWith('web-dev')
  expect(state.setMessage).not.toHaveBeenCalled()
  state.activeTask = null
})

test('a launch that failed is neither kept nor toasted', async () => {
  Object.assign(state, { chatMode: false, view: 'navigation', project: { id: 'p' } })
  await announceStart(Promise.resolve(false), { sid: 'web-dev', componentId: 'web' }, 'Web · Dev')
  expect(state.keepTerminal).not.toHaveBeenCalled()
  expect(state.setMessage).not.toHaveBeenCalled()
})
