import { createElement, Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, test, vi } from 'vitest'
import { limitKey } from '../lib/limitState'
import type { LimitNoticeState } from '../lib/useLimitedWork'
import type { SessionRecord, SessionState } from '../types'
import { useLimitTrayRows } from './ChatLimitNotice'

const state = vi.hoisted(() => ({
  stages: [] as unknown[],
  others: [] as unknown[],
  sessions: {} as object,
  failed: {} as object,
}))
vi.mock('../lib/limitState', async (original) => ({
  ...(await original<typeof import('../lib/limitState')>()),
  useLimits: () => ({ busy: {}, waits: {}, failed: state.failed, done: {} }),
}))
vi.mock('./LimitNotice', () => ({
  LimitResume: () => null,
  LimitPrimary: ({ state }: { state: LimitNoticeState }) => `Continue ${state.work.label}`,
  LimitMenuItems: () => null,
  AlwaysSwitchItem: () => 'Always switch automatically',
}))
vi.mock('../lib/useLimitedWork', () => ({
  useOtherLimits: () => state.others,
  useLimitedWork: () => state.stages,
  backupLabel: (d: { name: string }) => d.name,
}))
vi.mock('../lib/chatAgent', () => ({ changeChatAgent: vi.fn() }))
vi.mock('../lib/chatTeams', () => ({
  useChatTeams: (select: (s: unknown) => unknown) => select({ teams: {}, runs: {} }),
}))
vi.mock('../lib/clock', () => ({ useClockNow: () => 0 }))
vi.mock('../store', () => {
  const store = () => ({
    project: { id: 'p' },
    sessions: state.sessions,
    sessionRecords: [],
    devices: [],
    workspaceSettings: {},
    usageSettings: {},
    activeTask: null,
    simple: { selectedAgent: 's' },
    taskWorkspaces: {},
    tasks: [],
  })
  return {
    useStore: Object.assign(
      (select?: (s: unknown) => unknown) => (select ? select(store()) : store()),
      { getState: store, subscribe: () => () => {} },
    ),
  }
})

const notice = (sid: string, label: string, chatTeam?: string) => ({
  work: { key: sid, sid, label, role: 'scan', job: { run: { chatTeam }, job: { id: sid } } },
  text: `${label} stopped at its usage limit.`,
  backups: [{ id: 'codex', name: 'Codex' }],
  busy: false,
})
const limited = {
  running: true,
  generation: 1,
  status: { agent: { state: 'idle', authoritative: true, sinceMs: 5, limitStoppedMs: 5 } },
} as SessionState
const record = {
  id: 's',
  requestIds: [],
  spec: { command: 'claude' },
  metadata: { projectId: 'p', name: 'Claude', kind: 'agent', command: 'claude', adapter: 'claude' },
} as unknown as SessionRecord

function Rows({ records }: { records: SessionRecord[] }) {
  return useLimitTrayRows(records, null).map((row) =>
    createElement(Fragment, { key: row.id }, row.content, row.actions),
  )
}
const render = (records: SessionRecord[] = []) =>
  renderToStaticMarkup(createElement(Rows, { records }))

beforeEach(() => {
  state.stages = []
  state.others = []
  state.sessions = {}
  state.failed = {}
})

test('a limited job without a team row is offered here, and a team’s job only in its own row', () => {
  state.stages = [notice('scan', 'Scan'), notice('worker', 'Sub-builder', 'team')]
  const html = render()
  expect(html).toContain('Scan stopped at its usage limit.')
  expect(html).toContain('Continue Scan')
  expect(html).not.toContain('Sub-builder')
})

test('a limited builder picked as the recipient keeps its backup', () => {
  state.sessions = { s: limited }
  state.stages = [notice('s', 'Build')]
  expect(render([record])).toContain('Continue Build')
})

test('a stopped Chat lead in other limits is labeled Chat lead', () => {
  state.others = [{ key: 'lead', sid: 'lead', kind: 'lead', record }]
  expect(render()).toContain('Chat lead stopped at its usage limit.')
})

test('the recipient’s row says why it could not switch', () => {
  state.sessions = { s: limited }
  expect(render([record])).toContain('Claude stopped at its usage limit.')
  state.failed = { [limitKey('s', limited)]: 'No backup agent has usage left.' }
  expect(render([record])).toContain('No backup agent has usage left.')
})
