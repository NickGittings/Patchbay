import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, test, vi } from 'vitest'
import { restartTerminal, startTerminal } from '../lib/sessions'
import { recordPlannerStart } from '../lib/stageRecord'
import { controlTask, launchFromControl } from '../lib/launchFromControl'
import TerminalControl from './TerminalControl'
import { plannerSessionId, type SessionState } from '../types'

const state = vi.hoisted(() => ({ connected: true }))
const setMessage = vi.hoisted(() => vi.fn())
vi.mock('../store', () => {
  const getState = () => ({ serviceConnected: state.connected, project: undefined, setMessage })
  return {
    useStore: Object.assign(
      (select: (s: ReturnType<typeof getState>) => unknown) => select(getState()),
      { getState },
    ),
  }
})
vi.mock('../lib/stageRecord', () => ({ recordPlannerStart: vi.fn() }))
vi.mock('../lib/sessions', () => ({
  autoControlsAgent: () => false,
  newConversation: vi.fn(),
  startTerminal: vi.fn(),
  restartTerminal: vi.fn(),
  stopTerminal: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
  state.connected = true
})
const render = (componentId = 'web', session?: SessionState, kind: 'agent' | 'task' = 'agent') =>
  renderToStaticMarkup(
    createElement(TerminalControl, {
      kind,
      componentId,
      terminalId: 'agent',
      sid: 'session',
      task: null,
      session,
    }),
  )

test('only interactive agent scopes offer New conversation', () => {
  for (const scope of ['web', '@plan', '@task']) expect(render(scope)).toContain('New conversation')
  for (const scope of ['@review', '@merge', '@map', '@scan', '@coordinator', '@worker'])
    expect(render(scope)).not.toContain('New conversation')
  expect(render('web', undefined, 'task')).not.toContain('New conversation')
})

test('context renders unavailable explicitly and preserves fractional percentages in telemetry', () => {
  expect(render()).toContain('Context unavailable')
  const session: SessionState = {
    running: true,
    generation: 42,
    status: {
      lastOutputMs: null,
      active: false,
      agent: null,
      url: null,
      ready: false,
      healthy: null,
      stopped: false,
      seenMs: null,
      context: {
        usedTokens: 25000,
        windowTokens: 200000,
        usedPercent: 12.5,
        observedMs: 1000,
        compaction: 'compacting',
        lastCompactionMs: null,
      },
    },
  }
  expect(render('web', session)).toContain('Context 13%')
  expect(render('web', session)).toContain('Compacting…')
  expect(render('web', session)).toContain('25,000')
  state.connected = false
  expect(render('web', session)).toContain('(historical)')
  expect(render('web', session)).not.toContain('Compacting…')
  session.status!.context!.compaction = 'idle'
  session.status!.context!.lastCompactionMs = 900
  expect(render('web', session)).toContain('Last compacted')
})

test('only an existing planner restarts and records the owning main worktree', async () => {
  const sid = plannerSessionId('claude', 'other', null)
  vi.mocked(restartTerminal).mockResolvedValue('request')
  vi.mocked(startTerminal).mockResolvedValue(undefined)
  await launchFromControl('agent', '@plan', 'claude', sid, '_worktree_main', 'other')
  expect(restartTerminal).toHaveBeenLastCalledWith('@plan', 'claude', null, 'other')
  expect(recordPlannerStart).toHaveBeenCalledWith('other', null, 'claude', 'request', {
    origin: 'manual',
  })
  await launchFromControl('agent', '@plan', 'claude', undefined, 'task', 'other')
  await launchFromControl('agent', 'web', 'claude', 'session', 'task', 'other')
  expect(startTerminal).toHaveBeenCalledTimes(2)
  expect(restartTerminal).toHaveBeenCalledTimes(1)
  expect(recordPlannerStart).toHaveBeenCalledTimes(1)
  expect(setMessage).not.toHaveBeenCalled()
})

test('a planner from before scoped plans never restarts the worktree’s own planner', async () => {
  vi.mocked(startTerminal).mockResolvedValue(undefined)
  await launchFromControl('agent', '@plan', 'claude', 'legacy', null, 'other')
  expect(restartTerminal).not.toHaveBeenCalled()
  expect(startTerminal).toHaveBeenCalledWith('@plan', 'claude', null, 'other')
  expect(setMessage).toHaveBeenCalledWith(expect.stringContaining('predates worktree plans'))
})

test('a control names a main planner’s worktree, not its recorded sentinel', () => {
  expect(controlTask('@plan', '_worktree_main')).toBeNull()
  expect(controlTask('@plan', '_project_draft')).toBe('_project_draft')
  expect(controlTask('web', 'task')).toBe('task')
})
