import { beforeEach, describe, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('../store', async (original) => ({
  ...(await original<typeof import('../store')>()),
  projectStateOf: vi.fn(),
}))
vi.mock('./auto', () => ({
  PAUSED_BY_LEAD: 'Paused by the lead',
  autoStopping: vi.fn(() => false),
  pauseAuto: vi.fn(async () => {}),
  startAuto: vi.fn(),
  stopAuto: vi.fn(async () => {}),
}))
vi.mock('./chatWork', () => ({ leadAutoControl: vi.fn(async () => 'Auto paused.') }))
vi.mock('./chatTeams', async (original) => ({
  ...(await original<typeof import('./chatTeams')>()),
  controlTeam: vi.fn(),
}))
import { projectStateOf, useStore } from '../store'
import { autoStopping } from './auto'
import type { AutoRun, DeviceManifest, Story } from '../types'
import { controlTeam, type ChatTeam } from './chatTeams'
import {
  FOLLOWED,
  autoOutcome,
  controlPendingStart,
  followLeadAuto,
  freeBranch,
  leadAutoTask,
  newWorktreeSettings,
  pendingStartInTask,
  pendingStartRequest,
  assertNoPendingStories,
  prepare,
  savedAutoRun,
  savedFollow,
  settleLeadAuto,
  startLeadAuto,
} from './leadAuto'

const saved = { task: 'wt', runId: 'run', story: 's1', branch: 'import' }
const run = (patch: Partial<AutoRun>) =>
  ({ runId: 'run', status: 'running', stage: 'implement', ...patch }) as AutoRun

test.each([
  [run({}), null],
  // Pauses that resume by themselves keep it running...
  [run({ status: 'paused', pauseKind: 'usage', resumeTrigger: { kind: 'usage', atMs: 1 } }), null],
  [
    run({ status: 'paused', pauseKind: 'scheduled', resumeTrigger: { kind: 'time', atMs: 1 } }),
    null,
  ],
  [run({ status: 'paused', pauseKind: 'restored', autonomous: true, restartPending: true }), null],
  // ...and every other pause waits on the user.
  [run({ status: 'paused', pauseKind: 'usage' }), 'needsUser'],
  [run({ status: 'paused', pauseKind: 'restored' }), 'needsUser'],
  [run({ status: 'paused', pauseKind: 'interrupted', reason: 'Resume retries' }), 'needsUser'],
  [run({ status: 'paused', pauseKind: 'inactive' }), 'needsUser'],
  [run({ status: 'done', stage: 'done' }), 'completed'],
  [run({ status: 'waitingOnYou', stage: 'mergeGate' }), 'completed'],
  [run({ status: 'waitingOnYou', waitingFor: 'agentInput', reason: 'Reviewer asks' }), 'needsUser'],
  [run({ status: 'paused', pauseKind: 'needsUser', reason: 'Branch changed' }), 'needsUser'],
  [run({ status: 'paused', pauseKind: 'user' }), 'needsUser'],
  [run({ status: 'failed', reason: 'Fix budget ran out' }), 'failed'],
  [run({ status: 'stopped' }), 'failed'],
  [run({ runId: 'other' }), 'failed'],
  [undefined, 'failed'],
] as const)('a lead Auto request settles for %j as %s', (current, state) => {
  expect(autoOutcome(current, saved, 'req')?.state ?? null).toBe(state)
})

test('settled outcomes name the story, its branch and what the lead may do', () => {
  expect(autoOutcome(run({ status: 'waitingOnYou', stage: 'mergeGate' }), saved, 'req')?.text).toBe(
    "Story s1 (worktree branch import) is waiting for the user's merge approval. Don't merge it: the user approves merges.",
  )
  expect(
    autoOutcome(
      run({ status: 'paused', pauseKind: 'needsUser', reason: 'Approve npm test' }),
      saved,
      'req',
    )?.text,
  ).toContain(
    'is paused: Approve npm test. Tell the user why and ask whether to resume it. Only after they agree, use resumeAuto with {"request": "req"}',
  )
  // A resume, skip or stop gives the run a new id; its first stays its ownershipId.
  expect(
    autoOutcome(
      run({ runId: 'later', ownershipId: 'run', status: 'stopped', reason: 'R' }),
      saved,
      'req',
    )?.text,
  ).toBe('Story s1 (worktree branch import) was stopped: R.')
  // A Stop that didn't finish is never offered as a resume.
  expect(
    autoOutcome(
      run({
        status: 'paused',
        pauseKind: 'needsUser',
        stopPending: true,
        reason: 'Still stopping',
      }),
      saved,
      'req',
    )?.text,
  ).toBe(
    `Story s1 (worktree branch import) did not finish stopping: Still stopping. Tell the user; don't resume it. ${FOLLOWED}`,
  )
  // An approval that blocked recovery is the agent's question too.
  expect(
    autoOutcome(
      run({ status: 'paused', pauseKind: 'needsUser', waitingFor: 'agentInput', reason: 'Q' }),
      saved,
      'req',
    )?.text,
  ).toBe(
    `Story s1 (worktree branch import) is paused until the user answers its agent: Q. Don't answer for them. Once they have, ask whether to resume it; only after they agree, use resumeAuto with {"request": "req"}. ${FOLLOWED}`,
  )
  // An agent's own question stays the user's to answer.
  expect(
    autoOutcome(
      run({ status: 'waitingOnYou', stage: 'implement', waitingFor: 'agentInput', reason: 'Q?' }),
      saved,
      'req',
    )?.text,
  ).toBe(
    `Story s1 (worktree branch import) needs the user: Q?. Its run continues once they act; don't retry it or answer for them. ${FOLLOWED}`,
  )
  // A spent fix budget is what Continue Auto moves on, so the lead may offer it.
  expect(
    autoOutcome(
      run({ status: 'waitingOnYou', stage: 'fix', waitingFor: 'fixBudget', reason: 'Budget' }),
      saved,
      'req',
    )?.text,
  ).toContain('ask whether to resume it')
  expect(
    autoOutcome(run({ status: 'failed', reason: 'Fix budget ran out' }), saved, 'req')?.text,
  ).toBe('Story s1 (worktree branch import) failed: Fix budget ran out.')
})

test('a new worktree gets a branch no other branch uses', () => {
  expect(freeBranch('import', ['main'])).toBe('import')
  expect(freeBranch('import', ['main', 'import', 'import-2'])).toBe('import-3')
})

test('newWorktree is true or an object of optional names', () => {
  expect(newWorktreeSettings(true)).toEqual({})
  expect(newWorktreeSettings({ branch: ' story/x ', base: 'main', extra: 1 })).toEqual({
    branch: 'story/x',
    base: 'main',
  })
  expect(newWorktreeSettings({ branch: '' })).toEqual({})
  for (const value of [undefined, false, 'yes', ['main']])
    expect(newWorktreeSettings(value)).toBeNull()
})

test('only a saved run with an identity is tracked', () => {
  expect(savedAutoRun(JSON.stringify({ task: null, runId: 'r' }))).toEqual({
    task: null,
    runId: 'r',
  })
  expect(savedAutoRun('Workflow control applied')).toBeNull()
  expect(savedAutoRun(JSON.stringify({ runId: 'r' }))).toBeNull()
  // A new worktree's run is saved before Auto starts there.
  expect(savedAutoRun(JSON.stringify({ task: 'wt', branch: 'b', cited: 'Delete it' }))).toEqual({
    task: 'wt',
    branch: 'b',
    cited: 'Delete it',
  })
  expect(
    savedAutoRun(
      JSON.stringify({
        task: 'wt',
        branch: 'b',
        cited: 'Delete it',
        starting: true,
        plannedRunId: 'plan-1',
        previousRunId: 'old',
      }),
    ),
  ).toEqual({
    task: 'wt',
    branch: 'b',
    cited: 'Delete it',
    starting: true,
    plannedRunId: 'plan-1',
    previousRunId: 'old',
  })
  expect(savedAutoRun(JSON.stringify({ task: 'wt', starting: 'yes' }))).toBeNull()
  expect(savedAutoRun(JSON.stringify({ task: 'wt', plannedRunId: 42 }))).toBeNull()
  expect(savedAutoRun(JSON.stringify({ task: 'wt', previousRunId: 42 }))).toBeNull()
  expect(savedAutoRun(JSON.stringify({ task: 'wt', branch: 'b', cited: 123 }))).toBeNull()
  expect(savedAutoRun('null')).toBeNull()
})

test('a paused story tells the lead which request resumes it, and is followed', () => {
  const text = autoOutcome(run({ status: 'paused', pauseKind: 'user' }), saved, 'req')?.text
  expect(text).toContain('Use resumeAuto with {"request": "req"}')
  expect(text?.endsWith(FOLLOWED)).toBe(true)
  expect(autoOutcome(run({ status: 'done' }), saved, 'req')?.text.endsWith(FOLLOWED)).toBe(false)
  // A run without a story is followed too.
  const own = autoOutcome(
    run({ status: 'paused', pauseKind: 'user' }),
    { task: null, runId: 'run' },
    'req',
  )
  expect(own?.text.endsWith(FOLLOWED)).toBe(true)
  expect(
    autoOutcome(
      run({ status: 'paused', pauseKind: 'interrupted', reason: 'Resume retries' }),
      saved,
      'req',
    )?.text,
  ).toBe(
    `Story s1 (worktree branch import) is paused: Resume retries. Tell the user why and ask whether to resume it. Only after they agree, use resumeAuto with {"request": "req"}; never resume it without asking. ${FOLLOWED}`,
  )
})

const story = (patch: Partial<Story>) => ({ id: 's1', task: 'wt', ...patch }) as Story
const team = (requests: ChatTeam['requests'], messages: ChatTeam['messages'] = []) =>
  ({ projectId: 'p', id: 't', task: 'lead', requests, messages }) as ChatTeam
const request = (patch: Partial<NonNullable<ChatTeam['requests']>[number]>) => ({
  id: 'req',
  action: 'startAuto' as const,
  settings: { story: 's1', newWorktree: true },
  state: 'running' as const,
  result: null,
  ...patch,
})
const project = (stories: Story[], auto?: AutoRun, task = 'wt', chatMode = false) =>
  vi.mocked(projectStateOf).mockReturnValue({
    chatMode,
    stories,
    tasks: [{ id: 'wt', branch: 'import' }],
    taskWorkspaces: {
      ...(auto ? { [task]: { auto } } : {}),
      '': {
        simple: { log: [{ id: 'user', kind: 'prompt', text: 'Delete after merge', atMs: 1 }] },
      },
    },
  } as unknown as ReturnType<typeof projectStateOf>)

beforeEach(() => {
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  useStore.setState({ devices: [], agentRoles: {} })
})

test('a paused grouped start protects every member during worktree creation', () => {
  const pending = request({
    settings: { stories: ['one', 'two'], newWorktree: true },
    result: JSON.stringify({
      task: null,
      story: 'one',
      stories: ['one', 'two'],
      plannedRunId: 'start',
      pendingControl: 'pause',
    }),
  })
  const items = [{ id: 'two', title: 'Second' }]
  expect(() => assertNoPendingStories(team([pending]), items)).toThrow('Second')
  expect(() => assertNoPendingStories(team([pending]), items, pending.id)).not.toThrow()
})

test('assertNoPendingStories checks waiting and starting requests even with ownRequest', () => {
  const items = [{ id: 's1', title: 'First' }]
  for (const state of ['waiting', 'starting', 'running'] as const) {
    const other = request({
      id: 'other',
      state,
      settings: { story: 's1', newWorktree: true },
      result:
        state === 'running' ? JSON.stringify({ task: null, story: 's1', plannedRunId: 'p' }) : null,
    })
    expect(() => assertNoPendingStories(team([other]), items, 'own')).toThrow('First')
  }
  const queued = request({
    id: 'later',
    state: 'queued',
    settings: { story: 's1', newWorktree: true },
    result: null,
  })
  expect(() => assertNoPendingStories(team([queued]), items)).toThrow('First')
  expect(() => assertNoPendingStories(team([queued]), items, 'own')).not.toThrow()
})
test('pause, resume and stop find the worktree of the startAuto request they name', () => {
  project([story({})])
  const saved = JSON.stringify({ task: 'wt', runId: 'run' })
  expect(leadAutoTask(team([request({ result: saved })]), 'req')).toBe('wt')
  // Settled, its result is text: the story still names the worktree.
  expect(leadAutoTask(team([request({ state: 'failed', result: 'paused' })]), 'req')).toBe('wt')
  expect(leadAutoTask(team([request({ settings: {}, state: 'failed', result: 'x' })]), 'req')).toBe(
    'lead',
  )
  expect(() => leadAutoTask(team([]), 'req')).toThrow('Unknown startAuto request req')
})

test('a story that needed the user notes the lead once its run ends', async () => {
  const settled = request({
    state: 'failed',
    result: `Story s1 (worktree branch import) needs the user: x. ${FOLLOWED}`,
  })
  project([story({ autoRunId: 'run' })], run({ status: 'paused', pauseKind: 'needsUser' }))
  await followLeadAuto(team([settled]), settled)
  expect(controlTeam).not.toHaveBeenCalled()
  project([story({ autoRunId: 'run' })], run({ status: 'waitingOnYou', stage: 'mergeGate' }))
  await followLeadAuto(team([settled]), settled)
  const note = vi.mocked(controlTeam).mock.calls[0]?.[1]
  expect(note).toMatchObject({
    kind: 'note',
    id: expect.stringMatching(/^auto-[0-9a-f]{16}-[0-9a-f]{16}$/),
    text: expect.stringContaining(
      "Update on workflow req: Story s1 (worktree branch import) is waiting for the user's merge approval.",
    ),
  })
  // Once only, also after a note an older build sent, and never for a request settled for good.
  vi.mocked(controlTeam).mockReset()
  const text = note && 'text' in note ? note.text : ''
  for (const id of ['note-auto-req', `note-${note && 'id' in note ? note.id : ''}`])
    await followLeadAuto(
      team([settled], [{ id, sender: 'patchbay', text } as ChatTeam['messages'][number]]),
      settled,
    )
  // A different outcome later (the merge finished the run) is not noted again either.
  project([story({ autoRunId: 'run' })], run({ status: 'done', stage: 'done' }))
  await followLeadAuto(
    team(
      [settled],
      [
        {
          id: `note-${note && 'id' in note ? note.id : ''}`,
          sender: 'patchbay',
          text,
        } as ChatTeam['messages'][number],
      ],
    ),
    settled,
  )
  const failed = request({ state: 'failed', result: 'Story s1 failed: x.' })
  await followLeadAuto(team([failed]), failed)
  expect(controlTeam).not.toHaveBeenCalled()
})

test('a story that needed the user is still followed once a resume relinks it', async () => {
  const settled = request({
    state: 'failed',
    result: `Story s1 (worktree branch import) needs the user: x. ${FOLLOWED}`,
  })
  // The resumed run has a new run id, which the story follows, under the earlier lineage.
  project(
    [story({ autoRunId: 'run2' })],
    run({ runId: 'run2', ownershipId: 'own', status: 'waitingOnYou', stage: 'mergeGate' }),
  )
  await followLeadAuto(team([settled]), settled)
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('a follow record needs the run it follows', () => {
  expect(savedFollow({ task: null, ownershipId: 'own', runId: 'run', story: 5 })).toEqual({
    task: null,
    ownershipId: 'own',
    runId: 'run',
  })
  for (const value of [
    undefined,
    'x',
    { task: 'wt', runId: 'run' },
    { task: 1, ownershipId: 'o', runId: 'r' },
  ])
    expect(savedFollow(value)).toBeNull()
})

test('a paused run with no story settles with what follows it', async () => {
  const own = request({ settings: {}, result: JSON.stringify({ task: 'lead', runId: 'run' }) })
  project([], run({ ownershipId: 'own', status: 'paused', pauseKind: 'interrupted' }), 'lead')
  await settleLeadAuto(team([own]), own)
  const settle = vi.mocked(controlTeam).mock.calls[0]?.[1]
  expect(settle).toMatchObject({
    kind: 'requestState',
    id: 'req',
    state: 'needsUser',
    result: expect.stringMatching(new RegExp(`${FOLLOWED.replace('.', '\\.')}$`)),
    follow: { task: 'lead', ownershipId: 'own', runId: 'run' },
  })
  // A run that ended is still named, so its agents stay the lead's; a replaced one is not.
  for (const ended of [{ status: 'done', stage: 'done' }, { status: 'stopped' }] as const) {
    vi.mocked(controlTeam).mockReset()
    project([], run({ ownershipId: 'own', ...ended }), 'lead')
    await settleLeadAuto(team([own]), own)
    const settled = vi.mocked(controlTeam).mock.calls[0]?.[1]
    expect(settled).toMatchObject({ follow: { task: 'lead', ownershipId: 'own', runId: 'run' } })
    // Following it says nothing more, also once its worktree is cleaned up.
    vi.mocked(controlTeam).mockReset()
    const after = { ...own, ...(settled as object), id: 'req' } as typeof own
    await followLeadAuto(team([after]), after)
    project([], undefined, 'lead')
    await followLeadAuto(team([after]), after)
    expect(controlTeam).not.toHaveBeenCalled()
  }
  project([], run({ runId: 'next', ownershipId: 'next', status: 'done', stage: 'done' }), 'lead')
  await settleLeadAuto(team([own]), own)
  expect(vi.mocked(controlTeam).mock.calls[0]?.[1]).not.toHaveProperty('follow')
})

test('a running request keeps its run through a resume, and adopts a run by its first runId', async () => {
  const own = request({ settings: {}, result: JSON.stringify({ task: 'lead', runId: 'run' }) })
  // A usage reset resumed it under a new runId: still running, so nothing settles.
  project([], run({ runId: 'run2', ownershipId: 'run' }), 'lead')
  await settleLeadAuto(team([own]), own)
  expect(controlTeam).not.toHaveBeenCalled()
  project(
    [],
    run({ runId: 'run2', ownershipId: 'run', status: 'stopped', reason: 'Stopped' }),
    'lead',
  )
  await settleLeadAuto(team([own]), own)
  expect(vi.mocked(controlTeam).mock.calls[0]?.[1]).toMatchObject({
    result: 'The Auto run was stopped: Stopped.',
  })
  // A new run's ownership is its own.
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  project([], run({ runId: 'new', ownershipId: 'new', status: 'done', stage: 'done' }), 'lead')
  await settleLeadAuto(team([own]), own)
  expect(vi.mocked(controlTeam).mock.calls[0]?.[1]).toMatchObject({
    result: expect.stringContaining('replaced or removed'),
  })
})

test('paused work still adopts a run that started, but launches nothing', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto } = await import('./auto')
  vi.mocked(startAuto).mockClear()
  const own = request({ result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import' }) })
  const paused = { ...team([own]), state: 'paused' } as ChatTeam
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams' ? { revision: '1', teams: [paused], runs: [] } : [],
  )
  project([], run({ runId: 'run' }))
  await settleLeadAuto(paused, own)
  expect(vi.mocked(controlTeam).mock.calls[0]?.[1]).toMatchObject({
    kind: 'requestState',
    state: 'running',
    result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import', runId: 'run' }),
  })
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  project([])
  await settleLeadAuto(paused, own)
  expect(controlTeam).not.toHaveBeenCalled()
  expect(startAuto).not.toHaveBeenCalled()
})

test('a started run is saved by its first runId, whatever runId it reached meanwhile', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams' ? { revision: '1', teams: [{ id: 't', state: 'running' }], runs: [] } : [],
  )
  const { startAuto } = await import('./auto')
  let firstRunId: string | undefined
  // A skip while the start settled already moved the run on to run2.
  vi.mocked(startAuto).mockImplementationOnce(async (_projectId, _task, settings) => {
    firstRunId = settings.runId
    project([], run({ runId: 'run2', ownershipId: firstRunId }), 'lead')
  })
  project([], undefined, 'lead')
  const own = request({ settings: {} })
  await startLeadAuto(
    {
      ...team([own]),
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  await vi.waitFor(() => expect(firstRunId).toEqual(expect.any(String)))
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      kind: 'requestState',
      result: JSON.stringify({ task: 'lead', runId: firstRunId }),
    }),
  )
})

test('startLeadAuto detaches existing-worktree Auto starts so setup cannot block polling', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto } = await import('./auto')
  const startMock = vi.mocked(startAuto)
  startMock.mockClear()
  let releaseStart!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  startMock.mockImplementationOnce(async () => {
    await gate
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams' ? { revision: '1', teams: [{ id: 't', state: 'running' }], runs: [] } : [],
  )
  project([], run({ runId: 'old', status: 'done', stage: 'done' }), 'wt')
  const own = request({ id: 'detached-1', settings: { goal: 'Queued work' } })
  // Must resolve while startAuto (e.g. waitForSetup) is still pending.
  await startLeadAuto(
    {
      ...team([own]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  const savedCall = vi.mocked(controlTeam).mock.calls[0]?.[1] as {
    kind: string
    state: string
    result: string
  }
  const savedPayload = savedAutoRun(savedCall.result)
  expect(savedCall).toMatchObject({ kind: 'requestState', state: 'running' })
  expect(savedPayload).toMatchObject({
    task: 'wt',
    branch: 'import',
    starting: true,
    plannedRunId: expect.any(String),
  })
  expect(savedPayload?.previousRunId).toBeUndefined()
  await vi.waitFor(() => expect(startMock).toHaveBeenCalledTimes(1))
  expect(startMock.mock.calls[0]?.[2]).toMatchObject({ runId: savedPayload?.plannedRunId })
  releaseStart()
})

test('settleLeadAuto retries interrupted existing-worktree starts and adopts only plannedRunId', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto, pauseAuto, stopAuto } = await import('./auto')
  const startMock = vi.mocked(startAuto)
  startMock.mockClear()
  vi.mocked(pauseAuto).mockClear()
  vi.mocked(stopAuto).mockClear()
  const pendingPayload = { task: 'wt', starting: true, plannedRunId: 'planned-1' }
  const pending = request({
    id: 'restart-1',
    settings: { goal: 'Queued work' },
    result: JSON.stringify(pendingPayload),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? {
          revision: '1',
          teams: [{ id: 't', state: 'running', requests: [pending] }],
          runs: [],
        }
      : [],
  )
  // An unrelated user-started run in the same worktree must never be adopted.
  project([], run({ runId: 'user-run', ownershipId: 'user-own', status: 'running' }), 'wt')
  await settleLeadAuto(
    {
      ...team([pending]),
      state: 'running',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    pending,
  )
  await vi.waitFor(() => expect(startMock).toHaveBeenCalledTimes(1))
  expect(pauseAuto).not.toHaveBeenCalled()
  expect(stopAuto).not.toHaveBeenCalled()

  // A paused pending start must NOT pause or adopt a user-started run either.
  const pausedPending = request({
    id: 'restart-paused',
    settings: { goal: 'Queued work' },
    result: JSON.stringify({
      task: 'wt',
      starting: true,
      plannedRunId: 'planned-paused',
      pendingControl: 'pause',
    }),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? {
          revision: '1',
          teams: [{ id: 't', state: 'running', requests: [pausedPending] }],
          runs: [],
        }
      : [],
  )
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  startMock.mockClear()
  await settleLeadAuto({ ...team([pausedPending]), state: 'running' } as ChatTeam, pausedPending)
  expect(pauseAuto).not.toHaveBeenCalled()
  expect(startMock).not.toHaveBeenCalled()
  expect(controlTeam).not.toHaveBeenCalled()

  // Once the run matching plannedRunId exists, settleLeadAuto adopts it and clears flags.
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  project([], run({ runId: 'new-run', ownershipId: 'planned-2' }), 'wt')
  const pending2 = request({
    id: 'restart-2',
    settings: { goal: 'Queued work' },
    result: JSON.stringify({ task: 'wt', starting: true, plannedRunId: 'planned-2' }),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? {
          revision: '1',
          teams: [{ id: 't', state: 'running', requests: [pending2] }],
          runs: [],
        }
      : [],
  )
  await settleLeadAuto({ ...team([pending2]), state: 'running' } as ChatTeam, pending2)
  expect(controlTeam).toHaveBeenCalledWith(expect.anything(), {
    kind: 'requestState',
    id: 'restart-2',
    state: 'running',
    result: JSON.stringify({ task: 'wt', runId: 'planned-2' }),
  })

  // Stopping an adopted started run reports that it was stopped while starting.
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  vi.mocked(stopAuto).mockClear()
  const runStop = run({ runId: 'run-stop', ownershipId: 'planned-stop' })
  project([], runStop, 'wt')
  const pendingStop = request({
    id: 'restart-stop',
    settings: { goal: 'Queued work' },
    result: JSON.stringify({
      task: 'wt',
      starting: true,
      plannedRunId: 'planned-stop',
      pendingControl: 'stop',
    }),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? {
          revision: '1',
          teams: [{ id: 't', state: 'running', requests: [pendingStop] }],
          runs: [],
        }
      : [],
  )
  await settleLeadAuto({ ...team([pendingStop]), state: 'running' } as ChatTeam, pendingStop)
  expect(stopAuto).toHaveBeenCalledWith('p', 'wt', runStop, { by: 'lead' })
  expect(controlTeam).toHaveBeenCalledWith(expect.anything(), {
    kind: 'requestState',
    id: 'restart-stop',
    state: 'failed',
    result: 'Stopped by the lead while the Auto run started; that run is stopped.',
  })
})

test('startLeadAuto enables background for an off-screen worktree unless overridden', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto } = await import('./auto')
  const { project: prevProject, activeTask: prevTask } = useStore.getState()
  const startMock = vi.mocked(startAuto)
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams' ? { revision: '1', teams: [{ id: 't', state: 'running' }], runs: [] } : [],
  )
  const lead = (task = 'wt') =>
    ({
      ...team([]),
      task,
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    }) as unknown as ChatTeam
  try {
    useStore.setState({ project: { id: 'p' } as never, activeTask: null })
    project([], run({ background: false }), 'wt')
    startMock.mockClear()
    await startLeadAuto(lead('wt'), request({ id: 'bg-1', settings: { goal: 'Queued work' } }))
    await vi.waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(
        'p',
        'wt',
        expect.objectContaining({ goal: 'Queued work', background: true }),
      ),
    )

    // An explicit background: false is preserved.
    startMock.mockClear()
    await startLeadAuto(
      lead('wt'),
      request({ id: 'bg-2', settings: { goal: 'Foreground only', background: false } }),
    )
    await vi.waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(
        'p',
        'wt',
        expect.objectContaining({ goal: 'Foreground only', background: false }),
      ),
    )

    // When the target worktree is on screen, background is not forced on.
    useStore.setState({ project: { id: 'p' } as never, activeTask: 'wt' })
    project([], undefined, 'wt')
    startMock.mockClear()
    await startLeadAuto(lead('wt'), request({ id: 'bg-3', settings: { goal: 'Visible work' } }))
    await vi.waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(
        'p',
        'wt',
        expect.objectContaining({ goal: 'Visible work', background: undefined }),
      ),
    )
  } finally {
    useStore.setState({ project: prevProject, activeTask: prevTask })
  }
})

describe('prepare agent role resolution', () => {
  const preset = (id: string): DeviceManifest => ({
    id,
    name: id,
    category: 'agents',
    command: id,
    kind: 'agent',
    source: 'builtin',
  })
  const allDevices = [preset('claude'), preset('codex')]
  const claudeRoles = {
    plan: ['claude'],
    implement: ['claude'],
    review: ['claude'],
    fix: ['claude'],
    merge: ['claude'],
  }
  const leadTeam = (leadId: string) =>
    ({
      ...team([]),
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: leadId } },
    }) as unknown as ChatTeam

  test('ignores a previous Codex run and resolves to global Claude roles', async () => {
    useStore.setState({ devices: allDevices, agentRoles: claudeRoles })
    project(
      [],
      run({
        device: 'codex',
        agents: {
          plan: 'codex',
          implement: 'codex',
          review: 'codex',
          fix: 'codex',
          merge: 'codex',
          scan: 'codex',
          worker: 'codex',
        },
        reviewers: ['codex'],
        scanners: ['codex'],
        workers: ['codex'],
        merge: { mode: 'ask', destinationBranch: 'main' },
      }),
      'lead',
    )
    const { settings } = await prepare(leadTeam('claude'), request({ settings: {} }))
    expect(settings).toMatchObject({
      device: 'claude',
      agents: {
        plan: 'claude',
        implement: 'claude',
        review: 'claude',
        fix: 'claude',
        merge: 'claude',
      },
      reviewers: undefined,
      scanners: [],
      workers: [],
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
  })

  test('resolves to global Claude roles even when the lead runs on Codex', async () => {
    useStore.setState({ devices: allDevices, agentRoles: claudeRoles })
    project([], undefined, 'lead')
    const { settings } = await prepare(leadTeam('codex'), request({ settings: {} }))
    expect(settings).toMatchObject({
      device: 'claude',
      agents: {
        plan: 'claude',
        implement: 'claude',
        review: 'claude',
        fix: 'claude',
        merge: 'claude',
      },
    })
  })

  test('keeps an explicit agents.plan from the lead while other stages follow roles', async () => {
    useStore.setState({ devices: allDevices, agentRoles: claudeRoles })
    project([], undefined, 'lead')
    const { settings } = await prepare(
      leadTeam('claude'),
      request({ settings: { agents: { plan: 'codex' } } }),
    )
    expect(settings).toMatchObject({
      device: 'codex',
      agents: {
        plan: 'codex',
        implement: 'claude',
        review: 'claude',
        fix: 'claude',
        merge: 'claude',
      },
    })
  })

  test('fills unnamed single-agent stages from an explicit device pick without overriding configured reviewers', async () => {
    useStore.setState({
      devices: allDevices,
      agentRoles: { ...claudeRoles, review: ['claude', 'codex'] },
    })
    project([], undefined, 'lead')
    const { settings } = await prepare(
      leadTeam('claude'),
      request({ settings: { device: 'codex', agents: { merge: 'claude' } } }),
    )
    expect(settings).toMatchObject({
      device: 'codex',
      agents: {
        plan: 'codex',
        implement: 'codex',
        review: 'claude',
        fix: 'codex',
        merge: 'claude',
      },
      reviewers: ['claude', 'codex'],
    })
  })

  test('records a Fix agent the lead names, even the one that would be the default', async () => {
    useStore.setState({ devices: allDevices, agentRoles: {} })
    project([], undefined, 'lead')
    const chosen = async (agents: Record<string, string>) =>
      (await prepare(leadTeam('claude'), request({ settings: { agents } }))).settings.fixChosen
    expect(await chosen({ fix: 'claude' })).toBe(true)
    expect(await chosen({ plan: 'claude' })).toBeUndefined()
  })

  test('uses an explicit device pick for review when no review role is configured', async () => {
    useStore.setState({ devices: allDevices, agentRoles: {} })
    project([], undefined, 'lead')
    const { settings } = await prepare(
      leadTeam('claude'),
      request({ settings: { device: 'codex' } }),
    )
    expect(settings).toMatchObject({
      device: 'codex',
      agents: {
        plan: 'codex',
        implement: 'codex',
        review: 'codex',
        fix: 'codex',
        merge: 'codex',
      },
      reviewers: undefined,
    })
  })

  test('falls back to the lead preset when global roles are unassigned', async () => {
    useStore.setState({ devices: allDevices, agentRoles: {} })
    project([], undefined, 'lead')
    const { settings } = await prepare(leadTeam('codex'), request({ settings: {} }))
    expect(settings).toMatchObject({
      device: 'codex',
      agents: {
        plan: 'codex',
        implement: 'codex',
        review: 'codex',
        fix: 'codex',
        merge: 'codex',
      },
      reviewers: undefined,
      scanners: [],
      workers: [],
    })
  })

  test('rejects unavailable presets named by the lead instead of substituting role defaults', async () => {
    useStore.setState({ devices: allDevices, agentRoles: claudeRoles })
    project([], undefined, 'lead')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { device: 'missing' } })),
    ).rejects.toThrow('Agent preset "missing" is unavailable')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { agents: { plan: 'missing' } } })),
    ).rejects.toThrow('Agent preset "missing" is unavailable')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { reviewers: ['claude', 'missing'] } })),
    ).rejects.toThrow('Agent preset "missing" is unavailable')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { scanners: ['missing'] } })),
    ).rejects.toThrow('Agent preset "missing" is unavailable')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { workers: ['missing'] } })),
    ).rejects.toThrow('Agent preset "missing" is unavailable')
  })

  test('rejects malformed preset fields from the lead instead of falling back silently', async () => {
    useStore.setState({ devices: allDevices, agentRoles: claudeRoles })
    project([], undefined, 'lead')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { device: '' } })),
    ).rejects.toThrow('device must be a non-empty agent preset id')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { device: 42 } })),
    ).rejects.toThrow('device must be a non-empty agent preset id')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { agents: 'codex' } })),
    ).rejects.toThrow('agents must be an object')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { agents: { builder: 'codex' } } })),
    ).rejects.toThrow('Unknown agent role "builder"')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { agents: { plan: '' } } })),
    ).rejects.toThrow('agents.plan must be a non-empty preset id')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { reviewers: 'codex' } })),
    ).rejects.toThrow('reviewers must be a list')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { reviewers: [] } })),
    ).rejects.toThrow('reviewers must include at least one preset id')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { reviewers: ['claude', ''] } })),
    ).rejects.toThrow('reviewers entries must be non-empty preset ids')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { scanners: 'codex' } })),
    ).rejects.toThrow('scanners must be a list')
    await expect(
      prepare(leadTeam('claude'), request({ settings: { workers: [123] } })),
    ).rejects.toThrow('workers entries must be non-empty preset ids')
  })
})

describe('prepare Advanced and merge settings', () => {
  const leadTeam = () =>
    ({
      ...team([]),
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    }) as unknown as ChatTeam
  const prepared = (settings: Record<string, unknown>) => prepare(leadTeam(), request({ settings }))
  beforeEach(() => {
    useStore.setState({
      devices: [
        {
          id: 'claude',
          name: 'claude',
          category: 'agents',
          command: 'claude',
          kind: 'agent',
          source: 'builtin',
        },
      ],
      agentRoles: {},
    })
  })

  test('only saved consent enables merging and the lead can only tighten the floor', async () => {
    project([], run({ merge: { mode: 'auto', destinationBranch: 'main' } }), 'lead', true)
    for (const chatAutoMerge of [undefined, false, 'true', 1]) {
      useStore.setState({ workspaceSettings: { chatAutoMerge } })
      expect((await prepared({})).settings.merge.mode).toBe('ask')
    }
    useStore.setState({
      workspaceSettings: { chatAutoMerge: true, autoDefaults: { severityFloor: 'medium' } },
    })
    expect(
      (
        await prepared({
          background: true,
          overrides: { severityFloor: 'critical' },
          merge: { cleanup: 'keep' },
        })
      ).settings,
    ).toMatchObject({
      merge: { mode: 'auto', destinationBranch: 'main', cleanup: 'keep' },
      overrides: { severityFloor: 'medium' },
      defaultOverrides: ['severityFloor'],
    })
    expect((await prepared({ merge: { mode: 'ask' } })).settings.merge.mode).toBe('ask')
    expect(
      (await prepared({ overrides: { severityFloor: 'low' } })).settings.overrides?.severityFloor,
    ).toBe('low')
    await expect(prepared({ merge: { mode: 'auto' } })).rejects.toThrow()
    useStore.setState({ workspaceSettings: {} })
  })

  test('lead-started automatic-merge runs cannot disable validation from user defaults', async () => {
    project([], run({ merge: { mode: 'auto', destinationBranch: 'main' } }), 'lead', true)
    useStore.setState({
      workspaceSettings: { chatAutoMerge: true, autoDefaults: { validate: true } },
    })
    expect((await prepared({ overrides: { validate: false } })).settings).toMatchObject({
      merge: { mode: 'auto' },
      overrides: { validate: true },
      defaultOverrides: ['severityFloor', 'validate'],
    })
    expect((await prepared({ effort: 'light' })).settings).toMatchObject({
      effort: 'light',
      overrides: { validate: true, severityFloor: 'high' },
      defaultOverrides: ['severityFloor', 'validate'],
    })

    // Implicit validation from default effort (standard/thorough in Chat, or Full view's default).
    useStore.setState({
      workspaceSettings: { chatAutoMerge: true, autoDefaults: { effort: 'standard' } },
    })
    expect((await prepared({ effort: 'light' })).settings).toMatchObject({
      effort: 'light',
      overrides: { severityFloor: 'medium', validate: true },
      defaultOverrides: ['severityFloor', 'validate'],
    })
    expect((await prepared({ overrides: { validate: false } })).settings).toMatchObject({
      overrides: { severityFloor: 'medium', validate: true },
      defaultOverrides: ['severityFloor', 'validate'],
    })

    project([], run({ merge: { mode: 'auto', destinationBranch: 'main' } }), 'lead', false)
    useStore.setState({ workspaceSettings: { chatAutoMerge: true } })
    expect((await prepared({ effort: 'light' })).settings).toMatchObject({
      effort: 'light',
      overrides: { severityFloor: 'medium', validate: true },
      defaultOverrides: ['severityFloor', 'validate'],
    })
    expect((await prepared({ overrides: { validate: false } })).settings).toMatchObject({
      overrides: { severityFloor: 'medium', validate: true },
      defaultOverrides: ['severityFloor', 'validate'],
    })

    // Lead may opt back out of automatic merge, or enable validation when user defaults turn it off.
    expect(
      (await prepared({ merge: { mode: 'ask' }, overrides: { validate: false } })).settings,
    ).toMatchObject({
      merge: { mode: 'ask' },
      overrides: { validate: false },
    })
    useStore.setState({
      workspaceSettings: { chatAutoMerge: true, autoDefaults: { validate: false } },
    })
    expect((await prepared({ overrides: { validate: true } })).settings).toMatchObject({
      merge: { mode: 'auto' },
      overrides: { severityFloor: 'medium', validate: true },
      defaultOverrides: ['severityFloor'],
    })
    // A previous explicit `validate: true` stays explicit rather than being marked default-copied.
    project(
      [],
      run({ overrides: { validate: true }, merge: { mode: 'ask', destinationBranch: 'main' } }),
      'lead',
      false,
    )
    useStore.setState({
      workspaceSettings: { chatAutoMerge: true, autoDefaults: { validate: true } },
    })
    const kept = (await prepared({})).settings
    expect(kept.overrides).toMatchObject({ validate: true, severityFloor: 'medium' })
    expect(kept.defaultOverrides).not.toContain('validate')
    useStore.setState({ workspaceSettings: {} })
  })

  test('applies every override the lead names in Chat', async () => {
    project([], undefined, 'lead', true)
    const overrides = { maxRounds: 2, severityFloor: 'low', validate: false }
    const { settings } = await prepared({ overrides })
    expect(settings.overrides).toEqual(overrides)
  })

  test('Chat still inherits only the fix budget, under what the lead names', async () => {
    const previous = run({
      overrides: { maxRounds: 4, severityFloor: 'critical', validate: false },
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    project([], previous, 'lead', true)
    expect((await prepared({})).settings.overrides).toEqual({ maxRounds: 4 })
    expect((await prepared({ overrides: { validate: true } })).settings.overrides).toEqual({
      maxRounds: 4,
      validate: true,
    })
  })

  test('regular views inherit all previous overrides under what the lead names', async () => {
    const previous = run({
      overrides: { maxRounds: 4, severityFloor: 'critical', validate: false },
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    project([], previous, 'lead', false)
    expect((await prepared({ overrides: { validate: true } })).settings.overrides).toEqual({
      maxRounds: 4,
      severityFloor: 'critical',
      validate: true,
    })
  })

  test('changed or cleared app-wide defaults beat older default-copied overrides and never leak into new worktrees', async () => {
    const previous = run({
      overrides: { maxRounds: 4, severityFloor: 'critical', validate: false },
      defaultOverrides: ['maxRounds', 'severityFloor', 'validate'],
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    useStore.setState({
      workspaceSettings: {
        autoDefaults: { maxRounds: 2, severityFloor: 'high', validate: true },
      },
    })
    project([], previous, 'lead', false)
    expect((await prepared({})).settings).toMatchObject({
      overrides: { maxRounds: 2, severityFloor: 'high', validate: true },
      defaultOverrides: ['maxRounds', 'severityFloor', 'validate'],
    })

    useStore.setState({ workspaceSettings: {} })
    project([], previous, 'lead', false)
    expect((await prepared({})).settings.overrides).toBeUndefined()

    const { invoke } = await import('@tauri-apps/api/core')
    const shipStory = story({ task: null, title: 'Ship', description: '', acceptance: [] })
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'story_list' ? [shipStory] : []))
    const explicitPrev = run({
      overrides: { maxRounds: 6, severityFloor: 'critical', validate: false },
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    project([shipStory], explicitPrev, 'lead', true)
    const freshSettings = (await prepared({ story: 's1', newWorktree: true })).settings
    expect(freshSettings.overrides).toBeUndefined()
    useStore.setState({ workspaceSettings: { chatAutoMerge: true } })
    expect((await prepared({ story: 's1', newWorktree: true })).settings).toMatchObject({
      merge: { mode: 'auto', destinationBranch: '' },
      overrides: { severityFloor: 'high' },
      defaultOverrides: ['severityFloor'],
    })
    useStore.setState({ workspaceSettings: {} })
  })

  test('a grouped request respects supplied order, added direction and a tracker on the second story', async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    const first = story({
      id: 'first',
      kind: 'story',
      task: null,
      title: 'First',
      description: 'Detail',
      acceptance: ['Works'],
      components: ['api'],
    })
    const second = {
      ...first,
      id: 'second',
      title: 'Second',
      components: ['ui'],
      source: { extension: 'tracker', externalId: 'issue' },
    }
    project([second, first], undefined, 'lead', true)
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === 'story_list' ? [second, first] : [],
    )
    const result = await prepared({
      stories: ['first', 'second'],
      newWorktree: true,
      goal: 'Extra',
    })
    expect(result.settings).toMatchObject({
      goal: '## 1. First\n\nDetail\n\n- [ ] Works\n\n## 2. Second\n\nDetail\n\n- [ ] Works\n\nExtra',
      autonomous: false,
      merge: { mode: 'ask' },
      storyIds: ['first', 'second'],
    })
    expect(result.selection?.components).toEqual(['api', 'ui'])
  })

  test('imported stories and stories with imported descendants never get automatic merge from chatAutoMerge', async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    const importedDirect = story({
      id: 'imported-direct',
      title: 'Imported issue',
      description: '',
      acceptance: [],
      source: { extension: 'patchbay.github-issues', externalId: '1' },
    })
    const parentFeature = story({
      id: 'parent-feature',
      kind: 'feature',
      title: 'Feature with imported child',
      description: '',
      acceptance: [],
    })
    const importedChild = story({
      id: 'imported-child',
      parent: 'parent-feature',
      title: 'Imported child',
      description: '',
      acceptance: [],
      source: { extension: 'patchbay.linear', externalId: 'LIN-2' },
    })
    const allStories = [importedDirect, parentFeature, importedChild]
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'story_list' ? allStories : []))
    useStore.setState({ workspaceSettings: { chatAutoMerge: true } })

    for (const [id, extension] of [
      ['imported-direct', 'patchbay.github-issues'],
      ['parent-feature', 'patchbay.linear'],
    ] as const) {
      project(allStories, undefined, 'lead', true)
      const result = await prepared({ story: id, newWorktree: true })
      expect(result.settings).toMatchObject({
        importedFrom: extension,
        autonomous: false,
        resumeOnUsageReset: false,
        merge: { mode: 'ask', destinationBranch: '' },
      })
      expect(result.settings.defaultOverrides).toBeUndefined()
    }
    // Stale store snapshot missing the imported descendant on disk still taints the run and
    // supplies the fresh board's text to the goal.
    project([parentFeature], undefined, 'lead', true)
    const staleResult = await prepared({ story: 'parent-feature', newWorktree: true })
    expect(staleResult.settings).toMatchObject({
      importedFrom: 'patchbay.linear',
      autonomous: false,
      resumeOnUsageReset: false,
      merge: { mode: 'ask', destinationBranch: '' },
    })
    expect(staleResult.settings.goal).toContain('Imported child')
    expect(staleResult.settings.defaultOverrides).toBeUndefined()

    // Replacement run in the same worktree without `story` preserves `previous.importedFrom`
    // and refuses automatic merge and unattended flags.
    project(
      [],
      run({
        importedFrom: 'patchbay.github-issues',
        merge: { mode: 'ask', destinationBranch: 'main' },
      }),
      'lead',
      true,
    )
    const replacement = await prepared({ autonomous: true, resumeOnUsageReset: true })
    expect(replacement.settings).toMatchObject({
      importedFrom: 'patchbay.github-issues',
      autonomous: false,
      resumeOnUsageReset: false,
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    expect(replacement.settings.defaultOverrides).toBeUndefined()
    useStore.setState({ workspaceSettings: {} })
  })

  test('rejects malformed overrides', async () => {
    project([], undefined, 'lead', true)
    await expect(prepared({ overrides: 'thorough' })).rejects.toThrow('overrides takes maxRounds')
    await expect(prepared({ overrides: { rounds: 2 } })).rejects.toThrow(
      'Unknown override "rounds"',
    )
    await expect(prepared({ overrides: { rounds: null } })).rejects.toThrow(
      'Unknown override "rounds"',
    )
    await expect(prepared({ overrides: { maxRounds: 101 } })).rejects.toThrow('Invalid overrides')
    await expect(prepared({ overrides: { maxRounds: 1.5 } })).rejects.toThrow('Invalid overrides')
    await expect(prepared({ overrides: { severityFloor: 'bogus' } })).rejects.toThrow(
      'Invalid overrides',
    )
    await expect(prepared({ overrides: { validate: 'yes' } })).rejects.toThrow('Invalid overrides')
  })

  test('with Auto deciding cleanup, only a choice the lead names is kept', async () => {
    const previous = run({
      merge: { mode: 'ask', destinationBranch: 'release', cleanup: 'delete' },
    })
    project([], previous, 'lead', true)
    useStore.setState({ workspaceSettings: { autoWorktreeCleanup: true } })
    expect((await prepared({})).settings.merge).toEqual({
      mode: 'ask',
      destinationBranch: 'release',
    })
    expect((await prepared({ merge: { cleanup: 'keep' } })).settings.merge).toEqual({
      mode: 'ask',
      destinationBranch: 'release',
      cleanup: 'keep',
      keepChosen: true,
    })
    useStore.setState({ workspaceSettings: {} })
  })

  test.each([
    [true, { cleanup: 'keep', keepChosen: true }],
    // The default a run saved while the setting was off is no choice.
    [false, {}],
  ] as const)(
    'with Auto deciding cleanup, a picked Keep carries over (%s)',
    async (keepChosen, kept) => {
      const merge = { mode: 'ask', destinationBranch: 'release', cleanup: 'keep' } as const
      project([], run({ merge: { ...merge, ...(keepChosen && { keepChosen }) } }), 'lead', true)
      useStore.setState({ workspaceSettings: { autoWorktreeCleanup: true } })
      expect((await prepared({})).settings.merge).toEqual({
        mode: 'ask',
        destinationBranch: 'release',
        ...kept,
      })
      useStore.setState({ workspaceSettings: {} })
    },
  )

  test('Auto delete needs a citation before creating a worktree', async () => {
    project([], undefined, 'lead', true)
    await expect(prepared({ merge: { cleanup: 'delete' } })).rejects.toThrow('instruction')
  })

  test('takes a merge destination and cleanup, preserving omitted fields from the previous run', async () => {
    project([], undefined, 'lead', true)
    expect(
      (
        await prepared({
          instruction: 'Delete after merge',
          merge: { mode: 'ask', destinationBranch: ' dev ', cleanup: 'delete' },
        })
      ).settings.merge,
    ).toEqual({ mode: 'ask', destinationBranch: 'dev', cleanup: 'delete' })
    expect((await prepared({ merge: { cleanup: 'keep' } })).settings.merge).toEqual({
      mode: 'ask',
      destinationBranch: '',
      cleanup: 'keep',
    })
    // Partial merge preserves the previous run's other merge fields.
    const previous = run({
      merge: { mode: 'ask', destinationBranch: 'release/1.2', cleanup: 'delete' },
    })
    project([], previous, 'lead', true)
    expect((await prepared({ merge: { cleanup: 'keep' } })).settings.merge).toEqual({
      mode: 'ask',
      destinationBranch: 'release/1.2',
      cleanup: 'keep',
    })
    // An earlier run's delete cleanup is never inherited silently.
    expect((await prepared({ merge: { destinationBranch: 'main' } })).settings.merge).toEqual({
      mode: 'ask',
      destinationBranch: 'main',
      cleanup: 'ask',
    })
    expect((await prepared({})).settings.merge).toEqual({
      mode: 'ask',
      destinationBranch: 'release/1.2',
      cleanup: 'ask',
    })
    expect(
      (
        await prepared({
          instruction: 'Delete after merge',
          merge: { destinationBranch: 'main', cleanup: 'delete' },
        })
      ).settings.merge,
    ).toEqual({
      mode: 'ask',
      destinationBranch: 'main',
      cleanup: 'delete',
    })
    // A new worktree does not inherit the lead worktree's previous merge fields.
    const { invoke } = await import('@tauri-apps/api/core')
    const shipStory = story({ task: null, title: 'Ship', description: '', acceptance: [] })
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'story_list' ? [shipStory] : []))
    project([shipStory], previous, 'lead', true)
    expect(
      (await prepared({ story: 's1', newWorktree: true, merge: { cleanup: 'keep' } })).settings
        .merge,
    ).toEqual({
      mode: 'ask',
      destinationBranch: '',
      cleanup: 'keep',
    })
    await expect(prepared({ merge: { destination: 'dev' } })).rejects.toThrow(
      'Unknown merge setting "destination"',
    )
    await expect(prepared({ merge: { cleanup: 'nuke' } })).rejects.toThrow(
      'merge.cleanup must be one of',
    )
    await expect(prepared({ merge: { mode: 'auto' } })).rejects.toThrow(
      'Lead-started Auto requires merge approval',
    )
    await expect(prepared({ merge: 'ask' })).rejects.toThrow('merge must be an object')
    await expect(prepared({ merge: { destinationBranch: 3 } })).rejects.toThrow(
      'merge.destinationBranch must be a non-empty branch name',
    )
    await expect(prepared({ merge: { destinationBranch: '   ' } })).rejects.toThrow(
      'merge.destinationBranch must be a non-empty branch name',
    )
  })

  test('validates destinationBranch before creating a worktree and rejects merge for in-place runs', async () => {
    const { invoke } = await import('@tauri-apps/api/core')
    const rootTeam = () =>
      ({
        ...leadTeam(),
        task: null,
      }) as unknown as ChatTeam
    // Unknown destination branch fails before reserving a branch or saving the request.
    const shipStory = story({ task: null, title: 'Ship', description: '', acceptance: [] })
    project([shipStory], undefined, '', true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'story_list') return [shipStory]
      if (cmd === 'git_branches') return ['main', 'dev']
      return []
    })
    await expect(
      startLeadAuto(
        rootTeam(),
        request({
          settings: { story: 's1', newWorktree: true, merge: { destinationBranch: 'typo' } },
        }),
      ),
    ).rejects.toThrow('Unknown merge destination branch "typo"')
    expect(controlTeam).not.toHaveBeenCalled()

    // In-place project folder run on main rejects explicit merge settings instead of ignoring them.
    project([], undefined, '', true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'git_branches') return ['main']
      if (cmd === 'git_worktrees')
        return [{ path: '/p', branch: 'main', head: 'abc', current: true, main: true }]
      return []
    })
    await expect(
      startLeadAuto(
        rootTeam(),
        request({ settings: { instruction: 'Delete after merge', merge: { cleanup: 'delete' } } }),
      ),
    ).rejects.toThrow('Auto runs in place in the project folder, with no merge')

    // Destination equal to the current branch fails clearly.
    await expect(
      startLeadAuto(rootTeam(), request({ settings: { merge: { destinationBranch: 'main' } } })),
    ).rejects.toThrow('merge.destinationBranch cannot be the current branch "main"')

    // Project folder on a feature branch with main available accepts explicit merge settings.
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'git_branches') return ['main', 'feature']
      if (cmd === 'git_worktrees')
        return [{ path: '/p', branch: 'feature', head: 'abc', current: true, main: true }]
      return []
    })
    await startLeadAuto(
      rootTeam(),
      request({
        id: 'delete-in-place',
        settings: {
          instruction: 'Delete after merge',
          merge: { destinationBranch: 'main', cleanup: 'delete' },
        },
      }),
    )
    expect(controlTeam).toHaveBeenCalledOnce()

    // Story worktree startAuto with delete saves its verified citation and prepare reuses it.
    vi.mocked(controlTeam)
      .mockReset()
      .mockResolvedValue(undefined as never)
    const deleteStory = story({
      task: null,
      title: 'Delete story',
      description: '',
      acceptance: [],
    })
    project([deleteStory], undefined, '', true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'story_list') return [deleteStory]
      if (cmd === 'git_branches') return ['main', 'dev']
      if (cmd === 'chat_teams') return { revision: '1', teams: [], runs: [] }
      return []
    })
    await startLeadAuto(
      rootTeam(),
      request({
        id: 'delete-story',
        settings: {
          story: 's1',
          newWorktree: true,
          instruction: 'Delete after merge',
          merge: { destinationBranch: 'main', cleanup: 'delete' },
        },
      }),
    )
    const savedCall = vi.mocked(controlTeam).mock.calls[0]?.[1]
    expect(savedCall).toMatchObject({ kind: 'requestState', state: 'running' })
    const savedRun = savedAutoRun((savedCall as { result?: string }).result)
    expect(savedRun?.cited).toBe('Delete after merge')
    // Re-running prepare with the saved citation works even after the conversation is cleared.
    project([deleteStory], undefined, '', false)
    const reused = await prepare(
      rootTeam(),
      request({
        settings: {
          story: 's1',
          newWorktree: true,
          instruction: 'Delete after merge',
          merge: { destinationBranch: 'main', cleanup: 'delete' },
        },
      }),
      { cited: savedRun!.cited },
    )
    expect(reused.consent).toEqual({ cited: 'Delete after merge' })

    // An in-place run after a previous delete run neither demands instruction nor logs delete.
    const simpleActions = await import('./simpleActions')
    const logSpy = vi.spyOn(simpleActions, 'logSimple')
    project(
      [],
      run({ merge: { mode: 'ask', destinationBranch: 'main', cleanup: 'delete' } }),
      '',
      true,
    )
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'git_branches') return ['main']
      if (cmd === 'git_worktrees')
        return [{ path: '/p', branch: 'main', head: 'abc', current: true, main: true }]
      return []
    })
    await expect(
      startLeadAuto(rootTeam(), request({ id: 'in-place-check', settings: { goal: 'Check' } })),
    ).resolves.toBeUndefined()
    expect(logSpy).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })
})

test('detached existing-worktree Auto start waits on busy errors with bounded merge-agent guidance', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto } = await import('./auto')
  const { WORKTREE_BUSY } = await import('../types')
  const startMock = vi.mocked(startAuto)
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams' ? { revision: '1', teams: [{ id: 't', state: 'running' }], runs: [] } : [],
  )
  project([], undefined, 'wt')
  startMock.mockRejectedValueOnce(new Error(`${WORKTREE_BUSY}: ${'x'.repeat(70 * 1024)}`))
  const own = request({ id: 'busy-1', settings: { goal: 'Queued work' } })
  await startLeadAuto(
    {
      ...team([own]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      kind: 'requestState',
      id: 'busy-1',
      state: 'waiting',
    }),
  )
  const call = vi.mocked(controlTeam).mock.calls.at(-1)?.[1] as { result: string }
  expect(new TextEncoder().encode(call.result).length).toBeLessThanOrEqual(60 * 1024)
  expect(call.result).toContain('truncated')

  // Normal merge-agent busy error keeps its guidance suffix.
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  startMock.mockRejectedValueOnce(new Error(`${WORKTREE_BUSY} by merge`))
  const own2 = request({ id: 'busy-2', settings: { goal: 'Queued work' } })
  await startLeadAuto(
    {
      ...team([own2]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own2,
  )
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      kind: 'requestState',
      id: 'busy-2',
      state: 'waiting',
      result: expect.stringContaining('Ask the user whether to stop that merge agent'),
    }),
  )
})

test('a linked detached launch saves its allocated runId', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto } = await import('./auto')
  const item = story({ title: 'Story', description: '', acceptance: [] })
  let assignedRunId = ''
  vi.mocked(startAuto).mockImplementationOnce(async (_p, _t, settings) => {
    assignedRunId = settings.runId ?? ''
    project([item], run({ runId: assignedRunId, ownershipId: assignedRunId }), 'wt')
  })
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === 'chat_teams')
      return { revision: '1', teams: [{ id: 't', state: 'running' }], runs: [] }
    if (cmd === 'story_list') return [item]
    return []
  })
  project([item], undefined, 'wt')
  const own = request({ id: 'link-err-1', settings: { story: 's1' } })
  await startLeadAuto(
    {
      ...team([own]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      kind: 'requestState',
      id: 'link-err-1',
      state: 'running',
      result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import', runId: assignedRunId }),
    }),
  )
  expect(assignedRunId).toBeTruthy()
})

test('pause, resume and stop control a pending startAuto before it starts', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto, pauseAuto, stopAuto } = await import('./auto')
  let stored = request({
    id: 'pend-1',
    state: 'running',
    settings: { goal: 'Queued' },
    result: JSON.stringify({ task: 'wt', starting: true, plannedRunId: 'plan-pend-1' }),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? { revision: '1', teams: [{ id: 't', state: 'running', requests: [stored] }], runs: [] }
      : [],
  )
  vi.mocked(controlTeam).mockImplementation(async (_t, control) => {
    if (control.kind === 'requestState' && control.id === stored.id)
      stored = { ...stored, state: control.state, result: control.result ?? null }
    return undefined as never
  })
  const t = { ...team([stored]), task: 'wt' } as ChatTeam
  expect(pendingStartRequest(t, 'pend-1')?.request.id).toBe('pend-1')
  expect(pendingStartInTask(t, 'wt')?.request.id).toBe('pend-1')

  await controlPendingStart(t, pendingStartRequest(t, 'pend-1')!, 'pause')
  expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
    id: 'pend-1',
    state: 'running',
    result: JSON.stringify({
      task: 'wt',
      starting: true,
      plannedRunId: 'plan-pend-1',
      pendingControl: 'pause',
    }),
  })

  // Resume clears pendingControl.
  const paused = { ...t, requests: [stored] }
  await controlPendingStart(paused, pendingStartRequest(paused, 'pend-1')!, 'continue')
  expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
    id: 'pend-1',
    state: 'running',
    result: JSON.stringify({ task: 'wt', starting: true, plannedRunId: 'plan-pend-1' }),
  })

  // Stop arriving while startAuto is in flight stops the run once startAuto returns.
  let releaseStart!: () => void
  let stopRunId = ''
  vi.mocked(startAuto).mockImplementationOnce(async (_p, _t, settings) => {
    stopRunId = settings.runId ?? ''
    await new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    project([], run({ runId: stopRunId, ownershipId: stopRunId }), 'wt')
  })
  vi.mocked(stopAuto).mockClear()
  vi.mocked(pauseAuto).mockClear()
  let checks = 0
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd !== 'chat_teams') return []
    checks++
    return {
      revision: '1',
      teams: [
        {
          id: 't',
          state: 'running',
          requests:
            checks >= 2
              ? [
                  {
                    ...stored,
                    id: 'pend-stop',
                    result: JSON.stringify({
                      task: 'wt',
                      starting: true,
                      plannedRunId: stopRunId,
                      pendingControl: 'stop',
                    }),
                  },
                ]
              : [],
        },
      ],
      runs: [],
    }
  })
  project([], undefined, 'wt')
  const stopping = request({ id: 'pend-stop', settings: { goal: 'Queued' } })
  await startLeadAuto(
    {
      ...team([stopping]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    stopping,
  )
  await vi.waitFor(() => expect(releaseStart).toBeDefined())
  releaseStart()
  await vi.waitFor(() =>
    expect(stopAuto).toHaveBeenCalledWith(
      'p',
      'wt',
      expect.objectContaining({ runId: stopRunId, ownershipId: stopRunId }),
      { by: 'lead' },
    ),
  )
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      id: 'pend-stop',
      state: 'failed',
      result: expect.stringContaining('Stopped by the lead while the Auto run started'),
    }),
  )
})

test('busy-worktree error preserves pendingControl pause instead of waiting', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto } = await import('./auto')
  const { WORKTREE_BUSY } = await import('../types')
  let stored = request({ id: 'busy-pause', settings: { goal: 'Queued work' } })
  vi.mocked(controlTeam).mockImplementation(async (_t, control) => {
    if (control.kind === 'requestState' && control.id === stored.id)
      stored = { ...stored, state: control.state, result: control.result ?? null }
    return undefined as never
  })
  let rejectStart!: (error: Error) => void
  vi.mocked(startAuto).mockImplementationOnce(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectStart = reject
      }),
  )
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? { revision: '1', teams: [{ id: 't', state: 'running', requests: [stored] }], runs: [] }
      : [],
  )
  project([], undefined, 'wt')
  const own = request({ id: 'busy-pause', settings: { goal: 'Queued work' } })
  await startLeadAuto(
    {
      ...team([own]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  await vi.waitFor(() => expect(rejectStart).toBeDefined())
  const pending = pendingStartRequest(team([stored]), 'busy-pause')!
  await controlPendingStart(team([stored]), pending, 'pause')
  rejectStart(new Error(`${WORKTREE_BUSY} by merge`))
  await new Promise((r) => setTimeout(r, 20))
  expect(stored.state).toBe('running')
  expect(savedAutoRun(stored.result)?.pendingControl).toBe('pause')
})

test('transient read failure after startAuto does not strip pendingControl', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto, pauseAuto } = await import('./auto')
  let stored = request({ id: 'read-fail', settings: { goal: 'Queued work' } })
  vi.mocked(controlTeam).mockImplementation(async (_t, control) => {
    if (control.kind === 'requestState' && control.id === stored.id)
      stored = { ...stored, state: control.state, result: control.result ?? null }
    return undefined as never
  })
  vi.mocked(pauseAuto).mockClear()
  let readCalls = 0
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd !== 'chat_teams') return []
    readCalls++
    if (readCalls === 2) throw new Error('temporary read failure')
    return { revision: '1', teams: [{ id: 't', state: 'running', requests: [stored] }], runs: [] }
  })
  let releaseStart!: () => void
  vi.mocked(startAuto).mockImplementationOnce(async (_p, _t, settings) => {
    await new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    project([], run({ runId: settings.runId, ownershipId: settings.runId }), 'wt')
  })
  project([], undefined, 'wt')
  const own = request({ id: 'read-fail', settings: { goal: 'Queued work' } })
  await startLeadAuto(
    {
      ...team([own]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  await vi.waitFor(() => expect(releaseStart).toBeDefined())
  stored = {
    ...stored,
    result: JSON.stringify({ ...savedAutoRun(stored.result)!, pendingControl: 'pause' }),
  }
  releaseStart()
  await vi.waitFor(() => expect(readCalls).toBeGreaterThanOrEqual(2))
  await new Promise((r) => setTimeout(r, 20))
  expect(savedAutoRun(stored.result)?.pendingControl).toBe('pause')
  expect(savedAutoRun(stored.result)?.runId).toBeUndefined()
  expect(pauseAuto).not.toHaveBeenCalled()
})

test('controlPendingStart does not clobber runId saved after pendingStartRequest ran', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { leadAutoControl } = await import('./chatWork')
  vi.mocked(leadAutoControl).mockClear()
  const stale = request({
    id: 'clobber-1',
    state: 'running',
    settings: { goal: 'Queued' },
    result: JSON.stringify({ task: 'wt', starting: true, plannedRunId: 'live-1' }),
  })
  const started = {
    ...stale,
    result: JSON.stringify({ task: 'wt', runId: 'live-1' }),
  }
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? { revision: '1', teams: [{ id: 't', state: 'running', requests: [started] }], runs: [] }
      : [],
  )
  vi.mocked(controlTeam).mockClear()
  project([], run({ runId: 'live-1', ownershipId: 'live-1', status: 'running' }), 'wt')
  const t = { ...team([stale]), task: 'wt' } as ChatTeam
  const pending = pendingStartRequest(t, 'clobber-1')!
  await expect(controlPendingStart(t, pending, 'pause')).resolves.toBe('Auto paused.')
  expect(leadAutoControl).toHaveBeenCalledExactlyOnceWith('p', 'wt', 'pause')
  // controlTeam must never overwrite `started` with the stale pending JSON.
  expect(controlTeam).not.toHaveBeenCalled()
})

test('prepare defaults resumeOnUsageReset for fresh off-screen non-story runs unless overridden', async () => {
  const { project: prevProject, activeTask: prevTask } = useStore.getState()
  try {
    useStore.setState({ project: { id: 'p' } as never, activeTask: null })
    project([], undefined, 'wt')
    const base = {
      ...team([]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam
    const defaulted = await prepare(base, request({ settings: { goal: 'Queued' } }))
    expect(defaulted.settings.resumeOnUsageReset).toBe(true)
    expect(defaulted.settings.background).toBe(true)

    const disabled = await prepare(
      base,
      request({ settings: { goal: 'Queued', resumeOnUsageReset: false } }),
    )
    expect(disabled.settings.resumeOnUsageReset).toBe(false)

    // Existing run's choice is preserved.
    project([], run({ resumeOnUsageReset: false }), 'wt')
    const kept = await prepare(base, request({ settings: { goal: 'Queued' } }))
    expect(kept.settings.resumeOnUsageReset).toBe(false)
  } finally {
    useStore.setState({ project: prevProject, activeTask: prevTask })
  }
})

describe('a followed run', () => {
  const settled = request({
    settings: {},
    state: 'failed',
    result: `The Auto run is paused: x. Tell the user why and ask whether to resume it. Only after they agree, use resumeAuto with {"request": "req"}; never resume it without asking. ${FOLLOWED}`,
    follow: { task: 'lead', ownershipId: 'own', runId: 'run' },
  })
  const reported: Partial<AutoRun> = {
    ownershipId: 'own',
    status: 'paused',
    pauseKind: 'interrupted',
    reason: 'x',
  }
  let messages: ChatTeam['messages'] = []
  beforeEach(() => {
    messages = []
  })
  /** Follow `auto` once, keeping any note it sends as the lead's messages do. */
  const follow = async (auto: Partial<AutoRun>, id = settled.id) => {
    vi.mocked(controlTeam).mockReset()
    project([], run(auto), 'lead')
    const request = { ...settled, id }
    await followLeadAuto(team([request], messages), request)
    for (const [, c] of vi.mocked(controlTeam).mock.calls)
      if (c.kind === 'note')
        messages = [
          ...messages,
          { id: `note-${c.id}`, sender: 'patchbay', text: c.text } as ChatTeam['messages'][number],
        ]
    return vi.mocked(controlTeam).mock.calls.map(([, c]) => c)
  }

  test('stays silent while its reported pause lasts', async () => {
    expect(await follow(reported)).toEqual([])
  })

  test('notes how a resume ends, once', async () => {
    const end = {
      runId: 'run2',
      ownershipId: 'own',
      status: 'waitingOnYou',
      stage: 'mergeGate',
    } as const
    expect(await follow(end)).toEqual([
      expect.objectContaining({
        kind: 'note',
        text: expect.stringContaining(
          "Update on workflow req: The Auto run is waiting for the user's merge approval.",
        ),
      }),
    ])
    expect(await follow(end)).toEqual([])
    // The merge that follows on the same runId is noted too.
    expect(await follow({ ...end, status: 'done', stage: 'done' })).toEqual([
      expect.objectContaining({ text: 'Update on workflow req: The Auto run is done.' }),
    ])
  })

  test('notes each new pause, also under the runId it reported', async () => {
    // An answered question runs on under the same runId, then a spent fix budget pauses it.
    const again: Partial<AutoRun> = {
      ...reported,
      pauseKind: 'needsUser',
      reason: 'Fix budget spent',
    }
    expect(await follow({ ...reported, status: 'running' })).toEqual([])
    expect(await follow(again)).toEqual([
      expect.objectContaining({ text: expect.stringContaining('is paused: Fix budget spent.') }),
    ])
    expect(await follow(again)).toEqual([])
    // An outcome reported before under the same runId is not noted again.
    expect(await follow(reported)).toEqual([])
    expect(
      await follow({ runId: 'run3', ownershipId: 'own', status: 'done', stage: 'done' }),
    ).toEqual([expect.objectContaining({ text: 'Update on workflow req: The Auto run is done.' })])
    const ids = messages.map((m) => m.id)
    expect(new Set(ids).size).toBe(2)
  })

  test("keeps note ids within core's limit for long request ids", async () => {
    const long = 'r'.repeat(80)
    const [note] = await follow(
      { runId: 'run2', ownershipId: 'own', status: 'done', stage: 'done' },
      long,
    )
    expect(note).toMatchObject({ kind: 'note' })
    expect(`note-${note && 'id' in note ? note.id : ''}`.length).toBeLessThanOrEqual(80)
  })

  test('waits out a stop under way, but not one that failed', async () => {
    const stopping: Partial<AutoRun> = {
      runId: 'run2',
      ownershipId: 'own',
      status: 'paused',
      stopPending: true,
      reason: 'Stopping Auto…',
    }
    vi.mocked(autoStopping).mockReturnValue(true)
    expect(await follow(stopping)).toEqual([])
    vi.mocked(autoStopping).mockReturnValue(false)
    expect(await follow({ ...stopping, reason: 'Could not finish stopping Auto. x' })).toEqual([
      // A failed stop is the user's to retry, never a pause to resume.
      expect.objectContaining({
        text: expect.stringContaining(
          "did not finish stopping: Could not finish stopping Auto. x. Tell the user; don't resume it.",
        ),
      }),
    ])
    expect(
      await follow({ ...stopping, status: 'stopped', stopPending: undefined, reason: 'Stopped' }),
    ).toEqual([expect.objectContaining({ text: expect.stringContaining('was stopped: Stopped.') })])
  })

  test('notes a pause after a resume even when its text repeats', async () => {
    expect(await follow({ ...reported, runId: 'run2', status: 'running' })).toEqual([])
    expect(await follow({ ...reported, runId: 'run2' })).toEqual([
      expect.objectContaining({
        text: settled.result && `Update on workflow req: ${settled.result}`,
      }),
    ])
    expect(await follow({ ...reported, runId: 'run2' })).toEqual([])
    expect(await follow({ ...reported, runId: 'run3' })).toHaveLength(1)
  })

  test('notes the end of the run it reported, once the user acts', async () => {
    expect(await follow({ ownershipId: 'own', status: 'failed', reason: 'Broke' })).toEqual([
      expect.objectContaining({ text: expect.stringContaining('failed: Broke.') }),
    ])
  })

  test('notes a replacement once, and nothing after an end', async () => {
    const replaced = { runId: 'next', ownershipId: 'other', status: 'done', stage: 'done' } as const
    expect(await follow(replaced)).toEqual([
      expect.objectContaining({ text: expect.stringContaining('was replaced or removed') }),
    ])
    expect(await follow(replaced)).toEqual([])
    expect(await follow({ runId: 'next2', status: 'running' })).toEqual([])
    // A run that ended may have its worktree cleaned up: that is no replacement.
    messages = []
    expect(
      await follow({ runId: 'run2', ownershipId: 'own', status: 'done', stage: 'done' }),
    ).toHaveLength(1)
    project([], undefined, 'lead')
    vi.mocked(controlTeam).mockReset()
    await followLeadAuto(team([settled], messages), settled)
    expect(controlTeam).not.toHaveBeenCalled()
    // Nor does a closed project count as one.
    vi.mocked(projectStateOf).mockReturnValue(undefined)
    await followLeadAuto(team([settled]), settled)
    expect(controlTeam).not.toHaveBeenCalled()
  })

  test('keeps a restored merge gate as the merge approval it was', async () => {
    const gate = {
      runId: 'run2',
      ownershipId: 'own',
      stage: 'mergeGate',
      reason: 'Ready to merge — approval required',
    } as const
    expect(await follow({ ...gate, status: 'waitingOnYou' })).toHaveLength(1)
    expect(await follow({ ...gate, status: 'paused', pauseKind: 'needsUser' })).toEqual([])
    // A pause at the gate for another reason is still the user's to resume.
    expect(
      await follow({
        ...gate,
        status: 'paused',
        pauseKind: 'needsUser',
        reason: 'The branch changed since review',
      }),
    ).toEqual([
      expect.objectContaining({ text: expect.stringContaining('is paused: The branch changed') }),
    ])
  })

  test('gives refreshes that overlap the same note id', async () => {
    const end = { runId: 'run2', ownershipId: 'own', status: 'done', stage: 'done' } as const
    const [first] = await follow(end)
    messages = []
    const [again] = await follow(end)
    expect(again).toEqual(first)
  })
})

test('the completed merge approval outcome names incomplete checks', () => {
  const gate = run({
    status: 'waitingOnYou',
    stage: 'mergeGate',
    reviewChecks: ['a:x'],
    validationChecks: [{ id: 'a:x', status: 'notRun' }],
  })
  expect(autoOutcome(gate, saved, 'req')?.text).toContain('a:x did not run')
})

test('settleLeadAuto preserves an already finished run when pendingControl is stop', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { stopAuto } = await import('./auto')
  vi.mocked(stopAuto).mockClear()
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  const doneRun = run({
    runId: 'done-1',
    ownershipId: 'planned-done',
    status: 'done',
    stage: 'done',
  })
  project([], doneRun, 'wt')
  const pendingStop = request({
    id: 'stop-finished',
    settings: { goal: 'Queued work' },
    result: JSON.stringify({
      task: 'wt',
      starting: true,
      plannedRunId: 'planned-done',
      pendingControl: 'stop',
    }),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? {
          revision: '1',
          teams: [{ id: 't', state: 'running', requests: [pendingStop] }],
          runs: [],
        }
      : [],
  )
  await settleLeadAuto({ ...team([pendingStop]), state: 'running' } as ChatTeam, pendingStop)
  expect(stopAuto).not.toHaveBeenCalled()
  expect(controlTeam).toHaveBeenCalledWith(expect.anything(), {
    kind: 'requestState',
    id: 'stop-finished',
    state: 'running',
    result: JSON.stringify({ task: 'wt', runId: 'planned-done' }),
  })
})

test('settleLeadAuto cancels an interrupted unstarted request when the team is stopped', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto, stopAuto } = await import('./auto')
  vi.mocked(startAuto).mockClear()
  vi.mocked(stopAuto).mockClear()
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  const pending = request({
    id: 'stopped-restart',
    settings: { goal: 'Queued work' },
    result: JSON.stringify({ task: 'wt', starting: true, plannedRunId: 'planned-stopped' }),
  })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? {
          revision: '1',
          teams: [{ id: 't', state: 'stopped', requests: [pending] }],
          runs: [],
        }
      : [],
  )
  project([], undefined, 'wt')
  await settleLeadAuto({ ...team([pending]), state: 'stopped' } as ChatTeam, pending)
  expect(startAuto).not.toHaveBeenCalled()
  expect(stopAuto).not.toHaveBeenCalled()
  expect(controlTeam).toHaveBeenCalledWith(expect.anything(), {
    kind: 'requestState',
    id: 'stopped-restart',
    state: 'failed',
    result: 'Stopped by the user with Stop work before the Auto run started.',
  })
})

test('launch does not claim a run stopped when stopAuto throws and the run stays running', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { startAuto, stopAuto } = await import('./auto')
  let releaseStart!: () => void
  let stopRunId = ''
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  vi.mocked(stopAuto).mockReset().mockRejectedValueOnce(new Error('Stop failed'))
  vi.mocked(startAuto).mockImplementationOnce(async (_p, _t, settings) => {
    stopRunId = settings.runId ?? ''
    await new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    project([], run({ runId: stopRunId, ownershipId: stopRunId, status: 'running' }), 'wt')
  })
  let checks = 0
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd !== 'chat_teams') return []
    checks++
    return {
      revision: '1',
      teams: [
        {
          id: 't',
          state: 'running',
          requests:
            checks >= 2
              ? [
                  {
                    id: 'pend-stop-fail',
                    action: 'startAuto',
                    state: 'running',
                    settings: { goal: 'Queued' },
                    result: JSON.stringify({
                      task: 'wt',
                      starting: true,
                      plannedRunId: stopRunId,
                      pendingControl: 'stop',
                    }),
                  },
                ]
              : [],
        },
      ],
      runs: [],
    }
  })
  project([], undefined, 'wt')
  const stopping = request({ id: 'pend-stop-fail', settings: { goal: 'Queued' } })
  await startLeadAuto(
    {
      ...team([stopping]),
      task: 'wt',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    stopping,
  )
  await vi.waitFor(() => expect(releaseStart).toBeDefined())
  releaseStart()
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      id: 'pend-stop-fail',
      state: 'failed',
      result: expect.stringContaining('could not be stopped'),
    }),
  )
  expect(
    String((vi.mocked(controlTeam).mock.calls.at(-1)?.[1] as { result?: string })?.result ?? ''),
  ).not.toContain('that run is stopped')
})

test('pending start helpers and controlPendingStart support queued and waiting starts', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const queued = request({
    id: 'q-1',
    state: 'queued',
    settings: { goal: 'Work', worktree: 'wt' },
    result: null,
  })
  const waiting = request({
    id: 'w-1',
    state: 'waiting',
    settings: { goal: 'Work' },
    result: 'This worktree is controlled by a merge agent.',
  })
  const freshQueued = request({
    id: 'fq-1',
    state: 'queued',
    settings: { story: 's1', newWorktree: true },
    result: null,
  })
  const t = { ...team([queued, waiting, freshQueued]), task: null } as ChatTeam
  expect(pendingStartRequest(t, 'q-1')?.task).toBe('wt')
  expect(pendingStartInTask(t, 'wt')?.request.id).toBe('q-1')
  // A queued newWorktree start must not match the project folder (`null`).
  expect(pendingStartInTask(t, null)?.request.id).toBe('w-1')

  let stored = waiting
  vi.mocked(controlTeam)
    .mockReset()
    .mockImplementation(async (_t, control) => {
      if (control.kind === 'requestState' && control.id === stored.id)
        stored = { ...stored, state: control.state, result: control.result ?? null }
      return undefined as never
    })
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? { revision: '1', teams: [{ id: 't', state: 'running', requests: [stored] }], runs: [] }
      : [],
  )
  await expect(controlPendingStart(t, pendingStartRequest(t, 'w-1')!, 'stop')).resolves.toContain(
    'canceled before it began',
  )
  expect(stored.state).toBe('failed')
  expect(stored.result).toContain('Stopped by the lead before the Auto run started')
})

test('applyLeadControl ignores pending start when runId is explicit and targets pending start after a failed run', async () => {
  const { applyLeadControl } = await import('./leadAutoControls')
  const { leadAutoControl } = await import('./chatWork')
  const { invoke } = await import('@tauri-apps/api/core')
  vi.mocked(leadAutoControl).mockReset().mockResolvedValue('Auto stopped.')
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  const failedRun = run({ runId: 'failed-1', ownershipId: 'failed-1', status: 'failed' })
  project([], failedRun, 'wt')
  const pending = request({
    id: 'pend-after-fail',
    state: 'running',
    settings: { goal: 'Retry' },
    result: JSON.stringify({ task: 'wt', starting: true, plannedRunId: 'p2' }),
  })
  const t = { ...team([pending]), task: null } as ChatTeam
  vi.mocked(invoke).mockImplementation(async (cmd) =>
    cmd === 'chat_teams'
      ? { revision: '1', teams: [{ id: 't', state: 'running', requests: [pending] }], runs: [] }
      : [],
  )
  // Explicit runId targeting the failed run must not redirect to the pending start.
  await applyLeadControl(t, 'wt', {
    id: 'stop-explicit',
    action: 'stopAuto',
    settings: { runId: 'failed-1' },
    state: 'starting',
    result: null,
  })
  expect(leadAutoControl).toHaveBeenCalledWith('p', 'wt', 'stop')

  // Without runId or request, stopping a worktree with a failed run targets the pending start.
  vi.mocked(leadAutoControl).mockClear()
  const message = await applyLeadControl(t, 'wt', {
    id: 'stop-pending',
    action: 'stopAuto',
    settings: {},
    state: 'starting',
    result: null,
  })
  expect(leadAutoControl).not.toHaveBeenCalled()
  expect(message).toContain('Auto start canceled')
})

test('storyWorktree checks pending starts across teams before creating a worktree', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const tasks = await import('./tasks')
  const createSpy = vi
    .spyOn(tasks, 'createBackgroundTask')
    .mockRejectedValue(new Error('should not run'))
  const s1 = story({
    id: 's1',
    kind: 'story',
    task: null,
    title: 'One',
    description: '',
    acceptance: [],
  })
  const s2 = story({
    id: 's2',
    kind: 'story',
    task: null,
    title: 'Two',
    description: '',
    acceptance: [],
  })
  let calls = 0
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === 'story_list') return [s1, s2]
    if (cmd === 'git_branches') return ['main']
    if (cmd === 'chat_teams') {
      calls++
      // Second check runs inside storyWorktree after startLeadAuto passed.
      return {
        revision: String(calls),
        teams:
          calls >= 2
            ? [
                {
                  id: 't',
                  state: 'running',
                  requests: [
                    {
                      id: 'other-req',
                      action: 'startAuto',
                      state: 'waiting',
                      settings: { stories: ['s1', 's2'], newWorktree: true },
                      result: null,
                    },
                  ],
                },
              ]
            : [{ id: 't', state: 'running', requests: [] }],
        runs: [],
      }
    }
    return []
  })
  project([s1, s2], undefined, 'lead', true)
  const own = request({
    id: 'grouped-fail',
    settings: { stories: ['s1', 's2'], newWorktree: true },
  })
  await startLeadAuto(
    {
      ...team([own]),
      task: 'lead',
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  await vi.waitFor(() =>
    expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
      kind: 'requestState',
      id: 'grouped-fail',
      state: 'failed',
    }),
  )
  const result = String(
    (vi.mocked(controlTeam).mock.calls.at(-1)?.[1] as { result?: string })?.result ?? '',
  )
  expect(result).toContain('Worktree for stories s1, s2 could not be created')
  expect(result).toContain('The stories are back in their previous state')
  expect(result).not.toContain('backlog again')
  expect(createSpy).not.toHaveBeenCalled()
  createSpy.mockRestore()
})
