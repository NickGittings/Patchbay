import { beforeEach, expect, test, vi } from 'vitest'
import { create } from 'zustand'
import type { View } from '../types'

vi.mock('../store', () => ({
  useStore: create(() => ({
    project: { id: 'one' },
    activeTask: null as string | null,
    chatMode: false,
    view: 'plan',
    utilityPanel: null,
    setView: (view: View) => store.setState({ view }),
    setChatMode: (chatMode: boolean) => store.setState({ chatMode }),
  })),
}))
const { useStore: store } = await import('../store')
const {
  selectPanel,
  togglePanel,
  closePanel,
  openValidationSetup,
  selectRailView,
  selectRailShortcut,
  selectedRailView,
  useRail,
  panelWidth,
} = await import('./rail')
const { useSimpleUi } = await import('./simpleUi')
beforeEach(() => {
  store.setState({
    project: { id: 'one' } as never,
    activeTask: null,
    chatMode: false,
    view: 'plan',
    utilityPanel: null,
  })
  useRail.setState({ settings: null, showValidationSetup: false })
  useSimpleUi.setState({ worktrees: {} })
})
test('utility selection is exclusive, toggles closed, and closes only the named panel', () => {
  const panel = () => store.getState().utilityPanel
  selectPanel('sessions')
  expect(panel()).toBe('sessions')
  selectPanel('stack')
  expect(panel()).toBe('stack')
  togglePanel('stack')
  expect(panel()).toBeNull()
  selectPanel('auto')
  closePanel('sessions')
  expect(panel()).toBe('auto')
  closePanel('auto')
  expect(panel()).toBeNull()
})
test('validation setup opens in the Stack panel', () => {
  selectPanel('usage')
  openValidationSetup()
  expect(store.getState().utilityPanel).toBe('stack')
  expect(useRail.getState().showValidationSetup).toBe(true)
})
test('panel widths leave room for the workspace at the minimum window width', () => {
  expect(panelWidth(360, 1440)).toBe(360)
  expect(panelWidth(1000, 1440)).toBe(640)
  expect(panelWidth(1000, 900)).toBe(440)
  expect(panelWidth(50, 900)).toBe(240)
})
test('rail buttons and numbered shortcuts leave Chat for the requested Full view', () => {
  for (const select of [selectRailView, selectRailShortcut]) {
    for (const view of ['navigation', 'plan', 'implementation', 'review'] as const) {
      store.setState({ chatMode: true, view: 'navigation' })
      select(view)
      expect(store.getState()).toMatchObject({ chatMode: false, view })
      expect(selectedRailView()).toBe(view)
    }
  }
  store.setState({ chatMode: true })
  expect(selectedRailView()).toBeNull()
  selectRailView('navigation')
  expect(store.getState().chatMode).toBe(false)
  expect(selectedRailView()).toBe('navigation')
})
test('global role settings stay open when switching or closing projects', () => {
  useRail.setState({ settings: 'roles' })
  store.setState({ project: { id: 'two' } as never })
  expect(useRail.getState().settings).toBe('roles')
  useRail.setState({ settings: 'roles' })
  store.setState({ project: null })
  expect(useRail.getState().settings).toBe('roles')
  store.setState({ project: { id: 'one' } as never })
  expect(useRail.getState().settings).toBe('roles')
  useRail.setState({ settings: 'notifications' })
  store.setState({ project: null })
  expect(useRail.getState().settings).toBe('notifications')
})

test('rail labels respect the width threshold without changing the saved preference', async () => {
  const { railWidth, readRailExpanded, setRailExpanded } = await import('./rail')
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  try {
    expect(readRailExpanded()).toBe(false)
    setRailExpanded(true)
    expect(readRailExpanded()).toBe(true)
    expect(railWidth(true, 1099)).toBe(52)
    expect(railWidth(true, 1100)).toBe(168)
    expect(readRailExpanded()).toBe(true)
    expect(railWidth(false, 1440)).toBe(52)
    expect(panelWidth(640, 1100, 168)).toBe(524)
  } finally {
    vi.unstubAllGlobals()
    useRail.setState({ expanded: false })
  }
})
test('rail preference survives storage failures in memory', async () => {
  const { readRailExpanded, setRailExpanded } = await import('./rail')
  vi.stubGlobal('localStorage', {
    getItem: () => {
      throw new Error('unavailable')
    },
    setItem: () => {
      throw new Error('unavailable')
    },
  })
  try {
    expect(readRailExpanded()).toBe(false)
    setRailExpanded(true)
    expect(useRail.getState().expanded).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    useRail.setState({ expanded: false })
  }
})
