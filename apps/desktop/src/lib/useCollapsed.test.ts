import { beforeEach, expect, test, vi } from 'vitest'
import type { GroupImperativeHandle, PanelImperativeHandle } from 'react-resizable-panels'

const store = vi.hoisted(() => ({
  panels: {} as Record<string, Record<string, number>>,
  setPanelLayout: vi.fn((id: string, layout: Record<string, number>) => {
    store.panels[id] = layout
  }),
}))
vi.mock('../store', () => ({ useStore: { getState: () => store } }))
const { closePanel, openPanel } = await import('./useCollapsed')
import {
  CHAT_PANEL,
  CHAT_OPEN_SIZES,
  CHAT_DEFAULT_SIZE,
  CHAT_MAX_WIDTH,
  CHAT_MIN_WIDTH,
  CANVAS_PANEL,
} from './panelLayout'

beforeEach(() => {
  store.panels = {}
  vi.clearAllMocks()
})

function panel(size: number): PanelImperativeHandle {
  return {
    isCollapsed: () => size === 0,
    getSize: () => ({ asPercentage: size, inPixels: size * 10 }),
    collapse: vi.fn(),
    expand: vi.fn(),
    resize: vi.fn(),
  }
}

test('closing remembers the dragged width and fills the canvas without resizing Inspector', () => {
  store.panels['App-simple-open'] = { 'App-pane-5': 24 }
  const p = panel(42)
  const group: GroupImperativeHandle = {
    getLayout: () => ({ 'App-pane-2': 34, 'App-simple-chat': 42, 'App-pane-5': 24 }),
    setLayout: vi.fn(),
  }
  // The mocked panel never reports collapsing, so the hide is reported as not taking effect.
  expect(closePanel(p, 'App-simple-chat', 'App-simple-open', group, 'App-pane-2')).toBe(false)
  expect(store.panels['App-simple-open']).toEqual({ 'App-simple-chat': 42, 'App-pane-5': 24 })
  expect(group.setLayout).toHaveBeenCalledWith({
    'App-pane-2': 76,
    'App-simple-chat': 0,
    'App-pane-5': 24,
  })
  expect(p.collapse).not.toHaveBeenCalled()
})

test('closing an already hidden chat preserves its remembered width', () => {
  store.panels['App-simple-open'] = { 'App-simple-chat': 42 }
  const p = panel(0)
  expect(closePanel(p, 'App-simple-chat', 'App-simple-open')).toBe(true)
  expect(store.setPanelLayout).not.toHaveBeenCalled()
  expect(p.collapse).not.toHaveBeenCalled()
})

test('closing falls back to the panel when its fill layout is unavailable', () => {
  for (const group of [undefined, { getLayout: () => ({}), setLayout: vi.fn() }]) {
    const p = panel(42)
    closePanel(p, 'App-simple-chat', 'App-simple-open', group, 'App-pane-2')
    expect(p.collapse).toHaveBeenCalledOnce()
    expect(store.panels['App-simple-open']).toEqual({ 'App-simple-chat': 42 })
    if (group) expect(group.setLayout).not.toHaveBeenCalled()
  }
})

test('revealing uses the live layout even when the worktree has no saved Chat layout', () => {
  store.panels[CHAT_OPEN_SIZES] = { [CHAT_PANEL]: 42 }
  const p = panel(0)
  const group = {
    getLayout: () => ({ [CANVAS_PANEL]: 76, [CHAT_PANEL]: 0, 'App-pane-5': 24 }),
    setLayout: vi.fn(),
  }
  openPanel(p, CHAT_PANEL, CHAT_OPEN_SIZES, group, CANVAS_PANEL, CHAT_DEFAULT_SIZE, 20)
  expect(group.setLayout).toHaveBeenCalledWith({
    [CANVAS_PANEL]: 34,
    [CHAT_PANEL]: 42,
    'App-pane-5': 24,
  })
  expect(p.expand).not.toHaveBeenCalled()
})

test('opening delegates to the panel constraints when the canvas is narrower than the minimum', () => {
  const p = panel(0)
  const group = {
    getLayout: () => ({ [CANVAS_PANEL]: 12, [CHAT_PANEL]: 0, 'App-pane-5': 88 }),
    setLayout: vi.fn(),
  }
  openPanel(p, CHAT_PANEL, CHAT_OPEN_SIZES, group, CANVAS_PANEL, CHAT_DEFAULT_SIZE, 20)
  expect(group.setLayout).not.toHaveBeenCalled()
  expect(p.expand).toHaveBeenCalledOnce()
  expect(p.resize).toHaveBeenCalledWith('35%')
})

test('opening clamps remembered and default sizes against rem bounds on wide and narrow groups', () => {
  // Wide 2560px group (13px root): 28rem = 14.21875%, 48.5rem = 24.62890625%.
  // A remembered 45% clamps down to 48.5rem so the canvas keeps the rest.
  store.panels[CHAT_OPEN_SIZES] = { [CHAT_PANEL]: 45 }
  const wideGroup = {
    getLayout: () => ({ [CANVAS_PANEL]: 100, [CHAT_PANEL]: 0 }),
    setLayout: vi.fn(),
  }
  openPanel(
    panel(0),
    CHAT_PANEL,
    CHAT_OPEN_SIZES,
    wideGroup,
    CANVAS_PANEL,
    CHAT_DEFAULT_SIZE,
    CHAT_MIN_WIDTH,
    CHAT_MAX_WIDTH,
    { axisSize: 2560, rootFontSize: 13 },
  )
  const maxPct = (48.5 * 13 * 100) / 2560
  expect(wideGroup.setLayout).toHaveBeenCalledWith({
    [CANVAS_PANEL]: 100 - maxPct,
    [CHAT_PANEL]: maxPct,
  })

  // A remembered 16% on 2560px is above 28rem (14.2%) and stays 16% without jumping to 20%.
  store.panels[CHAT_OPEN_SIZES] = { [CHAT_PANEL]: 16 }
  wideGroup.setLayout.mockClear()
  openPanel(
    panel(0),
    CHAT_PANEL,
    CHAT_OPEN_SIZES,
    wideGroup,
    CANVAS_PANEL,
    CHAT_DEFAULT_SIZE,
    CHAT_MIN_WIDTH,
    CHAT_MAX_WIDTH,
    { axisSize: 2560, rootFontSize: 13 },
  )
  expect(wideGroup.setLayout).toHaveBeenCalledWith({ [CANVAS_PANEL]: 84, [CHAT_PANEL]: 16 })

  // Narrow 416px group (e.g. Inspector taking 70%): 28rem = 87.5%, exceeding both default 35% and
  // what CANVAS_MIN_SIZE spares, so openPanel delegates to expand + resize at 87.5% instead of 35%
  // (which would fall below minSize / 2 and collapse back to 0).
  store.panels = {}
  const narrowPanel = panel(0)
  const narrowGroup = {
    getLayout: () => ({ [CANVAS_PANEL]: 100, [CHAT_PANEL]: 0 }),
    setLayout: vi.fn(),
  }
  openPanel(
    narrowPanel,
    CHAT_PANEL,
    CHAT_OPEN_SIZES,
    narrowGroup,
    CANVAS_PANEL,
    CHAT_DEFAULT_SIZE,
    CHAT_MIN_WIDTH,
    CHAT_MAX_WIDTH,
    { axisSize: 416, rootFontSize: 13 },
  )
  expect(narrowGroup.setLayout).not.toHaveBeenCalled()
  expect(narrowPanel.expand).toHaveBeenCalledOnce()
  expect(narrowPanel.resize).toHaveBeenCalledWith('87.5%')
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { useCollapsed } from './useCollapsed'
test('the first render matches the requested visibility', () => {
  function Panel({ shown }: { shown: boolean }) {
    return useCollapsed('chat', shown).collapsed ? 'closed' : 'open'
  }
  expect(renderToStaticMarkup(createElement(Panel, { shown: true }))).toBe('open')
  expect(renderToStaticMarkup(createElement(Panel, { shown: false }))).toBe('closed')
})
