import { expect, test } from 'vitest'
import type { FlowNode } from '../store'
import {
  MAP_SCOPE,
  MERGE_SCOPE,
  PLAN_SCOPE,
  REVIEW_SCOPE,
  TASK_ROOT_SCOPE,
  WORKER_SCOPE,
  type TerminalSpec,
  type SessionState,
} from '../types'
import { foldsTile, retainedTerminal, taskTerminals, tileLabel } from './taskTerminals'

const agent: TerminalSpec = { id: 'agent', name: 'Claude', command: 'claude', kind: 'agent' }
const shell: TerminalSpec = { id: 'shell', name: 'Shell', command: 'zsh', kind: 'shell' }
const nodes = [{ id: 'api', data: { name: 'API', terminals: [agent] } }] as unknown as FlowNode[]
const metadata = (componentId: string, branch?: string) => ({
  metadata: {
    projectId: 'p',
    projectRoot: '/p',
    projectName: 'P',
    componentId,
    terminalId: agent.id,
    name: agent.name,
    kind: agent.kind,
    adapter: null,
    branch,
    conversationId: null,
  },
})
const retained = (componentId: string, terminal = agent) =>
  retainedTerminal('sid', { componentId, terminal }, nodes)
const root = (terminal: TerminalSpec) =>
  taskTerminals({ rootTerminals: [terminal], componentTerminals: [] }, nodes, {}, 'p', null)[0]

test('a terminal on the map leads with its component', () => {
  expect(tileLabel(retained('api'), metadata('api'))).toBe('API')
})

test('a root agent leads with its role, before and after it has a record', () => {
  expect(tileLabel(root(agent))).toBe('Build')
  expect(tileLabel(root(agent), metadata(TASK_ROOT_SCOPE))).toBe('Build')
})

test('a root agent with a reviewed branch is labeled Fix', () => {
  expect(tileLabel(root(agent), metadata(TASK_ROOT_SCOPE, 'feature-x'))).toBe('Fix')
})

test.each([
  [REVIEW_SCOPE, 'Review'],
  [MERGE_SCOPE, 'Merge'],
  ['deleted-component', 'Build'],
])('a retained %s agent is labeled %s', (scope, role) => {
  expect(tileLabel(retained(scope))).toBe(role)
})

test('a chat team role replaces the launch scope role', () => {
  expect(tileLabel(root(agent), metadata(TASK_ROOT_SCOPE), 'Lead')).toBe('Lead')
  expect(tileLabel(retained(WORKER_SCOPE), metadata(WORKER_SCOPE), 'Sub-builder')).toBe(
    'Sub-builder',
  )
  expect(tileLabel(retained(WORKER_SCOPE), metadata(WORKER_SCOPE), 'Task')).toBe('Task')
})

test('a worker outside a chat team keeps its launch scope role', () => {
  expect(tileLabel(retained(WORKER_SCOPE), metadata(WORKER_SCOPE))).toBe('Sub-builder')
})

test('an adopted Sub-builder shows both its role and component name', () => {
  expect(tileLabel(retained('api'), metadata('api'), 'Sub-builder')).toBe('Sub-builder · API')
})

test('terminals that are not agents get no role label', () => {
  expect(tileLabel(root(shell))).toBeUndefined()
  expect(tileLabel(retained(REVIEW_SCOPE, shell))).toBeUndefined()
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
