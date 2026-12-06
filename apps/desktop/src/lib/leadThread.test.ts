import { expect, test } from 'vitest'
import { leadThread } from './leadThread'
import { liveEntries, savedItems } from './chatHistory'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'
import type { SimpleEntry, SimpleState, TimelineItem } from './simple'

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
      promptId: null,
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
  const runs = [taskRun()]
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

test('quick grouping attributes prompt-turn and deliveredTurn relay replies while leaving other replies ungrouped', () => {
  const entries: SimpleEntry[] = [
    {
      id: 'p-quick',
      kind: 'prompt',
      stage: 'plan',
      atMs: 10,
      sessionId: 'L',
      generation: 1,
      text: '[Quick task] Screenshot of home screen',
      mentions: [],
      quick: true,
    },
    {
      id: 'r-prompt-turn',
      kind: 'reply',
      stage: 'plan',
      atMs: 15,
      sessionId: 'L',
      generation: 1,
      sequence: 1,
      text: 'Starting the screenshot task.',
      turn: 'turn-1',
    },
    {
      id: 'r-unrelated',
      kind: 'reply',
      stage: 'plan',
      atMs: 25,
      sessionId: 'L',
      generation: 1,
      sequence: 2,
      text: 'Unrelated Auto update.',
      turn: 'turn-other',
    },
    {
      id: 'r-relay',
      kind: 'reply',
      stage: 'plan',
      atMs: 35,
      sessionId: 'L',
      generation: 1,
      sequence: 3,
      text: 'Captured the home screen.',
      turn: 'turn-relay',
    },
  ]
  const team = taskTeam({
    requests: [
      {
        id: 't1',
        action: 'startTask',
        settings: { instructions: 'Screenshot of home screen' },
        state: 'completed',
        result: 'Task accepted',
        chatId: 'chat-a',
        promptId: 'p-quick',
      },
    ],
    messages: [
      {
        id: 'report-req-1',
        sequence: 1,
        sender: 't1',
        recipient: 'lead',
        assignment: 't1',
        text: 'Task t1 finished',
        state: 'delivered',
        generation: 1,
        deliveredTurn: 'turn-relay',
      },
    ],
  })
  const runs = [taskRun({ reportedMs: 30 })]
  const conversation: TimelineItem[] = [
    {
      kind: 'agent',
      id: 'p-quick',
      atMs: 10,
      sessionId: 'L',
      entries,
    },
  ]
  const items = leadThread({
    conversation,
    leads: new Set(['L']),
    team,
    runs,
    openChatId: 'chat-a',
  })
  expect(items.map((i) => i.kind)).toEqual(['quickTask', 'agent'])
  const group = items[0]
  if (group.kind !== 'quickTask') throw new Error('expected quickTask')
  expect(group.title).toBe('Screenshot of home screen')
  expect(group.running).toBe(false)
  expect(group.prompt?.id).toBe('p-quick')
  expect(group.promptReply?.id).toBe('r-prompt-turn')
  expect(group.files).toEqual(['/repo/.git/patchbay/outputs/t1/home.png'])
  expect(group.relayReply?.id).toBe('r-relay')

  const ungrouped = items[1]
  if (ungrouped.kind !== 'agent') throw new Error('expected ungrouped agent')
  expect(ungrouped.entries.map((e) => e.id)).toEqual(['r-unrelated'])
})
