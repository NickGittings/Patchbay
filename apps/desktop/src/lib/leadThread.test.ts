vi.mock('./windows', () => ({}))
import { taskRuns } from './chatTeams'
import { expect, test, vi } from 'vitest'
import { leadThread } from './leadThread'
import { liveEntries, savedItems } from './chatHistory'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'
import type { SimpleState, TimelineItem } from './simple'

const agent = (id: string, sessionId: string, atMs: number): TimelineItem => ({
  kind: 'agent',
  id,
  atMs,
  sessionId,
  entries: [],
})

const taskTeam = (overrides: Partial<ChatTeam> = {}): ChatTeam => ({
  id: 'team-1',
  projectId: 'p',
  task: null,
  target: '/repo',
  lead: {
    sessionId: 'L',
    generation: 1,
    conversation: null,
    preset: { id: 'codex', name: 'Codex', kind: 'agent', command: 'codex' },
  },
  state: 'running',
  workers: [],
  limit: 2,
  rounds: ['t1'],
  requests: [
    {
      id: 't1',
      action: 'startTask',
      settings: { instructions: 'Take screenshot' },
      state: 'completed',
      result: 'Task accepted',
      chatId: 'chat-a',
    },
  ],
  checkpoint: { goal: '', constraints: '', decisions: '', remaining: '', validation: '' },
  messages: [],
  reset: null,
  handoff: null,
  error: null,
  ...overrides,
})

const taskRun = (overrides: Partial<ProviderRun['jobs'][number]> = {}): ProviderRun => ({
  chatTeam: 'team-1',
  id: 't1',
  projectId: 'p',
  task: null,
  kind: 'implementation',
  state: 'complete',
  goal: 'Take screenshot',
  components: [],
  target: '/repo',
  branch: 'main',
  sourceRevision: 'abc',
  integratedHead: 'abc',
  jobs: [
    {
      id: 't1',
      resultKind: 'task' as const,
      sharedWorktree: true,
      preset: 'codex',
      terminal: { id: 'codex', name: 'Codex', kind: 'agent' as const, command: 'codex' },
      state: 'complete' as const,
      requestId: 'req-1',
      sessionId: 'worker-1',
      error: null,
      report: null,
      instructions: 'Take screenshot',
      components: [],
      dependencies: [],
      task: null,
      base: null,
      commit: null,
      summary: 'Captured home screen',
      outputs: ['/repo/.git/patchbay/outputs/t1/home.png'],
      reportedMs: 20,
      integratedHead: null,
      ...overrides,
    },
  ],
  coordinator: null,
  workers: [],
  sealed: true,
  acceptedPartial: false,
  error: null,
})

test('shows only the lead: no other agents, narration, plans or stage results', () => {
  const conversation = [
    agent('lead', 'L', 1),
    agent('planner', 'P', 2),
    { kind: 'line', id: 'here', atMs: 3, text: 'Building…' } as TimelineItem,
    { kind: 'plan', id: 'plan', atMs: 4, text: '# Plan', stale: false } as TimelineItem,
    { kind: 'result', id: 'review', atMs: 5, result: 'review' } as TimelineItem,
    { kind: 'result', id: 'merge', atMs: 6, result: 'merge' } as TimelineItem,
    agent('later', 'L', 7),
  ]
  expect(leadThread({ conversation, leads: new Set(['L']) }).map((i) => i.id)).toEqual([
    'lead',
    'later',
  ])
})

test('the user’s messages stay even when an earlier lead received them', () => {
  const prompt = {
    kind: 'agent',
    id: 'old',
    atMs: 1,
    sessionId: 'L0',
    entries: [{ id: 'p', kind: 'prompt', atMs: 1, stage: 'plan', text: 'hi', mentions: [] }],
  } as TimelineItem
  const items = leadThread({ conversation: [prompt, agent('lead', 'L', 2)], leads: new Set(['L']) })
  expect(items.map((i) => i.id)).toEqual(['old', 'lead'])
})

test('a files item appears at report time, is hidden after a clear boundary, and is kept in Chat history', () => {
  const team = taskTeam()
  const runs = taskRuns('p', {
    teams: {},
    runs: { p: [taskRun()] },
    archivedTasks: { p: [taskRun({ outputs: ['stale'] })] },
  })
  expect(runs).toHaveLength(1)
  const conversation: TimelineItem[] = [
    {
      kind: 'agent',
      id: 'p1',
      atMs: 10,
      sessionId: 'L',
      entries: [
        {
          id: 'p1',
          kind: 'prompt',
          atMs: 10,
          stage: 'plan',
          text: 'screenshot please',
          mentions: [],
        },
      ],
    },
    {
      kind: 'agent',
      id: 'r1',
      atMs: 30,
      sessionId: 'L',
      entries: [
        {
          id: 'r1',
          kind: 'reply',
          atMs: 30,
          stage: 'plan',
          sessionId: 'L',
          generation: 1,
          sequence: 1,
          text: 'Here is the screenshot.',
        },
      ],
    },
  ]
  const items = leadThread({
    conversation,
    leads: new Set(['L']),
    team,
    runs,
    openChatId: 'chat-a',
  })
  expect(items.map((i) => i.kind)).toEqual(['agent', 'files', 'agent'])
  expect(items[1]).toMatchObject({
    kind: 'files',
    atMs: 20,
    paths: ['/repo/.git/patchbay/outputs/t1/home.png'],
  })

  // Hidden once a clear boundary passes its report time.
  const cleared: SimpleState = {
    startedMs: 0,
    chatId: 'chat-a',
    clearBoundary: { atMs: 25, runs: [] },
    log: [],
  }
  const afterClear = leadThread({
    conversation: [],
    leads: new Set(['L']),
    team,
    runs,
    simple: cleared,
    openChatId: 'chat-a',
  })
  expect(afterClear.some((i) => i.kind === 'files')).toBe(false)

  // Archived into Chat history via liveEntries and restored via savedItems.
  const entries = liveEntries(
    { startedMs: 0, chatId: 'chat-a', log: [] },
    {},
    new Set(['L']),
    team,
    runs,
  )
  expect(entries).toContainEqual(
    expect.objectContaining({
      kind: 'files',
      taskId: 't1',
      paths: ['/repo/.git/patchbay/outputs/t1/home.png'],
      summary: 'Captured home screen',
    }),
  )
  const restored = savedItems({
    id: 'chat-a',
    createdMs: 1,
    updatedMs: 30,
    entries,
    archivedFor: [],
  })
  expect(restored.some((i) => i.kind === 'files' && i.paths[0]?.endsWith('home.png'))).toBe(true)
})

test('later prompts and replies stay below task outputs within one lead session', () => {
  const entries: SimpleState['log'] = [
    {
      kind: 'prompt',
      id: 'first',
      sessionId: 'L',
      stage: 'plan',
      atMs: 10,
      text: 'Capture',
      mentions: [],
    },
    {
      kind: 'prompt',
      id: 'next',
      sessionId: 'L',
      stage: 'plan',
      atMs: 30,
      text: 'Done?',
      mentions: [],
    },
    {
      kind: 'reply',
      id: 'answer',
      sessionId: 'L',
      stage: 'plan',
      atMs: 40,
      text: 'Yes',
      generation: 1,
      sequence: 1,
    },
  ]
  const conversation: TimelineItem[] = [
    { kind: 'agent', id: 'first', atMs: 10, sessionId: 'L', entries },
  ]
  const input = { conversation, leads: new Set(['L']), team: taskTeam() }
  expect(leadThread(input)).toEqual(conversation)
  const runs = [taskRun()]
  expect(leadThread({ ...input, runs })).toMatchObject([
    { id: 'first', entries: [entries[0]] },
    { id: 'files:t1' },
    { id: 'next', atMs: 30, entries: entries.slice(1) },
  ])

  const saved = savedItems({
    id: 'chat-a',
    createdMs: 1,
    updatedMs: 40,
    archivedFor: [],
    entries: [
      ...entries,
      { kind: 'files', id: 'f', taskId: 't1', paths: ['home.png'], atMs: 20, stage: 'plan' },
    ],
  })
  const reopened = leadThread({
    ...input,
    conversation: [],
    saved,
    runs: [taskRun({ id: 't2', reportedMs: 40 }), ...runs],
  })
  expect(reopened.map((item) => item.id)).toEqual([
    'saved:chat-a:first',
    'files:t1',
    'saved:chat-a:next',
    'files:t2',
    'saved:chat-a:answer',
  ])
})

test('successive task replies never accumulate below later turns in a single live group', () => {
  const entries: SimpleState['log'] = []
  const runs: ProviderRun[] = []
  const expected: string[] = []
  for (let turn = 1; turn <= 4; turn++) {
    const atMs = turn * 10
    const common = { stage: 'plan' as const, sessionId: 'L' }
    entries.push(
      { ...common, kind: 'prompt', id: `p${turn}`, atMs, text: 'Status?', mentions: [] },
      {
        ...common,
        kind: 'reply',
        id: `r${turn}`,
        atMs: atMs + 2,
        text: 'Ready',
        generation: 1,
        sequence: turn,
      },
    )
    expected.push(`p${turn}`, `r${turn}`)
    const items = leadThread({
      conversation: [{ kind: 'agent', id: 'p1', atMs: 10, sessionId: 'L', entries }],
      leads: new Set(['L']),
      team: taskTeam(),
      runs,
    })
    expect(
      items.flatMap((item) => (item.kind === 'agent' ? item.entries.map((e) => e.id) : [item.id])),
    ).toEqual(expected)
    // Newest run first, as distinct from chronological display order.
    runs.unshift(taskRun({ id: `t${turn}`, reportedMs: atMs + 5 }))
    expected.push(`files:t${turn}`)
  }
})

test('explicit Auto control changes appear in the project conversation', () => {
  const line: TimelineItem = {
    kind: 'line',
    id: 'change',
    atMs: 1,
    text: 'Lead changed Auto from Review to Build',
    action: 'setAutoStage',
  }
  expect(leadThread({ conversation: [line], leads: new Set() })).toEqual([line])
})

test('a text-only result appears once, live or saved, and a blank one stays hidden', () => {
  const input = { conversation: [], leads: new Set(['L']), team: taskTeam(), openChatId: 'chat-a' }
  const runs = [taskRun({ outputs: [], summary: 'It is 42.' })]
  const simple: SimpleState = { startedMs: 0, chatId: 'chat-a', log: [] }
  const saved = savedItems({
    id: 'chat-a',
    createdMs: 1,
    updatedMs: 20,
    archivedFor: [],
    entries: liveEntries(simple, {}, new Set(['L']), input.team, runs),
  })
  expect(saved).toMatchObject([{ kind: 'files', paths: [], summary: 'It is 42.' }])
  expect(leadThread({ ...input, saved, runs })).toMatchObject([
    { id: 'files:t1', paths: [], summary: 'It is 42.' },
  ])
  expect(leadThread({ ...input, runs: [taskRun({ outputs: [], summary: ' ' })] })).toEqual([])
})
