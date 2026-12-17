import { beforeEach, expect, test } from 'vitest'
import { useStore } from '../store'
import { hydrateReplies, persistChangedReplies, persistReplies } from './simpleReplies'
import { revealTerminal } from './attention'
import { emptySimpleUi, inputDrawer, simpleKey, useSimpleUi } from './simpleUi'
import { ownsPlanner, selectRecipient, thread, type SimpleState } from './simple'
import { flow } from './simpleFlow'
import { sessionMetadata, type Reply, type SessionRecord, type Task } from '../types'
const reply = (sequence: number): Reply => ({
  sequence,
  atMs: 100 + sequence,
  turn: 'turn',
  text: `Reply ${sequence}`,
})
const record = (scope = '@task'): SessionRecord =>
  ({
    id: 's',
    metadata: {
      projectId: 'p',
      componentId: scope,
      kind: 'agent',
      task: scope === '@plan' ? null : 't',
    },
    spec: { cwd: '/t' },
    snapshot: null,
    history: [],
  }) as unknown as SessionRecord
beforeEach(() => {
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({ tasks: [{ id: 't', title: 'Task', worktree: '/t', createdMs: 1 } as Task] })
  sessionMetadata.clear()
  useSimpleUi.setState({ worktrees: {} })
})
test('live and snapshot reply races merge by sequence within one generation only', () => {
  expect(
    hydrateReplies({ generation: 1, running: true, replies: [reply(2)] }, 1, [reply(1), reply(2)]),
  ).toEqual([reply(1), reply(2)])
  expect(
    hydrateReplies({ generation: 1, running: true, replies: [reply(2)] }, 2, [reply(1)]),
  ).toEqual([reply(1)])
  expect(
    hydrateReplies({ generation: 2, running: true, replies: [reply(2)] }, 1, [reply(1)]),
  ).toEqual([reply(2)])
  expect(
    hydrateReplies(
      undefined,
      1,
      Array.from({ length: 25 }, (_, i) => reply(i + 1)),
    ),
  ).toHaveLength(20)
})
test('reply state keeps complete service replies and bounds oversized text', () => {
  const regular = { ...reply(1), text: 'x'.repeat(16 * 1024) }
  const oversized = { ...reply(2), text: 'Summary\n' + 'x'.repeat(64 * 1024) }
  const [first, second] = hydrateReplies(undefined, 3, [regular, oversized])
  expect(first).toBe(regular)
  expect(second.text).toHaveLength(32 * 1024)
  expect(second.text).toMatch(/^Summary\n/)
  expect(second.text).toMatch(/\[Reply shortened\]$/)
})

test('ingestion persists an inactive worktree, deduplicates, and keeps old generations', () => {
  const r = record()
  useStore.getState().patchTask('p', 't', { simple: { startedMs: 1, log: [] } })
  useStore.setState({ sessionRecords: [r] })
  sessionMetadata.set('s', { ...r.metadata, task: r.metadata.task ?? null })
  persistReplies('s', 1, [reply(1)])
  persistReplies('s', 1, [reply(1)])
  persistReplies('s', 2, [reply(1)])
  expect(useStore.getState().taskWorkspaces.t.simple?.log.map((e) => e.generation)).toEqual([1, 2])
  expect(useStore.getState().simple).toBeNull()
})

test('a late snapshot preserves earlier replies after a newer live reply', () => {
  const r = record()
  useStore.getState().patchTask('p', 't', { simple: { startedMs: 1, log: [] } })
  persistReplies('s', 1, [reply(3)], r)
  persistReplies('s', 1, [reply(1), reply(2), reply(3)], r)
  persistReplies('s', 1, [reply(2)], r)
  const simple = useStore.getState().taskWorkspaces.t.simple!
  expect(simple.log.map((e) => e.kind === 'reply' && e.sequence)).toEqual([1, 2, 3])
  const model = thread(
    {
      records: [r],
      simple: { ...simple, log: simple.log.slice(-1) },
      auto: null,
      sessions: { s: { generation: 1, running: true, replies: [reply(1), reply(2), reply(3)] } },
    },
    { projectId: 'p', task: 't', path: '/t' },
  )
  expect(
    model.items.flatMap((i) =>
      i.kind === 'agent' ? i.entries.map((e) => e.kind === 'reply' && e.sequence) : [],
    ),
  ).toEqual([1, 2, 3])
})

test.each([undefined, 1, 2])(
  'planner ownership agrees for persistence, inline replies and View (claim generation %s)',
  (generation) => {
    const r = record('@plan')
    const simple = {
      startedMs: 1,
      log: [
        {
          kind: 'prompt' as const,
          id: 'claim',
          stage: 'plan' as const,
          atMs: 10,
          sessionId: 's',
          generation,
          text: 'Plan',
          mentions: [],
        },
      ],
    }
    // A claim without a generation names no run, so it never owns the planner's later ones.
    const owned = generation === 1
    const sessions = { s: { generation: 1, running: true, replies: [reply(1)] } }
    useStore.setState({ chatMode: true, sessionRecords: [r], sessions })
    useStore.getState().patchTask('p', 't', { simple })
    expect(ownsPlanner(simple, 's', 1)).toBe(owned)
    const model = thread(
      { records: [r], sessions, simple, auto: null },
      { projectId: 'p', task: 't', path: '/t' },
    )
    expect(model.foreign.has('s')).toBe(!owned)
    expect(
      model.items.some((i) => i.kind === 'agent' && i.entries.some((e) => e.kind === 'reply')),
    ).toBe(owned)
    persistReplies('s', 1, [reply(1)], r)
    expect(useStore.getState().taskWorkspaces.t.simple!.log.some((e) => e.kind === 'reply')).toBe(
      owned,
    )
    revealTerminal({ sid: 's', componentId: '@plan' })
    expect(useStore.getState().activeTask).toBe(owned ? 't' : null)
  },
)

test('a reply alone never claims a shared planner run', () => {
  expect(
    ownsPlanner(
      {
        startedMs: 1,
        log: [
          { ...reply(1), kind: 'reply', id: 'r', stage: 'plan', sessionId: 's', generation: 1 },
        ],
      },
      's',
      1,
    ),
  ).toBe(false)
})

test('merge replies matched by branch persist and restore in their source chat', async () => {
  const { restoredSimple } = await import('./simple')
  const r = {
    ...record('@merge'),
    metadata: { ...record('@merge').metadata, branch: 'feature' },
    spec: { cwd: '/destination', command: 'cat' },
  }
  useStore.setState({ tasks: [{ ...useStore.getState().tasks[0], branch: 'feature' }] })
  useStore.getState().patchTask('p', 't', { simple: { startedMs: 1, log: [] } })
  persistReplies('s', 1, [reply(1)], r)
  const restored = restoredSimple(
    JSON.parse(JSON.stringify(useStore.getState().taskWorkspaces.t.simple)),
  )!
  expect(restored.log).toHaveLength(1)
  expect(restored.log[0]).toMatchObject({ kind: 'reply', stage: 'merge', text: 'Reply 1' })
  expect(useStore.getState().simple).toBeNull()
})
test('shared planner replies persist only in chats that used that generation', () => {
  const r = record('@plan')
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      log: [
        {
          kind: 'prompt',
          id: 'p',
          atMs: 10,
          stage: 'plan',
          sessionId: 's',
          generation: 1,
          text: 'Plan',
          mentions: [],
        },
      ],
    },
  })
  useStore.getState().patchTask('p', 't', { simple: { startedMs: 1, log: [] } })
  persistReplies('s', 1, [reply(1)], r)
  expect(useStore.getState().simple?.log.at(-1)?.kind).toBe('reply')
  expect(useStore.getState().taskWorkspaces.t.simple?.log).toEqual([])
})
test('notification View focuses the task and shows the latest chat block without leaving Chat', () => {
  const r = record()
  useStore.setState({ sessionRecords: [r], chatMode: true, view: 'review' })
  // Only the conversation's blocks show in Chat; it lives in the project folder.
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      log: [
        {
          kind: 'prompt',
          id: 'p',
          atMs: 1,
          stage: 'build',
          sessionId: 's',

          text: 'Go',
          mentions: [],
        },
      ],
    },
  })
  revealTerminal({ sid: r.id, componentId: '@task' })
  expect(useStore.getState()).toMatchObject({
    chatMode: true,
    view: 'review',
    activeTask: 't',
    activeSession: 's',
    revealed: { sid: 's', componentId: '@task' },
  })
})

test('notification View opens an agent outside the conversation in its drawer', () => {
  const r = record()
  useStore.setState({ sessionRecords: [r], chatMode: true, view: 'review' })
  revealTerminal({ sid: r.id, componentId: '@task' })
  expect(useStore.getState()).toMatchObject({ activeTask: 't', revealed: null })
  expect(useSimpleUi.getState().worktrees[simpleKey('p', null)]).toMatchObject({
    terminal: 'user',
    terminalSession: { id: 's', pinned: true },
  })
})

test('a reply arriving before its planner claim is persisted once the prompt is logged', () => {
  const r = record('@plan')
  useStore.getState().patchTask('p', null, { simple: { startedMs: 1, log: [] } })
  persistReplies('s', 1, [reply(1)], r)
  const claim = {
    id: 'claim',
    kind: 'prompt' as const,
    stage: 'plan' as const,
    atMs: 100,
    sessionId: 's',
    generation: 1,
    text: 'Plan',
    mentions: [],
  }
  for (const task of [null, 't']) {
    useStore.getState().patchTask('p', task, { simple: { startedMs: 1, log: [claim] } })
    persistReplies('s', 1, [reply(1)], r)
    persistReplies('s', 1, [reply(1)], r)
  }
  expect(useStore.getState().simple?.log.filter((e) => e.kind === 'reply')).toHaveLength(1)
  expect(
    useStore.getState().taskWorkspaces.t.simple?.log.filter((e) => e.kind === 'reply'),
  ).toHaveLength(1)
})

test.each([0, 1])('View pins an unclaimed exited planner (exit %i) in Chat', async (exitCode) => {
  const { plannerSessionId } = await import('../types')
  const sid = plannerSessionId('claude', 'p')
  const r = { ...record('@plan'), id: sid }
  useStore.setState({
    sessionRecords: [r],
    sessions: { [sid]: { generation: 1, running: false, exitCode } },
    chatMode: true,
    view: 'navigation',
    revealed: { sid: 'old', componentId: '@task' },
  })
  revealTerminal({ sid, componentId: '@plan' })
  expect(useStore.getState()).toMatchObject({
    chatMode: true,
    view: 'navigation',
    activeSession: sid,
    revealed: null,
  })
  const ui = useSimpleUi.getState().worktrees[simpleKey('p', null)]
  expect(ui).toMatchObject({
    terminal: 'user',
    terminalSession: { id: sid, generation: 1, pinned: true },
  })
  expect(inputDrawer(ui, undefined, useStore.getState().sessions, [r.id])).toBe(ui)
  expect(useStore.getState().simple).toBeNull()
})

test('View keeps a planner run used here in its chat', async () => {
  const { plannerSessionId } = await import('../types')
  const sid = plannerSessionId('claude', 'p')
  const r = { ...record('@plan'), id: sid }
  useStore.setState({
    sessionRecords: [r],
    sessions: { [sid]: { generation: 2, running: true } },
    chatMode: true,
  })
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      log: [
        {
          id: 'claim',
          kind: 'prompt',
          stage: 'plan',
          atMs: 100,
          sessionId: sid,
          generation: 2,
          text: 'Plan',
          mentions: [],
        },
      ],
    },
  })
  revealTerminal({ sid, componentId: '@plan' })
  expect(useStore.getState()).toMatchObject({
    chatMode: true,
    activeSession: sid,
    revealed: { sid, componentId: '@plan' },
  })
})

test('reply text stays bounded across ingestion and restoring old layouts', async () => {
  const { boundedSimpleLog, restoredSimple, SIMPLE_REPLY_LIMIT, SIMPLE_REPLY_BUDGET } =
    await import('./simple')
  const { logSimple } = await import('./simpleActions')
  const prompt = {
    id: 'claim',
    kind: 'prompt' as const,
    stage: 'build' as const,
    atMs: 100,
    sessionId: 's',
    generation: 1,
    text: 'Keep my prompt',
    mentions: [],
  }
  logSimple('p', null, prompt)
  for (let i = 0; i < 30; i++)
    logSimple('p', null, {
      kind: 'reply',
      stage: 'build',
      sessionId: 's',
      generation: 1,
      sequence: i + 1,
      text: 'x'.repeat(SIMPLE_REPLY_LIMIT * 2),
      atMs: 100 + i,
    })
  const log = useStore.getState().simple!.log
  expect(log[0]).toEqual(prompt)
  const replies = log.filter((e) => e.kind === 'reply')
  expect(replies.at(-1)?.sequence).toBe(30)
  expect(replies.every((e) => e.text.length <= SIMPLE_REPLY_LIMIT)).toBe(true)
  expect(replies.reduce((n, e) => n + e.text.length, 0)).toBeLessThanOrEqual(SIMPLE_REPLY_BUDGET)
  const legacy = replies.map((e) => ({ ...e, text: 'x'.repeat(SIMPLE_REPLY_LIMIT * 2) }))
  expect(restoredSimple({ startedMs: 1, log: [prompt, ...legacy] })?.log).toEqual(
    boundedSimpleLog([prompt, ...legacy]),
  )
})

test('evicted replies stay evicted across repeated restarts, including fully evicted runs', async () => {
  const { logSimple } = await import('./simpleActions')
  const { restoredSimple, thread, SIMPLE_REPLY_LIMIT } = await import('./simple')
  const r = record()
  useStore.setState({ activeTask: 't', simple: { startedMs: 1, log: [] }, sessionRecords: [r] })
  const old = { ...r, id: 'old' }
  logSimple('p', 't', {
    kind: 'reply',
    stage: 'build',
    sessionId: 'old',
    generation: 1,
    sequence: 1,
    text: 'old reply',
    atMs: 2,
  })
  const incoming = Array.from({ length: 20 }, (_, i) => ({
    ...reply(i + 1),
    text: 'x'.repeat(SIMPLE_REPLY_LIMIT),
  }))
  persistReplies('s', 1, incoming, r)
  const saved = useStore.getState().simple!
  expect(saved).not.toHaveProperty('replySequences')
  expect(saved.log).toHaveLength(8)
  for (let i = 0; i < 3; i++) {
    const restored = restoredSimple(JSON.parse(JSON.stringify(useStore.getState().simple)))!
    useStore.setState({ simple: restored })
    const model = thread(
      {
        records: [old, r],
        simple: restored,
        auto: null,
        sessions: {
          old: { running: false, generation: 1, replies: [{ ...reply(1), atMs: 2 }] },
          s: { running: true, generation: 1, replies: incoming },
        },
      },
      { projectId: 'p', task: 't', path: '/t' },
    )
    expect(model.items.flatMap((item) => (item.kind === 'agent' ? item.entries : []))).toEqual(
      saved.log,
    )
    persistReplies('old', 1, [{ ...reply(1), atMs: 2 }], old)
    persistReplies('s', 1, incoming, r)
    expect(useStore.getState().simple).toEqual(saved)
  }
  persistReplies('s', 1, [{ ...reply(21), text: 'new' }], r)
  expect(useStore.getState().simple!.log.at(-1)).toMatchObject({ sequence: 21, text: 'new' })
})

test('restoring legacy cursors retains late replies and removes cursor state', async () => {
  const { restoredSimple, SIMPLE_VERSION } = await import('./simple')
  const simple = restoredSimple({ startedMs: 1, log: [], replySequences: { '["s",1]': 3 } })!
  expect(simple).toEqual({ startedMs: 1, log: [], version: SIMPLE_VERSION })
  useStore.setState({ activeTask: 't', simple })
  persistReplies('s', 1, [reply(1)], record())
  expect(useStore.getState().simple!.log).toHaveLength(1)
})

test('View finds the chat that used the current planner generation', () => {
  const r = record('@plan')
  const claim = {
    id: 'claim',
    kind: 'prompt' as const,
    stage: 'plan' as const,
    sessionId: 's',
    generation: 2,
    atMs: 10,
    text: 'Plan',
    mentions: [],
  }
  useStore.setState({
    sessionRecords: [r],
    sessions: { s: { generation: 2, running: true } },
    chatMode: true,
    simple: { startedMs: 1, log: [{ ...claim, generation: 1 }] },
  })
  useStore.getState().patchTask('p', 't', { simple: { startedMs: 1, log: [claim] } })
  revealTerminal({ sid: 's', componentId: '@plan' })
  expect(useStore.getState()).toMatchObject({
    chatMode: true,
    activeTask: 't',
    activeSession: 's',
  })
})

test('View selects a merge source even when its destination task is listed first', () => {
  const r = { ...record('@merge'), spec: { cwd: '/dest', merge_source: '/t', command: 'cat' } }
  const destination = { id: 'dest', worktree: '/dest' } as Task
  useStore.setState({
    sessionRecords: [r],
    chatMode: true,
    tasks: [destination, ...useStore.getState().tasks],
  })
  revealTerminal({ sid: 's', componentId: '@merge' })
  expect(useStore.getState()).toMatchObject({
    chatMode: true,
    activeTask: 't',
    activeSession: 's',
  })
})

test.each([null, 't'])(
  'a merge selected from Main stays in its launching chat (active %s)',
  (task) => {
    const r = {
      ...record('@merge'),
      spec: { cwd: '/p', merge_source: '/t', command: 'cat' },
    }
    const simple: SimpleState = {
      startedMs: 1,
      log: [
        {
          id: 'merge',
          kind: 'action',
          action: 'merge',
          stage: 'merge',
          atMs: 10,
          sessionId: 's',
          generation: 1,
          request: {
            source: '/t',
            sourceBranch: 'feature',
            destination: '/p',
            destinationBranch: 'main',
          },
        },
      ],
    }
    const sessions = {
      s: {
        generation: 1,
        running: true,
        replies: [reply(1)],
        status: {
          lastOutputMs: 100,
          active: false,
          url: null,
          ready: false,
          healthy: null,
          stopped: false,
          seenMs: null,
          agent: {
            state: 'needsInput' as const,
            message: 'Approve the merge?',
            prompt: null,
            authoritative: true,
            sinceMs: 100,
            turnId: 'turn',
          },
        },
      },
    }
    useStore.setState({ activeTask: task, chatMode: true, sessionRecords: [r], sessions })
    useStore.getState().patchTask('p', null, { simple })
    const scope = { projectId: 'p', task: null, path: '/p', branch: 'main' }
    const snapshot = { records: [r], sessions, simple, auto: null }
    const model = thread(snapshot, scope)
    const recipient = selectRecipient(model.records, sessions, model.stage)
    expect(recipient?.id).toBe('s')
    expect(model.items.find((i) => i.kind === 'agent')).toMatchObject({
      record: r,
      entries: [expect.objectContaining({ kind: 'reply', text: 'Reply 1' })],
    })
    expect(flow({ ...snapshot, worktree: scope }, model, recipient).agent?.id).toBe('s')
    expect(inputDrawer(emptySimpleUi(), recipient, sessions, ['s'])).toMatchObject({
      terminal: 'input',
      terminalSession: { id: 's', generation: 1 },
    })
    persistReplies('s', 1, [reply(1)], r)
    const saved =
      task === null ? useStore.getState().simple : useStore.getState().taskWorkspaces[''].simple
    expect(saved!.log).toContainEqual(expect.objectContaining({ kind: 'reply', text: 'Reply 1' }))
    // Source recovery still receives replies, even though Main initiated the request.
    const source =
      task === 't' ? useStore.getState().simple : useStore.getState().taskWorkspaces.t.simple
    expect(source!.log).toContainEqual(expect.objectContaining({ kind: 'reply', text: 'Reply 1' }))
    revealTerminal({ sid: 's', componentId: '@merge' })
    expect(useStore.getState()).toMatchObject({
      activeTask: null,
      activeSession: 's',
      chatMode: true,
    })
  },
)

test.each(['unknown run', 'later run', 'other source', 'other destination', 'other project'])(
  'a selected merge excludes replies for %s from the launching chat',
  (mismatch) => {
    const r = { ...record('@merge'), spec: { cwd: '/p', merge_source: '/t', command: 'cat' } }
    const simple: SimpleState = {
      startedMs: 1,
      log: [
        {
          id: 'merge',
          kind: 'action',
          action: 'merge',
          stage: 'merge',
          atMs: 10,
          sessionId: 's',
          generation: mismatch === 'unknown run' ? undefined : 1,
          request: {
            source: mismatch === 'other source' ? '/other' : '/t',
            sourceBranch: 'feature',
            destination: mismatch === 'other destination' ? '/other' : '/p',
            destinationBranch: 'main',
          },
        },
      ],
    }
    if (mismatch === 'other project') r.metadata = { ...r.metadata, projectId: 'other' }
    const generation = mismatch === 'later run' ? 2 : 1
    const sessions = { s: { generation, running: true, replies: [reply(1)] } }
    useStore.setState({ simple, sessionRecords: [r], sessions })
    expect(
      thread(
        { records: [r], sessions, simple, auto: null },
        {
          projectId: 'p',
          task: null,
          path: '/p',
          branch: 'main',
        },
      ).records,
    ).toEqual([])
    persistReplies('s', generation, [reply(1)], r)
    expect(useStore.getState().simple!.log.some((e) => e.kind === 'reply')).toBe(false)
  },
)

test('repeated persistence writes only when the replies or the chats receiving them change', () => {
  const r = record('@plan')
  const claim = {
    id: 'claim',
    kind: 'prompt' as const,
    stage: 'plan' as const,
    atMs: 10,
    sessionId: 's',
    generation: 1,
    text: 'Plan',
    mentions: [],
  }
  const replies = () => useStore.getState().simple!.log.filter((e) => e.kind === 'reply')
  useStore.getState().patchTask('p', null, { simple: { startedMs: 1, log: [] } })
  const unclaimed = persistChangedReplies('s', 1, [reply(1)], r, undefined)
  expect(persistChangedReplies('s', 1, [reply(1)], r, unclaimed)).toBe(unclaimed)
  expect(replies()).toEqual([])
  useStore.getState().patchTask('p', null, { simple: { startedMs: 1, log: [claim] } })
  const claimed = persistChangedReplies('s', 1, [reply(1)], r, unclaimed)
  expect(claimed).not.toBe(unclaimed)
  expect(replies()).toHaveLength(1)
  // An unchanged key writes nothing, even when the log no longer holds the reply.
  useStore.getState().patchTask('p', null, { simple: { startedMs: 1, log: [claim] } })
  expect(persistChangedReplies('s', 1, [reply(1)], r, claimed)).toBe(claimed)
  expect(replies()).toEqual([])
  persistChangedReplies('s', 1, [reply(1), reply(2)], r, claimed)
  expect(replies().map((e) => e.sequence)).toEqual([1, 2])
})

test('restored legacy entries without a run claim the next run their session logged', async () => {
  const { restoredSimple } = await import('./simple')
  const entry = (id: string, atMs: number, generation?: number) => ({
    id,
    kind: 'action' as const,
    action: 'resume' as const,
    stage: 'plan' as const,
    atMs,
    sessionId: 's',
    generation,
  })
  const restored = restoredSimple({
    startedMs: 1,
    log: [
      entry('before', 1),
      { ...reply(1), kind: 'reply', id: 'r', stage: 'plan', sessionId: 's', generation: 2 },
      entry('between', 200),
      entry('claimed', 300, 3),
      entry('last', 400),
      { ...entry('other', 50), sessionId: 'other' },
      { ...entry('pause', 150), action: 'pauseAuto' as const },
    ],
  })!
  expect(Object.fromEntries(restored.log.map((e) => [e.id, e.generation]))).toEqual({
    before: 2,
    r: 2,
    between: 3,
    claimed: 3,
    last: undefined,
    other: undefined,
    // Auto controls never claim a run, so they gain none.
    pause: undefined,
  })
  expect(ownsPlanner(restored, 's', 2)).toBe(true)
  expect(ownsPlanner(restored, 's', 4)).toBe(false)
  // A layout this build saved is never relabelled: a run-less entry there is a failed lookup.
  const current = restoredSimple(JSON.parse(JSON.stringify(restored)))!
  expect(
    restoredSimple({ ...current, log: [entry('before', 1), ...current.log.slice(1)] })!.log[0],
  ).not.toHaveProperty('generation', 2)
  expect(current).toEqual(restored)
})

test('Auto controls never claim a planner run, even naming its generation', () => {
  const pause = {
    id: 'pause',
    kind: 'action' as const,
    action: 'pauseAuto' as const,
    stage: 'plan' as const,
    atMs: 1,
    sessionId: 's',
    generation: 1,
  }
  expect(ownsPlanner({ startedMs: 1, log: [pause] }, 's', 1)).toBe(false)
  expect(ownsPlanner({ startedMs: 1, log: [{ ...pause, action: 'resume' }] }, 's', 1)).toBe(true)
})

test('detection reports to its launching chat across mode changes and generations', async () => {
  const { claimAgentChat } = await import('./agentChats')
  const { restoredSimple, selectRecipient } = await import('./simple')
  const r = record('@map')
  r.metadata.task = null
  useStore.setState({ sessionRecords: [r] })
  claimAgentChat('p', 't', 's', 1, 1)
  persistReplies('s', 1, [reply(1)], r)
  persistReplies('s', 1, [reply(1)], r)
  const saved = useStore.getState().taskWorkspaces.t.simple!
  expect(saved.log).toHaveLength(1)
  expect(restoredSimple(JSON.parse(JSON.stringify(saved)))?.agentRuns).toEqual([
    { sessionId: 's', generation: 1 },
  ])
  useStore.setState({ chatMode: true, sessions: { s: { generation: 1, running: true } } })
  revealTerminal({ sid: 's', componentId: '@map' })
  expect(useStore.getState().activeTask).toBe('t')
  expect(useStore.getState().chatReveal).toEqual({ projectId: 'p', task: 't' })
  expect(useSimpleUi.getState().worktrees[simpleKey('p', 't')]?.terminal ?? 'closed').toBe('closed')
  const model = thread(
    { records: [r], sessions: { s: { generation: 1, running: true } }, simple: saved, auto: null },
    { projectId: 'p', task: 't', path: '/t' },
  )
  expect(model.items.some((i) => i.kind === 'agent' && i.sessionId === 's')).toBe(true)
  expect(model.stage).toBe('plan')
  expect(selectRecipient(model.records, {}, model.stage)).toBeUndefined()
  claimAgentChat('p', null, 's', 2, 1)
  persistReplies('s', 2, [reply(2)], r)
  expect(useStore.getState().simple?.log).toHaveLength(1)
  expect(useStore.getState().taskWorkspaces[''].simple?.log).toHaveLength(1)
})

test('replies create a chat even if chat mode has never been enabled', () => {
  const r = record()
  persistReplies('s', 1, [reply(1)], r)
  expect(useStore.getState().taskWorkspaces.t.simple?.log).toHaveLength(1)
})

test.each([null, 50])(
  'an automatically created chat keeps late earlier replies (run start %s)',
  (startedMs) => {
    const r = record()
    if (startedMs !== null) r.snapshot = { generation: 1, startedMs } as SessionRecord['snapshot']
    persistReplies('s', 1, [reply(2)], r)
    expect(useStore.getState().taskWorkspaces.t.simple?.startedMs).toBe(startedMs ?? 0)
    persistReplies('s', 1, [reply(1), reply(2)], r)
    expect(
      useStore.getState().taskWorkspaces.t.simple?.log.map((e) => e.kind === 'reply' && e.sequence),
    ).toEqual([1, 2])
  },
)

test('ingestion respects an existing conversation start', () => {
  useStore.getState().patchTask('p', 't', { simple: { startedMs: reply(2).atMs, log: [] } })
  persistReplies('s', 1, [reply(1), reply(2)], record())
  expect(
    useStore.getState().taskWorkspaces.t.simple?.log.map((e) => e.kind === 'reply' && e.sequence),
  ).toEqual([2])
})

test('a detection launch cannot take earlier generations or lose replies arriving before its RPC', async () => {
  const { agentChatTask, beginAgentChat, claimAgentChat, endAgentChat } =
    await import('./agentChats')
  const r = record('@map')
  r.metadata.task = null
  claimAgentChat('p', null, 's', 1, 1)
  beginAgentChat('s', 't', 1)
  try {
    expect(agentChatTask(r, 1)).toBeNull()
    expect(agentChatTask(r, 2)).toBe('t')
    persistReplies('s', 2, [reply(1)], r)
    claimAgentChat('p', 't', 's', 2, 1)
  } finally {
    endAgentChat('s')
  }
  expect(agentChatTask(r, 2)).toBe('t')
  expect(useStore.getState().taskWorkspaces.t.simple?.log).toHaveLength(1)
  // Showing or retrying the same run in a different chat preserves ownership.
  claimAgentChat('p', null, 's', 2, 1)
  expect(agentChatTask(r, 2)).toBe('t')
  beginAgentChat('s', null, 2)
  endAgentChat('s') // Failed launch.
  expect(agentChatTask(r, 2)).toBe('t')
})

test('detection requiring input can open the chat drawer without becoming the default recipient', async () => {
  const { selectRecipient } = await import('./simple')
  const r = record('@map')
  const sessions = {
    s: { running: true, generation: 1, status: { agent: { state: 'needsInput' } } },
  } as unknown as Parameters<typeof selectRecipient>[1]
  expect(selectRecipient([r], sessions, 'plan')).toBe(r)
  const ui = inputDrawer(
    { draft: '', mentions: [], diff: null, changes: false, terminal: 'closed' },
    r,
    sessions,
    ['s'],
  )
  expect(ui.terminal).toBe('input')
  expect(ui.terminalSession?.id).toBe('s')
  expect(selectRecipient([r], { s: { running: true, generation: 1 } }, 'plan')).toBeUndefined()
})

test('failed replies preserve their failed flag across persistence and restoration', async () => {
  const { restoredSimple } = await import('./simple')
  const r = record()
  useStore.getState().patchTask('p', 't', { simple: { startedMs: 1, log: [] } })
  useStore.setState({ sessionRecords: [r] })
  persistReplies('s', 1, [{ ...reply(1), text: 'HTTP 429: quota exceeded', failed: true }], r)
  const saved = useStore.getState().taskWorkspaces.t.simple!
  expect(saved.log[0]).toMatchObject({
    kind: 'reply',
    text: 'HTTP 429: quota exceeded',
    failed: true,
  })
  const restored = restoredSimple(JSON.parse(JSON.stringify(saved)))!
  expect(restored.log[0]).toMatchObject({ kind: 'reply', failed: true })
  const normal = restoredSimple({
    startedMs: 1,
    log: [{ ...reply(2), kind: 'reply', id: 'r2', stage: 'build', sessionId: 's', generation: 1 }],
  })!
  expect(normal.log[0]).not.toHaveProperty('failed')
})
