import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { SessionState } from '../types'

vi.mock('../store', async () => {
  const { create } = await import('zustand')
  return {
    useStore: create(() => ({
      projects: { p: {} },
      sessions: {},
      serviceConnected: true,
      workspaceSettings: {},
      setMessage: vi.fn(),
    })),
  }
})
vi.mock('./ipc', () => ({
  terminalAttach: vi.fn(async () => {}),
  terminalDetach: vi.fn(async () => {}),
  terminalPrompt: vi.fn(async () => {}),
}))
vi.mock('./terminals', () => ({ hasVisibleTerminal: () => false }))
vi.mock('./simpleActions', () => ({ logSimple: vi.fn() }))
vi.mock('./simpleReplies', () => ({ persistReplies: vi.fn() }))

import { useStore } from '../store'
import { terminalAttach, terminalDetach, terminalPrompt } from './ipc'
import {
  cancelQueued,
  enqueuePrompt,
  flushQueued,
  followQueuedPrompts,
  sendableNow,
  sendNowOffered,
} from './simpleQueue'
import { appendDraft, simpleKey, useSimpleUi } from './simpleUi'
import {
  clearUnconfirmedSubmission,
  FORCED_SETTLE_MS,
  lastSubmission,
  promptReady,
  sendToSession,
  transmittedText,
} from './simpleComposer'
import { logSimple } from './simpleActions'

const key = simpleKey('p', 't')
let sid: string
let serial = 0
let stop: (() => void) | undefined
const session = (state = 'working', generation = 1): SessionState =>
  ({
    running: true,
    generation,
    status: {
      agent: {
        state,
        provider: 'codex',
        turnId: 'turn',
        authoritative: true,
        sinceMs: Date.now() + 1000,
      },
    },
  }) as SessionState
const update = (state: SessionState) => useStore.setState({ sessions: { [sid]: state } })
const queue = () =>
  useSimpleUi.getState().patch(key, {
    queued: {
      sessionId: sid,
      generation: 1,
      text: 'follow  up',
      draft: 'follow @app up',
      mentions: [{ id: 'app', token: '@app', start: 7, end: 11 }],
      stage: 'build',
      atMs: 1,
    },
  })
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(terminalAttach).mockResolvedValue(undefined)
  vi.mocked(terminalPrompt).mockResolvedValue(undefined)
  sid = `queue-${++serial}`
  useSimpleUi.setState({ worktrees: {} })
  useStore.setState(useStore.getInitialState(), true)
  update(session())
})
afterEach(() => {
  stop?.()
  stop = undefined
})

test('waits during work and permission dialogs, then flushes once on ready even in another worktree', async () => {
  stop = followQueuedPrompts()
  queue()
  expect(terminalPrompt).not.toHaveBeenCalled()
  update(session('needsInput'))
  expect(terminalPrompt).not.toHaveBeenCalled()
  useStore.setState({ activeTask: 'other' })
  update(session('idle'))
  await vi.waitFor(() =>
    expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(sid, 1, 'follow  up', false),
  )
  await vi.waitFor(() =>
    expect(logSimple).toHaveBeenCalledWith(
      'p',
      't',
      expect.objectContaining({
        kind: 'prompt',
        stage: 'build',
        text: 'follow  up',
        mentions: ['app'],
      }),
    ),
  )
  update(session('review'))
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  expect(useSimpleUi.getState().worktrees[key].queued).toBeUndefined()
})

test.each(['generation', 'stopped'] as const)(
  '%s returns queued text to the draft with an error',
  (reason) => {
    stop = followQueuedPrompts()
    useSimpleUi.getState().patch(key, { draft: 'new draft' })
    queue()
    update(reason === 'generation' ? session('idle', 2) : { ...session(), running: false })
    expect(useSimpleUi.getState().worktrees[key]).toMatchObject({
      draft: 'new draft\n\nfollow @app up',
      queued: undefined,
    })
    expect(useStore.getState().setMessage).toHaveBeenCalledWith(
      reason === 'generation'
        ? 'The agent restarted; your queued message was kept as a draft'
        : 'The agent exited; your queued message was kept as a draft',
      undefined,
      undefined,
      'error',
    )
    expect(terminalPrompt).not.toHaveBeenCalled()
  },
)

test('a failed or uncertain write returns the draft and is never retried', async () => {
  vi.mocked(terminalPrompt).mockRejectedValue(new Error('uncertain write'))
  stop = followQueuedPrompts()
  queue()
  update(session('idle'))
  await vi.waitFor(() =>
    expect(useStore.getState().setMessage).toHaveBeenCalledWith(
      'uncertain write',
      undefined,
      undefined,
      'error',
    ),
  )
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('follow @app up')
  expect(useSimpleUi.getState().worktrees[key].mentions).toEqual([
    { id: 'app', token: '@app', start: 7, end: 11 },
  ])
  update(session('review'))
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
})

test('cancel appends to an existing draft; force refuses dialogs and sends mid-turn otherwise', async () => {
  queue()
  useSimpleUi.getState().patch(key, { draft: 'draft' })
  cancelQueued(key)
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('draft\n\nfollow @app up')
  expect(useSimpleUi.getState().worktrees[key].mentions).toEqual([
    { id: 'app', token: '@app', start: 14, end: 18 },
  ])
  queue()
  update(session('needsInput'))
  await flushQueued(key, true)
  expect(terminalPrompt).not.toHaveBeenCalled()
  // A Codex approval in its grace reads as working, and an Esc leaves the turn unconfirmed.
  for (const agent of [{ approvalPending: true }, { authoritative: false }]) {
    const pending = session('working')
    Object.assign(pending.status!.agent!, agent)
    update(pending)
    await flushQueued(key, true)
    expect(terminalPrompt).not.toHaveBeenCalled()
  }
  update(session('working'))
  await flushQueued(key, true)
  expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(sid, 1, 'follow  up', true)
})

test('restoring a combined queue retains scope tokens in both drafts and can send them again', () => {
  queue()
  const queued = useSimpleUi.getState().worktrees[key].queued!
  const combined = appendDraft(queued, {
    draft: '@lib again',
    mentions: [{ id: 'lib', token: '@lib', start: 0, end: 4 }],
  })
  useSimpleUi.getState().patch(key, {
    draft: '@root draft',
    mentions: [{ id: 'root', token: '@root', start: 0, end: 5 }],
    queued: { ...queued, ...combined },
  })
  cancelQueued(key)
  const restored = useSimpleUi.getState().worktrees[key]
  expect(restored.draft).toBe('@root draft\n\nfollow @app up\n\n@lib again')
  expect(restored.mentions.map((m) => m.id)).toEqual(['root', 'app', 'lib'])
  for (const m of restored.mentions) expect(restored.draft.slice(m.start, m.end)).toBe(m.token)
  expect(transmittedText(restored.draft, restored.mentions)).toBe(' draft\n\nfollow  up\n\n again')
})

test('a refused queued delivery reports the draft retention message once', async () => {
  vi.mocked(terminalPrompt).mockRejectedValue(
    new Error('The agent is not at a ready prompt. Your draft was kept.'),
  )
  queue()
  update(session('idle'))
  await flushQueued(key)
  expect(useStore.getState().setMessage).toHaveBeenCalledExactlyOnceWith(
    'The agent is not at a ready prompt. Your draft was kept.',
    undefined,
    undefined,
    'error',
  )
})

test('a disconnected service waits and flushes when it reconnects', async () => {
  useStore.setState({ serviceConnected: false })
  update(session('idle'))
  stop = followQueuedPrompts()
  queue()
  expect(terminalPrompt).not.toHaveBeenCalled()
  useStore.setState({ serviceConnected: true })
  await vi.waitFor(() => expect(terminalPrompt).toHaveBeenCalledTimes(1))
})

test('a momentarily missing session keeps its queue and sends after reconciliation', async () => {
  queue()
  useStore.setState({ sessions: {} })
  await flushQueued(key)
  expect(useSimpleUi.getState().worktrees[key].queued).toBeDefined()
  expect(useStore.getState().setMessage).not.toHaveBeenCalled()
  update(session('idle'))
  await flushQueued(key)
  expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(sid, 1, 'follow  up', false)
})

test('Send anyway appends the new draft after the message already queued', async () => {
  queue()
  enqueuePrompt(key, {
    sessionId: sid,
    generation: 1,
    text: 'step 2',
    draft: 'step 2',
    mentions: [],
    stage: 'build',
    atMs: 2,
  })
  await flushQueued(key, true)
  expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(sid, 1, 'follow  up\n\nstep 2', true)
})

test('a command is never queued or merged with a queued message', () => {
  const prompt = (draft: string) => ({
    sessionId: sid,
    generation: 1,
    text: draft,
    draft,
    mentions: [],
    stage: 'build' as const,
    atMs: 2,
  })
  expect(() => enqueuePrompt(key, prompt('/compact'))).toThrow('Commands are not queued')
  expect(useSimpleUi.getState().worktrees[key]?.queued).toBeUndefined()
  enqueuePrompt(key, prompt('note: keep auth'))
  expect(() => enqueuePrompt(key, prompt('/compact'))).toThrow('Commands are not queued')
  expect(useSimpleUi.getState().worktrees[key].queued?.text).toBe('note: keep auth')
})

test('a flush during composer delivery leaves its draft alone and follows delivery completion', async () => {
  update(session('idle'))
  let finish!: () => void
  vi.mocked(terminalPrompt).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  )
  useSimpleUi.getState().patch(key, { draft: 'sent draft' })
  const delivery = sendToSession({
    projectId: 'p',
    task: 't',
    sid,
    generation: 1,
    text: 'sent draft',
    mentions: [],
    stage: 'build',
  })
  await vi.waitFor(() => expect(terminalPrompt).toHaveBeenCalledOnce())
  stop = followQueuedPrompts()
  queue()
  update(session('review'))
  await flushQueued(key)
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('sent draft')
  expect(useSimpleUi.getState().worktrees[key].queued).toBeDefined()
  finish()
  await delivery
  if (useSimpleUi.getState().worktrees[key].draft === 'sent draft')
    useSimpleUi.getState().patch(key, { draft: '', mentions: [] })
  await vi.waitFor(() => expect(terminalPrompt).toHaveBeenCalledTimes(2))
  expect(useSimpleUi.getState().worktrees[key].draft).toBe('')
})

test('the interrupted turn Stop does not release a queue after a forced send', async () => {
  const now = Date.now()
  await sendToSession({
    projectId: 'p',
    task: 't',
    sid,
    generation: 1,
    text: 'forced',
    mentions: [],
    stage: 'build',
    force: true,
  })
  stop = followQueuedPrompts()
  queue()
  update(session('review'))
  await flushQueued(key)
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  const next = session('working')
  next.status!.agent!.turnId = 'next'
  next.status!.agent!.sinceMs = now + 2000
  update(next)
  expect(terminalPrompt).toHaveBeenCalledTimes(1)
  update({
    ...next,
    status: {
      ...next.status!,
      agent: { ...next.status!.agent!, state: 'review', sinceMs: now + 3000 },
    },
  })
  await vi.waitFor(() => expect(terminalPrompt).toHaveBeenCalledTimes(2))
})

test('a forced message steered into its turn releases the queue once that turn has settled', async () => {
  vi.useFakeTimers()
  try {
    await sendToSession({
      projectId: 'p',
      task: 't',
      sid,
      generation: 1,
      text: 'forced',
      mentions: [],
      stage: 'build',
      force: true,
    })
    stop = followQueuedPrompts()
    queue()
    // Codex ends the same turn: no later hook reports a new one.
    const stopped = session('review')
    update(stopped)
    await flushQueued(key)
    expect(terminalPrompt).toHaveBeenCalledTimes(1)
    const settled = stopped.status!.agent!.sinceMs + FORCED_SETTLE_MS - Date.now()
    await vi.advanceTimersByTimeAsync(settled - 1)
    expect(terminalPrompt).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(terminalPrompt).toHaveBeenCalledTimes(2)
    expect(useSimpleUi.getState().worktrees[key].queued).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

test('queued chat waits while Auto controls its workspace, then follows its original agent', async () => {
  const { useStore: store } = await import('../store')
  store.setState({
    project: { id: 'p' },
    activeTask: 't',
    auto: { status: 'running' },
  } as never)
  queue()
  update(session('idle'))
  await flushQueued(key)
  expect(terminalPrompt).not.toHaveBeenCalled()
  store.setState({ auto: { status: 'paused' } } as never)
  await flushQueued(key)
  expect(terminalPrompt).toHaveBeenCalledWith(sid, 1, 'follow  up', false)
  store.setState({ project: null, auto: null } as never)
})

test('pausing Auto in a background task releases its queued prompt without a session update', async () => {
  const setAuto = (status: string) =>
    useStore.setState({
      project: { id: 'p' },
      activeTask: 'other',
      taskWorkspaces: { t: { auto: { status } } },
    } as never)
  setAuto('running')
  update(session('idle'))
  stop = followQueuedPrompts()
  queue()
  expect(terminalPrompt).not.toHaveBeenCalled()
  setAuto('paused')
  await vi.waitFor(() =>
    expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(sid, 1, 'follow  up', false),
  )
})

test.each([
  ['active', false],
  ['active', true],
  ['background task', false],
  ['background task', true],
  ['background project', false],
  ['background project', true],
] as const)(
  'Auto starting during attachment blocks %s queue delivery (force=%s)',
  async (scope, force) => {
    const workspace = { activeTask: 't', auto: { status: 'paused' } }
    const setWorkspace = (status: string) => {
      const next = { ...workspace, auto: { status } }
      useStore.setState(
        (scope === 'active'
          ? { project: { id: 'p' }, ...next }
          : scope === 'background task'
            ? { project: { id: 'p' }, activeTask: 'other', taskWorkspaces: { t: next } }
            : { project: { id: 'other' }, projects: { p: { state: next } } }) as never,
      )
    }
    setWorkspace('paused')
    update(session(force ? 'working' : 'idle'))
    queue()
    let attached!: () => void
    vi.mocked(terminalAttach).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          attached = resolve
        }),
    )
    const delivery = flushQueued(key, force)
    expect(terminalAttach).toHaveBeenCalledExactlyOnceWith(sid, true)
    setWorkspace('running')
    attached()
    await delivery
    expect(terminalPrompt).not.toHaveBeenCalled()
    expect(terminalDetach).toHaveBeenCalledExactlyOnceWith(sid)
    expect(logSimple).not.toHaveBeenCalled()
    expect(useSimpleUi.getState().worktrees[key]).toMatchObject({
      queued: undefined,
      pendingAction: false,
      draft: 'follow @app up',
      mentions: [{ id: 'app', token: '@app', start: 7, end: 11 }],
    })
    expect(useStore.getState().setMessage).toHaveBeenCalledExactlyOnceWith(
      'Auto took control of this workspace. Your queued message was kept as a draft.',
      undefined,
      undefined,
      'error',
    )
  },
)

test('a lead queue remains deliverable while Auto runs in its worktree', async () => {
  const { useChatTeams } = await import('./chatTeams')
  useChatTeams.setState({ teams: { p: [{ task: 't', lead: { sessionId: sid } }] as never } })
  useStore.setState({ project: { id: 'p' }, activeTask: 't', auto: { status: 'running' } } as never)
  update(session('idle'))
  queue()
  await flushQueued(key)
  expect(terminalPrompt).toHaveBeenCalledOnce()
  useChatTeams.setState({ teams: {} })
})

test('queued user messages wait until recovery delivery finishes its turn', async () => {
  const { useChatTeams } = await import('./chatTeams')
  useChatTeams.setState({
    teams: { p: [{ task: 't', lead: { sessionId: sid }, recovery: true, messages: [] }] as never },
  })
  update(session('idle'))
  queue()
  await flushQueued(key)
  expect(terminalPrompt).not.toHaveBeenCalled()
  expect(useSimpleUi.getState().worktrees[key].queued).toBeDefined()
  const readySince = useStore.getState().sessions[sid].status!.agent!.sinceMs
  useChatTeams.setState({
    teams: {
      p: [
        {
          task: 't',
          lead: { sessionId: sid },
          recovery: false,
          messages: [],
          deliveries: [{ recipient: 'lead', generation: 1, readySince }],
        },
      ] as never,
    },
  })
  await flushQueued(key)
  expect(terminalPrompt).not.toHaveBeenCalled()
  const next = session('idle')
  next.status!.agent!.sinceMs = readySince + 1
  update(next)
  await flushQueued(key)
  expect(terminalPrompt).toHaveBeenCalledOnce()
  useChatTeams.setState({ teams: {} })
})

test('resolving an uncertain send lets the queue use the same ready prompt', async () => {
  const idle = session('idle')
  idle.status!.agent!.sinceMs = 1
  update(idle)
  queue()
  vi.mocked(terminalPrompt).mockRejectedValueOnce({
    message: 'Lost acknowledgement',
    uncertain: true,
  })
  await flushQueued(key)
  expect(useSimpleUi.getState().worktrees[key]).toMatchObject({
    draft: 'follow @app up',
    unconfirmed: { sessionId: sid, generation: 1, text: 'follow  up' },
  })
  queue()
  await flushQueued(key)
  expect(terminalPrompt).toHaveBeenCalledOnce()
  expect(useSimpleUi.getState().worktrees[key].queued).toBeDefined()
  expect(promptReady(idle, lastSubmission(sid, 1))).toBe(false)

  stop = followQueuedPrompts()
  const { unconfirmed } = useSimpleUi.getState().worktrees[key]
  clearUnconfirmedSubmission({ ...unconfirmed!, generation: 0 })
  expect(lastSubmission(sid, 1)).toBeDefined()
  clearUnconfirmedSubmission(unconfirmed!)
  expect(promptReady(idle, lastSubmission(sid, 1))).toBe(true)
  useSimpleUi.getState().patch(key, { unconfirmed: undefined })
  await vi.waitFor(() => expect(terminalPrompt).toHaveBeenCalledTimes(2))
  expect(useSimpleUi.getState().worktrees[key].queued).toBeUndefined()
})

test('a limit-stopped agent keeps its queue until the user forces delivery', async () => {
  stop = followQueuedPrompts()
  queue()
  const limited = session('idle')
  limited.status!.agent!.limitStoppedMs = 5
  update(limited)
  await flushQueued(key)
  expect(terminalPrompt).not.toHaveBeenCalled()
  const queued = useSimpleUi.getState().worktrees[key]?.queued
  expect(queued).toBeDefined()
  // Send now is how the user reaches that forced delivery.
  expect(sendableNow(queued!, limited)).toBe(true)
  expect(sendableNow(queued!, session('idle'))).toBe(false)
  await flushQueued(key, true)
  expect(terminalPrompt).toHaveBeenCalledExactlyOnceWith(sid, 1, 'follow  up', true)
})

test('Send now is offered only to an agent that can take it', () => {
  const claude = session('working')
  claude.status!.agent!.provider = 'claude'
  expect(sendNowOffered(session('working'))).toBe(true)
  expect(sendNowOffered(claude)).toBe(false)
  claude.status!.agent!.limitStoppedMs = 5
  expect(sendNowOffered(claude)).toBe(true)
  expect(sendNowOffered(undefined)).toBe(false)
})

test('queued prompt is not flushed for a project not open in this window', async () => {
  stop = followQueuedPrompts()
  useStore.setState({ projects: {} })
  queue()
  update(session('idle'))
  await flushQueued(key)
  expect(terminalPrompt).not.toHaveBeenCalled()
  expect(useSimpleUi.getState().worktrees[key]?.queued).toBeDefined()
  useStore.setState({ projects: { p: {} as never } })
})

test('queued prompt is not flushed while its project is transferring and tracks active flushes', async () => {
  const { transferring } = await import('./mainWindow')
  const { flushingProject } = await import('./simpleQueue')
  stop = followQueuedPrompts()
  transferring.add('p')
  try {
    queue()
    update(session('idle'))
    await flushQueued(key, true)
    expect(terminalPrompt).not.toHaveBeenCalled()
    expect(useSimpleUi.getState().worktrees[key]?.queued).toBeDefined()
  } finally {
    transferring.delete('p')
  }
  let release!: () => void
  vi.mocked(terminalPrompt).mockImplementationOnce(
    () => new Promise<void>((resolve) => (release = resolve)),
  )
  const pending = flushQueued(key)
  await vi.waitFor(() => expect(release).toBeDefined())
  expect(flushingProject('p')).toBe(true)
  release()
  await pending
  expect(flushingProject('p')).toBe(false)
})
