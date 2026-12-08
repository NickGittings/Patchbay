import { expect, test } from 'vitest'
import {
  actionRows,
  activityFile,
  activityKind,
  condensedRows,
  hydrateProgress,
  latestPlan,
  planStepStatusLabel,
  planSummary,
  turnProgress,
  newestWrite,
  agentRole,
  componentActivity,
  fileActivity,
  hydrateActivity,
  liveComponents,
  replyTurn,
  turnLength,
  turnStartMs,
  writeActivity,
} from './activity'
import type { Activity, SessionRecord, TurnProgress } from '../types'
const activity = (sequence = 1, target = 'src/lib.rs', tool = 'Edit'): Activity => ({
  sequence,
  atMs: 1000,
  tool,
  target,
  turn: 'turn',
  fileTarget: true,
})
const record = (cwd = '/task'): SessionRecord =>
  ({
    id: 's',
    metadata: { projectId: 'p', task: 't', componentId: 'app' },
    spec: { cwd },
  }) as SessionRecord
const components = [
  { id: 'root', path: '.' },
  { id: 'src', path: 'src' },
  { id: 'nested', path: 'src/nested' },
  { id: 'external', path: '/external/lib' },
]
test('activity hydration deduplicates races, retains newest fifty, and clears across generations', () => {
  const previous = { generation: 2, running: true, activity: [activity(2), activity(3)] }
  expect(hydrateActivity(previous, 2, [activity(1), activity(2)]).map((a) => a.sequence)).toEqual([
    1, 2, 3,
  ])
  expect(hydrateActivity(previous, 1, [activity(100)])).toEqual(previous.activity)
  expect(hydrateActivity(previous, 3, [])).toEqual([])
  expect(
    hydrateActivity(
      undefined,
      1,
      Array.from({ length: 60 }, (_, i) => activity(i)),
    ).map((a) => a.sequence),
  ).toEqual(Array.from({ length: 50 }, (_, i) => i + 10))
})
test('file ownership uses longest directory boundary including nested and external components', () => {
  expect(activityFile(activity(1, 'src/nested/file.ts'), record(), components, '/task')).toEqual({
    componentId: 'nested',
    path: 'src/nested/file.ts',
  })
  expect(
    activityFile(activity(1, 'src/nestedness/file.ts'), record(), components, '/task')?.componentId,
  ).toBe('src')
  expect(
    activityFile(activity(1, '/external/lib/a.rs'), record('/external/lib'), components, '/task'),
  ).toEqual({ componentId: 'external', path: '../external/lib/a.rs' })
  expect(
    activityFile(activity(1, 'a.rs'), record('/task/src/nested'), components, '/task')?.componentId,
  ).toBe('nested')
  expect(
    activityFile(activity(1, '../lib/a.rs'), record('/external/other'), components, '/task')
      ?.componentId,
  ).toBe('external')
  expect(
    activityFile(activity(1, '/unrelated/src/lib.rs'), record(), components, '/task'),
  ).toBeUndefined()
})
test('commands, patch bodies, unknown tools, and untyped legacy targets cannot become paths', () => {
  expect(fileActivity(activity(1, 'src/lib.rs', 'Bash'))).toBe(false)
  expect(
    activityFile(
      { ...activity(1, 'src/lib.rs'), fileTarget: false },
      record(),
      components,
      '/task',
    ),
  ).toBeUndefined()
  expect(
    activityFile(activity(1, 'src/lib.rs', 'Unknown'), record(), components, '/task'),
  ).toBeUndefined()
})
test('pulses belong to this project/worktree and expire after ten seconds', () => {
  const sessions = { s: { generation: 1, running: true, activity: [activity()] } }
  const live = (...args: Parameters<typeof componentActivity>) =>
    liveComponents(componentActivity(...args))
  expect(live([record()], sessions, 'p', 't', '/task', components, 11000)).toEqual(['src'])
  expect(live([record()], sessions, 'p', 't', '/task', components, 11001)).toEqual([])
  expect(live([record()], sessions, 'other', 't', '/task', components, 1000)).toEqual([])
  expect(live([record('/other')], sessions, 'p', 'other', '/other', components, 1000)).toEqual([
    'src',
  ])
  expect(live([record()], sessions, 'p', 'other', '/other', components, 1000)).toEqual([])
})

test('shared planner and review activity resolve in their own worktree before opening the selected diff', async () => {
  const { activityRoot } = await import('./activity')
  const planner = {
    ...record('/project'),
    metadata: { ...record().metadata, componentId: '@plan', projectRoot: '/project', task: null },
  }
  const root = activityRoot(planner, [], '/selected')
  expect(activityFile(activity(1, '/project/src/app.ts'), planner, components, root)).toEqual({
    componentId: 'src',
    path: 'src/app.ts',
  })
  const reviewer = {
    ...record('/task'),
    metadata: { ...record().metadata, componentId: '@review', projectRoot: '/project', task: null },
  }
  expect(activityRoot(reviewer, [], '/selected')).toBe('/task')
})

test('sessions map to their role agent, and the dependency mapper to none', () => {
  const scoped = (componentId: string, branch?: string) =>
    ({ ...record(), metadata: { ...record().metadata, componentId, branch } }) as SessionRecord
  expect(agentRole(scoped('@plan'))).toBe('plan')
  expect(agentRole(scoped('@task'))).toBe('build')
  expect(agentRole(scoped('@task', 'feature'))).toBe('fix')
  expect(agentRole(scoped('@review'))).toBe('review')
  expect(agentRole(scoped('@merge'))).toBe('merge')
  expect(agentRole(scoped('app'))).toBe('build')
  expect(agentRole(scoped('@map'))).toBeNull()
})

test('component activity groups each session’s files per component and marks it live for ten seconds', () => {
  const builder = {
    ...record(),
    id: 'b',
    metadata: { ...record().metadata, componentId: '@task' },
  } as SessionRecord
  const reviewer = {
    ...record(),
    id: 'r',
    metadata: { ...record().metadata, componentId: '@review' },
  } as SessionRecord
  const sessions = {
    b: {
      generation: 1,
      running: true,
      activity: [activity(1, 'src/a.ts'), activity(2, 'src/a.ts'), activity(3, 'src/b.ts')],
    },
    r: {
      generation: 1,
      running: true,
      activity: [
        { ...activity(1, 'src/nested/c.ts', 'Write'), atMs: 5000 },
        { ...activity(2, 'src/nested/d.ts', 'Read'), atMs: 5000 },
      ],
    },
  }
  const found = componentActivity(
    [builder, reviewer],
    sessions,
    'p',
    't',
    '/task',
    components,
    12000,
  )
  expect(found.get('src')).toEqual([
    {
      role: 'build',
      sessionId: 'b',
      scope: '@task',
      lastMs: 1000,
      live: false,
      paths: ['src/a.ts', 'src/b.ts'],
    },
  ])
  expect(found.get('nested')).toEqual([
    {
      role: 'review',
      sessionId: 'r',
      scope: '@review',
      lastMs: 5000,
      live: true,
      paths: ['src/nested/c.ts'],
    },
  ])
  expect(liveComponents(found)).toEqual(['nested'])
})

test('external component files are named relative to the worktree, as file trees name them', () => {
  const sibling = [{ id: 'billing', path: '../billing' }]
  const sessions = {
    s: { generation: 1, running: true, activity: [activity(1, '/work/billing/src/pay.ts')] },
  }
  const found = componentActivity(
    [record('/work/app')],
    sessions,
    'p',
    't',
    '/work/app',
    sibling,
    1000,
  )
  expect(found.get('billing')?.[0].paths).toEqual(['../billing/src/pay.ts'])
  // No relative path reaches another drive.
  expect(
    activityFile(
      activity(1, 'C:/lib/a.ts'),
      record('C:/lib'),
      [{ id: 'o', path: 'C:/lib' }],
      'D:/x',
    )?.path,
  ).toBe('C:/lib/a.ts')
})

test('only writes mark components: reading a file is not working on it', () => {
  const sessions = {
    s: { generation: 1, running: true, activity: [activity(1, 'src/a.ts', 'Read')] },
  }
  expect(componentActivity([record()], sessions, 'p', 't', '/task', components, 1000).size).toBe(0)
  expect(writeActivity(activity(1, 'src/a.ts', 'Read'))).toBe(false)
  expect(writeActivity(activity(1, 'src/a.ts', 'MultiEdit'))).toBe(true)
  expect(fileActivity(activity(1, 'src/a.ts', 'Read'))).toBe(true)
})

test('older hook reporters’ raw Codex tool names still count', () => {
  expect(writeActivity(activity(1, 'src/a.ts', 'write_file'))).toBe(true)
  expect(writeActivity(activity(1, 'src/a.ts', 'edit_file'))).toBe(true)
  expect(writeActivity(activity(1, 'src/a.ts', 'read_file'))).toBe(false)
  expect(fileActivity(activity(1, 'src/a.ts', 'read_file'))).toBe(true)
})

test('files under a .git folder are no component’s work', () => {
  for (const target of ['.git/patchbay/plans/main.md', '/task/.git/patchbay/reviews/x~a.md'])
    expect(activityFile(activity(1, target), record(), components, '/task'), target).toBeUndefined()
  const sessions = {
    s: {
      generation: 1,
      running: true,
      activity: [activity(1, '.git/patchbay/plans/main.md'), activity(2, 'src/.git/config')],
    },
  }
  expect(componentActivity([record()], sessions, 'p', 't', '/task', components, 1000).size).toBe(0)
  // A name merely containing `.git` is an ordinary file.
  expect(activityFile(activity(1, '.github/ci.yml'), record(), components, '/task')).toEqual({
    componentId: 'root',
    path: '.github/ci.yml',
  })
})

test('newestWrite selects the newest write, ignores later reads, and needs hook activity', () => {
  expect(newestWrite(record(), undefined, components, '/task')).toBeUndefined()
  expect(
    newestWrite(
      record(),
      {
        activity: [
          { ...activity(1, 'src/old.ts', 'Write'), atMs: 1 },
          { ...activity(3, 'src/read.ts', 'Read'), atMs: 3 },
          { ...activity(2, 'src/new.ts', 'Edit'), atMs: 2 },
        ],
      },
      components,
      '/task',
    )?.file,
  ).toEqual({ componentId: 'src', path: 'src/new.ts' })
})

test('newestWrite can skip writes the change list no longer shows', () => {
  const session = {
    activity: [
      { ...activity(1, 'src/listed.ts', 'Write'), atMs: 1 },
      { ...activity(2, 'src/committed.ts', 'Edit'), atMs: 2 },
    ],
  }
  expect(newestWrite(record(), session, components, '/task')?.file.path).toBe('src/committed.ts')
  expect(
    newestWrite(record(), session, components, '/task', [
      { componentId: 'src', path: 'src/listed.ts' },
    ])?.file,
  ).toEqual({ componentId: 'src', path: 'src/listed.ts' })
  expect(newestWrite(record(), session, components, '/task', [])).toBeUndefined()
})

test('chat names a step by its verb and target, with files relative to the agent’s folder', async () => {
  const { activityLabel, turnSteps } = await import('./activity')
  const step = (sequence: number, tool: string, target: string | null, turn = 't1') => ({
    ...activity(sequence, target ?? '', tool),
    target,
    fileTarget: ['Edit', 'Read', 'Write'].includes(tool),
    turn,
  })
  expect(activityLabel(step(1, 'Bash', 'npm test'))).toBe('Running npm test')
  expect(activityLabel(step(1, 'Edit', '/task/src/a.ts'), '/task')).toBe('Editing src/a.ts')
  expect(activityLabel(step(1, 'Read', '/elsewhere/b.ts'), '/task')).toBe('Reading /elsewhere/b.ts')
  // A command that looks like a path is never rewritten, and unknown tools keep their name.
  expect(activityLabel(step(1, 'Bash', '/task/run.sh'), '/task')).toBe('Running /task/run.sh')
  expect(activityLabel(step(1, 'mcp__docs__search', 'hooks'))).toBe('mcp__docs__search hooks')
  expect(activityLabel(step(1, 'Edit', null))).toBe('Editing…')
  expect(activityLabel(step(1, 'TodoWrite', null))).toBe('TodoWrite')

  const session = {
    activity: [step(3, 'Bash', 'c'), step(1, 'Read', 'a', 't0'), step(2, 'Edit', 'b')],
    status: { agent: { turnId: 't1' } },
  } as unknown as Parameters<typeof turnSteps>[0]
  expect(turnSteps(session).map((a) => a.sequence)).toEqual([2, 3])
  expect(
    turnSteps({ ...session!, status: undefined } as Parameters<typeof turnSteps>[0]).map(
      (a) => a.sequence,
    ),
  ).toEqual([1, 2, 3])
  expect(turnSteps(undefined)).toEqual([])
})

test('a saved reply keeps the steps of the turn it ended, timed from its prompt', () => {
  const step = (sequence: number, turn: string | null, atMs: number): Activity => ({
    sequence,
    atMs,
    tool: 'Bash',
    target: `step ${sequence}`,
    turn,
  })
  const session = {
    generation: 2,
    replies: [
      { sequence: 1, atMs: 50, turn: 'a', text: 'first' },
      { sequence: 2, atMs: 200, turn: 'b', text: 'second' },
    ],
    activity: [step(4, 'b', 120), step(3, 'b', 110), step(1, 'a', 20), step(5, null, 150)],
  }
  const reply = { generation: 2, sequence: 2, atMs: 200 }
  const turn = replyTurn(session, reply, 100)
  expect(turn.steps.map((s) => s.sequence)).toEqual([3, 4])
  expect(turn.durationMs).toBe(100)
  // Without the prompt, the turn starts at its first step.
  expect(replyTurn(session, reply).durationMs).toBe(90)
  // A reply of an earlier run, or one the window dropped, shows no steps.
  expect(replyTurn(session, { ...reply, generation: 1 }, 100)).toEqual({
    steps: [],
    durationMs: 100,
  })
  expect(replyTurn(session, { ...reply, sequence: 9 }).steps).toEqual([])
  // A provider that names no turn attributes no steps.
  expect(
    replyTurn({ ...session, replies: [{ ...session.replies[1], turn: null }] }, reply).steps,
  ).toEqual([])
  // A prompt after the reply is not its start.
  expect(replyTurn(undefined, reply, 300)).toEqual({ steps: [], durationMs: undefined })
})

test('turn lengths read as seconds, minutes and hours', () => {
  expect(turnLength(42_000)).toBe('42s')
  expect(turnLength(192_000)).toBe('3m 12s')
  expect(turnLength(180_000)).toBe('3m')
  expect(turnLength(3_840_000)).toBe('1h 4m')
  expect(turnLength(-5)).toBe('0s')
})

test('a running turn counts from its prompt or first step, not its last state change', () => {
  const step = { sequence: 1, atMs: 300, tool: 'Bash', target: 'ls', turn: 't' }
  expect(turnStartMs(100, [step], 900)).toBe(100)
  expect(turnStartMs(undefined, [step], 900)).toBe(300)
  expect(turnStartMs(400, [step], 900)).toBe(300)
  expect(turnStartMs(undefined, [], 900)).toBe(900)
})

const step = (sequence: number, tool: string, target: string | null = null): Activity => ({
  sequence,
  atMs: sequence,
  tool,
  target,
  turn: 't',
  fileTarget: ['Read', 'Edit', 'Write'].includes(tool),
})
const progress = (
  counts: Partial<TurnProgress['counts']>,
  extra: Partial<TurnProgress> = {},
): TurnProgress => ({
  turn: 't',
  counts: { explore: 0, edit: 0, command: 0, task: 0, other: 0, ...counts },
  failed: 0,
  plan: null,
  ...extra,
})

test('action rows merge consecutive steps of a kind and name what they touched', () => {
  const steps = [
    step(1, 'Read', '/task/src/a.ts'),
    step(2, 'Read', '/task/src/b.ts'),
    step(3, 'Read', '/task/src/a.ts'),
    step(4, 'Read', '/task/src/c.ts'),
    step(5, 'Grep', 'TODO'),
    step(6, 'Bash', 'git status -sb'),
    step(7, 'Edit', '/task/src/a.ts'),
    step(8, 'Write', '/task/src/d.ts'),
    step(9, 'Bash', 'npm test'),
    step(10, 'Bash', 'npm run lint'),
    step(11, 'Task', 'Review'),
    step(12, 'TodoWrite'),
    step(13, 'Custom', 'x'),
    step(14, 'Custom', 'y'),
  ]
  const rows = actionRows(steps, '/task')
  expect(rows.map((r) => r.label)).toEqual([
    'Explored 3 files (src/a.ts, src/b.ts, +1)',
    'Searched (TODO)',
    'Ran (git status -sb)',
    'Edited 2 files (src/a.ts, src/d.ts)',
    'Ran 2 commands (npm test, npm run lint)',
    'Ran (Review)',
    'Updated the plan',
    'Used Custom 2 times (x, y)',
  ])
  expect(rows.map((r) => r.kind)).toEqual([
    'explore',
    'explore',
    'command',
    'edit',
    'command',
    'task',
    'other',
    'other',
  ])
  expect(rows[0].items).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts'])
  expect(rows.some((r) => r.running)).toBe(false)
  // While working, only the last row is in progress and reads in the present tense.
  const working = actionRows(steps.slice(0, 6), '/task', { working: true })
  expect(working.map((r) => [r.label, r.running])).toEqual([
    ['Explored 3 files (src/a.ts, src/b.ts, +1)', false],
    ['Searched (TODO)', false],
    ['Running (git status -sb)', true],
  ])
  // Core's kind wins over the tool's name.
  expect(actionRows([{ ...step(1, 'shell', 'ls'), kind: 'command' }], undefined)[0].kind).toBe(
    'command',
  )
})

test('a long turn keeps its ends and folds the middle into counts, failures included', () => {
  const tools = ['Read', 'Edit', 'Bash', 'Read', 'Edit', 'Bash', 'Task', 'Read', 'Edit']
  const rows = actionRows(
    tools.map((tool, i) => step(i + 1, tool, `f${i}`)),
    undefined,
  )
  const short = condensedRows(rows.slice(0, 6))
  expect([short.head.length, short.middle, short.tail.length]).toEqual([3, undefined, 3])
  // Without progress, the folded rows are counted.
  const local = condensedRows(rows)
  expect(local.head.map((r) => r.steps[0].sequence)).toEqual([1, 2, 3])
  expect(local.tail.map((r) => r.steps[0].sequence)).toEqual([7, 8, 9])
  expect(local.middle?.label).toBe('\u2026 3 more actions (1 read, 1 edit, 1 command)')
  expect(local.middle?.rows.map((r) => r.steps[0].sequence)).toEqual([4, 5, 6])
  // With progress, steps older than the retained window still count, and failures show.
  const counted = condensedRows(
    rows,
    progress({ explore: 95, edit: 39, command: 24, task: 1 }, { failed: 5 }),
  )
  expect(counted.middle?.label).toBe(
    '\u2026 153 more actions (93 reads, 37 edits, 23 commands: 5 failed)',
  )
  expect(counted.middle?.hidden).toBe(153)
  // A short turn with a failure still says so.
  expect(
    condensedRows(rows.slice(0, 2), progress({ explore: 1, edit: 1 }, { failed: 1 })).middle?.label,
  ).toBe('1 failed')
  // A short turn's uncounted steps are older than its rows, so they read as earlier.
  const older = condensedRows(rows.slice(0, 1), progress({ explore: 2 })).middle
  expect([older?.label, older?.earlier]).toEqual(['\u2026 1 earlier action (1 read)', true])
  expect(counted.middle?.earlier).toBe(false)
})

test('a plan summary counts done steps and names the one in progress', () => {
  expect(planSummary(null)).toBeUndefined()
  expect(planSummary([])).toBeUndefined()
  expect(
    planSummary([
      { text: 'Read', status: 'completed' },
      { text: 'Run tests', active: 'Running tests', status: 'inProgress' },
      { text: 'Fix', status: 'pending' },
    ]),
  ).toEqual({ done: 1, total: 3, label: '1 of 3 steps', current: 'Running tests' })
  expect(planSummary([{ text: 'Fix', status: 'inProgress' }])?.current).toBe('Fix')
  expect(planSummary([{ text: 'Fix', status: 'completed' }])).toEqual({
    done: 1,
    total: 1,
    label: '1 of 1 step',
    current: undefined,
  })
})

test('latestPlan returns the most recent non-empty plan across retained turns', () => {
  const first = [{ text: 'Inspect', status: 'completed' as const }]
  const second = [
    { text: 'Inspect', status: 'completed' as const },
    { text: 'Implement', status: 'inProgress' as const },
  ]
  expect(latestPlan(undefined)).toBeUndefined()
  expect(latestPlan({ progress: [] })).toBeUndefined()
  expect(latestPlan({ progress: [progress({}, { turn: 'a', plan: [] })] })).toBeUndefined()
  expect(
    latestPlan({
      progress: [
        progress({}, { turn: 'a', plan: first }),
        progress({}, { turn: 'b', plan: second }),
        progress({}, { turn: 'c', plan: null }),
        progress({}, { turn: 'd', plan: [] }),
      ],
    }),
  ).toEqual(second)
})

test('planStepStatusLabel maps each step status to its accessible label', () => {
  expect(planStepStatusLabel('pending')).toBe('Pending')
  expect(planStepStatusLabel('inProgress')).toBe('In progress')
  expect(planStepStatusLabel('completed')).toBe('Completed')
})

test('progress merges by turn, keeps the newer entry and the newest twenty, and resets per run', () => {
  const entry = (turn: string, explore: number, failed = 0) =>
    progress({ explore }, { turn, failed })
  const previous = { generation: 2, running: true, progress: [entry('a', 3), entry('b', 1)] }
  // An older snapshot entry does not replace a newer live one; a newer one does.
  expect(hydrateProgress(previous, 2, [entry('a', 2), entry('b', 1, 1), entry('c', 1)])).toEqual([
    entry('a', 3),
    entry('b', 1, 1),
    entry('c', 1),
  ])
  expect(hydrateProgress(previous, 3, [entry('c', 1)])).toEqual([entry('c', 1)])
  expect(hydrateProgress(previous, 1, [entry('c', 1)])).toEqual(previous.progress)
  const many = Array.from({ length: 25 }, (_, i) => entry(`t${i}`, 1))
  expect(hydrateProgress(undefined, 1, many).map((p) => p.turn)).toEqual(
    many.slice(5).map((p) => p.turn),
  )
  // A snapshot taken before a live turn started keeps that turn as the newest, under the cap.
  const full = { generation: 1, running: true, progress: [...many.slice(5), entry('x', 1)] }
  expect(hydrateProgress(full, 1, many.slice(5)).map((p) => p.turn)).toEqual(
    [...many.slice(6), entry('x', 1)].map((p) => p.turn),
  )
  // A newer snapshot that dropped an old live turn does not bring it back.
  const old = { generation: 1, running: true, progress: [entry('o', 1), ...many.slice(5)] }
  expect(hydrateProgress(old, 1, [...many.slice(5), entry('n', 1)]).map((p) => p.turn)).toEqual(
    [...many.slice(6), entry('n', 1)].map((p) => p.turn),
  )
  expect(
    hydrateProgress({ generation: 1, running: true, progress: [entry('x', 1)] }, 1, many).at(-1)
      ?.turn,
  ).toBe('x')
  expect(turnProgress(previous, 'b')).toEqual(entry('b', 1))
  expect(turnProgress(previous, undefined)).toBeUndefined()
  expect(turnProgress({ progress: [progress({}, { turn: null })] }, null)).toBeUndefined()
})

// Pinned to `status::ActivityKind::of`'s table in core: change both together.
test('kind-less steps classify their tool as core does', () => {
  const kinds = {
    Read: 'explore',
    Grep: 'explore',
    Glob: 'explore',
    LS: 'explore',
    WebFetch: 'explore',
    WebSearch: 'explore',
    Edit: 'edit',
    Write: 'edit',
    MultiEdit: 'edit',
    NotebookEdit: 'edit',
    Bash: 'command',
    Task: 'task',
    Agent: 'task',
    read_file: 'other',
    TodoWrite: 'other',
  }
  for (const [tool, kind] of Object.entries(kinds))
    expect(activityKind(step(1, tool)), tool).toBe(kind)
})
