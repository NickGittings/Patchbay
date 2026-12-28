import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Extension } from '../types'

vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: () => 'ext://', invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn(),
  emitTo: vi.fn(),
  listen: vi.fn(async () => () => {}),
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('../lib/ipc', () => ({
  extensionStorageGet: vi.fn(),
  extensionStorageSet: vi.fn(),
  extensionStorageSetKey: vi.fn(),
}))

const { useStore } = await import('../store')
const ipc = await import('../lib/ipc')
const { activateView, startExtensionHost } = await import('./host')

type Message = Record<string, unknown>
/** The sandboxed frame of one extension host, as the test drives it. */
interface Frame {
  contentWindow: { postMessage: (message: Message) => void }
  received: Message[]
  removed: boolean
}
let frames: Frame[] = []
let receive: (event: unknown) => void = () => {}
let stop = () => {}
let stored: Record<string, unknown> = {}

const post = (frame: Frame, data: Message) =>
  receive({ origin: 'null', source: frame.contentWindow, data: { patchbay: 1, ...data } })
let id = 0
async function call(frame: Frame, method: string, ...args: unknown[]) {
  const reply = ++id
  post(frame, { id: reply, method, args })
  return await vi.waitFor(() => {
    const message = frame.received.find((m) => m.reply === reply)
    if (!message) throw new Error(`no reply to ${method}`)
    return message
  })
}
const extension = {
  id: 'test.urls',
  enabled: true,
  errors: [],
  manifest: {
    main: 'extension.js',
    permissions: ['project:read'],
    activationEvents: ['onView:urls'],
    contributes: { commands: [], views: [{ id: 'urls' }] },
  },
} as unknown as Extension

async function activate() {
  const count = frames.length
  const started = activateView('urls')
  await vi.waitFor(() => expect(frames.length).toBe(count + 1))
  post(frames[count], { method: 'ready' })
  await started
  return frames[count]
}

beforeEach(async () => {
  frames = []
  stored = {}
  vi.mocked(ipc.extensionStorageGet).mockImplementation(async () => ({ ...stored }))
  vi.mocked(ipc.extensionStorageSet).mockImplementation(async (_id, data) => {
    stored = data
  })
  vi.mocked(ipc.extensionStorageSetKey).mockImplementation(async (_id, key, value) => {
    if (value === undefined) {
      const next = { ...stored }
      delete next[key]
      stored = next
    } else {
      stored = { ...stored, [key]: value }
    }
  })
  vi.stubGlobal('window', {
    addEventListener: (_type: string, fn: typeof receive) => (receive = fn),
    removeEventListener: () => {},
  })
  vi.stubGlobal('document', {
    createElement: () => {
      const received: Message[] = []
      const frame = {
        sandbox: { add: () => {} },
        dataset: {},
        addEventListener: () => {},
        contentWindow: { postMessage: (message: Message) => void received.push(message) },
        received,
        removed: false,
        remove: () => (frame.removed = true),
      }
      frames.push(frame)
      return frame
    },
    body: { append: () => {} },
  })
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'P',
    schemaVersion: 4,
    components: [
      {
        id: 'app',
        name: 'App',
        notes: '',
        kind: 'frontend',
        path: '.',
        position: { x: 0, y: 0 },
        terminals: [],
      },
    ],
    links: [],
    groups: [],
  })
  useStore.setState((s) => ({ extensions: { ...s.extensions, extensions: [extension] } }))
  stop = startExtensionHost()
})
afterEach(() => {
  stop()
  vi.unstubAllGlobals()
})

test('a failed storage write fails only its own call', async () => {
  const frame = await activate()
  vi.mocked(ipc.extensionStorageSetKey).mockRejectedValueOnce(new Error('disk full'))
  expect((await call(frame, 'storage.set', 'a', 1)).error).toContain('disk full')
  expect(await call(frame, 'storage.get', 'a')).toMatchObject({ result: null })
  await call(frame, 'storage.set', 'a', 2)
  expect(await call(frame, 'storage.get', 'a')).toMatchObject({ result: 2 })
})

test('storage.set clears a key for undefined while keeping explicit null', async () => {
  const frame = await activate()
  await call(frame, 'storage.set', 'a', 'hello')
  expect(await call(frame, 'storage.get', 'a')).toMatchObject({ result: 'hello' })
  await call(frame, 'storage.set', 'a', null)
  expect(Object.hasOwn(stored, 'a')).toBe(true)
  expect(stored.a).toBeNull()
  await call(frame, 'storage.set', 'a', undefined)
  expect(Object.hasOwn(stored, 'a')).toBe(false)
  expect(await call(frame, 'storage.get', 'a')).toMatchObject({ result: null })
})

test('a host left behind by a worktree switch finishes its storage work, then stops', async () => {
  const frame = await activate()
  const reading = call(frame, 'storage.get', 'a')
  useStore.setState({ activeTask: 'other' })
  await reading
  const deactivate = await vi.waitFor(() => {
    const message = frame.received.find((m) => m.method === 'deactivate')
    if (!message) throw new Error('not stopping yet')
    return message
  })
  await call(frame, 'storage.set', 'a', 1)
  expect(stored).toEqual({ a: 1 })
  // Anything else from it is refused.
  post(frame, { id: 999, method: 'window.showMessage', args: ['late'] })
  // Returning to the worktree waits for the old host before starting a new one.
  useStore.setState({ activeTask: null })
  const back = activateView('urls')
  await new Promise((r) => setTimeout(r, 20))
  expect(frame.removed).toBe(false)
  expect(frames).toHaveLength(1)
  post(frame, { reply: deactivate.id, result: null })
  await vi.waitFor(() => expect(frames).toHaveLength(2))
  post(frames[1], { method: 'ready' })
  await back
  expect(frame.removed).toBe(true)
  expect(frame.received.find((m) => m.reply === 999)?.error).toContain('stopping')
})

test('a host left while still loading stops at once and is replaced on return', async () => {
  const left = activateView('urls').catch(() => {})
  await vi.waitFor(() => expect(frames).toHaveLength(1))
  useStore.setState({ activeTask: 'other' })
  expect(frames[0].removed).toBe(true)
  await left
  useStore.setState({ activeTask: null })
  const frame = await activate()
  expect(frames).toHaveLength(2)
  expect(frame.removed).toBe(false)
})

test('badges ignore activity, coalesce status while publishing slow results and discard old projects', async () => {
  const frame = await activate()
  await new Promise((r) => setTimeout(r, 350))
  vi.useFakeTimers()
  const store = useStore.getState()
  store.setSession('a', { running: true })
  const project = store.toProject()
  post(frame, { id: ++id, method: 'badges.register', args: [] })
  const calls = () => frame.received.filter((m) => m.key === 'badges')
  try {
    useStore.getState().setGitChanges({ app: 1 })
    await vi.advanceTimersByTimeAsync(350)
    expect(calls()).toHaveLength(1)
    for (let i = 0; i < 10; i++) {
      store.setSession('a', { running: true, generation: i })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(calls()).toHaveLength(1)
    post(frame, { reply: calls()[0].id, result: { text: 'first' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(useStore.getState().extensionBadges.app[0].text).toBe('first')
    for (let i = 10; i < 31; i++) {
      store.setSession('a', { running: true, generation: i })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(calls()).toHaveLength(2)
    post(frame, { reply: calls()[1].id, result: { text: 'second' } })
    await vi.advanceTimersByTimeAsync(2200)
    const last = calls().at(-1)!
    post(frame, { reply: last.id, result: { text: 'third' } })
    for (let i = 0; i < 30; i++) {
      store.setSession('a', { running: true, generation: 30, activity: [], progress: [] })
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(calls()).toHaveLength(3)
    store.setGitChanges({})
    await vi.advanceTimersByTimeAsync(200)
    expect(calls()).toHaveLength(4)
    store.loadProject({ ...project, projectId: 'other' })
    post(frame, { reply: calls()[3].id, result: { text: 'old' } })
    await vi.advanceTimersByTimeAsync(1)
    expect(useStore.getState().extensionBadges).toEqual({})
  } finally {
    vi.useRealTimers()
  }
})

test('unchanged badges keep their order and store reference regardless of provider completion order', async () => {
  const second = {
    ...extension,
    id: 'test.second',
    manifest: {
      ...extension.manifest,
      activationEvents: ['onView:second'],
      contributes: { commands: [], views: [{ id: 'second' }] },
    },
  } as unknown as Extension
  const project = useStore.getState().toProject()
  useStore.getState().loadProject({
    ...project,
    projectId: 'badges-order',
    components: [
      ...project.components,
      {
        id: 'api',
        name: 'API',
        notes: '',
        kind: 'service',
        path: 'api',
        position: { x: 100, y: 0 },
        terminals: [],
      },
    ],
  })
  useStore.setState((s) => ({ extensions: { ...s.extensions, extensions: [extension, second] } }))
  const firstFrame = await activate()
  const secondStarted = activateView('second')
  await vi.waitFor(() => expect(frames.length).toBe(2))
  post(frames[1], { method: 'ready' })
  await secondStarted
  const secondFrame = frames[1]
  await new Promise((r) => setTimeout(r, 350))
  vi.useFakeTimers()
  const calls = (frame: Frame) => frame.received.filter((m) => m.key === 'badges')
  try {
    post(firstFrame, { id: ++id, method: 'badges.register', args: [] })
    post(secondFrame, { id: ++id, method: 'badges.register', args: [] })
    useStore.getState().setGitChanges({ app: 1 })
    await vi.advanceTimersByTimeAsync(350)
    // Reply to second provider before first provider across both components.
    post(secondFrame, { reply: calls(secondFrame)[0].id, result: { text: 'two-app' } })
    await vi.advanceTimersByTimeAsync(0)
    post(secondFrame, { reply: calls(secondFrame)[1].id, result: { text: 'two-api' } })
    await vi.advanceTimersByTimeAsync(0)
    post(firstFrame, { reply: calls(firstFrame)[0].id, result: { text: 'one-app' } })
    await vi.advanceTimersByTimeAsync(0)
    post(firstFrame, { reply: calls(firstFrame)[1].id, result: { text: 'one-api' } })
    await vi.advanceTimersByTimeAsync(0)
    const firstSnapshot = useStore.getState().extensionBadges
    expect(Object.keys(firstSnapshot)).toEqual(['app', 'api'])
    expect(firstSnapshot.app.map((b) => b.text)).toEqual(['one-app', 'two-app'])
    expect(firstSnapshot.api.map((b) => b.text)).toEqual(['one-api', 'two-api'])

    // Refresh again with first provider replying before second provider: store reference must not change.
    useStore.getState().setGitChanges({ app: 2 })
    await vi.advanceTimersByTimeAsync(2200)
    post(firstFrame, { reply: calls(firstFrame)[2].id, result: { text: 'one-app' } })
    await vi.advanceTimersByTimeAsync(0)
    post(firstFrame, { reply: calls(firstFrame)[3].id, result: { text: 'one-api' } })
    await vi.advanceTimersByTimeAsync(0)
    post(secondFrame, { reply: calls(secondFrame)[2].id, result: { text: 'two-app' } })
    await vi.advanceTimersByTimeAsync(0)
    post(secondFrame, { reply: calls(secondFrame)[3].id, result: { text: 'two-api' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(useStore.getState().extensionBadges).toBe(firstSnapshot)
  } finally {
    vi.useRealTimers()
  }
})
