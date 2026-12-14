import { expect, test } from 'vitest'
import {
  awaitsForgottenLead,
  awaitsMessage,
  chatAutoActive,
  chatBusy,
  chatHandoff,
  chatRecipient,
} from './chat'
import {
  boundedSimple,
  clearedSimple,
  leadTileClosed,
  restoredSimple,
  withClosedLead,
  type SimpleState,
} from './simple'
import type { ChatTeam } from './chatTeams'
import type { SessionRecord, SessionState } from '../types'

const record = (id: string) => ({ id, metadata: { kind: 'agent' } }) as SessionRecord

test('chat keeps the explicitly selected agent when another agent asks or workflow changes', () => {
  const records = [record('builder'), record('reviewer')]
  expect(chatRecipient(records, 'builder')?.id).toBe('builder')
  expect(chatRecipient(records, 'missing')).toBeUndefined()
  expect(chatRecipient(records)).toBeUndefined()
  expect(chatRecipient([record('reviewer')], 'builder')).toBeUndefined()
})

test('agent selection survives persistence, bounding, and clearing history', () => {
  const state: SimpleState = { startedMs: 1, log: [], selectedAgent: 'builder' }
  expect(restoredSimple(boundedSimple(state))?.selectedAgent).toBe('builder')
  expect(clearedSimple(state, {}, 10).selectedAgent).toBe('builder')
  expect(restoredSimple({ ...state, selectedAgent: 123 })?.selectedAgent).toBeUndefined()
  expect(restoredSimple({ startedMs: 1, log: [] })?.selectedAgent).toBeUndefined()
})

test('restoring a log keeps launch origins, maps the older lead mark and drops unknown ones', () => {
  const action = (extra: object, id: string) => ({
    id,
    kind: 'action',
    action: 'implement',
    stage: 'build',
    atMs: 1,
    sessionId: id,
    generation: 1,
    ...extra,
  })
  const restored = restoredSimple({
    startedMs: 1,
    version: 2,
    log: [
      action({ byLead: true }, 'lead'),
      action({ origin: 'manual' }, 'manual'),
      action({ origin: 'auto', autoRunId: 'run' }, 'auto'),
      action({ origin: 'robot', autoRunId: 7 }, 'bad'),
    ],
  })!
  expect(restored.log.map((e) => (e.kind === 'action' ? e.origin : undefined))).toEqual([
    'lead',
    'manual',
    'auto',
    undefined,
  ])
  expect(restored.log[0]).not.toHaveProperty('byLead')
  expect(restored.log[2]).toMatchObject({ autoRunId: 'run' })
  expect(restored.log[3]).not.toHaveProperty('autoRunId')
  // Clearing history keeps the origin with the launch fact.
  const cleared = restoredSimple(clearedSimple(restored, {}, 10))!
  expect(cleared.retainedWorkflow?.map((e) => (e.kind === 'action' ? e.origin : ''))).toContain(
    'manual',
  )
})

test('handoff contains workspace and recent discussion and is bounded', () => {
  const simple: SimpleState = {
    startedMs: 1,
    log: [
      { kind: 'prompt', id: 'p', atMs: 1, stage: 'build', text: 'Fix the parser', mentions: [] },
      {
        kind: 'reply',
        id: 'r',
        atMs: 2,
        stage: 'build',
        sessionId: 's',
        generation: 1,
        sequence: 1,
        text: 'Tests pass',
      },
    ],
  }
  const handoff = chatHandoff(simple, 'feature/parser', ['src/parser.rs'])
  expect(handoff).toContain('feature/parser')
  expect(handoff).toContain('src/parser.rs')
  expect(handoff).toContain('User: Fix the parser')
  expect(handoff).toContain('Lead: Tests pass')
  expect(
    chatHandoff({ ...simple, log: [{ ...simple.log[0], text: 'x'.repeat(30000) }] }, 'main', [])!
      .length,
  ).toBeLessThan(16500)
  // Nothing to hand off: Auto infers the goal from the worktree's plan instead.
  expect(chatHandoff({ ...simple, log: [] }, 'main', [])).toBeUndefined()
  expect(chatHandoff(null, 'main', [])).toBeUndefined()
})

test('auto controls manual chat until paused and handoff waits for a settled turn', () => {
  expect(chatAutoActive('running')).toBe(true)
  expect(chatAutoActive('waitingOnYou')).toBe(true)
  expect(chatAutoActive('paused')).toBe(false)
  expect(chatAutoActive('done')).toBe(false)
  expect(chatBusy({ running: true } as SessionState)).toBe(true)
  expect(
    chatBusy({
      running: true,
      status: { agent: { authoritative: true, state: 'idle' } },
    } as SessionState),
  ).toBe(false)
})

test('selecting an agent in a background workspace does not redirect the active chat', async () => {
  const { useStore, projectStateOf, workspaceOf } = await import('../store')
  const { selectChatAgent } = await import('./agentChats')
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  selectChatAgent('p', null, 'root-agent')
  selectChatAgent('p', 'task', 'task-agent')
  expect(useStore.getState().simple?.selectedAgent).toBe('root-agent')
  expect(workspaceOf(projectStateOf('p')!, 'task').simple?.selectedAgent).toBe('task-agent')
})

test('input remains mounted while typing invalidates hooks, but closes on confirmed work or restart', async () => {
  const { chatInputRequests } = await import('./chat')
  const records = [record('s')]
  const waiting = {
    running: true,
    generation: 1,
    status: { agent: { state: 'needsInput', authoritative: true, sinceMs: 10 } },
  } as SessionState
  const requests = chatInputRequests(records, { s: waiting })
  expect(requests).toEqual([{ sessionId: 's', generation: 1, sinceMs: 10 }])
  const typing = {
    ...waiting,
    status: {
      ...waiting.status!,
      agent: { ...waiting.status!.agent!, state: 'working' as const, authoritative: false },
    },
  }
  expect(chatInputRequests(records, { s: typing }, requests)).toEqual(requests)
  expect(chatInputRequests(records, { s: { ...typing, generation: 2 } }, requests)).toEqual([])
  expect(
    chatInputRequests(
      records,
      {
        s: {
          ...typing,
          status: { ...typing.status, agent: { ...typing.status.agent, authoritative: true } },
        },
      },
      requests,
    ),
  ).toEqual([])
})

test('a question a hook holds for Chat shows without a reported input wait', async () => {
  const { withOfferedQuestions } = await import('./chat')
  const records = [record('lead'), record('worker')]
  const running = { running: true, generation: 3 } as SessionState
  const offer = (sessionId: string, generation: number | null) => ({
    id: `q-${sessionId}`,
    projectId: 'p',
    task: null,
    sessionId,
    generation,
    questions: [],
    permission: true,
    deadlineMs: 900,
  })
  const sessions = { lead: running, worker: running, other: running }
  const waiting = [{ sessionId: 'lead', generation: 3, sinceMs: 5 }]
  // A reported wait keeps its own request; an unshown session and a stale process add none.
  expect(
    withOfferedQuestions(
      waiting,
      { a: offer('lead', 3), b: offer('worker', null), c: offer('other', 3) },
      records,
      sessions,
    ),
  ).toEqual([...waiting, { sessionId: 'worker', generation: 3, sinceMs: 900 }])
  expect(withOfferedQuestions([], { b: offer('worker', 2) }, records, sessions)).toEqual([])
  expect(
    withOfferedQuestions([], { b: offer('worker', 3) }, records, { worker: { running: false } }),
  ).toEqual([])
  // An interrupted turn's question has nothing left to answer.
  const ended = (state: string, authoritative = true) => ({
    worker: { ...running, status: { agent: { state, authoritative } } } as SessionState,
  })
  for (const state of ['idle', 'ended'])
    expect(withOfferedQuestions([], { b: offer('worker', 3) }, records, ended(state))).toEqual([])
  for (const sessions of [ended('working'), ended('review'), ended('idle', false)])
    expect(withOfferedQuestions([], { b: offer('worker', 3) }, records, sessions)).toHaveLength(1)
})

test.each([
  ['a restart of the forgotten lead', { nextSession: 'lead', phase: 'queued' }, [], true],
  ['a restart of a known lead', { nextSession: 'lead', phase: 'queued' }, ['lead'], false],
  ['a switch to another session', { nextSession: 'next', phase: 'queued' }, [], false],
  ['a launch under way', { nextSession: 'next', phase: 'launching', launch: {} }, [], false],
  ['a failed launch', { nextSession: 'next', phase: 'failed', launch: {} }, [], true],
  [
    'a failed launch that ran',
    { nextSession: 'next', phase: 'failed', launch: {} },
    ['next'],
    false,
  ],
  [
    'a live lead’s failed launch',
    { nextSession: 'n', phase: 'failed', launch: {} },
    ['lead'],
    false,
  ],
])('whether %s waits for a message', (_case, reset, known, waits) => {
  const team = { lead: { sessionId: 'lead' }, reset } as unknown as ChatTeam
  expect(awaitsForgottenLead(team, known.map(record))).toBe(waits)
})

const agent = (state: string, extra = {}, sessionExtra = {}) =>
  ({
    running: true,
    ...sessionExtra,
    status: { agent: { state, authoritative: true, ...extra } },
  }) as SessionState
test.each([
  ['an exited lead', 'paused', {}, { running: false } as SessionState, true],
  ['an idle lead', 'paused', {}, agent('review'), true],
  ['a failed change', 'paused', { phase: 'failed' }, { running: false } as SessionState, true],
  ['a limit-stopped lead', 'paused', {}, agent('working', { limitStoppedMs: 1 }), true],
  ['a busy lead', 'paused', {}, agent('working'), false],
  ['an ended lead still running', 'paused', {}, agent('ended'), false],
  ['a lead awaiting approval', 'paused', {}, agent('review', { approvalPending: true }), false],
  ['a lead still starting', 'paused', {}, agent('review', {}, { chatStartup: 'pending' }), false],
  [
    'a queued switch-lead launch',
    'paused',
    { launch: {}, phase: 'queued' },
    agent('review'),
    false,
  ],
  ['a failed switch-lead launch', 'paused', { launch: {}, phase: 'failed' }, agent('review'), true],
  ['a launch under way', 'paused', { phase: 'launching' }, agent('review'), false],
  [
    'running work, which replaces it itself',
    'running',
    {},
    { running: false } as SessionState,
    false,
  ],
])('a held new conversation with %s', (_case, state, change, lead, waits) => {
  const reset = { nextSession: 'lead', phase: 'queued', clearHistory: true, ...change }
  const team = { lead: { sessionId: 'lead' }, state, reset } as unknown as ChatTeam
  expect(awaitsMessage(team, [record('lead')], { lead })).toBe(waits)
})

test('a held chat switch checks its target session when switching slots', () => {
  const reset = { nextSession: 'other', phase: 'queued', clearHistory: true, chat: 'saved' }
  const team = { lead: { sessionId: 'lead' }, state: 'paused', reset } as unknown as ChatTeam
  const idle = agent('review')
  expect(awaitsMessage(team, [record('lead'), record('other')], { lead: idle, other: idle })).toBe(
    true,
  )
  expect(
    awaitsMessage(team, [record('lead'), record('other')], {
      lead: idle,
      other: agent('working'),
    }),
  ).toBe(false)
  expect(awaitsMessage(team, [record('lead')], { lead: idle })).toBe(false)
})

test('closed lead tiles survive persistence and clearing, and drop malformed entries', () => {
  const closed = withClosedLead({ startedMs: 1, log: [] }, 'lead', 2)
  const restored = restoredSimple(clearedSimple(closed, {}, 10))
  expect(leadTileClosed(restored, 'lead', 2)).toBe(true)
  expect(leadTileClosed(restored, 'lead', undefined)).toBe(true)
  expect(leadTileClosed(restored, 'lead', 3)).toBe(false)
  expect(leadTileClosed(restored, 'other', 1)).toBe(false)
  expect(restoredSimple({ ...closed, closedLeads: [null, { sessionId: 1 }] })?.closedLeads).toEqual(
    [],
  )
})
