import { expect, test } from 'vitest'
import { PLAN_SCOPE, REVIEW_SCOPE, type SessionRecord, type SessionState } from '../types'
import {
  AGENT_CARD_HEIGHT,
  agentColumns,
  agentDismissible,
  AGENT_LANE_INDENT,
  agentLayout,
  agentSnippet,
  agentTreePath,
  chatAgentCards,
  type AgentCard,
} from './chatAgents'
import type { ChatTeam } from './chatTeams'
import type { ProviderJob, ProviderRun } from './orchestration'

const worktree = { projectId: 'p', task: 't', path: '/w' }
const record = (id: string, metadata = {}): SessionRecord =>
  ({
    id,
    history: [],
    spec: { cwd: '/w', command: 'agent' },
    metadata: { projectId: 'p', kind: 'agent', componentId: '@task', task: 't', ...metadata },
  }) as unknown as SessionRecord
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
    records,
    sessions,
    simple: null,
    worktree,
    team: withTeam ? team : undefined,
    teams: withTeam ? [team] : [],
    runs: [{ chatTeam: 'team', jobs: allJobs } as ProviderRun],
    jobs,
    allJobs,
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
    record('reviewer', { componentId: REVIEW_SCOPE }),
    record('planner', { componentId: PLAN_SCOPE }),
    record('adopted'),
    record('auto-reviewer', { componentId: REVIEW_SCOPE, task: 'auto' }),
    // A plain terminal in the Auto run's worktree.
    {
      ...record('auto-shell', { task: 'auto' }),
      spec: { cwd: '/w', command: 'agent', purpose: 'chat' },
    } as SessionRecord,
    record('mine', { componentId: REVIEW_SCOPE }),
  ]
  const result = chatAgentCards({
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

test('layout puts each worktree in its own lane under the lead', () => {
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
    at('plan-b', 'search', { roleKey: 'planner' }),
    at('mine', 'search', { led: false }),
  ])
  const p = (id: string) => positions.find((c) => c.card.id === id)!
  // Separate worktrees' planners sit side by side, below the lead.
  expect(p('plan-a').y).toBe(p('plan-b').y)
  expect(p('plan-a').x).toBeLessThan(p('plan-b').x)
  expect(p('lead').y).toBeLessThan(p('plan-a').y)
  // A lane runs in workflow order, with another team's lead among other agents and finished last.
  expect(['plan-a', 'sub', 'review', 'old-lead', 'done'].map((id) => p(id).y)).toEqual(
    ['plan-a', 'sub', 'review', 'old-lead', 'done'].map((id) => p(id).y).toSorted((a, b) => a - b),
  )
  expect(new Set(['plan-a', 'sub', 'review', 'old-lead', 'done'].map((id) => p(id).x)).size).toBe(1)
  expect(lanes.map((l) => l.worktree)).toEqual(['login', 'search'])
  // Only the lead's lines, one per agent it started; each lane's lines share its spine.
  expect(edges.map((e) => [e.source, e.target])).toEqual([
    ['lead', 'plan-a'],
    ['lead', 'sub'],
    ['lead', 'review'],
    ['lead', 'old-lead'],
    ['lead', 'done'],
    ['lead', 'plan-b'],
  ])
  const spine = (id: string) => edges.find((e) => e.target === id)!.data.spineX
  expect(spine('plan-a')).toBe(spine('done'))
  expect(spine('plan-a')).not.toBe(spine('plan-b'))
  expect(spine('plan-a')).toBeLessThan(p('plan-a').x)
  const { busY } = edges[0].data
  expect(busY).toBeGreaterThan(p('lead').y + AGENT_CARD_HEIGHT)
  expect(busY).toBeLessThan(p('plan-a').y)
  // Only a working agent's line flows; finished work's fades.
  expect(edges.filter((e) => e.data.active).map((e) => e.target)).toEqual(['sub'])
  expect(edges.find((e) => e.target === 'done')!.className).toContain('agent-edge-finished')
  expect(edges.find((e) => e.target === 'review')!.className).toContain('agent-edge-reviewer')
  expect(edges.find((e) => e.target === 'review')!.className).not.toContain('agent-edge-finished')
  // An ended lead's lines fade with it.
  expect(
    agentLayout([card({ id: 'lead', row: 'lead', worktree: null, ended: true }), at('a', null)])
      .edges[0].className,
  ).toContain('agent-edge-finished')
  expect(agentLayout([at('solo', 'x'), at('two', 'y')]).edges).toEqual([])
})

test('the tree path turns down, across, down the spine and in, all straight', () => {
  expect(agentTreePath({ x: 0, y: 140 }, { x: 100, y: 300 }, { spineX: 50, busY: 172 })).toBe(
    'M 0,140 V 172 H 50 V 300 H 100',
  )
  expect(
    agentTreePath(
      { x: 0, y: 140 },
      { x: 100, y: 500 },
      { spineX: 50, busY: 420, trunkX: -400, topBusY: 172 },
    ),
  ).toBe('M 0,140 V 172 H -400 V 420 H 50 V 500 H 100')
})

test('one lane per row draws an outline: agents indented under the lead, one straight spine', () => {
  const at = (id: string, worktree: string | null) =>
    card({ id, row: 'other', roleKey: 'builder', worktree, place: worktree ?? '', led: true })
  const lead = card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null })
  const one = agentLayout([lead, at('task', null)])
  const p = (id: string) => one.positions.find((c) => c.card.id === id)!
  expect(p('task').x).toBe(p('lead').x + AGENT_LANE_INDENT)
  const [edge] = one.edges
  expect(edge.data.drop).toBe(true)
  expect(edge.data.trunkX).toBeUndefined()
  expect(edge.data.spineX).toBeGreaterThan(p('lead').x)
  expect(one.leftGutter).toBe(0)

  const stacked = agentLayout([lead, at('a', 'x'), at('b', 'y')], 1)
  expect(new Set(stacked.edges.map((e) => e.data.spineX)).size).toBe(1)
  expect(stacked.edges.every((e) => e.data.drop && e.data.trunkX === undefined)).toBe(true)
  // Side-by-side lanes keep the bus routing.
  expect(agentLayout([lead, at('a', 'x'), at('b', 'y')]).edges[0].data.drop).toBeUndefined()

  expect(
    agentTreePath({ x: 300, y: 140 }, { x: 40, y: 400 }, { spineX: 16, busY: 172, drop: true }),
  ).toBe('M 16,140 V 400 H 40')
})

test('stacked outline lanes keep every line anchored to the lead and layer working over waiting over finished', () => {
  const lead = card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null })
  const at = (id: string, worktree: string, extra: Partial<AgentCard> = {}) =>
    card({ id, row: 'other', roleKey: 'builder', worktree, place: worktree, led: true, ...extra })
  const layout = agentLayout(
    [
      lead,
      at('done', 'x', { row: 'finished' }),
      at('busy', 'y', { working: true }),
      at('waiting', 'z'),
    ],
    1,
  )
  const edge = (id: string) => layout.edges.find((e) => e.target === id)!
  expect(layout.edges.every((e) => e.data.drop && e.data.trunkX === undefined)).toBe(true)
  expect(new Set(layout.edges.map((e) => e.data.spineX)).size).toBe(1)
  expect(edge('busy').zIndex).toBeGreaterThan(edge('waiting').zIndex!)
  expect(edge('waiting').zIndex).toBeGreaterThan(edge('done').zIndex!)
  expect(agentTreePath({ x: 300, y: 140 }, { x: 40, y: 500 }, edge('busy').data)).toBe(
    `M ${edge('busy').data.spineX},140 V 500 H 40`,
  )
})

test('lines sharing a trunk layer working over waiting over finished', () => {
  const lead = card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null })
  const at = (id: string, extra: Partial<AgentCard>) =>
    card({ id, roleKey: 'builder', worktree: null, led: true, ...extra })
  const { edges } = agentLayout([
    lead,
    at('done', { row: 'finished' }),
    at('waiting', { row: 'other' }),
    at('busy', { row: 'other', working: true }),
  ])
  const z = (id: string) => edges.find((e) => e.target === id)!.zIndex
  expect(z('busy')).toBeGreaterThan(z('waiting'))
  expect(z('waiting')).toBeGreaterThan(z('done'))
})

test('lanes wrap into rows that keep cards largest in the canvas and route wrapped edges around earlier rows', () => {
  const worktrees = (count: number) => [
    card({ id: 'lead', row: 'lead', roleKey: 'lead', worktree: null }),
    ...Array.from({ length: count }, (_, i) =>
      card({
        id: `w${i}`,
        row: 'other',
        roleKey: 'builder',
        worktree: `wt-${i}`,
        place: `wt-${i}`,
        led: true,
      }),
    ),
  ]
  const six = worktrees(6)
  expect(agentColumns(six, { width: 1200, height: 700 })).toBe(3)
  expect(agentColumns(six, { width: 360, height: 800 })).toBe(1)
  expect(agentColumns(worktrees(2), { width: 0, height: 0 })).toBe(Infinity)

  const { positions, lanes, edges, leftGutter } = agentLayout(six, 3)
  expect(new Set(lanes.map((l) => l.y)).size).toBe(2)
  const firstRowEdge = edges.find((e) => e.target === 'w0')!.data
  const secondRowEdge = edges.find((e) => e.target === 'w3')!.data
  expect(firstRowEdge.trunkX).toBeUndefined()
  expect(secondRowEdge.trunkX).toBeDefined()
  expect(secondRowEdge.topBusY).toBe(firstRowEdge.busY)
  // The outer trunk sits left of every card and spine, and leftGutter reserves room for it in fitView.
  const leftmostSpine = Math.min(...edges.map((e) => e.data.spineX))
  const leftmostNode = Math.min(...positions.map((p) => p.x))
  expect(secondRowEdge.trunkX!).toBeLessThan(leftmostSpine)
  expect(leftGutter).toBe(leftmostNode - secondRowEdge.trunkX!)
  const row0Bottom = Math.max(
    ...positions
      .filter((p) => ['w0', 'w1', 'w2'].includes(p.card.id))
      .map((p) => p.y + AGENT_CARD_HEIGHT),
  )
  const row1Top = Math.min(...lanes.slice(3).map((l) => l.y))
  expect(secondRowEdge.busY).toBeGreaterThan(row0Bottom)
  expect(secondRowEdge.busY).toBeLessThan(row1Top)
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
    records: [
      lead,
      record('builder', { task: 'login' }),
      record('reviewer', { task: 'search' }),
      record('shell', { task: 'login', kind: 'shell' }),
    ],
    sessions: { lead: running(), builder: running(), reviewer: running(), shell: running() },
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
    ['reviewer', 'search · feat/search'],
  ])
  // Each worktree's agents sit in their own lane, side by side below the lead.
  const placed = agentLayout(result).positions.filter((p) => p.card.row !== 'lead')
  expect(new Set(placed.map((p) => p.y)).size).toBe(1)
  expect(new Set(placed.map((p) => p.x)).size).toBe(2)
})
