import { beforeEach, expect, test, vi } from 'vitest'
import { quitStopsSessions, setStopSessionsOnQuit, stopSessionsOnQuitEnabled } from './quitSettings'

const store = vi.hoisted(() => {
  const setMessage = vi.fn()
  let state: Record<string, unknown> = {}
  return {
    setMessage,
    reset: (next: Record<string, unknown>) => {
      state = { setMessage, ...next }
    },
    useStore: {
      getState: () => state,
      setState: (update: (s: Record<string, unknown>) => Record<string, unknown>) => {
        state = { ...state, ...update(state) }
      },
    },
  }
})
vi.mock('../store', () => ({ useStore: store.useStore }))

beforeEach(() => {
  vi.clearAllMocks()
  store.reset({ workspaceSettings: {}, restoring: false })
})

test('stores the setting under the key the backend reads', () => {
  setStopSessionsOnQuit(true)
  expect(store.useStore.getState().workspaceSettings).toEqual({ stopSessionsOnQuit: true })
  expect(stopSessionsOnQuitEnabled()).toBe(true)
  setStopSessionsOnQuit(false)
  expect(stopSessionsOnQuitEnabled()).toBe(false)
})

test('quits with the current setting and announces stopping sessions', () => {
  expect(quitStopsSessions(undefined)).toBe(false)
  expect(store.setMessage).not.toHaveBeenCalled()
  setStopSessionsOnQuit(true)
  expect(quitStopsSessions(undefined)).toBe(true)
  expect(store.setMessage).toHaveBeenCalledWith('Stopping all sessions before quitting…')
})

test('while restoring, defers to the saved setting unless the person changed it', () => {
  store.reset({ workspaceSettings: {}, restoring: true })
  expect(quitStopsSessions(undefined)).toBeUndefined()
  setStopSessionsOnQuit(true)
  expect(quitStopsSessions(undefined)).toBe(true)
  setStopSessionsOnQuit(false)
  expect(quitStopsSessions(undefined)).toBe(false)
})
