import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, test, vi } from 'vitest'
import type { ProviderRun } from '../lib/orchestration'
import type { TaskTerminal } from '../lib/taskTerminals'
import { MERGE_SCOPE, WORKER_SCOPE, type SessionRecord } from '../types'
import FinishedTerminals from './FinishedTerminals'

const chat = vi.hoisted(() => ({
  teams: {},
  runs: {} as Record<string, unknown[]>,
  archivedTasks: {} as Record<string, unknown[]>,
}))
const store = vi.hoisted(() => ({ sessions: {}, sessionRecords: [] as unknown[] }))
vi.mock('../store', () => ({
  useStore: Object.assign((select: (s: typeof store) => unknown) => select(store), {
    getState: () => store,
    subscribe: () => () => {},
  }),
}))
vi.mock('../lib/clock', () => ({ useClockTick: () => 0 }))
// Server rendering reads a store's initial state, so hand the component this one.
vi.mock('../lib/chatTeams', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/chatTeams')>()),
  useChatTeams: () => chat,
}))

const terminal = { id: 'worker', name: 'Claude', kind: 'agent' as const, command: 'claude' }
const entry: TaskTerminal = { componentId: WORKER_SCOPE, sid: 'worker', terminal }
const run = (resultKind: string) =>
  ({
    id: 'run',
    projectId: 'p',
    chatTeam: 'team',
    jobs: [{ sessionId: 'worker', resultKind, state: 'complete' }],
  }) as ProviderRun
const render = () =>
  renderToStaticMarkup(createElement(FinishedTerminals, { entries: [entry], onDiscard: vi.fn() }))

beforeEach(() => {
  chat.teams = {}
  chat.runs = {}
  chat.archivedTasks = {}
  store.sessions = { worker: { running: false, exitCode: 0 } }
  store.sessionRecords = [
    {
      id: 'worker',
      metadata: { projectId: 'p', componentId: WORKER_SCOPE, terminalId: 'worker', kind: 'agent' },
      spec: { command: 'claude', cwd: '/p' },
    } as SessionRecord,
  ]
})

test('a finished quick task reads Task once its run is archived', () => {
  chat.archivedTasks = { p: [run('task')] }
  expect(render()).toContain('Task · Claude')
  expect(render()).not.toContain('Sub-builder')
})

test('a finished quick task reads Task while its run is live, and other workers Sub-builder', () => {
  chat.runs = { p: [run('task')] }
  expect(render()).toContain('Task · Claude')
  chat.runs = { p: [run('code')] }
  expect(render()).toContain('Sub-builder · Claude')
})

test('a finished merge keeps its role after messaging and reuse', () => {
  const record = store.sessionRecords[0] as SessionRecord
  record.metadata.componentId = MERGE_SCOPE
  chat.teams = {
    p: [{ lead: { sessionId: 'lead' }, scopes: { worker: { generation: 1, components: [] } } }],
  }
  expect(render()).toContain('Merge · Claude')
})
