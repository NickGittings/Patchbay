import { pendingWakes } from './autoWake'
import { cancelLimitWake, usageResumeOf } from './usageResume'
vi.mock('./workspace', () => ({ flushWorkspace: vi.fn() }))
import { beforeEach, expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { emptyTaskWorkspace, useStore } from '../store'
import type { AutoRun } from '../types'
import { followAutoWake, needsWakeResync, retryWake, useWake, wakeHelper } from './autoWake'
vi.mock('./windows', () => ({}))
vi.mock('./auto', () => ({ logUsageWake: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const deadline = Date.now() + 60000
const a = 'a'.repeat(32)
const b = 'b'.repeat(32)
function paused(id: string): AutoRun {
  return {
    status: 'paused',
    pauseKind: 'usage',
    usageChoice: { wakeId: id },
    resumeTrigger: { kind: 'usage', atMs: deadline },
  } as AutoRun
}
beforeEach(() => {
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (_, args) => ({
      registered: (args as { desired: unknown }).desired,
      errors: {},
    }))
  useWake.setState({ registered: {}, errors: {} })
  useStore.setState({
    project: { id: 'p', name: 'P', root: '/p' },
    projects: {},
    projectOrder: ['p'],
    restoring: false,
    workspaceSettings: {},
    auto: paused(a),
    activeTask: null,
    taskWorkspaces: {},
  })
})
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
test('an authorization that completes after cancellation is immediately reconciled', async () => {
  let release!: () => void
  vi.mocked(invoke).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ registered: { [a]: deadline }, errors: {} })
      }),
  )
  const stop = followAutoWake()
  try {
    retryWake()
    await flush()
    expect(invoke).toHaveBeenCalledWith('sync_auto_wakes', {
      desired: { [a]: deadline },
      setup: true,
    })
    useStore.setState({ auto: null })
    release()
    await flush()
    expect(invoke).toHaveBeenLastCalledWith('sync_auto_wakes', { desired: {}, setup: false })
    expect(useWake.getState().registered).toEqual({})
  } finally {
    stop()
  }
})
test('restore waits for all worktrees and removing one keeps the other wake', async () => {
  useStore.setState({ restoring: true })
  const stop = followAutoWake()
  try {
    await flush()
    expect(invoke).not.toHaveBeenCalled()
    useStore.setState({
      restoring: false,
      taskWorkspaces: { t: { ...emptyTaskWorkspace(), auto: paused(b) } },
    })
    await flush()
    expect(useWake.getState().registered).toEqual({ [a]: deadline, [b]: deadline })
    useStore.setState({ auto: null })
    await flush()
    expect(useWake.getState().registered).toEqual({ [b]: deadline })
  } finally {
    stop()
  }
})
test('denied wake keeps the resume trigger and can be retried', async () => {
  vi.mocked(invoke).mockResolvedValueOnce({ registered: {}, errors: { [a]: 'denied' } })
  const stop = followAutoWake()
  try {
    await flush()
    expect(useWake.getState().errors[a]).toBe('denied')
    expect(useStore.getState().auto?.resumeTrigger?.atMs).toBe(deadline)
    retryWake()
    await flush()
    expect(useWake.getState().registered[a]).toBe(deadline)
  } finally {
    stop()
  }
})
test('window focus retries a failed cancellation after no wakes remain requested', async () => {
  const listeners = new Map<string, () => void>()
  const prevWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (event: string, fn: () => void) => listeners.set(event, fn),
      removeEventListener: (event: string) => listeners.delete(event),
    },
  })
  const stop = followAutoWake()
  try {
    await flush()
    expect(useWake.getState().registered).toEqual({ [a]: deadline })
    vi.mocked(invoke).mockResolvedValueOnce({
      registered: {},
      errors: { [a]: 'Could not remove previous wake.' },
    })
    useStore.setState({ auto: null })
    await flush()
    expect(useWake.getState().errors[a]).toContain('Could not remove previous wake')
    listeners.get('focus')?.()
    await flush()
    expect(invoke).toHaveBeenLastCalledWith('sync_auto_wakes', { desired: {}, setup: false })
    expect(useWake.getState().errors).toEqual({})
  } finally {
    stop()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow })
  }
})

test('helper setup is requested only by an explicit local action', async () => {
  await wakeHelper()
  expect(invoke).toHaveBeenLastCalledWith('auto_wake_helper', { remove: false, setup: false })
  await wakeHelper(false, true)
  expect(invoke).toHaveBeenLastCalledWith('auto_wake_helper', { remove: false, setup: true })
})

test('Never wake withdraws registrations without repeating the snapshot on unrelated edits', async () => {
  const stop = followAutoWake()
  try {
    await flush()
    expect(useWake.getState().registered).toEqual({ [a]: deadline })
    useStore.setState({ workspaceSettings: { autoWake: 'never' } })
    await flush()
    expect(invoke).toHaveBeenLastCalledWith('sync_auto_wakes', { desired: {}, setup: false })
    useStore.setState({ workspaceSettings: { autoWake: 'never', autoKeepAwake: true } })
    await flush()
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(useStore.getState().auto?.resumeTrigger?.atMs).toBe(deadline)
  } finally {
    stop()
  }
})

test('retryWake waits for the triggered wake synchronization to finish', async () => {
  let finish!: (report: {
    registered: Record<string, number>
    errors: Record<string, string>
  }) => void
  const stop = followAutoWake()
  try {
    await flush()
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    let done = false
    const pending = retryWake().then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)
    expect(invoke).toHaveBeenLastCalledWith('sync_auto_wakes', {
      desired: { [a]: deadline },
      setup: true,
    })
    finish({ registered: { [a]: deadline }, errors: {} })
    await pending
    expect(done).toBe(true)
  } finally {
    stop()
  }
})

test('needsWakeResync only triggers when a ready helper has errors or unregistered wakes', () => {
  expect(needsWakeResync('approval', { registered: {}, errors: { [a]: 'approval' } }, [])).toBe(
    false,
  )
  expect(
    needsWakeResync('ready', { registered: { [a]: deadline }, errors: {} }, [
      { id: a, atMs: deadline },
    ]),
  ).toBe(false)
  expect(
    needsWakeResync('ready', { registered: {}, errors: {} }, [{ id: a, atMs: deadline }]),
  ).toBe(true)
  expect(needsWakeResync('ready', { registered: {}, errors: { [a]: 'failed' } }, [])).toBe(true)
})

test('a restored agent shares the wake list and cancelling only removes the wake', () => {
  const key = JSON.stringify(['s', 1, 10])
  useStore.setState({
    workspaceSettings: {
      usageResumes: {
        [key]: {
          projectId: 'p',
          sid: 's',
          atMs: deadline,
          stoppedMs: 10,
          windows: [{ provider: 'claude', key: 'weekly' }],
          providers: ['claude'],
          choice: { wakeId: b },
        },
      },
    },
  })
  expect(pendingWakes().map((w) => w.id)).toEqual([a, b])
  cancelLimitWake(b)
  expect(pendingWakes().map((w) => w.id)).toEqual([a])
  expect(usageResumeOf(key)?.choice).toBe('resume')
})
