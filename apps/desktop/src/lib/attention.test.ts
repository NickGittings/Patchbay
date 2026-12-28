import { expect, test, vi } from 'vitest'
import type { SessionRecord, SessionState, Task, TerminalSpec, Worktree } from '../types'
import { PLAN_SCOPE, sessionId, setProjectIdentity } from '../types'
import { mostUrgent } from './display'

const revealState = vi.hoisted(() => ({
  project: { id: 'p-1', root: '/project' },
  chatMode: false,
  simple: null,
  activeTask: null,
  tasks: [],
  taskWorkspaces: {},
  sessions: {} as Record<string, SessionState>,
  sessionRecords: [] as SessionRecord[],
  panels: {} as Record<string, Record<string, number>>,
  setPanelLayout: vi.fn(),
  revealChat: vi.fn(),
  setRevealed: vi.fn(),
  setMaximizedTerminal: vi.fn(),
  showBuildTab: vi.fn(),
  runtimeTerminals: {} as Record<string, unknown>,
  setActiveSession: vi.fn(),
  setView: vi.fn(),
  setActiveTask: vi.fn(),
  select: vi.fn(),
}))
vi.mock('../store', () => ({ useStore: { getState: () => revealState } }))
const {
  attentionCounts,
  attentionItems,
  componentTerminals,
  recordWorktree,
  pickerWorktrees,
  worktreeAttention,
  revealTerminal,
} = await import('./attention')

setProjectIdentity('p-1')

const terminal = (id: string, kind: TerminalSpec['kind'] = 'task'): TerminalSpec => ({
  id,
  name: id,
  command: id,
  kind,
})
const node = (id: string, terminals: TerminalSpec[]) => ({ id, data: { name: id, terminals } })
const failed = (exitedMs: number): SessionState => ({ running: false, exitCode: 1, exitedMs })
const needsInput = (sinceMs: number): SessionState => ({
  running: true,
  status: {
    lastOutputMs: null,
    active: false,
    agent: { state: 'needsInput', sinceMs, message: null, prompt: null },
    url: null,
    ready: false,
    healthy: null,
    stopped: false,
    seenMs: null,
  },
})

function snapshot(sessions: Record<string, SessionState>, extra = {}) {
  return {
    nodes: [node('web', [terminal('test'), terminal('lint'), terminal('agent', 'agent')])],
    sessions,
    runtimeTerminals: {},
    devices: [],
    tasks: [{ id: 'abc', title: 'Fix login' }],
    ...extra,
  } as unknown as Parameters<typeof attentionItems>[0]
}

test('needs input outranks failures; older first within a level', () => {
  const items = attentionItems(
    snapshot({
      [sessionId('web', 'test')]: failed(200),
      [sessionId('web', 'lint')]: failed(100),
      [sessionId('web', 'agent', 'abc')]: needsInput(300),
      [sessionId(PLAN_SCOPE, 'claude')]: needsInput(50),
    }),
    1_000,
  )
  expect(items.map((i) => [i.owner, i.terminal.id, i.task, i.status.label])).toEqual([
    ['Planner', 'claude', null, 'Needs input'],
    ['web', 'agent', 'abc', 'Needs input'],
    ['web', 'lint', null, 'Failed'],
    ['web', 'test', null, 'Failed'],
  ])
  expect(items[1].taskTitle).toBe('Fix login')
})

test('counts are grouped by task', () => {
  const s = snapshot({
    [sessionId('web', 'test')]: failed(1),
    [sessionId('web', 'agent', 'abc')]: needsInput(1),
    [sessionId('web', 'lint', 'abc')]: failed(1),
  })
  expect(JSON.parse(attentionCounts(s))).toEqual({ '': 1, abc: 2 })
})

test("worktree attention adds the open project's finished actions not yet seen", () => {
  const activity = (id: string, task: string | null, state: string, projectId = 'p-1') => ({
    id,
    projectId,
    task,
    state,
  })
  const s = {
    ...snapshot({ [sessionId('web', 'agent', 'abc')]: needsInput(1) }),
    project: { id: 'p-1' },
    taskActivities: {
      a: activity('a', 'abc', 'finished'),
      b: activity('b', null, 'failed'),
      c: activity('c', null, 'running'),
      d: activity('d', null, 'finished'),
      e: activity('e', 'abc', 'failed', 'p-2'),
    },
    seenActivities: ['d'],
    activeTask: 'other',
  } as unknown as Parameters<typeof worktreeAttention>[0]
  expect(worktreeAttention(s)).toEqual({ abc: 2, '': 1 })
  // The worktree on screen counts its terminals but none of its actions.
  expect(worktreeAttention({ ...s, activeTask: 'abc' })).toEqual({ abc: 1, '': 1 })
})

test('the picker lists present worktrees, and the project folder unless a task is open in it', () => {
  const task = (id: string, extra = {}) => ({ id, ...extra }) as Task
  expect([...pickerWorktrees([task('a'), task('gone', { missing: true })])]).toEqual([null, 'a'])
  expect([...pickerWorktrees([task('a', { current: true })])]).toEqual(['a'])
})

test("extension-started terminals count, but only the open project's", () => {
  const ext = sessionId('web', 'ext:lint')
  const runtimeTerminals = {
    [ext]: { projectId: 'p-1', componentId: 'web', terminal: terminal('ext:lint') },
    other: { projectId: 'p-2', componentId: 'web', terminal: terminal('ext:other') },
  }
  const items = attentionItems(
    snapshot({ [ext]: failed(1), other: failed(1) }, { runtimeTerminals }),
  )
  expect(items.map((i) => i.sid)).toEqual([ext])
  expect(
    componentTerminals('web', [terminal('test')], runtimeTerminals).map(([, t]) => t.id),
  ).toEqual(['test', 'ext:lint'])
})

test('mostUrgent ignores statuses that ask for nothing', () => {
  const quiet = { health: 'ok', label: 'Exited', attention: 0 } as const
  const fail = { health: 'fail', label: 'Failed', attention: 3 } as const
  const input = { health: 'input', label: 'Needs input', attention: 4 } as const
  expect(mostUrgent([quiet])).toBeNull()
  expect(mostUrgent([fail, input, quiet])).toBe(input)
})

test('revealing a merge opens Review without switching the source task', async () => {
  const { revealTerminal } = await import('./attention')
  revealTerminal({ componentId: '@merge', sid: 'merge-session' })
  expect(revealState.setView).toHaveBeenCalledWith('review')
  expect(revealState.setActiveSession).toHaveBeenCalledWith('merge-session')
  expect(revealState.setActiveTask).not.toHaveBeenCalled()
})

test('revealing the dependency agent opens its Build tile without switching task', async () => {
  const { revealTerminal } = await import('./attention')
  revealState.setActiveTask.mockClear()
  revealState.setView.mockClear()
  revealTerminal({ componentId: '@map', sid: 'map-session' })
  expect(revealState.setView).toHaveBeenCalledWith('implementation')
  expect(revealState.setView).not.toHaveBeenCalledWith('navigation')
  expect(revealState.setRevealed).toHaveBeenCalledWith({ componentId: '@map', sid: 'map-session' })
  expect(revealState.setActiveSession).toHaveBeenCalledWith('map-session')
  expect(revealState.showBuildTab).toHaveBeenLastCalledWith('map-session')
  expect(revealState.setActiveTask).not.toHaveBeenCalled()
})

test('revealing an extension terminal opens its Build tile without switching task', async () => {
  const { revealTerminal } = await import('./attention')
  revealState.setActiveTask.mockClear()
  revealState.setView.mockClear()
  revealState.runtimeTerminals = { 'ext-session': { componentId: 'web', extensionId: 'docker' } }
  revealTerminal({ componentId: 'web', sid: 'ext-session' })
  expect(revealState.setView).toHaveBeenCalledWith('implementation')
  expect(revealState.setView).not.toHaveBeenCalledWith('navigation')
  expect(revealState.setRevealed).toHaveBeenCalledWith({ componentId: 'web', sid: 'ext-session' })
  expect(revealState.showBuildTab).toHaveBeenLastCalledWith('ext-session')
  expect(revealState.setActiveTask).not.toHaveBeenCalled()
  revealState.runtimeTerminals = {}
})

test('recorded merges ask for attention without becoming generic runtime terminals', () => {
  const records = [
    {
      id: 'merge',
      metadata: {
        projectId: 'p-1',
        componentId: '@merge',
        terminalId: 'merge',
        name: 'Merge feature',
        kind: 'agent',
      },
      spec: { command: 'codex', cwd: '/project' },
    },
    {
      id: 'other',
      metadata: {
        projectId: 'p-2',
        componentId: '@merge',
        terminalId: 'other',
        name: 'Other merge',
        kind: 'agent',
      },
      spec: { command: 'codex', cwd: '/project' },
    },
  ]
  const items = attentionItems(
    snapshot({ merge: needsInput(1), other: needsInput(1) }, { sessionRecords: records }),
  )
  expect(items.map((item) => [item.sid, item.owner, item.task])).toEqual([
    ['merge', 'Merge agent', null],
  ])
})

test('merge input is counted on its destination task, including the current task worktree', () => {
  const records = ['task-merge', 'project-merge', 'missing-merge'].map((id, index) => ({
    id,
    metadata: {
      projectId: 'p-1',
      componentId: '@merge',
      terminalId: id,
      name: id,
      kind: 'agent',
    },
    spec: { cwd: ['/task', '/project', '/missing'][index], command: 'codex' },
  }))
  const s = snapshot(Object.fromEntries(records.map((r) => [r.id, needsInput(1)])), {
    sessionRecords: records,
    tasks: [
      { id: 'task', title: 'Destination', worktree: '/task', current: true },
      { id: 'gone', title: 'Missing', worktree: '/missing', missing: true },
    ],
  })
  const items = attentionItems(s)
  expect(items.find((i) => i.sid === 'task-merge')).toMatchObject({
    task: 'task',
    taskTitle: 'Destination',
  })
  expect(items.find((i) => i.sid === 'project-merge')?.task).toBeNull()
  expect(items.find((i) => i.sid === 'missing-merge')?.task).toBeNull()
  expect(JSON.parse(attentionCounts(s))).toEqual({ task: 1, '': 2 })
})

test('reviews appear beside merges and reveal without switching worktrees', async () => {
  vi.clearAllMocks()
  const records = ['@review', '@merge'].map((componentId, index) => ({
    id: `job-${index}`,
    metadata: { projectId: 'p-1', componentId, terminalId: 'job', name: 'Job', kind: 'agent' },
    spec: { cwd: '/task', command: 'claude' },
  }))
  const items = attentionItems(
    snapshot(
      { 'job-0': needsInput(1), 'job-1': needsInput(2) },
      {
        sessionRecords: records,
        tasks: [{ id: 'abc', title: 'Review source', worktree: '/task' }],
      },
    ),
  )
  expect(items.map((i) => [i.owner, i.task])).toEqual([
    ['Review agent', 'abc'],
    ['Merge agent', 'abc'],
  ])
  const { revealTerminal } = await import('./attention')
  revealTerminal(items[0])
  expect(revealState.setView).toHaveBeenCalledWith('review')
  expect(revealState.setActiveSession).toHaveBeenCalledWith('job-0')
  expect(revealState.setActiveTask).not.toHaveBeenCalled()
})

test.each(['needsUser', 'inactive', 'interrupted', 'restored', 'user', undefined] as const)(
  'only a needsUser pause appears in Attention (%s)',
  (pauseKind) => {
    const items = attentionItems(
      snapshot(
        {},
        {
          activeTask: null,
          taskWorkspaces: {
            abc: {
              auto: {
                runId: 'r',
                status: 'paused',
                stage: 'plan',
                pauseKind,
                pausedMs: 123,
                reason: 'Resume to continue',
                log: [],
              },
            },
          },
        },
      ),
    )
    if (pauseKind !== 'needsUser') expect(items).toEqual([])
    else
      expect(items).toEqual([
        expect.objectContaining({
          auto: true,
          task: 'abc',
          sinceMs: 123,
          status: expect.objectContaining({ attention: 4, detail: 'Resume to continue' }),
        }),
      ])
  },
)

test.each(['@plan', '@task'])(
  'revealing %s in Chat restores the hidden panel even for the already active session',
  (componentId) => {
    const record = {
      id: 'hidden-session',
      metadata: { projectId: 'p-1', componentId, terminalId: 'agent', kind: 'agent' },
      spec: { command: 'codex', cwd: '/project' },
    } as SessionRecord
    Object.assign(revealState, {
      chatMode: true,
      activeSession: record.id,
      sessionRecords: [record],
      panels: {
        'App-simple': { 'App-pane-2': 76, 'App-simple-chat': 0, 'App-pane-5': 24 },
        'App-simple-open': { 'App-simple-chat': 42 },
      },
    })
    try {
      vi.clearAllMocks()
      revealTerminal({ componentId, sid: record.id })
      revealTerminal({ componentId, sid: record.id })
      expect(revealState.revealChat).toHaveBeenCalledTimes(2)
      expect(revealState.revealChat).toHaveBeenLastCalledWith({ projectId: 'p-1', task: null })
      expect(revealState.setPanelLayout).not.toHaveBeenCalled()
      expect(revealState.setActiveSession).toHaveBeenLastCalledWith(record.id)
    } finally {
      revealState.chatMode = false
      revealState.sessionRecords = []
      revealState.panels = {}
    }
  },
)

test('revealTerminal closes Chat history for both drawer and logged conversation reveals', async () => {
  const { openChatHistory, simpleKey, useSimpleUi } = await import('./simpleUi')
  const key = simpleKey('p-1', null)
  const record = {
    id: 'logged-session',
    metadata: { projectId: 'p-1', componentId: '@task', terminalId: 'agent', kind: 'agent' },
    spec: { command: 'codex', cwd: '/project' },
  } as SessionRecord
  Object.assign(revealState, {
    chatMode: true,
    sessionRecords: [record],
    sessions: { [record.id]: { generation: 1 } },
    simple: { startedMs: 1, log: [] },
  })
  try {
    openChatHistory(key)
    expect(useSimpleUi.getState().worktrees[key]?.history).toEqual({})
    revealTerminal({ componentId: '@task', sid: record.id })
    expect(useSimpleUi.getState().worktrees[key]?.history).toBeUndefined()
    expect(useSimpleUi.getState().worktrees[key]?.terminal).toBe('user')

    // Logged conversation reveal also closes History so the revealed block is visible.
    Object.assign(revealState, {
      simple: { startedMs: 1, log: [{ sessionId: record.id, generation: 1 }] },
    })
    openChatHistory(key)
    revealTerminal({ componentId: '@task', sid: record.id })
    expect(useSimpleUi.getState().worktrees[key]?.history).toBeUndefined()
    expect(revealState.setRevealed).toHaveBeenLastCalledWith({
      componentId: '@task',
      sid: record.id,
    })
  } finally {
    revealState.chatMode = false
    revealState.sessionRecords = []
    revealState.sessions = {}
    revealState.simple = null
  }
})

test("an agent's worktree is its task, or the folder a review or merge agent runs in", () => {
  const tasks = [{ id: 'abc', worktree: '/trees/abc' }] as Task[]
  const worktrees = [
    { path: '/repo', branch: 'main', main: true, current: true },
    { path: '/trees/abc', branch: 'feat/abc', main: false },
    { path: '/trees/plain', branch: 'release', main: false },
  ] as Worktree[]
  const where = (componentId: string, cwd: string, metadata = {}) =>
    recordWorktree(
      { spec: { cwd }, metadata: { componentId, ...metadata } } as unknown as SessionRecord,
      tasks,
      worktrees,
    )
  for (const scope of ['@review', '@merge']) {
    expect(where(scope, '/trees/abc')).toBe('abc')
    expect(where(scope, '/repo')).toBeNull()
    // A checkout never added to Patchbay has no task.
    expect(where(scope, '/trees/plain')).toBe('/trees/plain')
    expect(where(scope, '/gone')).toBeNull()
  }
  for (const task of ['_worktree_main', '_project_draft', null, undefined])
    expect(where(PLAN_SCOPE, '/repo', { task })).toBeNull()
  expect(where(PLAN_SCOPE, '/trees/abc', { task: 'abc' })).toBe('abc')
  expect(where('@task', '/trees/abc', { task: 'abc', branch: 'feat/abc' })).toBe('abc')
})

test('the project folder is the worktree the project is open in, even a linked one', () => {
  const worktrees = [
    { path: '/repo', branch: 'main', main: true, current: false },
    { path: '/trees/open', branch: 'feat/open', main: false, current: true },
  ] as Worktree[]
  const where = (cwd: string) =>
    recordWorktree(
      { spec: { cwd }, metadata: { componentId: '@review' } } as unknown as SessionRecord,
      [],
      worktrees,
    )
  expect(where('/trees/open')).toBeNull()
  expect(where('/repo')).toBe('/repo')
})

test('wake offers replace the terminal attention item', () => {
  const sid = sessionId('web', 'agent')
  const s = snapshot(
    { [sid]: needsInput(200) },
    {
      project: { id: 'p' },
      usageOffers: [{ projectId: 'p', sid, owner: 'Chat lead', stoppedMs: 300 }],
      sessionRecords: [
        {
          id: sid,
          metadata: { componentId: 'web', name: 'Claude', terminalId: 'agent' },
          spec: { command: 'claude' },
        },
      ],
    },
  )
  expect(attentionItems(s)).toMatchObject([
    { sid, owner: 'Chat lead', status: { health: 'input', attention: 4 } },
  ])
})
