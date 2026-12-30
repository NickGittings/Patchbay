import { beforeEach, describe, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('../store', async (original) => ({
  ...(await original<typeof import('../store')>()),
  projectStateOf: vi.fn(),
}))
vi.mock('./auto', () => ({ autoStopping: vi.fn(() => false), startAuto: vi.fn() }))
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
  followLeadAuto,
  freeBranch,
  leadAutoTask,
  newWorktreeSettings,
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
  vi.mocked(controlTeam).mockReset()
  useStore.setState({ devices: [], agentRoles: {} })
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
  vi.mocked(controlTeam).mockReset()
  project([], run({ runId: 'new', ownershipId: 'new', status: 'done', stage: 'done' }), 'lead')
  await settleLeadAuto(team([own]), own)
  expect(vi.mocked(controlTeam).mock.calls[0]?.[1]).toMatchObject({
    result: expect.stringContaining('replaced or removed'),
  })
})

test('paused work still adopts a run that started, but launches nothing', async () => {
  const own = request({ result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import' }) })
  const paused = { ...team([own]), state: 'paused' } as ChatTeam
  project([], run({ runId: 'run' }))
  await settleLeadAuto(paused, own)
  expect(vi.mocked(controlTeam).mock.calls[0]?.[1]).toMatchObject({
    kind: 'requestState',
    state: 'running',
    result: JSON.stringify({ task: 'wt', story: 's1', branch: 'import', runId: 'run' }),
  })
  vi.mocked(controlTeam).mockReset()
  project([])
  await settleLeadAuto(paused, own)
  expect(controlTeam).not.toHaveBeenCalled()
})

test('a started run is saved by its first runId, whatever runId it reached meanwhile', async () => {
  // A skip while the start settled already moved the run on to run2.
  project([], run({ runId: 'run2', ownershipId: 'run' }), 'lead')
  const own = request({ settings: {} })
  await startLeadAuto(
    {
      ...team([own]),
      checkpoint: { goal: 'Ship it' },
      lead: { preset: { id: 'claude' } },
    } as unknown as ChatTeam,
    own,
  )
  expect(vi.mocked(controlTeam).mock.calls.at(-1)?.[1]).toMatchObject({
    kind: 'requestState',
    result: JSON.stringify({ task: 'lead', runId: 'run' }),
  })
})

test('startLeadAuto enables background for an off-screen worktree unless overridden', async () => {
  const { startAuto } = await import('./auto')
  const { project: prevProject, activeTask: prevTask } = useStore.getState()
  const startMock = vi.mocked(startAuto)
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
    await startLeadAuto(lead('wt'), request({ settings: { goal: 'Queued work' } }))
    expect(startMock).toHaveBeenCalledWith(
      'p',
      'wt',
      expect.objectContaining({ goal: 'Queued work', background: true }),
    )

    // An explicit background: false is preserved.
    startMock.mockClear()
    await startLeadAuto(
      lead('wt'),
      request({ settings: { goal: 'Foreground only', background: false } }),
    )
    expect(startMock).toHaveBeenCalledWith(
      'p',
      'wt',
      expect.objectContaining({ goal: 'Foreground only', background: false }),
    )

    // When the target worktree is on screen, background is not forced on.
    useStore.setState({ project: { id: 'p' } as never, activeTask: 'wt' })
    project([], undefined, 'wt')
    startMock.mockClear()
    await startLeadAuto(lead('wt'), request({ settings: { goal: 'Visible work' } }))
    expect(startMock).toHaveBeenCalledWith(
      'p',
      'wt',
      expect.objectContaining({ goal: 'Visible work', background: undefined }),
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
    const shipStory = story({ title: 'Ship', description: '', acceptance: [] })
    vi.mocked(invoke).mockImplementation(async (cmd) => (cmd === 'story_list' ? [shipStory] : []))
    const explicitPrev = run({
      overrides: { maxRounds: 6, severityFloor: 'critical', validate: false },
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    project([shipStory], explicitPrev, 'lead', true)
    const freshSettings = (await prepared({ story: 's1', newWorktree: true })).settings
    expect(freshSettings.overrides).toBeUndefined()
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
    const shipStory = story({ title: 'Ship', description: '', acceptance: [] })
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
    const shipStory = story({ title: 'Ship', description: '', acceptance: [] })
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
        settings: {
          instruction: 'Delete after merge',
          merge: { destinationBranch: 'main', cleanup: 'delete' },
        },
      }),
    )
    expect(controlTeam).toHaveBeenCalledOnce()

    // Story worktree startAuto with delete saves its verified citation and prepare reuses it.
    vi.mocked(controlTeam).mockReset()
    const deleteStory = story({ title: 'Delete story', description: '', acceptance: [] })
    project([deleteStory], undefined, '', true)
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === 'story_list') return [deleteStory]
      if (cmd === 'git_branches') return ['main', 'dev']
      return []
    })
    await startLeadAuto(
      rootTeam(),
      request({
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
      startLeadAuto(rootTeam(), request({ settings: { goal: 'Check' } })),
    ).resolves.toBeUndefined()
    expect(logSpy).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })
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
