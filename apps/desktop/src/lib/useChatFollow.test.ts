const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateCursor: 0,
  refCursor: 0,
  effectCursor: 0,
  prevDeps: [] as Array<readonly unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | void>,
  pendingEffects: [] as Array<{ index: number; effect: import('react').EffectCallback }>,
}))

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hooks.stateCursor++
    if (!(index in hooks.states))
      hooks.states[index] = typeof initial === 'function' ? initial() : initial
    return [
      hooks.states[index],
      (value: unknown) => {
        hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value
      },
    ]
  },
  useRef: (initial: unknown) => {
    const index = hooks.refCursor++
    if (!(index in hooks.refs)) hooks.refs[index] = { current: initial }
    return hooks.refs[index]
  },
  useLayoutEffect: (effect: import('react').EffectCallback, deps?: readonly unknown[]) => {
    const index = hooks.effectCursor++
    const prev = hooks.prevDeps[index]
    const changed =
      !prev || !deps || prev.length !== deps.length || deps.some((d, i) => !Object.is(d, prev[i]))
    if (changed) {
      hooks.prevDeps[index] = deps
      hooks.pendingEffects.push({ index, effect })
    }
  },
}))

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { forgetFollow, initialFollow, rememberFollow, restoreFollow } from './chatNavigation'
import { useChatFollow } from './useChatFollow'

type Listener = () => void

function makeFakeThread({
  entryId = 'm1',
  entryTop,
  scrollHeight = 1000,
  clientHeight = 500,
  scrollTop = 0,
  animations = [] as Array<{ endTime: number; finish: () => void }>,
  emitScrollOnWrite = true,
  onScroll = () => {},
}: {
  entryId?: string
  entryTop: () => number
  scrollHeight?: number
  clientHeight?: number
  scrollTop?: number
  animations?: Array<{ endTime: number; finish: () => void }>
  emitScrollOnWrite?: boolean
  onScroll?: () => void
}) {
  const listeners = new Map<string, Set<Listener>>()
  const entry = {
    dataset: { chatEntry: entryId },
    closest: () => null,
    getBoundingClientRect: () => ({ top: entryTop(), bottom: entryTop() + 40 }),
  }
  let top = scrollTop
  const el = {
    scrollHeight,
    clientHeight,
    children: [],
    get scrollTop() {
      return top
    },
    set scrollTop(value: number) {
      top = Math.min(value, Math.max(0, el.scrollHeight - el.clientHeight))
      if (emitScrollOnWrite) onScroll()
    },
    querySelectorAll: () => [entry],
    getBoundingClientRect: () => ({ top: 0, bottom: clientHeight }),
    getAnimations: () =>
      animations.map((a) => ({
        effect: { getComputedTiming: () => ({ endTime: a.endTime }) },
        finish: a.finish,
      })),
    addEventListener: (type: string, fn: Listener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener: (type: string, fn: Listener) => {
      listeners.get(type)?.delete(fn)
    },
    dispatch: (type: string) => {
      for (const fn of listeners.get(type) ?? []) fn()
    },
    scrollTo: ({ top, behavior }: { top: number; behavior?: string }) => {
      if (behavior === 'smooth') return
      el.scrollTop = Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight))
    },
  }
  return el as unknown as HTMLDivElement & {
    scrollHeight: number
    clientHeight: number
    dispatch: (type: string) => void
  }
}

let resizeCallback: (() => void) | undefined

function mount(
  el: HTMLDivElement,
  scope = 'proj-a',
  contentKey = 'c1',
  onHandle?: (handle: ReturnType<typeof useChatFollow>) => void,
) {
  hooks.stateCursor = 0
  hooks.refCursor = 0
  hooks.effectCursor = 0
  hooks.pendingEffects = []
  let result!: ReturnType<typeof useChatFollow>
  const capture = (value: ReturnType<typeof useChatFollow>) => {
    result = value
  }
  function Harness() {
    capture(useChatFollow(scope, 'b1', [], contentKey))
    return null
  }
  renderToStaticMarkup(createElement(Harness))
  onHandle?.(result)
  ;(result.threadRef as { current: HTMLDivElement | null }).current = el
  for (const { index, effect } of hooks.pendingEffects) {
    hooks.cleanups[index]?.()
    hooks.cleanups[index] = effect()
  }
  return result
}

beforeEach(() => {
  vi.useFakeTimers()
  hooks.states = []
  hooks.refs = []
  hooks.prevDeps = []
  hooks.cleanups = []
  hooks.pendingEffects = []
  resizeCallback = undefined
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        resizeCallback = cb
      }
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false }),
  })
})

afterEach(() => {
  for (const cleanup of hooks.cleanups) cleanup?.()
  forgetFollow('proj-a')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test('programmatic scroll and scrollend during restore keep the saved anchor and restore on resize', () => {
  const anchor = { id: 'm1', offset: 20 }
  rememberFollow('proj-a', {
    boundary: 'b1',
    anchor,
    state: { ...initialFollow([], 1), following: false, unread: 2 },
  })
  let layoutTop = 260
  let handle: ReturnType<typeof useChatFollow>
  const onScroll = vi.fn(() => handle.onScroll())
  // Container starts transiently short so writing scrollTop lands within 70px of the bottom.
  const el = makeFakeThread({
    entryTop: () => layoutTop - el.scrollTop,
    scrollHeight: 400,
    clientHeight: 350,
    onScroll,
  })
  mount(el, 'proj-a', 'c1', (value) => {
    handle = value
  })
  expect(onScroll).toHaveBeenCalledTimes(1)
  el.dispatch('scrollend')

  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor,
    state: { following: false, unread: 2 },
  })

  // Once the panel expands to its settled height, ResizeObserver re-applies the anchor.
  el.scrollHeight = 1200
  layoutTop = 320
  resizeCallback?.()
  expect(el.scrollTop).toBe(300)
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor,
    state: { following: false, unread: 2 },
  })

  // Reader input releases restoring so scrolling to the bottom resumes following.
  el.dispatch('wheel')
  el.scrollTop = el.scrollHeight
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor: undefined,
    state: { following: true, unread: 0 },
  })
})

test('async restore scroll is ignored, while programmatic scrolls and reveals release restore', () => {
  const anchor = { id: 'm1', offset: 20 }
  rememberFollow('proj-a', {
    boundary: 'b1',
    anchor,
    state: { ...initialFollow([], 1), following: false, unread: 2 },
  })
  let layoutTop = 260
  let handle: ReturnType<typeof useChatFollow>
  const el = makeFakeThread({
    entryTop: () => layoutTop - el.scrollTop,
    scrollHeight: 400,
    clientHeight: 350,
    emitScrollOnWrite: false,
  })
  handle = mount(el)
  // Browser delivers the async scroll event for restoreAnchor's clamped write (50).
  expect(el.scrollTop).toBe(50)
  handle.onScroll()
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor,
    state: { following: false, unread: 2 },
  })

  // A programmatic scroll to a different position releases restoring and is not undone on resize.
  el.scrollHeight = 1200
  layoutTop = 320
  el.scrollTop = 0
  handle.onScroll()
  resizeCallback?.()
  expect(el.scrollTop).toBe(0)
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor: { id: 'm1', offset: 320 },
    state: { following: false, unread: 2 },
  })
})

test('reveal releases restore even without a scroll event so resize does not snap back', () => {
  const anchor = { id: 'm1', offset: 20 }
  rememberFollow('proj-a', {
    boundary: 'b1',
    anchor,
    state: { ...initialFollow([], 1), following: false, unread: 2 },
  })
  const el = makeFakeThread({
    entryTop: () => 320 - el.scrollTop,
    scrollHeight: 1200,
    clientHeight: 350,
    emitScrollOnWrite: false,
  })
  const handle = mount(el)
  expect(el.scrollTop).toBe(300)
  // Simulate scrollIntoView moving to the bottom without an intervening scroll event before resize.
  el.scrollTop = el.scrollHeight
  handle.onReveal()
  resizeCallback?.()
  expect(el.scrollTop).toBe(850)
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor: undefined,
    state: { following: true, unread: 0 },
  })
})

test('reveal on a folded section keeps the revealed block without snapping back to the old anchor', () => {
  const anchor = { id: 'm1', offset: 20 }
  rememberFollow('proj-a', {
    boundary: 'b1',
    anchor,
    state: { ...initialFollow([], 1), following: false, unread: 2 },
  })
  let layoutTop = 320
  const el = makeFakeThread({
    entryTop: () => layoutTop - el.scrollTop,
    scrollHeight: 1200,
    clientHeight: 350,
    emitScrollOnWrite: false,
  })
  const handle = mount(el)
  expect(el.scrollTop).toBe(300)
  // Opening a folded section shifts layout without firing a scroll event on the thread itself.
  el.scrollTop = 600
  layoutTop = 650
  handle.onReveal()
  resizeCallback?.()
  expect(el.scrollTop).toBe(600)
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor: { id: 'm1', offset: 50 },
    state: { following: false, unread: 2 },
  })
})

test('missing anchor during restore clears restoring so programmatic scrolls apply', () => {
  rememberFollow('proj-a', {
    boundary: 'b1',
    anchor: { id: 'deleted-entry', offset: 20 },
    state: { ...initialFollow([], 1), following: false, unread: 1 },
  })
  let handle: ReturnType<typeof useChatFollow>
  const el = makeFakeThread({
    entryId: 'm1',
    entryTop: () => 200 - el.scrollTop,
    scrollHeight: 1200,
    clientHeight: 350,
    onScroll: () => handle.onScroll(),
  })
  mount(el, 'proj-a', 'c1', (value) => {
    handle = value
  })
  el.scrollTop = el.scrollHeight
  expect(restoreFollow('proj-a', 'b1', [])).toMatchObject({
    anchor: undefined,
    state: { following: true, unread: 0 },
  })
})

test('finite entrance animations finish before restoreAnchor measures the entry position', () => {
  rememberFollow('proj-a', {
    boundary: 'b1',
    anchor: { id: 'm1', offset: 20 },
    state: { ...initialFollow([], 1), following: false },
  })
  let entranceOffset = 4
  const finishedInfinite = vi.fn()
  const el = makeFakeThread({
    entryTop: () => 220 + entranceOffset - el.scrollTop,
    animations: [
      {
        endTime: 200,
        finish: () => {
          entranceOffset = 0
        },
      },
      {
        endTime: Infinity,
        finish: finishedInfinite,
      },
    ],
  })
  mount(el)
  expect(el.scrollTop).toBe(200)
  expect(finishedInfinite).not.toHaveBeenCalled()
})

test('jump to latest scrolls to the grown bottom when scrollend or the settle timer ends the jump', () => {
  let handle: ReturnType<typeof useChatFollow>
  const el = makeFakeThread({
    entryTop: () => 100 - el.scrollTop,
    scrollHeight: 1000,
    clientHeight: 400,
    onScroll: () => handle?.onScroll(),
  })
  handle = mount(el)
  // Reader scrolls up first.
  el.scrollTop = 0
  handle.onScroll()
  expect(restoreFollow('proj-a', 'b1', []).state.following).toBe(false)

  // Jump starts toward 1000, then content grows past 70px without changing contentKey.
  handle.jump()
  el.scrollHeight = 1300
  el.scrollTop = 600
  handle.onScroll()
  expect(el.scrollTop).toBe(600)
  el.dispatch('scrollend')
  expect(el.scrollTop).toBe(900)
  expect(restoreFollow('proj-a', 'b1', []).state.following).toBe(true)

  // Same flow settling through the timeout instead of scrollend.
  el.scrollTop = 0
  handle.onScroll()
  handle.jump()
  el.scrollHeight = 1500
  vi.advanceTimersByTime(1000)
  expect(el.scrollTop).toBe(1100)

  // Reader takeover cancels the jump without forcing a scroll to the bottom.
  el.scrollTop = 0
  handle.onScroll()
  handle.jump()
  el.scrollHeight = 1800
  el.dispatch('pointerdown')
  vi.advanceTimersByTime(1000)
  expect(el.scrollTop).toBe(0)
})
