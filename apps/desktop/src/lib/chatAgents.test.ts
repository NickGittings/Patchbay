import { expect, test } from 'vitest'
import {
  MERGE_SCOPE,
  PLAN_SCOPE,
  REVIEW_SCOPE,
  WORKER_SCOPE,
  type AutoRun,
  type SessionRecord,
  type SessionState,
  type Task,
  type Worktree,
} from '../types'
import { recordWorktree } from './attention'
import {
  AGENT_CANVAS_INSET,
  AGENT_CARD_HEIGHT,
  AGENT_CARD_WIDTH,
  AGENT_DROP_X,
  AGENT_LANE_INDENT,
  AGENT_LANE_LABEL_HEIGHT,
  AGENT_MIN_ZOOM,
  agentDismissible,
  agentAdded,
  agentFit,
  agentFitToggle,
  agentLayout,
  agentManualMove,
  agentMinimapOffset,
  agentReveal,
  agentSnippet,
  agentViewport,
  assignmentStatus,
  chatAgentCards,
  laneOrder,
  type AgentCard,
} from './chatAgents'
import type { ChatTeam } from './chatTeams'
import type { ProviderJob, ProviderRun } from './orchestration'
import { restoredSimple, type SimpleEntry, type SimpleState } from './simple'

const worktree = { projectId: 'p', task: 't', path: '/w' }
const record = (id: string, metadata = {}): SessionRecord =>
  ({
    id,
    history: [],
    spec: { cwd: '/w', command: 'agent' },
    metadata: { projectId: 'p', kind: 'agent', componentId: '@task', task: 't', ...metadata },
  }) as unknown as SessionRecord
/** A reviewer or merge agent: only the folder it runs in says where it works. */
const branchAgent = (id: string, componentId: string, cwd: string): SessionRecord => {
  const base = record(id, { componentId, task: undefined })
  return { ...base, spec: { ...base.spec, cwd } }
}
const tasks = [
  { id: 't', worktree: '/w' },
  ...['auto', 'login', 'search'].map((id) => ({ id, worktree: `/${id}` })),
] as Task[]
const trees = [
  { path: '/p', branch: 'main', main: true, current: true },
  ...tasks.map((t) => ({ path: t.worktree, main: false })),
] as Worktree[]
const worktreeOf = (record: SessionRecord) => recordWorktree(record, tasks, trees)
const running = (extra: Partial<SessionState> = {}): SessionState => ({
  running: true,
  generation: 1,
  ...extra,
})
const job = (id: string, state: ProviderJob['state'], extra = {}): ProviderJob =>
  ({
    id,
    state,
    sessionId: null,
    error: null,
    summary: null,
    instructions: `Do ${id}\nmore`,
    terminal: { name: `Preset ${id}` },
    ...extra,
  }) as ProviderJob
const team = {
  id: 'team',
  task: 't',
  state: 'running',
  lead: { sessionId: 'lead' },
} as unknown as ChatTeam
const cards = (
  records: SessionRecord[],
  sessions: Record<string, SessionState>,
  jobs: ProviderJob[] = [],
  allJobs = jobs,
  withTeam = true,
) =>
  chatAgentCards({
    worktreeOf,
    records,
    sessions,
    simple: null,
    worktree,
    team: withTeam ? team : undefined,
    teams: withTeam ? [team] : [],
    runs: [{ projectId: 'p', chatTeam: 'team', jobs: allJobs } as ProviderRun],
    jobs,
    allJobs,
  })

test('a reused merge, a messaged reviewer and a builder retain their roles on the canvas', () => {
  const records = [
    branchAgent('merge', MERGE_SCOPE, '/w'),
    branchAgent('review', REVIEW_SCOPE, '/w'),
    record('builder'),
  ]
  const scoped = {
    ...team,
    scopes: Object.fromEntries(records.map((r) => [r.id, { generation: 1, components: [] }])),
  }
  const result = chatAgentCards({
    worktreeOf,
    records,
    sessions: { merge: running({ generation: 2 }), review: running(), builder: running() },
    simple: null,
    worktree,
    team: scoped,
    teams: [scoped],
    runs: [],
    jobs: [],
    allJobs: [],
    project: true,
  })
  expect(Object.fromEntries(result.map((c) => [c.sessionId, c.role]))).toEqual({
    merge: 'Merge',
    review: 'Reviewer',
    builder: 'Builder',
  })
})

test('task cards use the assignment before identity runs load and the archive after stop', () => {
  const worker = record('worker', { componentId: WORKER_SCOPE, terminalId: 'launch' })
  const task = job('task', 'complete', {
    resultKind: 'task',
    sessionId: worker.id,
    summary: 'done',
  })
  const input = {
    worktreeOf,
    records: [worker],
    sessions: { worker: running() },
    simple: null,
    worktree,
    team,
    teams: [team],
    runs: [],
    project: true,
  }
  for (const state of ['launching', 'running', 'complete'] as const) {
    const jobs = [
      { ...task, state, requestId: 'launch', sessionId: state === 'launching' ? null : worker.id },
    ]
    expect(
      chatAgentCards({ ...input, jobs, allJobs: jobs, identityRuns: [] }).map((c) => c.role),
    ).toEqual(['Task'])
  }
  const archived = {
    projectId: 'p',
    state: 'stopped',
    jobs: [{ ...task, sessionId: null, requestId: 'launch' }],
  } as ProviderRun
  expect(
    chatAgentCards({ ...input, jobs: [], allJobs: [], identityRuns: [archived] }).map(
      (c) => c.role,
    ),
  ).toEqual(['Task'])
})

test('a quick task keeps one card when its worker arrives before the run refresh', () => {
  const pending = job('quick', 'pending', { resultKind: 'task', requestId: 'launch' })
  const worker = record('live', { componentId: WORKER_SCOPE, terminalId: 'launch' })
  const sessions: Record<string, SessionState> = { live: running() }
  for (const [state, status] of [
    ['pending', 'queued'],
    ['pending', 'starting'],
    ['launching', 'starting'],
    ['running', 'working'],
  ] as const) {
    const jobs = [{ ...pending, state, sessionId: state === 'pending' ? null : worker.id }]
    const result = cards(status === 'queued' ? [] : [worker], sessions, jobs)
    expect(result.map((c) => [c.id, c.role, c.sessionId])).toEqual([
      ['job:quick', 'Task', status === 'queued' ? undefined : worker.id],
    ])
    expect(
      assignmentStatus(
        { job: result[0].job!, sessionId: result[0].sessionId },
        result[0].sessionId ? sessions[result[0].sessionId] : undefined,
      ),
    ).toBe(status)
  }
})

test('concurrent launches match by request even with a previous attempt still running', () => {
  const worker = (id: string) => record(id, { componentId: WORKER_SCOPE, terminalId: id })
  const result = cards(
    [worker('old'), worker('second'), worker('retry'), worker('build')],
    { old: running(), second: running(), retry: running(), build: running() },
    [
      job('first', 'pending', { resultKind: 'task', requestId: 'retry' }),
      job('second', 'pending', { resultKind: 'task', requestId: 'second' }),
      job('build', 'pending', { resultKind: 'code', requestId: 'build' }),
    ],
  )
  expect(result.map((c) => [c.id, c.role, c.sessionId])).toEqual([
    ['job:first', 'Task', 'retry'],
    ['job:second', 'Task', 'second'],
    ['job:build', 'Sub-builder', 'build'],
    ['session:old', 'Sub-builder', 'old'],
  ])
})

test('a pending quick task whose matched worker asks for input counts as awaiting input and stays suppressed when omitted from jobs', () => {
  const pending = job('quick', 'pending', { resultKind: 'task', requestId: 'launch' })
  const worker = record('live', { componentId: WORKER_SCOPE, terminalId: 'launch' })
  const sessions = {
    live: running({
      status: { agent: { state: 'needsInput', sinceMs: 1 } },
    } as Partial<SessionState>),
  }
  const shown = cards([worker], sessions, [pending])
  expect(
    assignmentStatus({ job: shown[0].job!, sessionId: shown[0].sessionId }, sessions.live),
  ).toBe('awaiting input')
  expect(cards([worker], sessions, [], [pending])).toEqual([])
})

test('shows running agents of this chat and every undismissed assignment', () => {
  const worker = record('worker', { task: 'isolated-worker-task' })
  const result = cards(
    [
      record('lead'),
      worker,
      record('other-task', { task: 'elsewhere' }),
      record('exited'),
      record('planner', { componentId: PLAN_SCOPE, task: undefined }),
    ],
    {
      lead: running(),
      worker: running(),
      'other-task': running(),
      exited: { running: false },
      planner: running(),
    },
    [
      job('active', 'running', { sessionId: 'worker' }),
      job('queued', 'pending'),
      job('done', 'integrated', { summary: 'Finished it' }),
    ],
  )
  expect(result.map((c) => [c.id, c.row])).toEqual([
    ['session:lead', 'lead'],
    ['job:active', 'worker'],
    ['job:queued', 'worker'],
    ['job:done', 'finished'],
  ])
  expect(result.slice(1).map((c) => c.role)).toEqual(['Sub-builder', 'Sub-builder', 'Sub-builder'])
  expect(result.map((c) => c.roleKey)).toEqual(['lead', 'subBuilder', 'subBuilder', 'subBuilder'])
  expect(result[2].detail).toBe('Preset queued')
})

test('a running agent whose job was given up on appears as an ordinary agent', () => {
  for (const [runState, discarded] of [
    ['stopped', false],
    ['paused', true],
  ] as const) {
    const jobs = [
      job('gone', 'failed', { sessionId: 'worker', ...(discarded && { discarded }) }),
      job('dismissed', 'failed', { sessionId: 'hidden' }),
    ].slice(0, runState === 'stopped' ? 1 : 2)
    const result = chatAgentCards({
      worktreeOf,
      records: [record('lead'), record('worker'), record('hidden')],
      sessions: {
        lead: running(),
        worker: running(),
        ...(runState === 'paused' && { hidden: running() }),
      },
      simple: null,
      worktree,
      team,
      teams: [team],
      runs: [{ projectId: 'p', chatTeam: 'team', state: runState, jobs } as ProviderRun],
      jobs: [],
      allJobs: jobs,
    })
    expect(result.map((c) => c.id)).toEqual(['session:lead', 'session:worker'])
  }
})

test("the team's lead stays after its session ends, and cards say who is working", () => {
  const busy = running({ status: { agent: { state: 'working' } } as SessionState['status'] })
  const result = cards(
    [record('lead'), record('worker'), record('idle')],
    { lead: { running: false }, worker: busy, idle: running() },
    [job('active', 'running', { sessionId: 'worker' })],
  )
  expect(result.map((c) => [c.id, c.row, !!c.ended, !!c.working])).toEqual([
    ['session:lead', 'lead', true, false],
    ['job:active', 'worker', false, true],
    ['session:idle', 'worker', false, false],
  ])
  // Without a team, an ended session leaves the canvas.
  expect(cards([record('lead')], { lead: { running: false } }, [], [], false)).toEqual([])
  // So does the ended lead of a finished or stopped team.
  for (const state of ['complete', 'stopped'] as const)
    expect(
      chatAgentCards({
        worktreeOf,
        records: [record('lead')],
        sessions: { lead: { running: false } },
        simple: null,
        worktree,
        team: { ...team, state },
        teams: [{ ...team, state }],
        runs: [],
        jobs: [],
        allJobs: [],
      }),
    ).toEqual([])
})

test("a lead whose session state hasn't loaded reads its snapshot", () => {
  const lead = { ...record('lead'), snapshot: { running: true } } as SessionRecord
  expect(cards([lead], {})[0].ended).toBeUndefined()
})

test('only agents the lead started are linked to it, and only its own lead leads', () => {
  const other = {
    ...team,
    id: 'other',
    task: 'elsewhere',
    lead: { sessionId: 'other-lead' },
  } as unknown as ChatTeam
  const led = {
    ...team,
    state: 'running',
    scopes: { adopted: { generation: 1, components: [] } },
    requests: [
      {
        id: 'review',
        action: 'startReview',
        state: 'running',
        result: null,
        councilRun: { members: [{ sessionId: 'reviewer' }] },
      },
      {
        id: 'plan',
        action: 'startPlan',
        state: 'running',
        result: JSON.stringify({ sessionId: 'planner', startedMs: 1 }),
      },
      {
        id: 'auto',
        action: 'startAuto',
        state: 'running',
        result: JSON.stringify({ task: 'auto' }),
      },
    ],
  } as unknown as ChatTeam
  const records = [
    record('lead'),
    record('other-lead', { task: 'elsewhere' }),
    branchAgent('reviewer', REVIEW_SCOPE, '/w'),
    record('planner', { componentId: PLAN_SCOPE }),
    record('adopted'),
    branchAgent('auto-reviewer', REVIEW_SCOPE, '/auto'),
    // A plain terminal in the Auto run's worktree.
    {
      ...record('auto-shell', { task: 'auto' }),
      spec: { cwd: '/w', command: 'agent', purpose: 'chat' },
    } as SessionRecord,
    branchAgent('mine', REVIEW_SCOPE, '/w'),
  ]
  const result = chatAgentCards({
    worktreeOf,
    records,
    sessions: Object.fromEntries(records.map(({ id }) => [id, running()])),
    simple: null,
    worktree,
    team: led,
    teams: [led, other],
    runs: [],
    jobs: [],
    allJobs: [],
    project: true,
  })
  expect(Object.fromEntries(result.map((c) => [c.sessionId, [c.row, c.led]]))).toEqual({
    lead: ['lead', false],
    'other-lead': ['other', false],
    reviewer: ['other', true],
    planner: ['other', true],
    adopted: ['worker', true],
    'auto-reviewer': ['other', true],
    'auto-shell': ['other', false],
    mine: ['other', false],
  })
})

type Requests = NonNullable<ChatTeam['requests']>
let entryId = 0
const reviewed = (
  atMs: number,
  origin: 'chat' | 'manual' | 'lead' | 'auto',
  extra: Partial<Extract<SimpleEntry, { kind: 'action' }>> = {},
): SimpleEntry => ({
  id: `entry-${++entryId}`,
  kind: 'action',
  action: 'review',
  stage: 'review',
  sessionId: 'reviewer',
  atMs,
  origin,
  ...extra,
})
const council = (startedMs: number, state = 'completed') =>
  ({
    id: `council-${startedMs}`,
    action: 'startCouncilReview',
    state,
    settings: {},
    result: 'Reviewed.',
    councilRun: { members: [{ sessionId: 'reviewer', startedMs, state: 'done' }] },
  }) as unknown as Requests[number]
const leadAuto = (extra = {}) =>
  ({
    id: 'auto',
    action: 'startAuto',
    state: 'completed',
    settings: {},
    result: 'The Auto run is done.',
    follow: { task: 'auto', ownershipId: 'run', runId: 'run' },
    ...extra,
  }) as unknown as Requests[number]
/** Whether the reviewer in the `auto` worktree has a line, given its launches. */
const reviewerLed = (
  log: SimpleEntry[],
  requests: Requests = [],
  {
    scopes = {},
    generation = 1,
    state,
    autoOf,
  }: {
    scopes?: object
    generation?: number
    state?: SimpleState | null
    autoOf?: Parameters<typeof chatAgentCards>[0]['autoOf']
  } = {},
) => {
  const led = { ...team, scopes, requests } as unknown as ChatTeam
  return chatAgentCards({
    worktreeOf,
    records: [record('lead'), branchAgent('reviewer', REVIEW_SCOPE, '/auto')],
    sessions: { lead: running(), reviewer: running({ generation }) },
    simple: null,
    simples: [null, state === undefined ? { startedMs: 0, log } : state],
    worktree,
    team: led,
    teams: [led],
    runs: [],
    jobs: [],
    allJobs: [],
    project: true,
    autoOf,
  }).find((c) => c.sessionId === 'reviewer')?.led
}

test('a reviewer the lead started stays linked while running, once settled and after a re-review', () => {
  // Directly, as a council and through Auto.
  expect(reviewerLed([reviewed(1, 'lead')])).toBe(true)
  expect(reviewerLed([], [council(1, 'running')])).toBe(true)
  expect(reviewerLed([], [council(1)])).toBe(true)
  const log = [reviewed(1, 'auto', { autoRunId: 'run' })]
  const runningAuto = leadAuto({
    state: 'running',
    result: JSON.stringify({ task: 'auto', runId: 'run' }),
    follow: undefined,
  })
  expect(reviewerLed(log, [runningAuto])).toBe(true)
  for (const result of ['It is done.', 'It was stopped.', 'It waits for merge approval.'])
    expect(reviewerLed(log, [leadAuto({ result })])).toBe(true)
  // The lead's re-review of a slot the user used before, then a fix stage.
  expect(reviewerLed([reviewed(1, 'chat')], [council(2)])).toBe(true)
  expect(
    reviewerLed([
      reviewed(1, 'manual'),
      reviewed(2, 'lead'),
      reviewed(3, 'chat', { action: 'fix', stage: 'build' }),
    ]),
  ).toBe(true)
})

test('a lead’s reviewer keeps its line after a restart resumes it', () => {
  const saved = {
    startedMs: 0,
    log: [],
    retainedWorkflow: [reviewed(1, 'auto', { autoRunId: 'run', generation: 1 })],
  }
  const state = restoredSimple(JSON.parse(JSON.stringify(saved)))
  expect(reviewerLed([], [leadAuto()], { state, generation: 2 })).toBe(true)
})

test('an Auto reviewer an earlier build logged under a resumed id keeps its line', () => {
  const run = (ownershipId: string) => (task: string | null) =>
    task === 'auto'
      ? ({
          runId: 'third',
          ownershipId,
          status: 'running',
          stage: 'review',
          log: [{ atMs: 5, text: 'Started' }],
        } as unknown as AutoRun)
      : undefined
  const requests = [
    leadAuto({
      state: 'running',
      result: JSON.stringify({ task: 'auto', runId: 'first' }),
      follow: undefined,
      // Held until its run started at 5.
      createdMs: 2,
    }),
  ]
  const log = [reviewed(6, 'auto', { autoRunId: 'second' })]
  expect(reviewerLed(log, requests, { autoOf: run('first') })).toBe(true)
  // Left by the user's run while the lead's request was held, or launched by the user's run that replaced it.
  const earlier = [reviewed(4, 'auto', { autoRunId: 'mine' })]
  expect(reviewerLed(earlier, requests, { autoOf: run('first') })).toBe(false)
  expect(reviewerLed(log, requests, { autoOf: run('mine') })).toBe(false)
  // The user's own review during the lead's run.
  expect(reviewerLed([reviewed(6, 'chat')], requests, { autoOf: run('first') })).toBe(false)
})

test('a reviewer the user started has no line, whatever the lead did before or around it', () => {
  // In a slot the lead's council used.
  expect(reviewerLed([reviewed(2, 'chat')], [council(1)])).toBe(false)
  // In a worktree where the lead's Auto run works.
  const runningAuto = leadAuto({
    state: 'running',
    result: JSON.stringify({ task: 'auto', runId: 'run' }),
  })
  expect(reviewerLed([reviewed(1, 'manual')], [runningAuto])).toBe(false)
  // Messaged by the lead, which adopts it.
  expect(
    reviewerLed([reviewed(1, 'chat')], [], {
      scopes: { reviewer: { generation: 1, components: [] } },
    }),
  ).toBe(false)
  // Through the user's own Auto run.
  expect(reviewerLed([reviewed(1, 'auto', { autoRunId: 'mine' })], [leadAuto()])).toBe(false)
})

test("a dismissed job's session does not come back as a separate agent", () => {
  const dismissed = job('gone', 'integrated', { sessionId: 'worker' })
  expect(
    cards([record('worker')], { worker: running() }, [], [dismissed]).map((c) => c.id),
  ).toEqual([])
})

test('Navigation includes shared planners from its project', () => {
  const records = [
    record('shared', { componentId: PLAN_SCOPE, task: undefined }),
    record('other-task', { componentId: PLAN_SCOPE, task: 'elsewhere' }),
    record('other-project', { componentId: PLAN_SCOPE, projectId: 'elsewhere', task: undefined }),
  ]
  const sessions = Object.fromEntries(records.map(({ id }) => [id, running()]))
  expect(
    chatAgentCards({
      worktreeOf,
      records,
      sessions,
      simple: null,
      worktree,
      team: undefined,
      teams: [],
      runs: [],
      jobs: [],
      allJobs: [],
      includeSharedPlanners: true,
    }).map((c) => c.id),
  ).toEqual(['session:shared'])
})

const card = (extra: Partial<AgentCard>) => extra as AgentCard

test('the snippet leads with what most needs saying', () => {
  const working = running({
    activity: [
      ['Read', 'a'],
      ['Read', 'b'],
      ['Grep', 'TODO'],
      ['Bash', 'npm test'],
      ['Edit', 'c'],
    ].map(([tool, target], index) => ({
      sequence: index + 1,
      atMs: index + 1,
      tool,
      target,
      turn: 't',
    })),
    status: { agent: { state: 'working', turnId: 't' } } as SessionState['status'],
  })
  expect(agentSnippet(card({}), working)).toEqual([
    'Editing (c)',
    'Ran (npm test)',
    'Searched (TODO)',
  ])
  // The plan leads, on one line.
  const planning = running({
    ...working,
    progress: [
      {
        turn: 't',
        counts: { explore: 3, edit: 1, command: 1, task: 0, other: 1 },
        failed: 0,
        plan: [
          { text: 'Read', status: 'completed' },
          { text: 'Edit', active: 'Editing the code', status: 'inProgress' },
        ],
      },
    ],
  })
  expect(agentSnippet(card({}), planning)).toEqual([
    '1 of 2 steps · Editing the code',
    'Editing (c)',
    'Ran (npm test)',
  ])
  const asking = running({
    status: { agent: { state: 'needsInput', message: 'Allow this?' } } as SessionState['status'],
  })
  expect(agentSnippet(card({ job: job('a', 'failed', { error: 'Boom' }) }), asking)).toEqual([
    'Allow this?',
  ])
  expect(agentSnippet(card({ job: job('a', 'failed', { error: 'Boom' }) }), working)).toEqual([
    'Boom',
  ])
  expect(
    agentSnippet(card({ job: job('a', 'integrated', { summary: 'Shipped' }) }), undefined),
  ).toEqual(['Shipped'])
  expect(agentSnippet(card({ job: job('a', 'pending') }), undefined)).toEqual(['Do a'])
  expect(
    agentSnippet(
      card({}),
      running({ replies: [{ sequence: 1, atMs: 1, turn: null, text: '\n## All done\nDetails' }] }),
    ),
  ).toEqual(['All done'])
  expect(agentSnippet(card({}), running())).toEqual(['No activity yet'])
})

type Segment = { x1: number; y1: number; x2: number; y2: number }

function parseSegments(path: string): Segment[] {
  const segments: Segment[] = []
  const tokens = path.trim().split(/\s+/)
  let x = 0
  let y = 0
  for (let i = 0; i < tokens.length;) {
    const cmd = tokens[i++]
    if (cmd === 'M') {
      const [nx, ny] = tokens[i++].split(',').map(Number)
      x = nx
      y = ny
    } else if (cmd === 'H') {
      const nx = Number(tokens[i++])
      segments.push({ x1: x, y1: y, x2: nx, y2: y })
      x = nx
    } else if (cmd === 'V') {
      const ny = Number(tokens[i++])
      segments.push({ x1: x, y1: y, x2: x, y2: ny })
      y = ny
    } else {
      throw new Error(`Unexpected SVG path command: ${cmd}`)
    }
  }
  return segments
}

function segmentPassesThroughRect(
  seg: Segment,
  rect: { x: number; y: number; width: number; height: number },
) {
  const rx1 = rect.x
  const rx2 = rect.x + rect.width
  const ry1 = rect.y
  const ry2 = rect.y + rect.height
  if (seg.x1 === seg.x2) {
    const minY = Math.min(seg.y1, seg.y2)
    const maxY = Math.max(seg.y1, seg.y2)
    return rx1 < seg.x1 && seg.x1 < rx2 && minY < ry2 && maxY > ry1
  }
  if (seg.y1 === seg.y2) {
    const minX = Math.min(seg.x1, seg.x2)
    const maxX = Math.max(seg.x1, seg.x2)
    return ry1 < seg.y1 && seg.y1 < ry2 && minX < rx2 && maxX > rx1
  }
  throw new Error('Expected axis-aligned segment')
}

function segmentsOverlap(a: Segment, b: Segment) {
  if (a.x1 === a.x2 && b.x1 === b.x2 && a.x1 === b.x1) {
    return (
      Math.max(Math.min(a.y1, a.y2), Math.min(b.y1, b.y2)) <
      Math.min(Math.max(a.y1, a.y2), Math.max(b.y1, b.y2))
    )
  }
  if (a.y1 === a.y2 && b.y1 === b.y2 && a.y1 === b.y1) {
    return (
      Math.max(Math.min(a.x1, a.x2), Math.min(b.x1, b.x2)) <
      Math.min(Math.max(a.x1, a.x2), Math.max(b.x1, b.x2))
    )
  }
  return false
}

test('single-row per-worktree lanes keep lines straight, non-overlapping, and clear of cards and labels', () => {
  const lead = card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null })
  const shapes: number[][] = [
    [1],
    [2],
    [3],
    [1, 1],
    [1, 1, 1],
    [1, 3, 1],
    [2, 1, 3, 1],
    [1, 1, 1, 1, 1, 1],
    [3, 2, 1, 4, 1, 2],
  ]

  for (const laneCounts of shapes) {
    const agents = laneCounts.flatMap((count, laneIndex) =>
      Array.from({ length: count }, (_, cardIndex) =>
        card({
          id: `w${laneIndex}-${cardIndex}`,
          row: 'worker',
          roleKey: cardIndex % 2 === 0 ? 'builder' : 'reviewer',
          worktree: `wt-${laneIndex}`,
          place: `wt-${laneIndex} · feat/wt-${laneIndex}`,
          led: true,
        }),
      ),
    )
    const { positions, lanes, edges } = agentLayout([lead, ...agents])
    const posById = new Map(positions.map((p) => [p.card.id, p]))
    const laneByWorktree = new Map(lanes.map((l) => [l.worktree, l]))

    // All worktree lanes sit side by side in ONE row, never wrapping or collapsing into an outline.
    expect(lanes).toHaveLength(laneCounts.length)
    expect(new Set(lanes.map((l) => l.y)).size).toBe(1)
    expect(posById.get('lead')).toMatchObject({ x: 0, y: 0 })
    for (const [i, lane] of lanes.entries()) {
      expect(lane.x).toBe(i * (AGENT_CARD_WIDTH + 24 + AGENT_LANE_INDENT))
    }

    // One shared wiring edge, one spine edge per stacked lane with 2+ linked agents, one branch per agent.
    const wiring = edges.find((e) => e.id === 'lead:wiring')!
    const spines = edges.filter((e) => e.id.startsWith('lead:spine:'))
    const branches = edges.filter((e) => e.id.startsWith('lead>'))
    expect(wiring).toBeDefined()
    expect(spines).toHaveLength(laneCounts.filter((c) => c >= 2).length)
    expect(branches).toHaveLength(agents.length)

    // No segment passes through any card (including the lead) or any lane label box.
    const cardRects = positions.map((p) => ({
      x: p.x,
      y: p.y,
      width: AGENT_CARD_WIDTH,
      height: AGENT_CARD_HEIGHT,
    }))
    const labelRects = lanes.map((l) => ({
      x: l.x,
      y: l.y,
      width: l.width,
      height: AGENT_LANE_LABEL_HEIGHT,
    }))
    const allSegments: Segment[] = []
    for (const edge of edges) {
      const segs = parseSegments(edge.data.path)
      expect(segs.length).toBeGreaterThan(0)
      for (const seg of segs) {
        expect(Math.min(seg.x1, seg.x2)).toBeGreaterThanOrEqual(-AGENT_CANVAS_INSET.left)
        expect(seg.x1 !== seg.x2 || seg.y1 !== seg.y2).toBe(true)
        for (const rect of [...cardRects, ...labelRects]) {
          expect(segmentPassesThroughRect(seg, rect)).toBe(false)
        }
        allSegments.push(seg)
      }
    }

    // No two segments anywhere (wiring, spines, branches) overlap.
    for (let i = 0; i < allSegments.length; i++) {
      for (let j = i + 1; j < allSegments.length; j++) {
        expect(segmentsOverlap(allSegments[i], allSegments[j])).toBe(false)
      }
    }

    // Single-agent lanes drop straight into the card's top (with truncated label); stacked lanes enter the left.
    for (const branch of branches) {
      const pos = posById.get(branch.target)!
      const laneIndex = Number(pos.card.worktree!.slice(3))
      const lane = laneByWorktree.get(pos.card.worktree)!
      const segs = parseSegments(branch.data.path)
      const last = segs.at(-1)!
      if (laneCounts[laneIndex] === 1) {
        expect(segs).toHaveLength(1)
        expect(last.x1).toBe(last.x2)
        expect(last.x2).toBe(pos.x + AGENT_DROP_X)
        expect(last.y2).toBe(pos.y)
        expect(last.y1).toBeLessThan(last.y2)
        expect(lane.x + lane.width).toBeLessThan(last.x2)
      } else {
        expect(last.y1).toBe(last.y2)
        expect(last.x2).toBe(pos.x)
        expect(last.x2 - last.x1).toBe(AGENT_LANE_INDENT / 2)
        expect(last.y2).toBe(pos.y + AGENT_CARD_HEIGHT / 2)
        expect(lane.width).toBe(AGENT_CARD_WIDTH)
      }
    }
  }
})

test('new lanes append, stacking preserves positions and empty lanes release their space', () => {
  const lead = card({ id: 'lead', row: 'lead', worktree: null })
  const at = (id: string, worktree: string | null, row: AgentCard['row'] = 'other') =>
    card({ id, worktree, row, roleKey: 'agent', led: true })
  const initial = [lead, at('a', 'x'), at('b', 'y')]
  const before = agentLayout(initial)
  const added = [lead, at('assignment', 'z', 'worker'), ...initial.slice(1), at('root', null)]
  const order = laneOrder(added, laneOrder(initial))
  expect(order).toEqual(['x', 'y', null, 'z'])
  const after = agentLayout(added, order)
  expect(after.positions.slice(0, 3)).toEqual(before.positions)

  const stacked = agentLayout([...added, at('second', 'x')], order)
  expect(stacked.positions).toEqual(expect.arrayContaining(after.positions))

  const remaining = added.filter((c) => c.worktree !== 'x')
  const shrunk = laneOrder(remaining, order)
  expect(shrunk).toEqual(['y', null, 'z'])
  expect(agentLayout(remaining, shrunk).lanes[0].x).toBe(0)
  expect(laneOrder(added, shrunk)).toEqual(['y', null, 'z', 'x'])
})

test('layout puts each worktree in its own lane in workflow order and omits branches for unlinked agents', () => {
  const at = (id: string, worktree: string | null, extra: Partial<AgentCard> = {}) =>
    card({
      id,
      row: 'other',
      roleKey: 'agent',
      worktree,
      place: worktree ?? '',
      led: true,
      ...extra,
    })
  const { positions, lanes, edges } = agentLayout([
    card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null }),
    at('done', 'login', { row: 'finished', roleKey: 'builder' }),
    at('old-lead', 'login', { row: 'other', roleKey: 'lead' }),
    at('review', 'login', { roleKey: 'reviewer' }),
    at('plan-a', 'login', { roleKey: 'planner' }),
    at('sub', 'login', { row: 'worker', roleKey: 'subBuilder', working: true }),
    at('root-build', null, { row: 'worker', roleKey: 'builder' }),
    at('plan-b', 'search', { roleKey: 'planner' }),
    at('mine', 'search', { led: false }),
    at('solo-unlinked', 'notes', { led: false }),
  ])
  const p = (id: string) => positions.find((c) => c.card.id === id)!
  // Project folder lane first, then other worktrees in order of appearance, all in one row.
  expect(lanes.map((l) => l.worktree)).toEqual([null, 'login', 'search', 'notes'])
  expect(new Set(lanes.map((l) => l.y)).size).toBe(1)
  expect(p('root-build').y).toBe(p('plan-a').y)
  expect(p('plan-a').y).toBe(p('plan-b').y)
  expect(p('lead').y).toBeLessThan(p('plan-a').y)
  // A lane stacks in workflow order, with another team's lead among other agents and finished last.
  expect(['plan-a', 'sub', 'review', 'old-lead', 'done'].map((id) => p(id).y)).toEqual(
    ['plan-a', 'sub', 'review', 'old-lead', 'done'].map((id) => p(id).y).toSorted((a, b) => a - b),
  )
  expect(new Set(['plan-a', 'sub', 'review', 'old-lead', 'done'].map((id) => p(id).x)).size).toBe(1)
  // Unlinked single-agent lane keeps its full label width because no line drops into it.
  expect(lanes.find((l) => l.worktree === 'notes')!.width).toBe(AGENT_CARD_WIDTH)
  // Linked single-agent lane truncates its label before the top-entry line.
  expect(lanes.find((l) => l.worktree === null)!.width).toBeGreaterThan(AGENT_CARD_WIDTH * 0.85)
  // Only linked agents get branches; search has 2 cards (1 linked) so it uses a single unshared side branch.
  expect(edges.filter((e) => e.id.startsWith('lead>')).map((e) => e.target)).toEqual([
    'root-build',
    'plan-a',
    'sub',
    'review',
    'old-lead',
    'done',
    'plan-b',
  ])
  expect(edges.filter((e) => e.id.startsWith('lead:spine:')).map((e) => e.id)).toEqual([
    'lead:spine:login',
  ])
  // No edges without a lead or when no agent is linked.
  expect(agentLayout([at('solo', 'x'), at('two', 'y')]).edges).toEqual([])
  expect(
    agentLayout([
      card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null }),
      at('unlinked', 'x', { led: false }),
    ]).edges,
  ).toEqual([])
})

test('shared wiring and stacked-lane spines follow role colour, active flow, and faded states', () => {
  const lead = card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null })
  const at = (id: string, worktree: string | null, extra: Partial<AgentCard> = {}) =>
    card({
      id,
      row: 'worker',
      roleKey: 'builder',
      worktree,
      place: worktree ?? '',
      led: true,
      ...extra,
    })

  // Shared role across all linked agents colours wiring and spine; working agent drives flow.
  const sameRole = agentLayout([
    lead,
    at('busy', 'a', { working: true }),
    at('done', 'a', { row: 'finished' }),
  ])
  const sameWiring = sameRole.edges.find((e) => e.id === 'lead:wiring')!
  const sameSpine = sameRole.edges.find((e) => e.id === 'lead:spine:a')!
  const busyBranch = sameRole.edges.find((e) => e.id === 'lead>busy')!
  const doneBranch = sameRole.edges.find((e) => e.id === 'lead>done')!
  expect(sameWiring.className).toContain('agent-edge-builder')
  expect(sameWiring.className).not.toContain('agent-edge-neutral')
  expect(sameWiring.className).not.toContain('agent-edge-finished')
  expect(sameWiring.data.flow).not.toBe('')
  expect(sameSpine.className).toContain('agent-edge-builder')
  expect(sameSpine.data.flow).not.toBe('')
  expect(busyBranch.data.flow).toBe(busyBranch.data.path)
  expect(doneBranch.data.flow).toBe('')
  expect(doneBranch.className).toContain('agent-edge-finished')

  // Mixed roles across lanes make global wiring neutral, while a same-role stacked lane keeps its role colour and flow.
  const mixed = agentLayout([
    lead,
    at('b1', 'build', { roleKey: 'builder', working: true }),
    at('b2', 'build', { roleKey: 'builder' }),
    at('r1', 'review', { roleKey: 'reviewer' }),
    at('r2', 'review', { roleKey: 'reviewer', row: 'finished' }),
  ])
  const mixedWiring = mixed.edges.find((e) => e.id === 'lead:wiring')!
  const buildSpine = mixed.edges.find((e) => e.id === 'lead:spine:build')!
  const reviewSpine = mixed.edges.find((e) => e.id === 'lead:spine:review')!
  expect(mixedWiring.className).toContain('agent-edge-neutral')
  expect(mixedWiring.data.flow).not.toBe('')
  expect(buildSpine.className).toContain('agent-edge-builder')
  expect(buildSpine.data.flow).not.toBe('')
  expect(reviewSpine.className).toContain('agent-edge-reviewer')
  expect(reviewSpine.data.flow).toBe('')

  // Wiring and spine fade when all their linked work is finished.
  const allDone = agentLayout([
    lead,
    at('a', 'x', { row: 'finished' }),
    at('b', 'x', { row: 'finished', roleKey: 'reviewer' }),
  ])
  expect(allDone.edges.every((e) => e.className.includes('agent-edge-finished'))).toBe(true)
  expect(allDone.edges.find((e) => e.id === 'lead:spine:x')!.className).toContain(
    'agent-edge-neutral',
  )

  // An ended lead fades wiring, spines, and every branch.
  const ended = agentLayout([
    card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null, ended: true }),
    at('a', 'x', { working: true }),
    at('b', 'x'),
  ])
  expect(ended.edges.every((e) => e.className.includes('agent-edge-finished'))).toBe(true)
  expect(ended.edges.find((e) => e.id === 'lead:wiring')!.data.flow).not.toBe('')
  expect(ended.edges.find((e) => e.id === 'lead:spine:x')!.data.flow).not.toBe('')
  expect(ended.edges.find((e) => e.id === 'lead>a')!.data.flow).not.toBe('')
  expect(ended.edges.find((e) => e.id === 'lead>b')!.data.flow).toBe('')
})

test('dashes flow only along the segments that lead to working agents', () => {
  const at = (id: string, worktree: string, working = false) =>
    card({ id, row: 'worker', roleKey: 'builder', worktree, place: worktree, led: true, working })
  const layout = (...agents: AgentCard[]) =>
    agentLayout([card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null }), ...agents])

  // Only the left lane's top agent works: the bus flows left, not right, and the spine stops there.
  const left = layout(at('a', 'x', true), at('b', 'x'), at('c', 'y'))
  const edge = (id: string) => left.edges.find((e) => e.id === id)!
  const pos = (id: string) => left.positions.find((p) => p.card.id === id)!
  const wiring = parseSegments(edge('lead:wiring').data.flow)
  expect(wiring).toHaveLength(2)
  const stemX = AGENT_CARD_WIDTH / 2
  expect(wiring.every((s) => s.x1 <= stemX && s.x2 <= stemX)).toBe(true)
  expect(parseSegments(edge('lead:wiring').data.path)).toHaveLength(3)
  const spine = edge('lead:spine:x')
  expect(parseSegments(spine.data.flow)[0].y2).toBe(pos('a').y + AGENT_CARD_HEIGHT / 2)
  expect(parseSegments(spine.data.path)[0].y2).toBe(pos('b').y + AGENT_CARD_HEIGHT / 2)
  expect(edge('lead>b').data.flow).toBe('')
  expect(edge('lead>c').data.flow).toBe('')

  // The bus stops at the furthest working lane on each side.
  const near = layout(at('a', 'x'), at('b', 'y', true), at('c', 'z'), at('d', 'w'))
  const flow = parseSegments(near.edges.find((e) => e.id === 'lead:wiring')!.data.flow)
  const target = near.positions.find((p) => p.card.id === 'b')!
  expect(Math.min(...flow.flatMap((s) => [s.x1, s.x2]))).toBe(stemX)
  expect(Math.max(...flow.flatMap((s) => [s.x1, s.x2]))).toBe(target.x + AGENT_DROP_X)

  // Nothing flows while nobody works.
  expect(layout(at('a', 'x'), at('b', 'y')).edges.every((e) => e.data.flow === '')).toBe(true)
})

test('clicks and programmatic reveals keep framing active until an actual pan or zoom', () => {
  const anchor = agentViewport()
  const revealed = { ...anchor, x: -218 }
  expect(agentManualMove(anchor, { ...anchor }, new Event('mousedown'))).toBe(false)
  expect(agentManualMove(anchor, revealed, undefined)).toBe(false)
  expect(agentManualMove(revealed, { ...revealed }, new Event('mousedown'))).toBe(false)
  expect(agentManualMove(revealed, anchor, null)).toBe(false)
  const move = new Event('mousemove')
  expect(agentManualMove(anchor, { ...anchor, x: anchor.x + 1 }, move)).toBe(false)
  expect(agentManualMove(anchor, { ...anchor, x: anchor.x + 2 }, move)).toBe(true)
  expect(agentManualMove(anchor, { ...anchor, y: anchor.y + 1 }, new Event('wheel'))).toBe(true)
  expect(agentManualMove(anchor, revealed, new Event('mousemove'))).toBe(true)
  expect(agentManualMove(anchor, { ...anchor, y: 90 }, new Event('wheel'))).toBe(true)
  expect(agentManualMove(anchor, { ...anchor, zoom: 0.9 }, new Event('wheel'))).toBe(true)
})

test('the minimap clears stacked cards with and without a notice and yields when panned', () => {
  const cards = [
    { x: 0, y: 0 },
    { x: 632, y: 560 },
  ]
  for (const top of [108, 150]) {
    const offset = agentMinimapOffset(cards, [24, top, 1], 902, 824, top, [])
    expect(offset).toBe(824 - 28 - 90 - top)
    expect(agentMinimapOffset(cards, [24, top, 0.7], 902, 824, top, [])).toBe(0)
    expect(
      agentMinimapOffset([...cards, { x: 632, y: 0 }], [24, top, 1], 902, 824, top, []),
    ).toBeNull()
  }
})

test('the minimap clears lane labels even when their cards are below it', () => {
  const cards = [{ x: 632, y: 700 }]
  const lanes = [{ x: 632, y: 700 - AGENT_LANE_LABEL_HEIGHT, width: 224 }]
  expect(agentMinimapOffset(cards, [64, 108, 1], 902, 824, 108, [])).toBe(0)
  expect(agentMinimapOffset(cards, [64, 108, 1], 902, 824, 108, lanes)).toBe(598)
})

test('framing uses the remaining graph height without counting the header twice', () => {
  const { left, top } = AGENT_CANVAS_INSET
  expect(top).toBe(16)
  expect(agentViewport()).toEqual({ x: left, y: top, zoom: 1 })
  expect(agentViewport(180)).toEqual({ x: left, y: 180, zoom: 1 })
})

test('Fit View fits a column beside details in a narrow graph after the header wraps', () => {
  const graph = { width: 410, height: 606 }
  const right = graph.width * 0.55 + 24
  const view = agentFit([{ x: 0, y: 560 }], graph, right)
  expect(view.x + AGENT_CARD_WIDTH * view.zoom).toBeLessThanOrEqual(graph.width - right)
  expect(view.y + (560 + AGENT_CARD_HEIGHT) * view.zoom).toBeLessThanOrEqual(
    graph.height - AGENT_CANVAS_INSET.bottom,
  )
})

test('Fit View shows every card from the top left, then returns to full size', () => {
  const { top, left, right, bottom } = AGENT_CANVAS_INSET
  const canvas = { width: 900, height: 824 }
  const anchor = agentViewport()
  const lanes = (count: number) => Array.from({ length: count }, (_, i) => ({ x: i * 316, y: 232 }))
  const wide = [{ x: 0, y: 0 }, ...lanes(4)]
  const fit = agentFitToggle(anchor, wide, canvas)
  expect(fit).toMatchObject({ x: left, y: top })
  expect(fit.zoom).toBeLessThan(1)
  expect(fit.x + (3 * 316 + AGENT_CARD_WIDTH) * fit.zoom).toBeCloseTo(canvas.width - right)
  expect(agentFit(wide, canvas)).toEqual(fit)
  expect(agentFit(wide, canvas, 384, 180)).toEqual(agentFitToggle(anchor, wide, canvas, 384, 180))
  expect(agentFitToggle(fit, wide, canvas)).toEqual(anchor)
  // A pan, or a lane added since, fits again rather than returning.
  expect(agentFitToggle({ ...fit, x: fit.x - 50 }, wide, canvas)).toEqual(fit)
  expect(agentFitToggle(fit, lanes(5), canvas).zoom).toBeLessThan(fit.zoom)
  // Tall stacks, open details and notices leave less room.
  const tall = agentFitToggle(anchor, [{ x: 0, y: 1200 }], canvas, undefined, 180)
  // The controls end at x = 44, including their margin and border.
  for (const view of [anchor, tall])
    expect(view.x - (AGENT_LANE_INDENT / 2) * view.zoom).toBeGreaterThan(44)
  expect(tall.y + (1200 + AGENT_CARD_HEIGHT) * tall.zoom).toBeCloseTo(canvas.height - bottom)
  expect(agentFitToggle(anchor, wide, canvas, 384).zoom).toBeLessThan(fit.zoom)
  // It never enlarges a small graph, nor passes the canvas's own limit.
  expect(agentFitToggle({ x: 5, y: 5, zoom: 0.5 }, lanes(1), canvas)).toEqual(anchor)
  expect(agentFitToggle(anchor, [], canvas)).toEqual(anchor)
  expect(agentFitToggle(anchor, lanes(20), canvas).zoom).toBe(AGENT_MIN_ZOOM)
})

test('only new agents trigger fitting, including a replacement at the same count', () => {
  const a = card({ id: 'job:a' })
  const live = card({ ...a, sessionId: 'live', working: true, detail: 'updated', worktree: 't' })
  const session = card({ id: 'session:live', sessionId: 'live' })
  const unmatchedJob = card({ id: 'job:req', job: job('req', 'running', { requestId: 'req-1' }) })
  const workerSession = card({
    id: 'session:worker',
    sessionId: 'worker',
    record: record('worker', { componentId: WORKER_SCOPE, terminalId: 'req-1' }),
  })
  const nonWorkerSession = card({
    id: 'session:other',
    sessionId: 'other',
    record: record('other', { terminalId: 'req-1' }),
  })
  const recordedJob = card({
    id: 'job:recorded',
    sessionId: 'other-session',
    job: job('recorded', 'running', { sessionId: 'other-session', requestId: 'req-1' }),
  })
  const b = card({ id: 'job:b' })
  expect(agentAdded([a], [live])).toBe(false)
  expect(agentAdded([live], [session])).toBe(false)
  expect(agentAdded([session], [live])).toBe(false)
  expect(agentAdded([unmatchedJob], [workerSession])).toBe(false)
  expect(agentAdded([workerSession], [unmatchedJob])).toBe(false)
  expect(agentAdded([unmatchedJob], [nonWorkerSession])).toBe(true)
  expect(agentAdded([recordedJob], [workerSession])).toBe(true)
  expect(agentAdded([a, b], [b, live])).toBe(false)
  expect(agentAdded([a, b], [a])).toBe(false)
  expect(agentAdded([a], [a, b])).toBe(true)
  expect(agentAdded([a], [b])).toBe(true)
})

test('revealing a focused card pans only as far as needed', () => {
  const canvas = { width: 800, height: 600 }
  const view = { x: 100, y: AGENT_CANVAS_INSET.top, zoom: 1 }
  expect(agentReveal(view, { x: 0, y: 0 }, canvas, undefined, 180)).toEqual({ ...view, y: 180 })
  expect(agentReveal(view, { x: 0, y: 0 }, canvas)).toBeNull()
  expect(agentReveal(view, { x: 1000, y: 700 }, canvas)).toEqual({
    x: 800 - AGENT_CANVAS_INSET.right - AGENT_CARD_WIDTH - 1000,
    y: 600 - AGENT_CANVAS_INSET.bottom - AGENT_CARD_HEIGHT - 700,
    zoom: 1,
  })
  expect(agentReveal(view, { x: -600, y: -300 }, canvas)).toEqual({
    x: AGENT_CANVAS_INSET.left + 600,
    y: AGENT_CANVAS_INSET.top + 300,
    zoom: 1,
  })
  // Room covered on the right, as by the details panel, counts as off-screen.
  expect(agentReveal(view, { x: 200, y: 0 }, canvas, 384)!.x).toBe(
    800 - 384 - AGENT_CARD_WIDTH - 200,
  )
})

test('only finished or failed assignments can be dismissed', () => {
  expect(agentDismissible(card({ row: 'finished', job: job('a', 'integrated') }))).toBe(true)
  expect(agentDismissible(card({ row: 'worker', job: job('a', 'failed') }))).toBe(true)
  expect(agentDismissible(card({ row: 'worker', job: job('a', 'running') }))).toBe(false)
  expect(agentDismissible(card({ row: 'other' }))).toBe(false)
})

test('the project’s Agents show every worktree’s agents, each saying where it works', () => {
  const lead = record('lead', { task: null })
  const result = chatAgentCards({
    worktreeOf,
    records: [
      lead,
      record('builder', { task: 'login' }),
      branchAgent('reviewer', REVIEW_SCOPE, '/login'),
      record('other-builder', { task: 'search' }),
      branchAgent('merge', MERGE_SCOPE, '/p'),
      record('shell', { task: 'login', kind: 'shell' }),
    ],
    sessions: Object.fromEntries(
      ['lead', 'builder', 'reviewer', 'other-builder', 'merge', 'shell'].map((id) => [
        id,
        running(),
      ]),
    ),
    simple: null,
    worktree: { projectId: 'p', task: null, path: '/p' },
    team: { ...team, task: null } as ChatTeam,
    teams: [{ ...team, task: null } as ChatTeam],
    runs: [],
    jobs: [],
    allJobs: [],
    project: true,
    placeOf: (task) => (task ? `${task} · feat/${task}` : 'Project folder · main'),
  })
  expect(result.map((c) => [c.sessionId, c.place])).toEqual([
    ['lead', 'Project folder · main'],
    ['builder', 'login · feat/login'],
    ['merge', 'Project folder · main'],
    ['other-builder', 'search · feat/search'],
    ['reviewer', 'login · feat/login'],
  ])
  // Each worktree's agents sit in their own lane, side by side below the lead.
  const { positions, lanes } = agentLayout(result)
  const x = (id: string) => positions.find((p) => p.card.sessionId === id)!.x
  expect(lanes.map((l) => l.place)).toEqual([
    'Project folder · main',
    'login · feat/login',
    'search · feat/search',
  ])
  expect(x('reviewer')).toBe(x('builder'))
  expect(new Set(['merge', 'builder', 'other-builder'].map(x)).size).toBe(3)
})

test('the Agents canvas explains a failed bootstrap without a reply', () => {
  const session = running({
    chatStartup: 'pending',
    status: { modelRejected: 'Unknown model\nMore details' } as SessionState['status'],
  })
  expect(agentSnippet(card({}), session)).toEqual(['Unknown model'])
})
