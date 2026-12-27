const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateCursor: 0,
  refCursor: 0,
  effectCursor: 0,
  prevDeps: [] as Array<readonly unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | void>,
  pendingEffects: [] as Array<{ index: number; effect: import('react').EffectCallback }>,
  docProps: null as Record<string, unknown> | null,
}))

vi.mock('./LimitNotice', () => ({
  default: () => null,
  LimitPrimary: () => null,
  LimitMenuItems: () => null,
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
  useEffect: (effect: import('react').EffectCallback, deps?: readonly unknown[]) => {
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

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('react-resizable-panels', () => ({
  Panel: ({ children }: { children?: unknown }) => children ?? null,
  Separator: () => null,
  usePanelRef: () => ({ current: null }),
}))
vi.mock('./PersistedGroup', () => ({
  default: ({ children }: { children?: unknown }) => children ?? null,
}))
vi.mock('./Canvas', () => ({ default: () => null }))
vi.mock('./ProviderRunsPanel', () => ({ default: () => null }))
vi.mock('./PlanSteps', () => ({ default: () => null }))
vi.mock('./TerminalControl', () => ({ default: () => null }))
vi.mock('./TerminalPane', () => ({ default: () => null }))
vi.mock('./WorkFeedback', () => ({ default: () => null }))
vi.mock('./status/StatusLabel', () => ({ default: () => null }))
vi.mock('./PlanDocument', () => ({
  default: (props: Record<string, unknown>) => {
    if (props.title === 'Saved plan') hooks.docProps = props
    return null
  },
}))
vi.mock('../lib/clock', () => ({ useClockTick: () => {} }))
vi.mock('../lib/planningScope', () => ({
  usePlanningTask: () => null,
  usePlanningSelection: (select: (s: { selectDraft: () => void }) => unknown) =>
    select({ selectDraft: () => {} }),
}))
vi.mock('../lib/useStageModel', () => ({ useStageModel: () => null }))
vi.mock('../lib/ipc', () => ({
  onProposal: vi.fn(() => Promise.resolve(() => {})),
  planContext: vi.fn(() => Promise.resolve('')),
  planRead: vi.fn(),
  planTransferPending: vi.fn(() => Promise.resolve(null)),
  planWrite: vi.fn(),
  proposalApply: vi.fn(),
  proposalRead: vi.fn(() => Promise.resolve(null)),
}))
vi.mock('../store', async (original) => {
  const store = await original<typeof import('../store')>()
  return {
    ...store,
    useStore: Object.assign(
      <T>(select: (state: ReturnType<typeof store.useStore.getState>) => T) =>
        select(store.useStore.getState()),
      store.useStore,
    ),
  }
})

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { planRead, planWrite } from '../lib/ipc'
import { planDrafts } from '../lib/planDrafts'
import { useStore } from '../store'
import { plannerSessionId } from '../types'
import PlanView from './PlanView'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function renderAndFlush() {
  hooks.stateCursor = 0
  hooks.refCursor = 0
  hooks.effectCursor = 0
  hooks.pendingEffects = []
  const markup = renderToStaticMarkup(createElement(PlanView))
  for (const { index, effect } of hooks.pendingEffects) {
    hooks.cleanups[index]?.()
    hooks.cleanups[index] = effect()
  }
  return markup
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  hooks.states = []
  hooks.refs = []
  hooks.prevDeps = []
  hooks.cleanups = []
  hooks.pendingEffects = []
  hooks.docProps = null
  planDrafts.clear()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'Project',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({
    devices: [
      {
        id: 'claude',
        name: 'Claude',
        command: 'claude',
        kind: 'agent',
        source: 'builtin',
        category: 'agents',
      },
    ],
    agentRoles: { plan: ['claude'] },
  })
})

afterEach(() => {
  for (const cleanup of hooks.cleanups) cleanup?.()
  vi.useRealTimers()
})

function bumpPlannerActivity(sequence: number) {
  const sid = plannerSessionId('claude', 'p', null)
  useStore.setState((s) => ({
    sessions: {
      ...s.sessions,
      [sid]: {
        running: true,
        activity: [{ sequence }],
      } as unknown as (typeof s.sessions)[string],
    },
  }))
  renderAndFlush()
  vi.advanceTimersByTime(1000)
  renderAndFlush()
}

test('a background read started before a save never overwrites the saved plan', async () => {
  const initial = deferred<{ text: string; cut: boolean }>()
  const staleRead = deferred<{ text: string; cut: boolean }>()
  let reads = 0
  vi.mocked(planRead).mockImplementation(() => {
    reads += 1
    // First effect reads for proposal + plan; return initial until activity triggers staleRead.
    return reads <= 2 ? initial.promise : staleRead.promise
  })
  vi.mocked(planWrite).mockResolvedValue(true)

  renderAndFlush()
  initial.resolve({ text: 'v1', cut: false })
  await flushMicrotasks()
  renderAndFlush()
  expect(hooks.docProps?.value).toBe('v1')

  // Planner activity starts a background read while the file on disk is still v1.
  bumpPlannerActivity(1)
  expect(reads).toBeGreaterThan(2)

  // User edits to v2 and saves before the background read resolves.
  ;(hooks.docProps!.onChange as (text: string) => void)('v2')
  renderAndFlush()
  const savePromise = (hooks.docProps!.onSave as () => Promise<boolean>)()
  await flushMicrotasks()
  await savePromise
  renderAndFlush()
  expect(hooks.docProps?.value).toBe('v2')
  expect(hooks.docProps?.edited).toBe(false)

  // The earlier background read finally resolves with v1: it must be ignored.
  staleRead.resolve({ text: 'v1', cut: false })
  await flushMicrotasks()
  renderAndFlush()
  expect(hooks.docProps?.value).toBe('v2')
  expect(hooks.docProps?.overwrite).toBe(false)

  // A subsequent edit saves against the v2 base, not the stale v1 base.
  ;(hooks.docProps!.onChange as (text: string) => void)('v3')
  renderAndFlush()
  await (hooks.docProps!.onSave as () => Promise<boolean>)()
  expect(planWrite).toHaveBeenLastCalledWith('p', undefined, 'v3', 'v2')
})

test('a successful background read never clears a failed save error', async () => {
  vi.mocked(planRead).mockResolvedValue({ text: 'v1', cut: false })
  vi.mocked(planWrite).mockRejectedValue(new Error('Disk full'))

  renderAndFlush()
  await flushMicrotasks()
  renderAndFlush()

  await (hooks.docProps!.onSave as () => Promise<boolean>)()
  await flushMicrotasks()
  renderAndFlush()
  expect(hooks.docProps?.hint).toContain('Disk full')

  // Background read succeeds afterwards, but the save error stays visible.
  bumpPlannerActivity(1)
  await flushMicrotasks()
  renderAndFlush()
  expect(hooks.docProps?.hint).toContain('Disk full')
})

test('a failed background read does not hide the unsaved changes hint', async () => {
  const bgRead = deferred<{ text: string; cut: boolean }>()
  let reads = 0
  vi.mocked(planRead).mockImplementation(() => {
    reads += 1
    return reads <= 2 ? Promise.resolve({ text: 'v1', cut: false }) : bgRead.promise
  })

  renderAndFlush()
  await flushMicrotasks()
  renderAndFlush()

  bumpPlannerActivity(1)
  ;(hooks.docProps!.onChange as (text: string) => void)('v2')
  renderAndFlush()
  expect(hooks.docProps?.hint).toBe('Unsaved changes · saving clears applied assignments')

  bgRead.reject(new Error('Transient read error'))
  await flushMicrotasks()
  renderAndFlush()
  expect(hooks.docProps?.hint).toBe('Unsaved changes · saving clears applied assignments')
})

test.each([
  ['claude', undefined, true],
  ['claude', { original: 'digest', outdated: true }, false],
  ['codex', undefined, false],
] as const)(
  'changed highlights offer %s a restart only when it applies them (briefing %o)',
  (adapter, conversationBriefing, restarts) => {
    vi.mocked(planRead).mockResolvedValue({ text: '', cut: false })
    const sid = plannerSessionId('claude', 'p', null)
    useStore.setState({
      highlighted: ['web'],
      planStartedWith: { [sid]: '' },
      sessions: { [sid]: { running: true } as never },
      sessionRecords: [{ id: sid, metadata: { adapter }, conversationBriefing } as never],
    })
    const markup = renderAndFlush()
    expect(markup.includes('Highlights changed — restart to apply')).toBe(restarts)
    expect(markup.includes('start a new conversation to apply')).toBe(!restarts)
    expect(markup.includes('planner-stale-action')).toBe(restarts)
  },
)

test('switching planners refreshes the plan even with matching activity or a pending timer', async () => {
  vi.mocked(planRead).mockResolvedValue({ text: 'v1', cut: false })
  useStore.setState({
    devices: [
      {
        id: 'claude',
        name: 'Claude',
        command: 'claude',
        kind: 'agent',
        source: 'builtin',
        category: 'agents',
      },
      {
        id: 'codex',
        name: 'Codex',
        command: 'codex',
        kind: 'agent',
        source: 'builtin',
        category: 'agents',
      },
    ],
    agentRoles: { plan: ['claude', 'codex'] },
  })
  const claudeSid = plannerSessionId('claude', 'p', null)
  const codexSid = plannerSessionId('codex', 'p', null)
  useStore.setState({
    sessions: {
      [claudeSid]: { running: true, activity: [{ sequence: 1 }] } as never,
      [codexSid]: { running: true, activity: [{ sequence: 1 }] } as never,
    },
    planActive: 'claude',
  })

  renderAndFlush()
  await flushMicrotasks()
  const readsAfterMount = vi.mocked(planRead).mock.calls.length

  // Both planners have identical running/state/reply/sequence values: switching still refreshes.
  useStore.setState({ planActive: 'codex' })
  renderAndFlush()
  vi.advanceTimersByTime(1000)
  renderAndFlush()
  await flushMicrotasks()
  const readsAfterSwitch = vi.mocked(planRead).mock.calls.length
  expect(readsAfterSwitch).toBeGreaterThan(readsAfterMount)

  // Activity on Codex followed by switching back to Claude within 1s still refreshes the plan.
  useStore.setState((s) => ({
    sessions: {
      ...s.sessions,
      [codexSid]: { running: true, activity: [{ sequence: 2 }] } as never,
    },
  }))
  vi.advanceTimersByTime(200)
  useStore.setState({ planActive: 'claude' })
  renderAndFlush()
  vi.advanceTimersByTime(1000)
  renderAndFlush()
  await flushMicrotasks()
  expect(vi.mocked(planRead).mock.calls.length).toBeGreaterThan(readsAfterSwitch)
})
