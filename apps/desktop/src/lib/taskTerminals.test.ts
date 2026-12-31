import { expect, test } from 'vitest'
import type { FlowNode } from '../store'
import {
  MAP_SCOPE,
  MERGE_SCOPE,
  PLAN_SCOPE,
  REVIEW_SCOPE,
  SCAN_SCOPE,
  STACK_AGENT_TERMINAL,
  TASK_ROOT_SCOPE,
  WORKER_SCOPE,
  sessionId,
  type SessionRecord,
  type TerminalSpec,
  type SessionState,
} from '../types'
import { foldsTile, retainedTerminal, taskTerminals, tileLabel } from './taskTerminals'

const agent: TerminalSpec = { id: 'agent', name: 'Claude', command: 'claude', kind: 'agent' }
const shell: TerminalSpec = { id: 'shell', name: 'Shell', command: 'zsh', kind: 'shell' }
const nodes = [{ id: 'api', data: { name: 'API', terminals: [agent] } }] as unknown as FlowNode[]
const metadata = (
  componentId: string,
  extra: Partial<SessionRecord['metadata']> = {},
  spec: Partial<SessionRecord['spec']> = {},
) =>
  ({
    id: 'sid',
    spec: { command: 'claude', cwd: '/p', ...spec },
    metadata: {
      projectId: 'p',
      projectRoot: '/p',
      projectName: 'P',
      componentId,
      terminalId: agent.id,
      name: agent.name,
      kind: agent.kind,
      adapter: null,
      conversationId: null,
      ...extra,
    },
  }) as SessionRecord
const retained = (componentId: string, terminal = agent) =>
  retainedTerminal('sid', { componentId, terminal }, nodes)
const root = (terminal: TerminalSpec) =>
  taskTerminals({ rootTerminals: [terminal], componentTerminals: [] }, nodes, {}, 'p', null)[0]

test.each([
  [REVIEW_SCOPE, 'Reviewer'],
  [MERGE_SCOPE, 'Merge'],
  [TASK_ROOT_SCOPE, 'Builder'],
  ['api', 'Builder · API'],
  [WORKER_SCOPE, 'Sub-builder'],
])('a messaged %s agent keeps its role before and after the record arrives', (scope, role) => {
  const entry = { ...retained(scope), sid: sessionId(scope, agent.id, null, 'p') }
  const state = {
    teams: { p: [{ lead: { sessionId: 'other' }, scopes: { [entry.sid]: {} } }] },
    runs: {},
    archivedTasks: {},
  } as never
  expect(tileLabel(entry, undefined, state)).toBe(role)
  expect(tileLabel(entry, { ...metadata(scope), id: entry.sid }, state)).toBe(role)
})

test.each(['launching', 'running', 'complete', 'stopped'])('task tile during %s', (state) => {
  const entry = { ...retained(WORKER_SCOPE), sid: sessionId(WORKER_SCOPE, agent.id, null, 'p') }
  const runs = {
    p: [
      {
        projectId: 'p',
        jobs: [
          {
            state,
            resultKind: 'task',
            requestId: agent.id,
            sessionId: state === 'launching' ? null : entry.sid,
          },
        ],
      },
    ],
  }
  const coordination = {
    teams: {},
    runs: state === 'stopped' ? {} : runs,
    archivedTasks: state === 'stopped' ? runs : {},
  } as never
  expect(tileLabel(entry, undefined, coordination)).toBe('Task')
  expect(tileLabel(entry, { ...metadata(WORKER_SCOPE), id: entry.sid }, coordination)).toBe('Task')
})

test('the lead takes priority over the root launch role', () => {
  const entry = root(agent)
  const state = {
    teams: { p: [{ lead: { sessionId: entry.sid } }] },
    runs: {},
    archivedTasks: {},
  } as never
  expect(tileLabel(entry, undefined, state)).toBe('Lead')
})

test('terminals that are not agents get no role label', () => {
  expect(tileLabel(root(shell))).toBeUndefined()
  expect(tileLabel(retained(REVIEW_SCOPE, shell))).toBeUndefined()
})

test.each([
  [MAP_SCOPE, 'deps', 'Dependencies'],
  [MAP_SCOPE, STACK_AGENT_TERMINAL, 'Stack'],
  [SCAN_SCOPE, 'scan', 'Scan'],
])('non-implementing %s agent (%s) keeps its specific tile label %s', (scope, id, role) => {
  const term = { ...agent, id }
  const entry = { ...retained(scope, term), sid: sessionId(scope, id, null, 'p') }
  expect(tileLabel(entry)).toBe(role)
  expect(tileLabel(entry, { ...metadata(scope, { terminalId: id }), id: entry.sid })).toBe(role)
})

test('extension agents keep the Extension label, and plain chat agents stay Agent', () => {
  const rootEntry = root(agent)
  expect(
    tileLabel(rootEntry, {
      ...metadata(TASK_ROOT_SCOPE, { extensionId: 'docker' }),
      id: rootEntry.sid,
    }),
  ).toBe('Extension')
  const compEntry = retained('api')
  expect(
    tileLabel(compEntry, { ...metadata('api', { extensionId: 'docker' }), id: compEntry.sid }),
  ).toBe('Extension · API')
  expect(
    tileLabel(rootEntry, {
      ...metadata(TASK_ROOT_SCOPE, {}, { purpose: 'chat' }),
      id: rootEntry.sid,
    }),
  ).toBe('Agent')
})

const runtime = (componentId: string, taskId: string | null = null) => ({
  projectId: 'p',
  taskId,
  componentId,
  terminal: shell,
})
const empty = { rootTerminals: [], componentTerminals: [] }
const running = { running: true }
const exited = { running: false, exitCode: 1 }

test('detection agents tile in Build whichever worktree is active', () => {
  const runtimes = { detect: runtime(MAP_SCOPE) }
  const sids = (task: string | null) =>
    taskTerminals(empty, nodes, runtimes, 'p', task, { detect: running }).map((e) => e.sid)
  expect(sids(null)).toEqual(['detect'])
  expect(sids('other-task')).toEqual(['detect'])
})

test('an exited run stays in Build only while kept', () => {
  const runtimes = { stack: runtime('api') }
  const sids = (kept: string[]) =>
    taskTerminals(empty, nodes, runtimes, 'p', null, { stack: exited }, kept).map((e) => e.sid)
  expect(sids([])).toEqual([])
  expect(sids(['stack'])).toEqual(['stack'])
})

test('planner, review and merge sessions never tile in Build, even when running or kept', () => {
  for (const scope of [PLAN_SCOPE, REVIEW_SCOPE, MERGE_SCOPE]) {
    const entries = taskTerminals(empty, nodes, { s: runtime(scope) }, 'p', null, { s: running }, [
      's',
    ])
    expect(entries).toEqual([])
  }
})

test('only unviewed, finished tiles fold and unseen failures stay visible', () => {
  const entry = retained('api')
  const exit = { running: false, exitCode: 0 }
  const folds = (session?: SessionState) => foldsTile(entry, session, null, null, {}, [])
  expect(folds(exit)).toBe(true)
  expect(folds({ running: false, interrupted: true })).toBe(true)
  expect(folds()).toBe(false)
  expect(folds({ running: true })).toBe(false)
  expect(folds({ running: false, disconnected: true })).toBe(false)
  expect(folds({ running: false, exitedMs: 5 })).toBe(false)
  expect(foldsTile(entry, exit, 'sid', null, {}, [])).toBe(false)
  expect(foldsTile(entry, exit, null, 'sid', {}, [])).toBe(false)
  expect(foldsTile(entry, exit, null, null, { sid: 'all' }, [])).toBe(false)
  expect(foldsTile(entry, exit, null, null, {}, ['sid'])).toBe(false)
  expect(foldsTile(entry, { running: false, exitedMs: 5 }, null, null, {}, [], ['sid'])).toBe(true)
})
