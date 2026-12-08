import { beforeEach, expect, test, vi } from 'vitest'
import { quitStopsSessions, setStopSessionsOnQuit, stopSessionsOnQuitEnabled } from './quitSettings'

const store = vi.hoisted(() => {
  const setMessage = vi.fn()
  const setStopSessionsOnQuitSetting = vi.fn().mockResolvedValue(undefined)
  let state: Record<string, unknown> = {}
  return {
    setMessage,
    setStopSessionsOnQuitSetting,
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
vi.mock('./ipc', () => ({ setStopSessionsOnQuitSetting: store.setStopSessionsOnQuitSetting }))

beforeEach(() => {
  vi.clearAllMocks()
  store.reset({ workspaceSettings: {}, restoring: false })
})

test('stops sessions on quit unless the setting is off', () => {
  expect(stopSessionsOnQuitEnabled()).toBe(true)
  expect(stopSessionsOnQuitEnabled({ stopSessionsOnQuit: 'yes' })).toBe(true)
  expect(stopSessionsOnQuitEnabled({ stopSessionsOnQuit: false })).toBe(false)
})

test('stores the setting under the key the backend reads and notifies the service', () => {
  setStopSessionsOnQuit(true)
  expect(store.useStore.getState().workspaceSettings).toEqual({ stopSessionsOnQuit: true })
  expect(stopSessionsOnQuitEnabled()).toBe(true)
  expect(store.setStopSessionsOnQuitSetting).toHaveBeenCalledWith(true)
  setStopSessionsOnQuit(false)
  expect(stopSessionsOnQuitEnabled()).toBe(false)
  expect(store.setStopSessionsOnQuitSetting).toHaveBeenCalledWith(false)
})

test('quits with the current setting and announces stopping sessions', () => {
  setStopSessionsOnQuit(false)
  expect(quitStopsSessions(undefined)).toBe(false)
  expect(store.setMessage).not.toHaveBeenCalled()
  setStopSessionsOnQuit(true)
  expect(quitStopsSessions(false)).toBe(true)
  expect(store.setMessage).toHaveBeenCalledWith('Stopping all sessions before quitting…')
})

test('quits stopping sessions when the setting was never chosen', () => {
  expect(quitStopsSessions(undefined)).toBe(true)
})

test('while restoring, defers to the saved setting unless the person changed it', () => {
  store.reset({ workspaceSettings: {}, restoring: true })
  expect(quitStopsSessions(undefined)).toBeUndefined()
  setStopSessionsOnQuit(true)
  expect(quitStopsSessions(undefined)).toBe(true)
  setStopSessionsOnQuit(false)
  expect(quitStopsSessions(undefined)).toBe(false)
})
