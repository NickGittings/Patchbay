vi.mock('./providerAuth', () => ({
  requireProviderAuth: vi.fn(async () => {}),
  requireDeviceAuth: vi.fn(async () => {}),
  ProviderSetupRequired: class extends Error {},
}))
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import {
  MAP_SCOPE,
  MAP_AGENT_TERMINAL,
  STACK_AGENT_TERMINAL,
  PLAN_SCOPE,
  TASK_ROOT_SCOPE,
  WORKER_SCOPE,
  sessionId,
  REVIEW_SCOPE,
  type Project,
  type SessionRecord,
  type SessionState,
  type TerminalSnapshot,
} from '../types'
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({ connected: true, instanceId: 'test' })),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('./ipc', () => ({
  worktreeReservations: vi.fn(async () => []),
  sessionsList: vi.fn(async () => []),
  sessionForget: vi.fn(async () => {}),
  sessionResume: vi.fn(async () => ''),
  terminalStart: vi.fn(async () => ''),
  terminalStop: vi.fn(async () => {}),
  buildControl: vi.fn(async () => null),
  serviceRetire: vi.fn(async () => {}),
  terminalSnapshot: vi.fn(async () => null),
  terminalCloseGuard: vi.fn(async () => 'lease'),
  releaseMapEdit: vi.fn(async () => {}),
  onInputFailure: vi.fn(async () => () => {}),
  onTerminalEvent: vi.fn(async () => () => {}),
  planStart: vi.fn(),
  mapAgentStart: vi.fn(async () => ''),
  stackAgentStart: vi.fn(async () => ''),
  taskRootStart: vi.fn(),
  extensionTerminalRun: vi.fn(),
  worktreeSetup: vi.fn(async () => null),
}))
vi.mock('../extensions/host', () => ({ executeExtensionCommand: vi.fn() }))
vi.mock('./planDrafts', () => ({ savePlanDraft: vi.fn(async () => {}) }))
vi.mock('./windows', () => ({ showsSession: vi.fn() }))
vi.mock('./git', () => ({ requestGitRefresh: vi.fn() }))
vi.mock('./terminals', () => ({
  inputFailure: vi.fn(),
  disposeAll: vi.fn(),
  disposeTerminal: vi.fn(),
  hasTerminal: vi.fn(() => false),
  hasTerminalHost: vi.fn(() => false),
  terminalIds: vi.fn(() => [] as string[]),
  markOutputGeneration: vi.fn(),
  replayOutput: vi.fn(),
  requestRedraw: vi.fn(),
  restoreModes: vi.fn(),
  restoreOutput: vi.fn(),
  writeNote: vi.fn(),
  writeOutput: vi.fn(),
}))
const ipc = await import('./ipc')
const { setModel } = await import('./agentModels')
const { useChatTeams } = await import('./chatTeams')
const terminals = await import('./terminals')
const { showsSession } = await import('./windows')
const { savePlanDraft } = await import('./planDrafts')
const {
  closeSession,
  discardFinished,
  forgetFinished,
  closeTerminal,
  removeTaskTerminal,
  finishForgettingSession,
  forgetSession,
  handleTerminalEvent,
  hydrateSession,
  sessionGeneration,
  startTerminal,
  startMapAgent,
  mapPresetId,
  restartTerminal,
  resetSessions,
  retireOlderService,
  withoutForgotten,
} = await import('./sessions')
const project: Project = {
  schemaVersion: 4,
  projectId: 'p',
  root: '/p',
  name: 'P',
  links: [],
  components: [
    {
      id: 'web',
      name: 'Web',
      path: '.',
      kind: 'app',
      notes: '',
      position: { x: 0, y: 0 },
      terminals: [{ id: 'dev', name: 'Dev', command: 'cat', kind: 'task' }],
    },
  ],
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(terminals.hasTerminal).mockReturnValue(false)
  vi.mocked(terminals.hasTerminalHost).mockReturnValue(false)
  vi.mocked(ipc.terminalStart).mockResolvedValue('')
  vi.mocked(ipc.terminalStop).mockResolvedValue(undefined)
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue(null)
  vi.mocked(ipc.sessionsList).mockResolvedValue([])
  resetSessions(0)
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject(project)
  useStore.setState({ serviceConnected: true })
  useChatTeams.setState({ teams: { p: [] }, runs: { p: [] } })
  vi.mocked(terminals.disposeTerminal).mockClear()
})
afterEach(() => vi.useRealTimers())
const hasTerminal = () => useStore.getState().nodes[0].data.terminals.length === 1

test('startup failure details survive until session reconciliation succeeds', async () => {
  vi.useFakeTimers()
  const { listen } = await import('@tauri-apps/api/event')
  const { invoke } = await import('@tauri-apps/api/core')
  const { listenForTerminals, reconcileSessions } = await import('./sessions')
  await listenForTerminals()
  const handler = vi.mocked(listen).mock.calls.find(([event]) => event === 'patchbay://service')![1]
  const startup = {
    message: 'History is invalid',
    damage: { file: 'sessions.json', reason: 'invalid', previousMs: null },
  }
  handler({
    event: 'patchbay://service',
    id: 0,
    payload: { connected: false, issue: 'startupFailed', startup },
  })
  expect(useStore.getState().serviceStartup).toEqual(startup)
  // A window that missed the event reads it from the status.
  useStore.setState({ serviceIssue: undefined, serviceStartup: undefined })
  vi.mocked(invoke).mockResolvedValueOnce({
    connected: false,
    instanceId: '',
    issue: 'startupFailed',
    startup,
  })
  await reconcileSessions()
  expect(useStore.getState().serviceIssue).toBe('startupFailed')
  expect(useStore.getState().serviceStartup).toEqual(startup)
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  try {
    await reconcileSessions()
    expect(useStore.getState().serviceStartup).toBeUndefined()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('close stops every worktree copy, including records unknown to this window', async () => {
  const own = sessionId('web', 'dev', null, 'p')
  const task = sessionId('web', 'dev', 'task', 'p')
  const foreign = sessionId('web', 'dev', null, 'other')
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    { id: 'unhydrated', metadata: { projectId: 'p', componentId: 'web', terminalId: 'dev' } },
  ] as Awaited<ReturnType<typeof ipc.sessionsList>>)
  useStore.setState({ activeSession: task, revealed: { componentId: 'web', sid: task } })
  expect(await closeTerminal('web', 'dev')).toBe(true)
  const stopped = vi.mocked(ipc.terminalStop).mock.calls.map(([sid]) => sid)
  expect(stopped).toEqual(expect.arrayContaining([own, task, 'unhydrated']))
  expect(stopped).not.toContain(foreign)
  expect(vi.mocked(terminals.disposeTerminal).mock.calls.flat()).toEqual(
    expect.arrayContaining([own, task]),
  )
  expect(terminals.disposeTerminal).not.toHaveBeenCalledWith(foreign)
  expect(hasTerminal()).toBe(false)
  expect(useStore.getState().activeSession).toBeNull()
  expect(useStore.getState().revealed).toBeNull()
  expect(ipc.releaseMapEdit).toHaveBeenCalledWith('p', 'lease')
})
test('close waits for a spawn without a started event, then stops it', async () => {
  const spawn = deferred()
  vi.mocked(ipc.terminalStart).mockImplementationOnce(async () => {
    await spawn.promise
    return ''
  })
  const start = startTerminal('web', 'dev')
  await vi.waitFor(() => expect(ipc.terminalStart).toHaveBeenCalled())
  const close = closeTerminal('web', 'dev')
  await startTerminal('web', 'dev', 'new-task')
  expect(ipc.terminalStart).toHaveBeenCalledTimes(1)
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(hasTerminal()).toBe(true)
  spawn.resolve()
  await start
  expect(await close).toBe(true)
  expect(ipc.terminalStop).toHaveBeenCalledWith(sessionId('web', 'dev', null, 'p'))
})
test.each(['preparing', 'stopped'] as const)(
  'close cancels an agent waiting for %s setup',
  async (status) => {
    vi.useFakeTimers()
    const setup = { command: 'install', status, attempt: 1 }
    useStore.setState({
      activeTask: 'task',
      tasks: [
        {
          id: 'task',
          title: 'Task',
          worktree: '/task',
          components: [],
          notes: '',
          createdMs: 1,
          missing: false,
          current: false,
          setup,
        },
      ],
    })
    const terminalId = useStore.getState().addRootTerminal(agent)
    vi.mocked(ipc.worktreeSetup).mockResolvedValue(setup)
    const start = startTerminal(TASK_ROOT_SCOPE, terminalId, 'task', 'p')
    await vi.advanceTimersByTimeAsync(0)
    expect(ipc.worktreeSetup).toHaveBeenCalledTimes(1)
    const close = closeTerminal(TASK_ROOT_SCOPE, terminalId)
    await vi.advanceTimersByTimeAsync(500)
    await start
    expect(await close).toBe(true)
    expect(ipc.taskRootStart).not.toHaveBeenCalled()
    expect(ipc.worktreeSetup).toHaveBeenCalledTimes(1)
  },
)
test('close during the restart gap prevents its replacement spawn', async () => {
  const stop = deferred()
  vi.mocked(ipc.terminalStop).mockImplementationOnce(() => stop.promise)
  const restart = restartTerminal('web', 'dev')
  await vi.waitFor(() => expect(ipc.terminalStop).toHaveBeenCalled())
  const close = closeTerminal('web', 'dev')
  stop.resolve()
  await restart
  expect(await close).toBe(true)
  expect(ipc.terminalStart).not.toHaveBeenCalled()
})
test('failed stop keeps the saved terminal and releases its removal guard', async () => {
  sessionId('web', 'dev', null, 'p')
  vi.mocked(ipc.terminalStop).mockRejectedValueOnce(new Error('Disconnected'))
  expect(await closeTerminal('web', 'dev')).toBe(false)
  expect(hasTerminal()).toBe(true)
  expect(ipc.releaseMapEdit).toHaveBeenCalledWith('p', 'lease')
})
test.each([{ kind: 'implementPlan' }, { kind: 'fixFindings', reviewSession: 'review' }] as const)(
  '$kind propagates a failed launch to its handoff',
  async (kickoff) => {
    const terminalId = useStore.getState().addRootTerminal({
      id: 'agent',
      name: 'Agent',
      command: 'claude',
      kind: 'agent',
      category: 'Agents',
      source: 'builtin',
    })
    vi.mocked(ipc.taskRootStart).mockRejectedValueOnce(new Error('Launch failed'))
    await expect(
      startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', { kickoff }),
    ).rejects.toThrow('Launch failed')
    // The handoff reports it; a toast here would show it twice.
    expect(useStore.getState().message ?? '').not.toContain('Launch failed')
  },
)
const agent = {
  id: 'agent',
  name: 'Agent',
  command: 'claude',
  kind: 'agent',
  category: 'Agents',
  source: 'builtin',
} as const
test('a fix agent started again is briefed over the whole map without saving plan drafts', async () => {
  useStore.setState({ highlighted: ['web'] })
  const terminalId = useStore.getState().addRootTerminal(agent)
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p')
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[1]).toEqual(['web'])
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[5]).toBeUndefined()
  expect(savePlanDraft).toHaveBeenCalledTimes(1)
  const fixId = useStore.getState().addRootTerminal(agent)
  useStore.setState({
    sessionRecords: [
      {
        id: sessionId(TASK_ROOT_SCOPE, fixId, null, 'p'),
        metadata: { branch: 'feature' },
      } as never,
    ],
  })
  await startTerminal(TASK_ROOT_SCOPE, fixId, null, 'p')
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[1]).toEqual([])
  // No review named: the backend reads the branch from the terminal's own record.
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[5]).toEqual({ kind: 'fixFindings' })
  expect(savePlanDraft).toHaveBeenCalledTimes(1)
})
test('a fix terminal started again before the list reconciles is still a fix', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  useStore.setState({ sessionRecords: [] })
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  const fix = { kind: 'fixFindings', reviewSession: 'review' } as const
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', { kickoff: fix })
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p')
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[5]).toEqual({ kind: 'fixFindings' })
})
test('a handoff whose reply was lost counts as started once its session exists', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  vi.mocked(ipc.taskRootStart).mockRejectedValueOnce(new Error('Reply lost'))
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce({ running: false } as TerminalSnapshot)
  // Resolves with the request, which names the run once the session list shows it.
  const requestId = await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
    kickoff: { kind: 'implementPlan' },
  })
  expect(requestId).toBe(vi.mocked(ipc.taskRootStart).mock.lastCall?.[4])
  expect(requestId).toBeTruthy()
})
test('a fix passes its reviewer on and never mistakes another run for its own', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  const fix = { reviewer: 'review', generation: 4, continueReview: true }
  const options = { kickoff: { kind: 'fixFindings', reviewSession: 'review' } as const, fix }
  vi.mocked(ipc.taskRootStart).mockRejectedValueOnce(new Error('Reviewer is busy'))
  // Some run of this terminal exists, but not one this request started.
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce({ running: true } as TerminalSnapshot)
  await expect(startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', options)).rejects.toThrow(
    'Reviewer is busy',
  )
  vi.mocked(ipc.terminalSnapshot).mockReset().mockResolvedValue(null)
  vi.mocked(ipc.taskRootStart).mockResolvedValueOnce('')
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', options)
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[13]).toEqual(fix)
})
test('a failed handoff keeps no request id to retry with', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  vi.mocked(ipc.taskRootStart).mockRejectedValueOnce(new Error('Launch failed'))
  const fix = { kind: 'fixFindings', reviewSession: 'review' } as const
  await expect(
    startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', { kickoff: fix }),
  ).rejects.toThrow()
  vi.mocked(ipc.taskRootStart).mockResolvedValueOnce('')
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', { kickoff: fix })
  const [first, second] = vi.mocked(ipc.taskRootStart).mock.calls.map((call) => call[4])
  expect(second).not.toBe(first)
})
test('a handoff learns its launch failed after sessions were reset', async () => {
  const terminalId = useStore.getState().addRootTerminal({
    id: 'agent',
    name: 'Agent',
    command: 'claude',
    kind: 'agent',
    category: 'Agents',
    source: 'builtin',
  })
  const start = deferred()
  vi.mocked(ipc.taskRootStart).mockImplementationOnce(async () => {
    await start.promise
    throw new Error('Launch failed')
  })
  const launch = startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
    kickoff: { kind: 'fixFindings', reviewSession: 'review' },
  })
  await vi.waitFor(() => expect(ipc.taskRootStart).toHaveBeenCalled())
  resetSessions(0)
  start.resolve()
  await expect(launch).rejects.toThrow('Launch failed')
  // The reset made the error stale for everyone else.
  expect(useStore.getState().message).not.toContain('Launch failed')
})
test('tab switch while closing edits only the originating project', async () => {
  const stop = deferred()
  sessionId('web', 'dev', null, 'p')
  vi.mocked(ipc.terminalStop).mockImplementationOnce(() => stop.promise)
  const close = closeTerminal('web', 'dev')
  await vi.waitFor(() => expect(ipc.terminalStop).toHaveBeenCalled())
  useStore.getState().loadProject({ ...project, projectId: 'other', root: '/other' })
  stop.resolve()
  expect(await close).toBe(true)
  expect(hasTerminal()).toBe(true)
  expect(useStore.getState().captureProjects().p.state?.nodes[0].data.terminals).toEqual([])
})

test('reconciliation recovers merge records without registering generic runtime terminals', async () => {
  useStore.setState({ serviceInstance: 'test' })
  const record = {
    id: 'merge',
    metadata: {
      projectId: 'p',
      componentId: '@merge',
      terminalId: 'merge',
      name: 'Merge',
      kind: 'agent',
    },
    spec: { cwd: '/p', command: 'codex' },
    snapshot: null,
    history: [],
  } as unknown as import('../types').SessionRecord
  useStore.getState().addRuntimeTerminal('merge', {
    projectId: 'p',
    componentId: '@merge',
    terminal: { id: 'merge', name: 'Merge', kind: 'agent', command: 'codex' },
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([record])
  const { reconcileSessions } = await import('./sessions')
  await reconcileSessions()
  expect(useStore.getState().sessionRecords).toEqual([record])
  expect(useStore.getState().runtimeTerminals.merge).toBeUndefined()
  await reconcileSessions()
  expect(useStore.getState().runtimeTerminals.merge).toBeUndefined()
})

test('a post-launch reconcile waits for an older list before selecting and revealing the merge', async () => {
  const { reconcileSessions, reconcileFreshSessions } = await import('./sessions')
  useStore.setState({ serviceInstance: 'test' })
  useStore.getState().hideReviewAgent('old-merge')
  const pending = deferred()
  vi.mocked(ipc.sessionsList).mockImplementationOnce(async () => {
    await pending.promise
    return []
  })
  const prior = reconcileSessions()
  await vi.waitFor(() => expect(ipc.sessionsList).toHaveBeenCalledOnce())
  const record = {
    id: 'new-merge',
    metadata: { projectId: 'p', componentId: '@merge', terminalId: 'merge', kind: 'agent' },
    spec: { cwd: '/p', command: 'codex' },
    snapshot: null,
    history: [],
  } as unknown as import('../types').SessionRecord
  vi.mocked(ipc.sessionsList).mockResolvedValue([record])
  const fresh = reconcileFreshSessions()
  pending.resolve()
  await Promise.all([prior, fresh])
  expect(ipc.sessionsList).toHaveBeenCalledTimes(2)
  useStore.getState().setActiveSession(record.id)
  expect(useStore.getState().reviewAgents.p).toEqual({ sid: record.id, hidden: false })
  expect(useStore.getState().keptTerminals).not.toContain(record.id)
})
test('Start new launches fresh even when a recorded conversation exists', async () => {
  useStore.getState().updateTerminal('web', 'dev', { kind: 'agent', command: 'claude' })
  const sid = sessionId('web', 'dev', null, 'p')
  useStore.setState({
    sessionRecords: [{ id: sid, metadata: { adapter: 'claude', conversationId: 'abc' } } as never],
  })
  await startTerminal('web', 'dev')
  expect(ipc.terminalStart).toHaveBeenCalledWith(
    expect.anything(),
    'web',
    'dev',
    undefined,
    undefined,
    expect.any(String),
    undefined,
    false,
    false,
    true,
  )
  expect(ipc.sessionResume).not.toHaveBeenCalled()
  expect(ipc.sessionsList).not.toHaveBeenCalled()
})

test('restart sends an agent its current command and peers for service comparison', async () => {
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    ...project,
    components: [
      ...project.components,
      { ...project.components[0], id: 'api', name: 'API', terminals: [] },
    ],
  })
  useStore.getState().updateTerminal('web', 'dev', { kind: 'agent', command: 'claude --model new' })
  useStore.setState({ serviceConnected: true, highlighted: ['web', 'api'] })
  await restartTerminal('web', 'dev')
  expect(ipc.terminalStart).toHaveBeenCalledWith(
    expect.objectContaining({
      components: expect.arrayContaining([
        expect.objectContaining({
          terminals: [expect.objectContaining({ command: 'claude --model new', kind: 'agent' })],
        }),
      ]),
    }),
    'web',
    'dev',
    undefined,
    undefined,
    expect.any(String),
    ['web', 'api'],
    true,
    false,
    true,
  )
  expect(ipc.sessionsList).not.toHaveBeenCalled()
  expect(ipc.sessionResume).not.toHaveBeenCalled()
})

test('restarting a non-agent requests a fresh launch without conversation lookup', async () => {
  await restartTerminal('web', 'dev')
  expect(ipc.terminalStart).toHaveBeenCalledWith(
    expect.anything(),
    'web',
    'dev',
    undefined,
    undefined,
    expect.any(String),
    undefined,
    false,
    false,
    true,
  )
  expect(ipc.sessionsList).not.toHaveBeenCalled()
})

test('restarting a stopped planner from Sessions resumes in its owning project', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({ sessions: { [sid]: { running: false } } })
  useStore.getState().loadProject({ ...project, projectId: 'other', root: '/other' })
  await restartTerminal(PLAN_SCOPE, 'claude', null, 'p')
  const call = vi.mocked(ipc.planStart).mock.lastCall
  expect(call?.[0].projectId).toBe('p')
  expect(call?.[4]).toBe(true)
  expect(call?.[9]).toBeNull()
})

/** List each planner launch's record, as the service does once it started. */
function recordPlannerLaunches() {
  let records: unknown[] = []
  vi.mocked(ipc.planStart).mockImplementation(async (...args) => {
    const [owner, , terminal, requestId] = args
    const task = args[9]
    records = [
      {
        id: sessionId(PLAN_SCOPE, terminal.id, task, owner.projectId),
        requestIds: [requestId],
        metadata: {
          projectId: owner.projectId,
          componentId: PLAN_SCOPE,
          terminalId: terminal.id,
        },
        snapshot: { generation: 1, running: true },
        history: [],
      },
    ]
    return ''
  })
  vi.mocked(ipc.sessionsList).mockImplementation(async () => records as never)
}

test('planner restart applies the current highlights and clears the scope warning', async () => {
  recordPlannerLaunches()
  useStore.setState({ highlighted: ['web'] })
  await restartTerminal(PLAN_SCOPE, 'claude')
  expect(ipc.planStart).toHaveBeenCalledWith(
    expect.anything(),
    ['web'],
    expect.objectContaining({ kind: 'agent' }),
    expect.any(String),
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    false,
    undefined,
    true,
  )
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  expect(useStore.getState().planStartedWith[sid]).toBe('web')
})

test('a resumed planner that keeps its earlier briefing keeps the highlights warning', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({ highlighted: ['web'], planStartedWith: { [sid]: '' } })
  let requestIds: string[] = []
  let outdated = true
  vi.mocked(ipc.planStart).mockImplementation(async (_project, _ids, _terminal, requestId) => {
    requestIds = [requestId!]
    return ''
  })
  vi.mocked(ipc.sessionsList).mockImplementation(
    async () =>
      [
        {
          id: sid,
          requestIds,
          metadata: { projectId: 'p', componentId: PLAN_SCOPE, terminalId: 'claude' },
          snapshot: { generation: 1, running: true },
          history: [],
          conversationBriefing: { original: 'digest', outdated },
        },
      ] as never,
  )
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(useStore.getState().planStartedWith[sid]).toBe('')
  outdated = false
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(useStore.getState().planStartedWith[sid]).toBe('web')
  // A new conversation is briefed with the current highlights.
  useStore.setState({ highlighted: [] })
  const { newConversation } = await import('./sessions')
  await newConversation(PLAN_SCOPE, 'claude', null, 'p')
  expect(useStore.getState().planStartedWith[sid]).toBe('')
})

test('a planner restart whose record cannot be read keeps the highlights warning', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({ highlighted: ['web'], planStartedWith: { [sid]: '' } })
  vi.mocked(ipc.planStart).mockResolvedValue('')
  vi.mocked(ipc.sessionsList).mockRejectedValue(new Error('Temporary lookup failure'))
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(useStore.getState().planStartedWith[sid]).toBe('')
  // A first start is always briefed with the current highlights.
  await startTerminal(PLAN_SCOPE, 'claude', null, 'p')
  expect(useStore.getState().planStartedWith[sid]).toBe('web')
})

test('restarting a story planner is the person’s launch, unlike starting it for the story', async () => {
  useStore.setState({ planStory: 'story-1', planStoryTerminal: 'claude' })
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(vi.mocked(ipc.planStart).mock.lastCall?.[7]).toBe('story-1')
  expect(vi.mocked(ipc.planStart).mock.lastCall?.[12]).toBe(true)
  await startTerminal(PLAN_SCOPE, 'claude', null, 'p', { story: 'story-1' })
  expect(vi.mocked(ipc.planStart).mock.lastCall?.[12]).toBe(false)
})

test('root agent restart prepares the current scope through taskRootStart', async () => {
  const terminalId = useStore.getState().addRootTerminal({
    id: 'agent',
    name: 'Agent',
    command: 'claude',
    kind: 'agent',
    category: 'Agents',
    source: 'builtin',
  })
  useStore.setState({ highlighted: ['web'] })
  await restartTerminal(TASK_ROOT_SCOPE, terminalId)
  expect(ipc.taskRootStart).toHaveBeenCalledWith(
    expect.anything(),
    ['web'],
    expect.objectContaining({ kind: 'agent' }),
    undefined,
    expect.any(String),
    undefined,
    true,
    undefined,
    false,
    undefined,
    undefined,
    true,
  )
})

test('a Builder or Fix tile launches on the model its role has now, an added agent on none', async () => {
  const device = { ...agent, id: 'codex', command: 'codex' }
  const launched = () => vi.mocked(ipc.taskRootStart).mock.lastCall?.[2]
  const choose = (model?: string) =>
    useStore.setState({
      workspaceSettings: { agentModels: model ? { fix: { codex: model } } : {} },
    })
  choose('refused')
  const fixId = useStore.getState().addRootTerminal(device, undefined, 'fix')
  const addedId = useStore.getState().addRootTerminal(device)
  await startTerminal(TASK_ROOT_SCOPE, fixId)
  expect(launched()).toMatchObject({ id: fixId, model: 'refused' })
  expect(launched()).not.toHaveProperty('role')
  choose('gpt-5')
  await restartTerminal(TASK_ROOT_SCOPE, fixId)
  expect(launched()).toMatchObject({ id: fixId, model: 'gpt-5' })
  choose()
  await restartTerminal(TASK_ROOT_SCOPE, fixId)
  expect(launched()).not.toHaveProperty('model')
  choose('gpt-5')
  await startTerminal(TASK_ROOT_SCOPE, addedId)
  expect(launched()).toMatchObject({ id: addedId })
  expect(launched()).not.toHaveProperty('model')
})

test('an uncertain restart reply never triggers a second launch', async () => {
  useStore.getState().updateTerminal('web', 'dev', { kind: 'agent', command: 'claude' })
  vi.mocked(ipc.terminalStart).mockRejectedValueOnce(new Error('Reply lost'))
  await restartTerminal('web', 'dev')
  expect(ipc.terminalStart).toHaveBeenCalledTimes(1)
  expect(ipc.sessionResume).not.toHaveBeenCalled()
  expect(useStore.getState().message).toContain('Reply lost')
})

function snapshot(running: boolean, generation = 3): TerminalSnapshot {
  return {
    data: '',
    end: 0,
    generation,
    running,
    truncated: false,
    startedMs: 1,
    exitedMs: running ? null : 2,
    exitCode: running ? null : 0,
    status: {
      lastOutputMs: null,
      active: false,
      agent: null,
      url: null,
      ready: false,
      healthy: null,
      stopped: false,
      seenMs: null,
    },
    notice: null,
  }
}

test('background output advances an incomplete cursor and opening restores the entire backlog', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 3,
    startedMs: 1,
    notice: null,
  })
  handleTerminalEvent({ type: 'output', sessionId: sid, generation: 3, seq: 0, data: [65] })
  expect(sessionGeneration(sid)).toBe(3)
  expect(terminals.writeOutput).not.toHaveBeenCalled()
  expect(terminals.restoreOutput).not.toHaveBeenCalled()

  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce({ ...snapshot(true), data: 'QUI=', end: 2 })
  await expect(hydrateSession(sid, { terminal: true })).resolves.toEqual({
    generation: 3,
    running: true,
    end: 2,
  })
  expect(terminals.restoreOutput).toHaveBeenCalledWith(sid, new Uint8Array([65, 66]), 3)
  expect(terminals.replayOutput).not.toHaveBeenCalled()
})

test('a pane upgrades an in-flight state-only hydration and reads output', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  const waiting = deferred()
  vi.mocked(ipc.terminalSnapshot)
    .mockImplementationOnce(async () => {
      await waiting.promise
      return { ...snapshot(true), end: 1 }
    })
    .mockResolvedValueOnce({ ...snapshot(true), data: 'QQ==', end: 1 })
  const stateOnly = hydrateSession(sid)
  const pane = hydrateSession(sid, { terminal: true })
  await vi.waitFor(() => expect(ipc.terminalSnapshot).toHaveBeenCalledWith(sid, 0))
  expect(terminals.restoreOutput).not.toHaveBeenCalled()
  waiting.resolve()
  await Promise.all([stateOnly, pane])
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
  expect(ipc.terminalSnapshot).toHaveBeenLastCalledWith(sid, undefined)
  expect(terminals.restoreOutput).toHaveBeenCalledWith(sid, new Uint8Array([65]), 3)
  vi.mocked(terminals.hasTerminal).mockReturnValue(true)
  await hydrateSession(sid, { terminal: true })
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
})

test('a released xterm is replayed again by the next pane', async () => {
  const { releaseTerminal } = await import('./sessions')
  const sid = sessionId('web', 'dev', null, 'p')
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...snapshot(true), data: 'QQ==', end: 1 })
  await hydrateSession(sid, { terminal: true })
  vi.mocked(terminals.hasTerminal).mockReturnValue(true)
  releaseTerminal(sid)
  expect(terminals.disposeTerminal).toHaveBeenCalledExactlyOnceWith(sid)
  // The next pane's attach creates an empty xterm before it hydrates.
  await hydrateSession(sid, { terminal: true })
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
  expect(terminals.restoreOutput).toHaveBeenCalledTimes(2)
})

test('a state-only read leaves its queued output to the replay of an xterm opened meanwhile', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  const waiting = deferred()
  vi.mocked(ipc.terminalSnapshot)
    .mockImplementationOnce(async () => {
      await waiting.promise
      return { ...snapshot(true), end: 1 }
    })
    .mockResolvedValueOnce({ ...snapshot(true), data: 'QUI=', end: 2 })
  const stateOnly = hydrateSession(sid)
  await vi.waitFor(() => expect(ipc.terminalSnapshot).toHaveBeenCalledOnce())
  handleTerminalEvent({ type: 'output', sessionId: sid, generation: 3, seq: 1, data: [66] })
  vi.mocked(terminals.hasTerminal).mockReturnValue(true)
  const pane = hydrateSession(sid, { terminal: true })
  waiting.resolve()
  await Promise.all([stateOnly, pane])
  expect(terminals.writeOutput).not.toHaveBeenCalled()
  expect(terminals.restoreOutput).toHaveBeenCalledExactlyOnceWith(sid, new Uint8Array([65, 66]), 3)
})

test('forgetting drops the cursor, invalidates hydration and discards queued events', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  const waiting = deferred()
  vi.mocked(ipc.terminalSnapshot).mockImplementationOnce(async () => {
    await waiting.promise
    return snapshot(true)
  })
  handleTerminalEvent({ type: 'output', sessionId: sid, generation: 3, seq: 0, data: [65] })
  const hydration = hydrateSession(sid, { terminal: true })
  await vi.waitFor(() => expect(ipc.terminalSnapshot).toHaveBeenCalledOnce())
  handleTerminalEvent({ type: 'output', sessionId: sid, generation: 4, seq: 0, data: [66] })

  forgetSession(sid)
  waiting.resolve()
  await expect(hydration).resolves.toBeNull()
  expect(terminals.disposeTerminal).toHaveBeenCalledWith(sid)
  expect(terminals.restoreOutput).not.toHaveBeenCalled()
  expect(sessionGeneration(sid)).toBeUndefined()
  await hydrateSession(sid)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
})

test('forgetting waits until the last connected pane releases the xterm', () => {
  const sid = sessionId('web', 'dev', null, 'p')
  vi.mocked(terminals.hasTerminalHost).mockReturnValue(true)
  forgetSession(sid)
  finishForgettingSession(sid)
  expect(terminals.disposeTerminal).not.toHaveBeenCalled()
  vi.mocked(terminals.hasTerminalHost).mockReturnValue(false)
  finishForgettingSession(sid)
  expect(terminals.disposeTerminal).toHaveBeenCalledExactlyOnceWith(sid)
})

test('a restarted session cancels the forget deferred while its pane was mounted', () => {
  const sid = sessionId('web', 'dev', null, 'p')
  vi.mocked(terminals.hasTerminalHost).mockReturnValue(true)
  forgetSession(sid)
  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 4,
    startedMs: 1,
    notice: null,
  })
  vi.mocked(terminals.hasTerminalHost).mockReturnValue(false)
  finishForgettingSession(sid)
  expect(terminals.disposeTerminal).not.toHaveBeenCalled()
  expect(sessionGeneration(sid)).toBe(4)
})

test('reconciliation forgets a session only once two lists in a row omit it', async () => {
  const { reconcileSessions } = await import('./sessions')
  const sid = sessionId('web', 'dev', null, 'p')
  useStore.setState({ serviceInstance: 'test' })
  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 2,
    startedMs: 1,
    notice: null,
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([])
  // A launch that finished while this list was in flight is missing from it once.
  await reconcileSessions(false)
  expect(sessionGeneration(sid)).toBe(2)
  await reconcileSessions(false)
  expect(sessionGeneration(sid)).toBeUndefined()
  expect(terminals.disposeTerminal).toHaveBeenCalledWith(sid)
})

test('closing a project disposes its terminals and keeps other projects warm', async () => {
  const own = sessionId('web', 'dev', null, 'p')
  const other = sessionId('web', 'dev', null, 'other')
  const store = useStore.getState()
  store.loadProject({ ...project, projectId: 'other', root: '/other' })
  await hydrateSession(own)
  await hydrateSession(other)
  useStore.getState().closeProject('p')
  expect(terminals.disposeTerminal).toHaveBeenCalledWith(own)
  expect(terminals.disposeTerminal).not.toHaveBeenCalledWith(other)
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test('a status before hydration supplies a stable run identity for notice dismissal', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  handleTerminalEvent({
    type: 'status',
    sessionId: sid,
    generation: 3,
    status: snapshot(true).status,
  })
  const early = useStore.getState().sessions[sid]
  expect(early.startedMs).toBeUndefined()
  expect(early.generation).toBe(3)
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(snapshot(true))
  await hydrateSession(sid)
  const hydrated = useStore.getState().sessions[sid]
  expect(hydrated.startedMs).toBe(1)
  expect(hydrated.generation).toBe(early.generation)

  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 4,
    startedMs: 2,
    notice: 'New run',
  })
  expect(useStore.getState().sessions[sid].generation).toBe(4)
})

test('hydrating a finished run resets the modes it left on, a running one keeps them', async () => {
  const ended = sessionId('web', 'dev', null, 'p')
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(snapshot(false))
  await hydrateSession(ended, { terminal: true })
  expect(terminals.restoreModes).toHaveBeenCalledWith(ended)
  vi.mocked(terminals.restoreModes).mockClear()
  const running = sessionId('web', 'dev', 'task', 'p')
  handleTerminalEvent({
    type: 'started',
    sessionId: running,
    generation: 3,
    startedMs: 1,
    notice: null,
  })
  vi.mocked(terminals.restoreModes).mockClear()
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(snapshot(true))
  await hydrateSession(running, { terminal: true })
  expect(terminals.restoreModes).not.toHaveBeenCalled()
  expect(useStore.getState().sessions[running].running).toBe(true)
})

test.each(['not-started', 'running'])(
  'reconnect refreshes a cached %s snapshot and never launches work',
  async (cached) => {
    const { openSession } = await import('./sessionNavigation')
    const sid = sessionId('web', 'dev', null, 'p')
    vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(
      cached === 'running' ? snapshot(true) : null,
    )
    await hydrateSession(sid)
    const latest = snapshot(cached === 'not-started')
    vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(latest)
    useStore.setState({ utilityPanel: 'sessions' })
    const record = {
      id: sid,
      metadata: {
        projectId: 'p',
        projectRoot: '/p',
        projectName: 'P',
        componentId: 'web',
        terminalId: 'dev',
        name: 'Dev',
        kind: 'task',
        adapter: null,
        conversationId: null,
      },
      snapshot: snapshot(true),
      history: [],
      interrupted: false,
      spec: { cwd: '/p', command: 'cat' },
    } satisfies import('../types').SessionRecord
    expect(await openSession(record)).toBe(cached === 'not-started' ? 'revealed' : 'ended')
    expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
    expect(useStore.getState().sessions[sid]).toMatchObject({
      running: latest.running,
      generation: 3,
    })
    expect(ipc.terminalStart).not.toHaveBeenCalled()
    expect(ipc.sessionResume).not.toHaveBeenCalled()
    expect(ipc.planStart).not.toHaveBeenCalled()
    expect(ipc.taskRootStart).not.toHaveBeenCalled()
  },
)

test('hydrating an older finished snapshot preserves the live run and its terminal modes', async () => {
  vi.mocked(terminals.hasTerminal).mockReturnValue(true)
  const sid = sessionId('web', 'dev', null, 'p')
  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 4,
    startedMs: 4,
    notice: 'Current run',
  })
  handleTerminalEvent({ type: 'output', sessionId: sid, generation: 4, seq: 0, data: [65] })
  const current = useStore.getState().sessions[sid]
  vi.mocked(terminals.restoreModes).mockClear()
  vi.mocked(terminals.writeOutput).mockClear()
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce(snapshot(false))

  await hydrateSession(sid)

  expect(terminals.restoreModes).not.toHaveBeenCalled()
  expect(terminals.restoreOutput).not.toHaveBeenCalled()
  expect(terminals.replayOutput).not.toHaveBeenCalled()
  expect(useStore.getState().sessions[sid]).toEqual(current)
  handleTerminalEvent({ type: 'output', sessionId: sid, generation: 4, seq: 1, data: [66] })
  expect(terminals.writeOutput).toHaveBeenCalledWith(sid, [66])
})

test('all tiles share a stop that stays disabled until reconciliation', async () => {
  const stop = deferred()
  useStore.setState({ serviceConnected: false })
  vi.mocked(ipc.serviceRetire).mockImplementationOnce(() => stop.promise)
  const first = retireOlderService()
  expect(useStore.getState().serviceRetirement).toBe('stopping')
  await retireOlderService()
  expect(ipc.serviceRetire).toHaveBeenCalledTimes(1)
  stop.resolve()
  await first
  expect(useStore.getState().serviceRetirement).toBe('reconnecting')
  await retireOlderService()
  expect(ipc.serviceRetire).toHaveBeenCalledTimes(1)
})

test('a failed stop enables retry and shares its error', async () => {
  useStore.setState({ serviceConnected: false })
  vi.mocked(ipc.serviceRetire).mockRejectedValueOnce('connection lost')
  await retireOlderService()
  expect(useStore.getState().serviceRetirement).toBe('idle')
  expect(useStore.getState().serviceRetirementError).toBe('connection lost')
  await retireOlderService()
  expect(ipc.serviceRetire).toHaveBeenCalledTimes(2)
  expect(useStore.getState().serviceRetirement).toBe('reconnecting')
  expect(useStore.getState().serviceRetirementError).toBeUndefined()
})

test('a stale status reply cannot enable a stop before reconnection', async () => {
  const { invoke } = await import('@tauri-apps/api/core')
  const { reconcileSessions } = await import('./sessions')
  const status = deferred()
  vi.mocked(invoke).mockImplementationOnce(async () => {
    await status.promise
    return { connected: false, instanceId: '', retirement: { state: 'idle' } }
  })
  useStore.setState({ serviceConnected: false })
  const polling = reconcileSessions()
  await retireOlderService()
  expect(useStore.getState().serviceRetirement).toBe('reconnecting')
  status.resolve()
  await polling
  expect(useStore.getState().serviceRetirement).toBe('reconnecting')
  await retireOlderService()
  expect(ipc.serviceRetire).toHaveBeenCalledTimes(1)
})

test('reconciling drops the state of sessions the service forgot', () => {
  const record = (id: string) => ({ id }) as unknown as import('../types').SessionRecord
  const sessions = {
    kept: { running: false },
    forgotten: { running: false },
    local: { running: true },
  }
  // `local` was never listed (a launch not yet recorded), so it stays.
  expect(
    withoutForgotten(sessions, [record('kept'), record('forgotten')], [record('kept')]),
  ).toEqual({
    kept: { running: false },
    local: { running: true },
  })
  expect(withoutForgotten(sessions, [record('kept')], [record('kept')])).toBe(sessions)
})

test('Auto launch rejects when Close cancels it before IPC', async () => {
  const terminalId = useStore.getState().addRootTerminal({
    id: 'agent',
    name: 'Agent',
    command: 'claude',
    kind: 'agent',
    category: 'Agents',
    source: 'builtin',
  })
  const launch = startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
    kickoff: { kind: 'implementPlan' },
  })
  const rejected = expect(launch).rejects.toThrow('The launch was cancelled')
  const close = closeTerminal(TASK_ROOT_SCOPE, terminalId)
  await rejected
  expect(await close).toBe(true)
  expect(ipc.terminalCloseGuard).toHaveBeenCalledWith('p', TASK_ROOT_SCOPE, terminalId)
  expect(ipc.taskRootStart).not.toHaveBeenCalled()
})

test('reset while the backend starts an Auto agent rejects the obsolete launch', async () => {
  const spawn = deferred()
  vi.mocked(ipc.taskRootStart).mockImplementationOnce(async () => {
    await spawn.promise
    return 'started'
  })
  const terminalId = useStore.getState().addRootTerminal({
    id: 'agent',
    name: 'Agent',
    command: 'claude',
    kind: 'agent',
    category: 'Agents',
    source: 'builtin',
  })
  const launch = startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
    kickoff: { kind: 'implementPlan' },
  })
  const rejected = expect(launch).rejects.toThrow('The launch was cancelled')
  await vi.waitFor(() => expect(ipc.taskRootStart).toHaveBeenCalledOnce())
  resetSessions(1)
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ running: true } as TerminalSnapshot)
  spawn.resolve()
  await rejected
})

test.each([false, true])(
  'Auto launch rejects on reset even with a stale running snapshot (%s)',
  async (running) => {
    vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ running } as TerminalSnapshot)
    const terminalId = useStore.getState().addRootTerminal({
      id: 'agent',
      name: 'Agent',
      command: 'claude',
      kind: 'agent',
      category: 'Agents',
      source: 'builtin',
    })
    const launch = startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
      kickoff: { kind: 'implementPlan' },
    })
    const rejected = expect(launch).rejects.toThrow('The launch was cancelled')
    resetSessions(1)
    await rejected
    expect(ipc.taskRootStart).not.toHaveBeenCalled()
  },
)

test('starting an agent an Auto run still tracks again sends its Auto brief and planner kickoff', async () => {
  const auto = { goal: 'Goal', fixFloor: 'medium' as const, effortNote: 'Note', commit: true }
  const fixId = useStore.getState().addRootTerminal(agent)
  const fixSid = sessionId(TASK_ROOT_SCOPE, fixId, null, 'p')
  const plannerSid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  const tracking = (
    sid: string,
    kickoff?: { kind: 'plan' },
    status: 'paused' | 'stopped' = 'paused',
  ) =>
    useStore.getState().patchTask('p', null, {
      auto: {
        runId: 'r',
        status,
        stage: 'fix',
        goal: 'Goal',
        effort: 'standard',
        merge: { mode: 'ask', destinationBranch: 'main' },
        device: 'claude',
        round: 1,
        log: [],
        sessionId: sid,
        sessionBrief: { sessionId: sid, auto, kickoff },
      },
    })
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  tracking(fixSid)
  await startTerminal(TASK_ROOT_SCOPE, fixId, null, 'p')
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[7]).toEqual(auto)
  tracking(plannerSid, { kind: 'plan' })
  await restartTerminal(PLAN_SCOPE, 'claude')
  expect(vi.mocked(ipc.planStart).mock.lastCall?.slice(5)).toEqual([
    { kind: 'plan' },
    auto,
    undefined,
    undefined,
    null,
    false,
    undefined,
    true,
  ])
  // Once the run moved on, the terminal starts like any other.
  tracking('other')
  await startTerminal(TASK_ROOT_SCOPE, fixId, null, 'p')
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[7]).toBeUndefined()
  // A stopped run briefs nothing either.
  tracking(plannerSid, { kind: 'plan' }, 'stopped')
  await restartTerminal(PLAN_SCOPE, 'claude')
  expect(vi.mocked(ipc.planStart).mock.lastCall?.slice(5)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    false,
    undefined,
    true,
  ])
})

test('Restart resumes Implement without repeating its kickoff', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  const kickoff = { kind: 'implementPlan' } as const
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', { kickoff })
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[5]).toEqual(kickoff)
  await restartTerminal(TASK_ROOT_SCOPE, terminalId)
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[5]).toBeUndefined()
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[6]).toBe(true)
})

for (const cached of [false, true]) {
  test(`a failed detection launch restores the previous preset (cached: ${cached})`, async () => {
    const claude = { id: 'claude', name: 'Claude', command: 'claude', kind: 'agent' as const }
    const codex = { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent' as const }
    const projectId = `preset-rollback-${cached}`
    useStore.getState().loadProject({ ...project, projectId })
    useStore.setState({
      devices: [claude, codex].map((preset) => ({
        ...preset,
        category: 'agent',
        source: 'builtin',
      })),
    })
    const sid = sessionId(MAP_SCOPE, MAP_AGENT_TERMINAL, null, projectId)
    if (cached) {
      expect(await startMapAgent(projectId, claude)).toBe(true)
    } else {
      useStore.setState({ sessionRecords: [{ id: sid, metadata: { lane: 'claude' } }] as never })
    }
    const launch = deferred()
    vi.mocked(ipc.mapAgentStart).mockImplementationOnce(async () => {
      await launch.promise
      throw new Error('Codex failed to start')
    })
    const starting = startMapAgent(projectId, codex)
    expect(mapPresetId(sid)).toBe('codex')
    launch.resolve()
    expect(await starting).toBe(false)
    expect(mapPresetId(sid)).toBe('claude')
    await restartTerminal(MAP_SCOPE, MAP_AGENT_TERMINAL, null)
    expect(ipc.mapAgentStart).toHaveBeenLastCalledWith(
      expect.anything(),
      { ...claude, device: 'claude' },
      expect.any(String),
      true,
      true, // manual
    )
  })
}

test('a successful detection launch keeps the new preset for restart', async () => {
  const codex = { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent' as const }
  useStore.setState({ devices: [{ ...codex, category: 'agent', source: 'builtin' }] })
  expect(await startMapAgent('p', codex)).toBe(true)
  expect(mapPresetId(sessionId(MAP_SCOPE, MAP_AGENT_TERMINAL, null, 'p'))).toBe('codex')
  await restartTerminal(MAP_SCOPE, MAP_AGENT_TERMINAL, null)
  expect(ipc.mapAgentStart).toHaveBeenLastCalledWith(
    expect.anything(),
    { ...codex, device: 'codex' },
    expect.any(String),
    true,
    true, // manual
  )
})

test.each(['failed lookup', 'missing record'])(
  'reconciliation claims a detection launch after an initial %s',
  async (lookup) => {
    const { agentChatTask } = await import('./agentChats')
    const { reconcileSessions } = await import('./sessions')
    const codex = { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent' as const }
    const sid = sessionId(MAP_SCOPE, MAP_AGENT_TERMINAL, null, 'p')
    useStore.setState({
      serviceInstance: 'test',
      activeTask: 'task',
      devices: [{ ...codex, category: 'agent', source: 'builtin' }],
      tasks: [
        {
          id: 'task',
          title: 'Task',
          worktree: '/task',
          createdMs: 1,
          components: [],
          notes: '',
          missing: false,
          current: false,
        },
      ],
    })
    useStore.getState().setSession(sid, { running: false, generation: 2 })
    vi.mocked(showsSession).mockReturnValue(true)
    if (lookup === 'failed lookup')
      vi.mocked(ipc.sessionsList).mockRejectedValueOnce(new Error('Temporary lookup failure'))
    expect(await startMapAgent('p', codex)).toBe(true)
    const requestId = vi.mocked(ipc.mapAgentStart).mock.lastCall![2]!
    const r = {
      ...replyRecord(),
      id: sid,
      metadata: {
        ...replyRecord().metadata,
        componentId: MAP_SCOPE,
        terminalId: MAP_AGENT_TERMINAL,
        kind: 'agent' as const,
        task: null,
      },
      requestIds: [requestId],
      snapshot: { ...snapshot(true), replies, lastReply: 2 },
    }
    expect(agentChatTask(r, 2)).toBeNull()
    expect(agentChatTask(r)).toBe('task')
    // Switching away must not redirect the launch's ownership or its replies.
    useStore.getState().setActiveTask(null, true)
    // A stale list cannot claim the previous run on behalf of this launch.
    vi.mocked(ipc.sessionsList).mockResolvedValue([
      { ...r, requestIds: ['previous'], snapshot: { ...snapshot(false, 2), lastReply: 0 } },
    ])
    await reconcileSessions(false)
    expect(useStore.getState().taskWorkspaces.task.simple).toBeNull()
    vi.mocked(ipc.sessionsList).mockResolvedValue([r])
    vi.mocked(ipc.terminalSnapshot).mockResolvedValue(r.snapshot)
    await reconcileSessions(false)
    await vi.waitFor(() =>
      expect(useStore.getState().taskWorkspaces.task.simple?.log).toHaveLength(2),
    )
    expect(agentChatTask(r)).toBe('task')
    expect(useStore.getState().taskWorkspaces.task.simple?.agentRuns).toEqual([
      { sessionId: sid, generation: 3 },
    ])
    expect(useStore.getState().simple).toBeNull()
    expect(agentChatTask(r, 4)).toBeNull()
    await reconcileSessions(false)
    expect(useStore.getState().taskWorkspaces.task.simple?.log).toHaveLength(2)
  },
)

test('snapshot/live activity races deduplicate by sequence and new generations discard old activity', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  const event = (sequence: number, generation = 3) => ({
    type: 'activity' as const,
    sessionId: sid,
    generation,
    activity: {
      sequence,
      atMs: sequence,
      tool: 'Read',
      target: 'src/a',
      turn: 'turn',
      fileTarget: true,
    },
  })
  let resolve!: (value: TerminalSnapshot) => void
  vi.mocked(ipc.terminalSnapshot).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done
      }),
  )
  const loading = hydrateSession(sid)
  await vi.waitFor(() => expect(resolve).toBeDefined())
  handleTerminalEvent(event(2))
  handleTerminalEvent(event(3))
  handleTerminalEvent(event(2))
  resolve({ ...snapshot(true), activity: [event(1).activity, event(2).activity] })
  await loading
  expect(useStore.getState().sessions[sid].activity?.map((a) => a.sequence)).toEqual([1, 2, 3])
  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 4,
    startedMs: 4,
    notice: null,
  })
  handleTerminalEvent(event(100, 3))
  handleTerminalEvent(event(1, 4))
  expect(useStore.getState().sessions[sid].activity?.map((a) => a.sequence)).toEqual([1])
})

test('live progress replaces its turn, keeps the newest twenty turns and resets per run', () => {
  const sid = sessionId('web', 'dev', null, 'p')
  const event = (turn: string, explore: number, generation = 3) => ({
    type: 'progress' as const,
    sessionId: sid,
    generation,
    progress: {
      turn,
      counts: { explore, edit: 0, command: 0, task: 0, other: 0 },
      failed: 0,
      plan: explore > 1 ? [{ text: 'Read', status: 'inProgress' as const }] : null,
    },
  })
  handleTerminalEvent(event('a', 1))
  handleTerminalEvent(event('a', 2))
  for (let i = 0; i < 20; i++) handleTerminalEvent(event(`t${i}`, 1))
  let progress = useStore.getState().sessions[sid].progress
  expect(progress).toHaveLength(20)
  expect(progress?.[0].turn).toBe('t0')
  handleTerminalEvent(event('t19', 2))
  progress = useStore.getState().sessions[sid].progress
  expect(progress?.at(-1)?.plan?.[0].text).toBe('Read')
  expect(useStore.getState().sessions[sid].running).toBe(true)
  handleTerminalEvent(event('b', 1, 4))
  expect(useStore.getState().sessions[sid].progress?.map((p) => p.turn)).toEqual(['b'])
})

test.each([false, true])(
  'first activity starts an unknown run and preserves a known exit (known: %s)',
  (known) => {
    const sid = sessionId('web', 'dev', null, 'p')
    if (known) useStore.getState().setSession(sid, { generation: 3, running: false, exitCode: 0 })
    handleTerminalEvent({
      type: 'activity',
      sessionId: sid,
      generation: 3,
      activity: {
        sequence: 1,
        atMs: 1,
        tool: 'Read',
        fileTarget: true,
        target: 'src/a',
        turn: null,
      },
    })
    expect(useStore.getState().sessions[sid].running).toBe(!known)
    expect(useStore.getState().sessions[sid].activity?.[0].tool).toBe('Read')
  },
)

test("first activity of a newer run drops the previous run's exit and status", () => {
  const sid = sessionId('web', 'dev', null, 'p')
  useStore.getState().setSession(sid, {
    generation: 3,
    running: false,
    exitCode: 1,
    exitedMs: 5,
    startedMs: 1,
    status: { active: false, agent: { state: 'idle', authoritative: true, sinceMs: 4 } },
  } as SessionState)
  handleTerminalEvent({
    type: 'activity',
    sessionId: sid,
    generation: 4,
    activity: { sequence: 1, atMs: 6, tool: 'Read', fileTarget: true, target: 'src/a', turn: null },
  })
  const session = useStore.getState().sessions[sid]
  expect(session).toMatchObject({ generation: 4, running: true })
  expect(session.exitCode).toBeUndefined()
  expect(session.exitedMs).toBeUndefined()
  expect(session.status).toBeUndefined()
})

test.each(['ad-hoc', 'mapped', 'review'])(
  'stale snapshots still reconcile %s dock tabs',
  async (scope) => {
    const { reconcileSessions } = await import('./sessions')
    useStore.setState({ serviceInstance: 'test' })
    const sid = 'restarted'
    const metadata = {
      projectId: 'p',
      componentId: scope === 'review' ? '@review' : 'web',
      terminalId: scope === 'mapped' ? 'dev' : 'extension',
      name: 'Extension terminal',
      kind: 'task' as const,
    }
    const record = {
      id: sid,
      metadata,
      spec: { cwd: '/p', command: 'cat' },
      snapshot: snapshot(false),
      history: [],
    } as unknown as import('../types').SessionRecord
    const live = { generation: 4, running: true, startedMs: 4 }
    useStore.getState().setSession(sid, live)
    if (scope !== 'ad-hoc')
      useStore.getState().addRuntimeTerminal(sid, {
        projectId: 'p',
        componentId: metadata.componentId,
        terminal: { id: metadata.terminalId, name: metadata.name, kind: 'task', command: 'cat' },
      })
    vi.mocked(ipc.sessionsList).mockResolvedValue([record])
    await reconcileSessions(false)
    expect(useStore.getState().sessions[sid]).toEqual(live)
    if (scope === 'ad-hoc')
      expect(useStore.getState().runtimeTerminals[sid]?.terminal.id).toBe('extension')
    else expect(useStore.getState().runtimeTerminals[sid]).toBeUndefined()
  },
)

test('a story planner keeps its kickoff on Restart and forgets it after a plain start', async () => {
  await startTerminal(PLAN_SCOPE, 'claude', null, 'p', {
    kickoff: { kind: 'planStory' },
    story: 'story1',
  })
  expect(ipc.planStart).toHaveBeenLastCalledWith(
    expect.anything(),
    [],
    expect.anything(),
    expect.any(String),
    false,
    { kind: 'planStory' },
    undefined,
    'story1',
    undefined,
    null,
    false,
    undefined,
    false,
  )
  expect(useStore.getState()).toMatchObject({ planStory: 'story1', planStoryTerminal: 'claude' })
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(ipc.planStart).toHaveBeenLastCalledWith(
    expect.anything(),
    [],
    expect.anything(),
    expect.any(String),
    true,
    { kind: 'planStory' },
    undefined,
    'story1',
    undefined,
    null,
    false,
    undefined,
    // The person's own launch.
    true,
  )
  await startTerminal(PLAN_SCOPE, 'claude', null, 'p')
  expect(useStore.getState()).toMatchObject({ planStory: null, planStoryTerminal: null })
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(vi.mocked(ipc.planStart).mock.lastCall?.slice(5)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    null,
    false,
    undefined,
    true,
  ])
})

test('a lost story planner reply still keeps the story for Restart', async () => {
  vi.mocked(ipc.planStart).mockRejectedValueOnce(new Error('Reply lost'))
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce({ running: true } as TerminalSnapshot)
  await startTerminal(PLAN_SCOPE, 'claude', null, 'p', {
    story: 'story1',
    kickoff: { kind: 'planStory' },
  })
  expect(useStore.getState()).toMatchObject({ planStory: 'story1', planStoryTerminal: 'claude' })
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(vi.mocked(ipc.planStart).mock.lastCall?.slice(5)).toEqual([
    { kind: 'planStory' },
    undefined,
    'story1',
    undefined,
    null,
    false,
    undefined,
    // The person's own launch.
    true,
  ])
})

test('a story cannot silently reuse an unrelated planner launch still in progress', async () => {
  const gate = deferred()
  vi.mocked(ipc.planStart).mockImplementationOnce(async () => {
    await gate.promise
    return ''
  })
  const launching = startTerminal(PLAN_SCOPE, 'claude', null, 'p')
  await expect(
    startTerminal(PLAN_SCOPE, 'claude', null, 'p', {
      story: 'story1',
      kickoff: { kind: 'planStory' },
    }),
  ).rejects.toThrow('already starting')
  gate.resolve()
  await launching
  expect(useStore.getState().planStory).toBeNull()
})

test('another planner preset leaves the story planner linked for Restart and Implement', async () => {
  useStore.getState().setDevices([
    { ...agent, id: 'claude', name: 'Claude', command: 'claude', adapter: 'claude' },
    { ...agent, id: 'codex', name: 'Codex', command: 'codex', adapter: 'codex' },
  ])
  await startTerminal(PLAN_SCOPE, 'claude', null, 'p', {
    story: 'story1',
    kickoff: { kind: 'planStory' },
  })
  await startTerminal(PLAN_SCOPE, 'codex', null, 'p', {
    kickoff: { kind: 'plan' },
    auto: { goal: 'Other goal', fixFloor: 'medium', effortNote: '', commit: true },
  })
  expect(useStore.getState()).toMatchObject({ planStory: 'story1', planStoryTerminal: 'claude' })
  await restartTerminal(PLAN_SCOPE, 'claude', null)
  expect(vi.mocked(ipc.planStart).mock.lastCall?.slice(5)).toEqual([
    { kind: 'planStory' },
    undefined,
    'story1',
    undefined,
    null,
    false,
    undefined,
    // The person's own launch.
    true,
  ])
})
test('a direct story launch cannot take an Auto planner even when its session is running', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  const auto = { goal: 'Goal', fixFloor: 'medium' as const, effortNote: '', commit: true }
  useStore.getState().patchTask('p', null, {
    auto: {
      runId: 'r',
      status: 'running',
      stage: 'plan',
      goal: 'Goal',
      effort: 'standard',
      merge: { mode: 'ask', destinationBranch: 'main' },
      device: 'claude',
      round: 0,
      log: [],
      sessionId: sid,
      sessionBrief: { sessionId: sid, auto, kickoff: { kind: 'plan' } },
    },
  })
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce({ running: true } as TerminalSnapshot)
  await expect(startTerminal(PLAN_SCOPE, 'claude', null, 'p', { story: 'story1' })).rejects.toThrow(
    'Stop the Auto run',
  )
  expect(ipc.planStart).not.toHaveBeenCalled()
  expect(useStore.getState().planStory).toBeNull()
})

test('reply reconciliation requests no terminal output and adopts a new run with the same start time', async () => {
  const { reconcileSessions } = await import('./sessions')
  vi.mocked(showsSession).mockReturnValue(true)
  useStore.setState({ serviceInstance: 'test' })
  const sid = sessionId('web', 'dev', null, 'p')
  useStore.getState().setSession(sid, { running: false, generation: 2, startedMs: 1 })
  const latest = { ...snapshot(true), lastReply: 1, replies: [] }
  const record = {
    id: sid,
    metadata: { projectId: 'p', componentId: 'web', terminalId: 'dev', kind: 'agent' },
    spec: { cwd: '/p', command: 'cat' },
    snapshot: latest,
    history: [],
  } as unknown as import('../types').SessionRecord
  vi.mocked(ipc.sessionsList).mockResolvedValue([record])
  vi.mocked(ipc.terminalSnapshot)
    .mockReset()
    .mockResolvedValue({
      ...latest,
      replies: [{ sequence: 1, atMs: 5, turn: null, text: 'Done' }],
    })
  await reconcileSessions(false)
  await vi.waitFor(() => expect(useStore.getState().sessions[sid].replies).toHaveLength(1))
  expect(useStore.getState().sessions[sid]).toMatchObject({ generation: 3, running: true })
  expect(ipc.terminalSnapshot).toHaveBeenCalledWith(sid, 0)
})

const replyRecord = (generation = 3, lastReply = 2): import('../types').SessionRecord =>
  ({
    id: 'reply-session',
    metadata: { projectId: 'p', componentId: 'web', terminalId: 'dev', kind: 'agent' },
    spec: { cwd: '/p', command: 'cat' },
    snapshot: { ...snapshot(true), generation, lastReply, replies: [] },
    history: [],
  }) as unknown as import('../types').SessionRecord
const replies = [1, 2].map((sequence) => ({
  sequence,
  atMs: sequence + 5,
  text: `Reply ${sequence}`,
  turn: null,
}))

test('reconnect requests metadata only for a session without an xterm', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord()
  useStore.setState({ serviceInstance: 'test', serviceConnected: false })
  vi.mocked(showsSession).mockReturnValue(true)
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...r.snapshot!, replies })
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  try {
    await reconcileSessions()
  } finally {
    vi.unstubAllGlobals()
  }
  expect(ipc.terminalSnapshot).toHaveBeenCalledExactlyOnceWith(r.id, 0)
  expect(terminals.restoreOutput).not.toHaveBeenCalled()
  expect(useStore.getState().sessions[r.id].replies).toEqual(replies)
})

test('forgetting clears reply coverage and invalidates an in-flight reply read', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord()
  useStore.setState({ serviceInstance: 'test' })
  vi.mocked(showsSession).mockReturnValue(true)
  handleTerminalEvent({
    type: 'reply',
    sessionId: r.id,
    generation: 3,
    previous: null,
    reply: replies[0],
  })
  const waiting = deferred()
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(ipc.terminalSnapshot).mockImplementationOnce(async () => {
    await waiting.promise
    return { ...r.snapshot!, replies }
  })
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledOnce()

  forgetSession(r.id)
  const first = replyRecord(3, 1)
  vi.mocked(ipc.sessionsList).mockResolvedValue([first])
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...first.snapshot!, replies: [replies[0]] })
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
  waiting.resolve()
  await waiting.promise
  await Promise.resolve()
  expect(useStore.getState().sessions[r.id].replies).toEqual([replies[0]])
})

test('a live reply before its session record is persisted during reconciliation', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord()
  useStore.setState({ serviceInstance: 'test', simple: { startedMs: 1, log: [] } })
  vi.mocked(showsSession).mockReturnValue(true)
  handleTerminalEvent({
    type: 'reply',
    sessionId: r.id,
    generation: 3,
    previous: 1,
    reply: replies[1],
  })
  expect(useStore.getState().simple!.log).toEqual([])
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...r.snapshot!, replies })
  await reconcileSessions(false)
  await vi.waitFor(() => expect(useStore.getState().simple!.log).toHaveLength(2))
  expect(useStore.getState().simple!.log.map((e) => e.kind === 'reply' && e.sequence)).toEqual([
    1, 2,
  ])
})

test('an in-flight reply snapshot preserves earlier replies after a newer live event', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord()
  const fetched = deferred()
  useStore.setState({ serviceInstance: 'test', simple: { startedMs: 1, log: [] } })
  vi.mocked(showsSession).mockReturnValue(true)
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(ipc.terminalSnapshot).mockImplementationOnce(async () => {
    await fetched.promise
    return { ...r.snapshot!, replies }
  })
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(1)
  handleTerminalEvent({
    type: 'reply',
    sessionId: r.id,
    generation: 3,
    previous: 1,
    reply: replies[1],
  })
  fetched.resolve()
  await vi.waitFor(() => expect(useStore.getState().simple!.log).toHaveLength(2))
  expect(useStore.getState().simple!.log.map((e) => e.kind === 'reply' && e.sequence)).toEqual([
    1, 2,
  ])
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(1)
})

test('reply reconciliation skips sessions outside this window and fetches when shown', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord()
  useStore.setState({ serviceInstance: 'test' })
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(showsSession).mockReturnValue(false)
  await reconcileSessions(false)
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).not.toHaveBeenCalled()
  vi.mocked(showsSession).mockReturnValue(true)
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...r.snapshot!, replies })
  await reconcileSessions(false)
  await vi.waitFor(() => expect(useStore.getState().sessions[r.id].replies).toHaveLength(2))
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(1)
})

test('a reply snapshot older than live state is covered without repeated fetches', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord(2)
  useStore.setState({ serviceInstance: 'test' })
  useStore.getState().setSession(r.id, { generation: 3, running: true })
  vi.mocked(showsSession).mockReturnValue(true)
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...r.snapshot!, replies })
  await reconcileSessions(false)
  await reconcileSessions(false)
  expect(useStore.getState().sessions[r.id].generation).toBe(3)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(1)
})

test('contiguous live replies extend snapshot coverage and a gap reads a snapshot', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = replyRecord(3, 1)
  useStore.setState({ serviceInstance: 'test' })
  vi.mocked(showsSession).mockReturnValue(true)
  vi.mocked(ipc.sessionsList).mockResolvedValue([r])
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({ ...r.snapshot!, replies: [replies[0]] })
  await reconcileSessions(false)
  await vi.waitFor(() => expect(useStore.getState().sessions[r.id].replies).toHaveLength(1))
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(1)
  // Reply sequences come from the hook journal, so the next reply needn't be sequence + 1.
  const live = (sequence: number, previous: number) =>
    handleTerminalEvent({
      type: 'reply',
      sessionId: r.id,
      generation: 3,
      previous,
      reply: { sequence, atMs: sequence + 5, text: `Reply ${sequence}`, turn: null },
    })
  live(4, 1)
  vi.mocked(ipc.sessionsList).mockResolvedValue([replyRecord(3, 4)])
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(1)
  live(9, 7)
  vi.mocked(ipc.sessionsList).mockResolvedValue([replyRecord(3, 9)])
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
})

test('a first live reply of a newer run is covered without a snapshot', async () => {
  const { reconcileSessions } = await import('./sessions')
  useStore.setState({ serviceInstance: 'test' })
  vi.mocked(showsSession).mockReturnValue(true)
  handleTerminalEvent({
    type: 'reply',
    sessionId: 'reply-session',
    generation: 3,
    previous: null,
    reply: replies[0],
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([replyRecord(3, 1)])
  await reconcileSessions(false)
  expect(ipc.terminalSnapshot).not.toHaveBeenCalled()
})

test('replies read for a newer run keep every field of its snapshot', async () => {
  const { reconcileSessions } = await import('./sessions')
  const r = { ...replyRecord(), interrupted: true }
  useStore.setState({ serviceInstance: 'test' })
  useStore.getState().setSession(r.id, { generation: 2, running: false })
  vi.mocked(showsSession).mockReturnValue(true)
  // A list older than the reply read still names the previous run.
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    { ...r, snapshot: { ...r.snapshot!, generation: 2, running: false } },
  ])
  await reconcileSessions(false)
  const activity = [{ sequence: 1, atMs: 5, tool: 'Edit', target: null, turn: null }]
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue({
    ...r.snapshot!,
    replies,
    activity,
    notice: 'Briefing notice',
  } as TerminalSnapshot)
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    { ...r, snapshot: { ...r.snapshot!, generation: 2, running: false, lastReply: 2 } },
  ])
  await reconcileSessions(false)
  await vi.waitFor(() => expect(useStore.getState().sessions[r.id].generation).toBe(3))
  expect(useStore.getState().sessions[r.id]).toMatchObject({
    running: true,
    replies,
    activity,
    notice: 'Briefing notice',
  })
  // The listing's `interrupted` described its run, not the newer one just read.
  expect(useStore.getState().sessions[r.id].interrupted).toBeUndefined()
})

test('an Auto planner uses its background worktree highlights with its own session', async () => {
  useStore.setState({ highlighted: [] })
  useStore.getState().patchTask('p', 'background', { highlighted: ['web'] })
  const auto = { goal: 'Background goal', fixFloor: null, effortNote: '', commit: false }
  await startTerminal(PLAN_SCOPE, 'claude', 'background', 'p', { kickoff: { kind: 'plan' }, auto })
  expect(ipc.planStart).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p' }),
    ['web'],
    expect.anything(),
    expect.any(String),
    false,
    { kind: 'plan' },
    auto,
    undefined,
    undefined,
    'background',
    false,
    undefined,
    false,
  )
  expect(useStore.getState().highlighted).toEqual([])
  expect(useStore.getState().activeTask).toBeNull()
  expect(
    useStore.getState().planStartedWith[sessionId(PLAN_SCOPE, 'claude', 'background', 'p')],
  ).toBe('web')
})

test.each(['start', 'restart'] as const)(
  'Plan dock %s keeps a tracked Auto planner’s worktree highlights and briefing',
  async (action) => {
    recordPlannerLaunches()
    useStore.setState({ highlighted: [] })
    const sid = sessionId(PLAN_SCOPE, 'claude', 'background', 'p')
    const auto = { goal: 'Background goal', fixFloor: null, effortNote: '', commit: false }
    useStore.getState().patchTask('p', 'background', {
      highlighted: ['web'],
      auto: {
        runId: 'r',
        status: 'paused',
        stage: 'plan',
        goal: auto.goal,
        effort: 'light',
        device: 'claude',
        round: 0,
        merge: { mode: 'ask', destinationBranch: 'main' },
        log: [],
        sessionId: sid,
        sessionBrief: { sessionId: sid, auto, kickoff: { kind: 'plan' } },
      },
    })
    if (action === 'restart') await restartTerminal(PLAN_SCOPE, 'claude', 'background')
    else await startTerminal(PLAN_SCOPE, 'claude', 'background')
    expect(ipc.planStart).toHaveBeenCalledWith(
      expect.anything(),
      ['web'],
      expect.anything(),
      expect.any(String),
      action === 'restart',
      { kind: 'plan' },
      auto,
      undefined,
      undefined,
      'background',
      false,
      undefined,
      // The person started it from the Plan dock, so a merge agent's reservation doesn't apply.
      true,
    )
    expect(useStore.getState().highlighted).toEqual([])
    expect(useStore.getState().planStartedWith[sid]).toBe('web')
  },
)

test('a signed-out restart keeps the existing process and does not save launch drafts', async () => {
  const { requireProviderAuth } = await import('./providerAuth')
  vi.mocked(requireProviderAuth).mockRejectedValueOnce(new Error('Provider setup required'))
  await restartTerminal('web', 'dev', null)
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(ipc.terminalStart).not.toHaveBeenCalled()
  expect(savePlanDraft).not.toHaveBeenCalled()
})

test('explicit stack detection selects or clears the target while terminal restarts recover it', async () => {
  const codex = { id: 'codex', name: 'Codex', command: 'codex', kind: 'agent' as const }
  useStore.setState({ devices: [{ ...codex, category: 'agent', source: 'builtin' }] })
  expect(await startMapAgent('p', codex, STACK_AGENT_TERMINAL, { stackId: 'stack-id' })).toBe(true)
  expect(ipc.stackAgentStart).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining(codex),
    expect.any(String),
    false,
    { stackId: 'stack-id' },
    true, // manual
  )
  await restartTerminal(MAP_SCOPE, STACK_AGENT_TERMINAL, null)
  expect(ipc.stackAgentStart).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining(codex),
    expect.any(String),
    true,
    undefined,
    true, // manual
  )
  expect(await startMapAgent('p', codex, STACK_AGENT_TERMINAL)).toBe(true)
  expect(ipc.stackAgentStart).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining(codex),
    expect.any(String),
    false,
    {},
    true, // manual
  )
  // Starting a retained tile after reload has no in-memory detection request.
  await startTerminal(MAP_SCOPE, STACK_AGENT_TERMINAL, null)
  expect(ipc.stackAgentStart).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining(codex),
    expect.any(String),
    false,
    undefined,
    true, // manual
  )
})

test('New conversation sends an explicit fresh intent without stopping or replaying kickoff in the frontend', async () => {
  const { newConversation } = await import('./sessions')
  const terminalId = useStore.getState().addRootTerminal(agent)
  const sid = sessionId(TASK_ROOT_SCOPE, terminalId, null, 'p')
  useStore.getState().setSession(sid, { generation: 1, running: true })
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  const request = await newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')
  expect(request).toEqual(expect.any(String))
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.slice(5)).toEqual([
    undefined,
    false,
    undefined,
    true,
    undefined,
    undefined,
    true,
  ])
  expect(useStore.getState().simple?.log.at(-1)).toMatchObject({
    kind: 'action',
    action: 'newConversation',
    sessionId: sid,
  })
})

test('New conversation rejects Auto ownership and duplicate in-flight clicks', async () => {
  const { newConversation } = await import('./sessions')
  const terminalId = useStore.getState().addRootTerminal(agent)
  const sid = sessionId(TASK_ROOT_SCOPE, terminalId, null, 'p')
  useStore.setState({ auto: { status: 'paused', sessionId: sid } as import('../types').AutoRun })
  await expect(newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')).rejects.toThrow('Stop Auto')
  expect(ipc.taskRootStart).not.toHaveBeenCalled()
  useStore.setState({ auto: null })
  const gate = deferred()
  vi.mocked(ipc.taskRootStart).mockImplementationOnce(async () => {
    await gate.promise
    return ''
  })
  const first = newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')
  await newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')
  gate.resolve()
  await first
  expect(ipc.taskRootStart).toHaveBeenCalledTimes(1)
})

test('a refused fresh launch does not mistake the old running process for success and reuses an uncertain request', async () => {
  const { newConversation } = await import('./sessions')
  const terminalId = useStore.getState().addRootTerminal(agent)
  const sid = sessionId(TASK_ROOT_SCOPE, terminalId, null, 'p')
  useStore.getState().setSession(sid, { generation: 1, running: true })
  vi.mocked(ipc.terminalSnapshot).mockResolvedValue(snapshot(true, 1))
  vi.mocked(ipc.taskRootStart).mockRejectedValue(new Error('Reply lost'))
  expect(await newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')).toBeUndefined()
  const firstRequest = vi.mocked(ipc.taskRootStart).mock.lastCall?.[4]
  expect(useStore.getState().message).toContain('Reply lost')
  expect(useStore.getState().simple?.log ?? []).toHaveLength(0)
  expect(await newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')).toBeUndefined()
  expect(vi.mocked(ipc.taskRootStart).mock.lastCall?.[4]).toBe(firstRequest)
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
})

test('fresh-conversation generations reset context telemetry in live state', () => {
  const sid = sessionId('web', 'dev', null, 'p')
  const status = snapshot(true, 1).status
  status.context = {
    usedTokens: 90000,
    windowTokens: 100000,
    usedPercent: 90,
    observedMs: 100,
    compaction: 'compacting',
    lastCompactionMs: null,
  }
  useStore.getState().setSession(sid, { generation: 1, running: true, status })
  handleTerminalEvent({
    type: 'started',
    sessionId: sid,
    generation: 2,
    startedMs: 200,
    notice: null,
  })
  expect(useStore.getState().sessions[sid].status?.context).toBeUndefined()
})

test('a lost fresh-launch reply is reconciled by request ID even when the new process already exited', async () => {
  const { newConversation } = await import('./sessions')
  const terminalId = useStore.getState().addRootTerminal(agent)
  const sid = sessionId(TASK_ROOT_SCOPE, terminalId, null, 'p')
  useStore.getState().setSession(sid, { generation: 1, running: true })
  vi.mocked(ipc.taskRootStart).mockImplementationOnce(async (...args) => {
    vi.mocked(ipc.sessionsList).mockResolvedValue([
      {
        id: sid,
        metadata: { projectId: 'p', componentId: TASK_ROOT_SCOPE, terminalId, kind: 'agent' },
        spec: { cwd: '/p' },
        requestIds: [args[4]],
        history: [],
        interrupted: false,
        snapshot: snapshot(false, 2),
      },
    ] as unknown as Awaited<ReturnType<typeof ipc.sessionsList>>)
    throw new Error('Reply lost')
  })
  expect(await newConversation(TASK_ROOT_SCOPE, terminalId, null, 'p')).toEqual(expect.any(String))
  expect(useStore.getState().sessions[sid].generation).toBe(2)
  expect(useStore.getState().simple?.log.at(-1)).toMatchObject({
    action: 'newConversation',
    generation: 2,
  })
  expect(useStore.getState().message ?? '').not.toContain('Reply lost')
})

test('a manual launch beside a running merge agent starts and offers to stop the agent', async () => {
  vi.mocked(ipc.worktreeReservations).mockResolvedValueOnce([
    { id: 'merge', name: 'Merge feature → main' },
  ])
  await startTerminal('web', 'dev')
  await vi.waitFor(() =>
    expect(useStore.getState().message).toContain('“Merge feature → main” is still running'),
  )
  expect(ipc.terminalStart).toHaveBeenCalled()
  expect(ipc.worktreeReservations).toHaveBeenCalledWith(useStore.getState().project!.root)
  expect(useStore.getState().messageAction?.label).toBe('Stop merge agent')
})

test('an automated launch never asks about reservations', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  await startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
    kickoff: { kind: 'implementPlan' },
  })
  expect(ipc.worktreeReservations).not.toHaveBeenCalled()
})

test('the planner launches with the plan role’s model', async () => {
  setModel('plan', 'claude', 'opus')
  await restartTerminal(PLAN_SCOPE, 'claude')
  expect(vi.mocked(ipc.planStart).mock.lastCall?.[2]).toMatchObject({ model: 'opus' })
  setModel('plan', 'claude', '')
  await restartTerminal(PLAN_SCOPE, 'claude')
  expect(vi.mocked(ipc.planStart).mock.lastCall?.[2]).not.toHaveProperty('model')
})

test('a refused model is reported once per run of the session', async () => {
  const sid = sessionId('web', 'dev', null, 'p')
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    {
      id: sid,
      metadata: {
        projectId: 'p',
        componentId: 'web',
        terminalId: 'dev',
        name: 'Builder',
        kind: 'agent',
        adapter: 'codex',
        model: 'made-up',
      },
      spec: { command: 'codex', cwd: '/p' },
      history: [],
    },
  ] as unknown as Awaited<ReturnType<typeof ipc.sessionsList>>)
  const notices: string[] = []
  useStore.setState({ setMessage: (text) => void notices.push(String(text)) })
  const refuse = async (generation: number) => {
    const base = { sessionId: sid, generation }
    handleTerminalEvent({ ...base, type: 'started', startedMs: Date.now(), notice: null })
    const status = { ...snapshot(true).status, modelRejected: 'Not supported.' }
    handleTerminalEvent({ ...base, type: 'status', status })
    handleTerminalEvent({ ...base, type: 'status', status })
    await new Promise((done) => setTimeout(done))
  }
  await refuse(3)
  await vi.waitFor(() => expect(notices).toHaveLength(1))
  expect(notices[0]).toMatch(/^Builder can't use model ‘made-up’ \(Codex\): Not supported\./)
  await refuse(4)
  await vi.waitFor(() => expect(notices).toHaveLength(2))
})

test('closing the Chat lead’s tile stops it without forgetting its record', async () => {
  const sid = sessionId(TASK_ROOT_SCOPE, 'lead', null, 'p')
  useChatTeams.setState({
    teams: { p: [{ task: null, lead: { sessionId: sid } } as never] },
  })
  useStore.setState({ sessions: { [sid]: { running: true, generation: 1 } as SessionState } })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'lead', sid)
  expect(ipc.terminalStop).toHaveBeenCalledWith(sid)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test.each([
  ['stays closed', 1, true, false],
  ['returns for a later run', 2, true, true],
  ['stays when nobody closed it', 1, false, true],
])('a stopped Chat lead’s tile %s', async (_name, generation, closed, shown) => {
  const sid = sessionId(TASK_ROOT_SCOPE, 'lead', null, 'p')
  useChatTeams.setState({
    teams: { p: [{ task: null, state: 'running', lead: { sessionId: sid } } as never] },
  })
  useStore.setState({ sessions: { [sid]: { running: true, generation: 1 } as SessionState } })
  if (closed) await removeTaskTerminal(TASK_ROOT_SCOPE, 'lead', sid)
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    {
      id: sid,
      metadata: {
        projectId: 'p',
        componentId: TASK_ROOT_SCOPE,
        terminalId: 'lead',
        name: 'Lead',
        kind: 'agent',
      },
      spec: { command: 'codex', cwd: '/p' },
      snapshot: { ...snapshot(false), generation },
      history: [],
    },
  ] as unknown as Awaited<ReturnType<typeof ipc.sessionsList>>)
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  const { reconcileSessions } = await import('./sessions')
  await reconcileSessions()
  expect(!!useStore.getState().runtimeTerminals[sid]).toBe(shown)
})

test('a Chat lead without a team keeps its record too', async () => {
  const sid = sessionId(TASK_ROOT_SCOPE, 'lead', null, 'p')
  useStore.setState({
    simple: { selectedAgent: sid } as never,
    sessions: { [sid]: { running: true, generation: 1 } as SessionState },
  })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'lead', sid)
  expect(ipc.terminalStop).toHaveBeenCalledWith(sid)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('closing the tile of a Build still being reserved cancels its request', async () => {
  const { preparingBuilds } = await import('./buildTransition')
  const sid = sessionId(TASK_ROOT_SCOPE, 'builder', null, 'p')
  preparingBuilds.set(sid, { projectId: 'p', task: null, requestId: 'request' })
  try {
    await removeTaskTerminal(TASK_ROOT_SCOPE, 'builder', sid)
  } finally {
    preparingBuilds.delete(sid)
  }
  const cancel = { kind: 'cancel', requestId: 'request' }
  expect(ipc.buildControl).toHaveBeenCalledWith('p', null, cancel)
})

test('a root terminal that is not the Chat lead is stopped and forgotten', async () => {
  useStore.setState({
    rootTerminals: [{ id: 'other', name: 'Other', command: 'cat', kind: 'agent' }],
  })
  const sid = sessionId(TASK_ROOT_SCOPE, 'other', null, 'p')
  useChatTeams.setState({
    teams: { p: [{ task: null, lead: { sessionId: 'lead' } } as never] },
  })
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  await startTerminal(TASK_ROOT_SCOPE, 'other', null, 'p')
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'other', sid)
  expect(ipc.sessionForget).toHaveBeenCalledWith(sid)
})

const railRecord = (
  componentId: string,
  terminalId: string,
  { projectId = 'p', task = null as string | null, kind = 'shell' } = {},
) =>
  ({
    id: sessionId(componentId, terminalId, task, projectId),
    metadata: { projectId, componentId, terminalId, task, kind, name: terminalId },
    spec: { command: 'cat', cwd: '/p' },
    history: [],
  }) as unknown as SessionRecord

const closeRow = (record: SessionRecord) => {
  // Its refresh finds the same service, so nothing counts as a reconnect.
  useStore.setState({ serviceInstance: 'test' })
  return closeSession(record)
}

test('closing a session waits for its exit, then forgets it and keeps the map terminal', async () => {
  const record = railRecord('web', 'dev', { kind: 'task' })
  vi.mocked(ipc.terminalSnapshot)
    .mockResolvedValueOnce({ running: true } as TerminalSnapshot)
    .mockImplementationOnce(async () => {
      expect(ipc.sessionForget).not.toHaveBeenCalled()
      return { running: false } as TerminalSnapshot
    })
  await closeRow(record)
  expect(ipc.terminalStop).toHaveBeenCalledWith(record.id)
  expect(ipc.terminalSnapshot).toHaveBeenCalledTimes(2)
  expect(ipc.sessionForget).toHaveBeenCalledWith(record.id)
  expect(hasTerminal()).toBe(true)
})

test('closing a session of an inactive project removes its worktree terminal only there', async () => {
  const shell = { id: 'sh', name: 'Shell', command: '', kind: 'shell' as const }
  useStore.setState({ rootTerminals: [shell] })
  useStore.getState().loadProject({ ...project, projectId: 'q', root: '/q' })
  useStore.setState({ rootTerminals: [shell] })
  expect(useStore.getState().project?.id).toBe('q')
  await closeRow(railRecord(TASK_ROOT_SCOPE, 'sh'))
  expect(useStore.getState().projects.p.state?.rootTerminals).toEqual([])
  expect(useStore.getState().rootTerminals).toEqual([shell])
  expect(ipc.sessionForget).toHaveBeenCalledOnce()
})

test('closing a Build still being reserved cancels its request', async () => {
  const { preparingBuilds } = await import('./buildTransition')
  const record = railRecord(TASK_ROOT_SCOPE, 'builder', { kind: 'agent' })
  preparingBuilds.set(record.id, { projectId: 'p', task: null, requestId: 'request' })
  try {
    await closeRow(record)
  } finally {
    preparingBuilds.delete(record.id)
  }
  const cancel = { kind: 'cancel', requestId: 'request' }
  expect(ipc.buildControl).toHaveBeenCalledWith('p', null, cancel)
})

test('closing the Chat lead from the rail stops it, closes its tile and keeps its record', async () => {
  const record = railRecord(TASK_ROOT_SCOPE, 'lead', { kind: 'agent' })
  useChatTeams.setState({
    teams: { p: [{ task: null, lead: { sessionId: record.id } } as never] },
  })
  useStore.setState({ sessions: { [record.id]: { running: true, generation: 4 } as SessionState } })
  await closeRow(record)
  expect(ipc.terminalStop).toHaveBeenCalledWith(record.id)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
  expect(useStore.getState().simple?.closedLeads).toEqual([{ sessionId: record.id, generation: 4 }])
})

test('closing an agent an unfinished Auto run owns keeps its record and terminal', async () => {
  const record = railRecord(TASK_ROOT_SCOPE, 'auto', { kind: 'agent' })
  const terminal = { id: 'auto', name: 'Auto', command: 'claude', kind: 'agent' as const }
  useStore.setState({
    rootTerminals: [terminal],
    auto: { status: 'running', sessionId: record.id } as never,
  })
  await closeRow(record)
  expect(ipc.terminalStop).toHaveBeenCalledWith(record.id)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
  expect(useStore.getState().rootTerminals).toEqual([terminal])
})

test.each([
  ['detection', railRecord(MAP_SCOPE, MAP_AGENT_TERMINAL, { kind: 'agent' }), false],
  ['review', railRecord(REVIEW_SCOPE, 'r', { kind: 'agent' }), false],
  ['a closed project’s agent', railRecord('api', 'a', { projectId: 'x', kind: 'agent' }), false],
  ['a closed project’s shell', railRecord('api', 's', { projectId: 'x' }), true],
  ['a planner', railRecord(PLAN_SCOPE, 'claude', { kind: 'agent' }), true],
])('closing %s stops it and forgets it only when nothing reads it', async (_n, record, forgets) => {
  await closeRow(record)
  expect(ipc.terminalStop).toHaveBeenCalledWith(record.id)
  expect(vi.mocked(ipc.sessionForget).mock.calls.length).toBe(forgets ? 1 : 0)
})

test('a failed close rejects and leaves the terminal in place', async () => {
  const shell = { id: 'sh', name: 'Shell', command: '', kind: 'shell' as const }
  useStore.setState({ rootTerminals: [shell] })
  vi.mocked(ipc.terminalStop).mockRejectedValueOnce(new Error('Disconnected'))
  await expect(closeRow(railRecord(TASK_ROOT_SCOPE, 'sh'))).rejects.toThrow('Disconnected')
  expect(ipc.sessionForget).not.toHaveBeenCalled()
  expect(useStore.getState().rootTerminals).toEqual([shell])
})

test('closing during a restart stops the new run from launching', async () => {
  vi.mocked(ipc.taskRootStart).mockResolvedValue('')
  useStore.setState({
    rootTerminals: [{ id: 'sh', name: 'Shell', command: '', kind: 'shell' }],
  })
  const record = railRecord(TASK_ROOT_SCOPE, 'sh')
  const stopping = deferred()
  // The restart is held in its own stop when the row is closed.
  vi.mocked(ipc.terminalStop).mockReturnValueOnce(stopping.promise)
  const restart = restartTerminal(TASK_ROOT_SCOPE, 'sh', null)
  await vi.waitFor(() => expect(ipc.terminalStop).toHaveBeenCalledOnce())
  const close = closeRow(record)
  stopping.resolve()
  await Promise.all([restart, close])
  expect(ipc.taskRootStart).not.toHaveBeenCalled()
  expect(ipc.sessionForget).toHaveBeenCalledWith(record.id)
})

test('closing during a launch stops the run it started before forgetting it', async () => {
  const launched = deferred()
  vi.mocked(ipc.taskRootStart).mockImplementationOnce(async () => {
    await launched.promise
    return ''
  })
  useStore.setState({
    rootTerminals: [{ id: 'sh', name: 'Shell', command: '', kind: 'shell' }],
  })
  const start = startTerminal(TASK_ROOT_SCOPE, 'sh', null, 'p')
  await vi.waitFor(() => expect(ipc.taskRootStart).toHaveBeenCalledOnce())
  const close = closeRow(railRecord(TASK_ROOT_SCOPE, 'sh'))
  await new Promise((done) => setTimeout(done))
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  launched.resolve()
  await Promise.all([start, close])
  expect(ipc.terminalStop).toHaveBeenCalledOnce()
  expect(ipc.sessionForget).toHaveBeenCalledOnce()
})

test.each([
  ['a running lead stage', 'running', false],
  ['a settled lead stage', 'completed', true],
])(
  'closing a planner tracked by %s decides whether its record stays',
  async (_n, state, forgets) => {
    const record = railRecord(PLAN_SCOPE, 'claude', { kind: 'agent' })
    const result = JSON.stringify({ sessionId: record.id, startedMs: 1 })
    const requests = [{ action: 'startPlan', state, result }]
    useChatTeams.setState({
      teams: { p: [{ task: null, lead: { sessionId: 'lead' }, requests } as never] },
    })
    await closeRow(record)
    expect(ipc.terminalStop).toHaveBeenCalledWith(record.id)
    expect(vi.mocked(ipc.sessionForget).mock.calls.length).toBe(forgets ? 1 : 0)
  },
)

test('closing the agent queued to become the Chat lead keeps its record', async () => {
  const record = railRecord(TASK_ROOT_SCOPE, 'next', { kind: 'agent' })
  const team = { task: null, lead: { sessionId: 'old' }, reset: { nextSession: record.id } }
  useChatTeams.setState({ teams: { p: [team as never] } })
  await closeRow(record)
  expect(ipc.terminalStop).toHaveBeenCalledWith(record.id)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('a closed session does not return from a list read before it closed', async () => {
  const record = railRecord(TASK_ROOT_SCOPE, 'sh')
  useStore.setState({ serviceInstance: 'test' })
  const listed = deferred()
  vi.mocked(ipc.sessionsList).mockImplementationOnce(async () => {
    await listed.promise
    return [record]
  })
  const { reconcileSessions } = await import('./sessions')
  const stale = reconcileSessions()
  const close = closeRow(record)
  await vi.waitFor(() => expect(ipc.sessionForget).toHaveBeenCalledOnce())
  listed.resolve()
  await Promise.all([stale, close])
  expect(useStore.getState().sessionRecords).toEqual([])
  expect(useStore.getState().runtimeTerminals[record.id]).toBeUndefined()
})

test('a stale snapshot cannot confirm a lost Build reply', async () => {
  const terminalId = useStore.getState().addRootTerminal(agent)
  vi.mocked(ipc.taskRootStart).mockRejectedValueOnce(new Error('Build delivery uncertain'))
  vi.mocked(ipc.terminalSnapshot).mockResolvedValueOnce({ running: true } as TerminalSnapshot)
  await expect(
    startTerminal(TASK_ROOT_SCOPE, terminalId, null, 'p', {
      kickoff: { kind: 'implementPlan' },
      build: {
        planner: 'planner',
        generation: 7,
        manual: true,
        approvedMs: 1,
        plan: { text: 'approved', cut: false },
      },
    }),
  ).rejects.toThrow('Build delivery uncertain')
  expect(ipc.taskRootStart).toHaveBeenCalledOnce()
})

test.each(['auto', 'stage', 'provider'])('Build and Forget preserve a %s agent', async (owner) => {
  const r = railRecord(TASK_ROOT_SCOPE, 'worker', { kind: 'agent' })
  const sessionId = r.id
  useStore.setState({ sessionRecords: [r], sessions: { [sessionId]: { running: true } } })
  if (owner === 'auto')
    useStore.setState({ auto: { status: 'paused', inputSessionId: sessionId } as never })
  if (owner === 'stage')
    useChatTeams.setState({
      teams: {
        p: [
          {
            task: null,
            lead: { sessionId: 'lead' },
            requests: [
              {
                action: 'startBuild',
                state: 'running',
                result: JSON.stringify({ sessionId, startedMs: 1 }),
              },
            ],
          } as never,
        ],
      },
    })
  if (owner === 'provider')
    useChatTeams.setState({ runs: { p: [{ state: 'paused', jobs: [{ sessionId }] } as never] } })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'worker', sessionId)
  expect(ipc.terminalStop).toHaveBeenCalledWith(sessionId)
  useStore.getState().setSession(sessionId, { running: false })
  await expect(forgetFinished(r)).rejects.toThrow()
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})
test('discard rechecks each record, keeps failed tiles and removes successful ones only after forget', async () => {
  const bad = railRecord(TASK_ROOT_SCOPE, 'bad')
  const good = railRecord('web', 'dev')
  const live = railRecord(TASK_ROOT_SCOPE, 'live')
  useStore.setState({
    serviceInstance: 'test',
    keptTerminals: [bad.id, good.id, live.id],
    sessions: {
      [bad.id]: { running: false },
      [good.id]: { running: false },
      [live.id]: { running: false },
    },
    componentTerminals: [{ componentId: 'web', terminalId: 'dev' }],
  })
  vi.mocked(ipc.sessionForget)
    .mockRejectedValueOnce(new Error('busy'))
    .mockImplementationOnce(async () => {
      expect(useStore.getState().componentTerminals).toHaveLength(1)
      useStore.getState().setSession(live.id, { running: true })
    })
  await expect(discardFinished([bad, good, live])).rejects.toThrow(/bad.*live/)
  expect(ipc.sessionForget).toHaveBeenCalledTimes(2)
  expect(useStore.getState().componentTerminals).toEqual([])
  expect(useStore.getState().keptTerminals).toEqual([bad.id, live.id])
  expect(hasTerminal()).toBe(true)
})

test('a successful background exit stays listed for Finished', () => {
  const id = sessionId('web', 'dev', null, 'p')
  useStore.setState({ chatMode: false, sessions: { [id]: { running: true, generation: 1 } } })
  handleTerminalEvent({ type: 'exited', sessionId: id, generation: 1, exitCode: 0, exitedMs: 100 })
  expect(useStore.getState().keptTerminals).toContain(id)
})

test('a confirmation for an older run cannot forget a newly exited run', async () => {
  const record = railRecord('web', 'dev')
  record.snapshot = { generation: 1, running: false } as TerminalSnapshot
  useStore.getState().setSession(record.id, { generation: 2, running: false })
  await expect(forgetFinished(record)).rejects.toThrow('restarted')
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('removing a protected Build tile still cancels its preparing request', async () => {
  const { preparingBuilds } = await import('./buildTransition')
  const sid = sessionId(TASK_ROOT_SCOPE, 'worker', null, 'p')
  useStore.setState({ auto: { status: 'paused', sessionId: sid } as never })
  preparingBuilds.set(sid, { projectId: 'p', task: null, requestId: 'prep-auto' })
  try {
    await removeTaskTerminal(TASK_ROOT_SCOPE, 'worker', sid)
  } finally {
    preparingBuilds.delete(sid)
  }
  expect(ipc.buildControl).toHaveBeenCalledWith('p', null, {
    kind: 'cancel',
    requestId: 'prep-auto',
  })
})

test('stopping a running Auto runtime terminal keeps its Build tile and record', async () => {
  const sid = sessionId(WORKER_SCOPE, 'sub', null, 'p')
  useStore.setState({
    auto: { status: 'paused', inputSessionId: sid } as never,
    sessions: { [sid]: { running: true, generation: 1 } },
    keptTerminals: [sid],
    runtimeTerminals: {
      [sid]: {
        projectId: 'p',
        taskId: null,
        componentId: WORKER_SCOPE,
        terminal: { id: 'sub', name: 'Sub', command: 'claude', kind: 'agent' },
      },
    },
  })
  await removeTaskTerminal(WORKER_SCOPE, 'sub', sid)
  expect(ipc.terminalStop).toHaveBeenCalledWith(sid)
  expect(useStore.getState().keptTerminals).toContain(sid)
  expect(useStore.getState().runtimeTerminals[sid]).toBeDefined()
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('a Chat lead that Auto also owns keeps its worktree terminal on remove and close', async () => {
  const r = railRecord(TASK_ROOT_SCOPE, 'lead', { kind: 'agent' })
  useStore.setState({
    rootTerminals: [{ id: 'lead', name: 'Lead', command: 'claude', kind: 'agent' }],
    simple: { selectedAgent: r.id } as never,
    auto: { status: 'paused', sessionId: r.id } as never,
    sessionRecords: [r],
    sessions: { [r.id]: { running: true, generation: 1 } },
    keptTerminals: [r.id],
  })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'lead', r.id)
  expect(useStore.getState().rootTerminals).toHaveLength(1)
  expect(useStore.getState().keptTerminals).toContain(r.id)
  await closeSession(r)
  expect(useStore.getState().rootTerminals).toHaveLength(1)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('reconcile keeps a terminal when it moves from running to exited or interrupted', async () => {
  const exitedSid = sessionId('web', 'dev', null, 'p')
  const interruptedSid = sessionId('web', 'build', null, 'p')
  useStore.setState({
    serviceInstance: 'test',
    chatMode: false,
    sessions: {
      [exitedSid]: { running: true, generation: 1 },
      [interruptedSid]: { running: true, generation: 2 },
    },
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    {
      id: exitedSid,
      metadata: {
        projectId: 'p',
        componentId: 'web',
        terminalId: 'dev',
        name: 'Dev',
        kind: 'shell',
      },
      spec: { command: 'npm run dev', cwd: '/p' },
      snapshot: { ...snapshot(false), generation: 1, exitCode: 0, exitedMs: 10 },
      history: [],
    },
    {
      id: interruptedSid,
      metadata: {
        projectId: 'p',
        componentId: 'web',
        terminalId: 'build',
        name: 'Build',
        kind: 'shell',
      },
      spec: { command: 'npm run build', cwd: '/p' },
      snapshot: { ...snapshot(false), generation: 2 },
      interrupted: true,
      history: [],
    },
  ] as unknown as Awaited<ReturnType<typeof ipc.sessionsList>>)
  const { reconcileSessions } = await import('./sessions')
  await reconcileSessions()
  expect(useStore.getState().keptTerminals).toContain(exitedSid)
  expect(useStore.getState().keptTerminals).toContain(interruptedSid)
})

test('closeSession keeps an Auto-owned runtime terminal tile and record', async () => {
  const r = railRecord(WORKER_SCOPE, 'sub', { kind: 'agent' })
  useStore.setState({
    auto: { status: 'paused', inputSessionId: r.id } as never,
    sessionRecords: [r],
    sessions: { [r.id]: { running: true, generation: 1 } },
    keptTerminals: [r.id],
    runtimeTerminals: {
      [r.id]: {
        projectId: 'p',
        taskId: null,
        componentId: WORKER_SCOPE,
        terminal: { id: 'sub', name: 'Sub', command: 'claude', kind: 'agent' },
      },
    },
  })
  await closeSession(r)
  expect(useStore.getState().keptTerminals).toContain(r.id)
  expect(useStore.getState().runtimeTerminals[r.id]).toBeDefined()
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('hydrateSession keeps a terminal that transitions from running to exited unless closed', async () => {
  const exitedSid = sessionId('web', 'snap-exit', null, 'p')
  const closedSid = sessionId('web', 'snap-closed', null, 'p')
  useStore.setState({
    chatMode: false,
    keptTerminals: [closedSid],
    sessions: {
      [exitedSid]: { running: true, generation: 1 },
      [closedSid]: { running: true, generation: 1 },
    },
  })
  vi.mocked(ipc.terminalSnapshot)
    .mockResolvedValueOnce({ ...snapshot(false), generation: 1, exitCode: 0, exitedMs: 10 })
    .mockResolvedValueOnce({ ...snapshot(false), generation: 1, exitCode: 0, exitedMs: 10 })
  await hydrateSession(exitedSid)
  expect(useStore.getState().keptTerminals).toContain(exitedSid)

  await removeTaskTerminal('web', 'snap-closed', closedSid)
  expect(useStore.getState().keptTerminals).not.toContain(closedSid)
  await hydrateSession(closedSid)
  expect(useStore.getState().keptTerminals).not.toContain(closedSid)
})

test('forgetFinished allows unknown/loading only when opted in, and never allows known owners', async () => {
  const unknown = railRecord(TASK_ROOT_SCOPE, 'old', { projectId: 'gone', kind: 'agent' })
  useStore.setState({
    sessionRecords: [unknown],
    sessions: { [unknown.id]: { running: false, generation: 1 } },
  })
  await expect(forgetFinished(unknown)).rejects.toThrow(/can’t check/)
  await forgetFinished(unknown, { allowUnknown: true })
  expect(ipc.sessionForget).toHaveBeenCalledWith(unknown.id)

  vi.mocked(ipc.sessionForget).mockClear()
  const owned = railRecord(TASK_ROOT_SCOPE, 'auto', { kind: 'agent' })
  useStore.setState({
    auto: { status: 'paused', sessionId: owned.id } as never,
    sessionRecords: [owned],
    sessions: { [owned.id]: { running: false, generation: 1 } },
  })
  await expect(forgetFinished(owned, { allowUnknown: true })).rejects.toThrow(/Auto/)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('removeTaskTerminal and closeSession do not mark a Chat lead closed when Auto owns it', async () => {
  const lead = railRecord(TASK_ROOT_SCOPE, 'lead', { kind: 'agent' })
  useChatTeams.setState({
    teams: { p: [{ task: null, lead: { sessionId: lead.id } } as never] },
  })
  useStore.setState({
    serviceInstance: 'test',
    auto: { status: 'paused', inputSessionId: lead.id } as never,
    simple: { startedMs: 1, log: [], selectedAgent: lead.id },
    sessionRecords: [lead],
    sessions: { [lead.id]: { running: true, generation: 1 } },
    keptTerminals: [lead.id],
    runtimeTerminals: {
      [lead.id]: {
        projectId: 'p',
        taskId: null,
        componentId: TASK_ROOT_SCOPE,
        terminal: { id: 'lead', name: 'Lead', command: 'claude', kind: 'agent' },
      },
    },
  })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'lead', lead.id)
  expect(useStore.getState().simple?.closedLeads).toBeUndefined()
  expect(useStore.getState().keptTerminals).toContain(lead.id)
  expect(useStore.getState().runtimeTerminals[lead.id]).toBeDefined()

  vi.mocked(ipc.sessionsList).mockResolvedValue([lead])
  await closeSession(lead)
  expect(useStore.getState().simple?.closedLeads).toBeUndefined()
  expect(useStore.getState().keptTerminals).toContain(lead.id)
  expect(useStore.getState().runtimeTerminals[lead.id]).toBeDefined()

  // After exit, reconciling must keep the Auto-owned lead's runtime terminal.
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    {
      ...lead,
      snapshot: { ...snapshot(false), generation: 1, exitCode: 0, exitedMs: 10 },
      history: [],
    },
  ] as unknown as Awaited<ReturnType<typeof ipc.sessionsList>>)
  const { reconcileSessions } = await import('./sessions')
  await reconcileSessions()
  expect(useStore.getState().runtimeTerminals[lead.id]).toBeDefined()
})

test('discardFinished drops runtimeTerminals again after reconcile', async () => {
  const r = railRecord(WORKER_SCOPE, 'sub', { kind: 'agent' })
  useStore.setState({
    serviceInstance: 'test',
    sessionRecords: [r],
    sessions: { [r.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [r.id],
    runtimeTerminals: {
      [r.id]: {
        projectId: 'p',
        taskId: null,
        componentId: WORKER_SCOPE,
        terminal: { id: 'sub', name: 'Sub', command: 'claude', kind: 'agent' },
      },
    },
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([
    {
      ...r,
      snapshot: { ...snapshot(false), generation: 1, exitCode: 0, exitedMs: 10 },
      history: [],
    },
  ] as unknown as Awaited<ReturnType<typeof ipc.sessionsList>>)
  await discardFinished([r])
  expect(ipc.sessionForget).toHaveBeenCalledWith(r.id)
  expect(useStore.getState().runtimeTerminals[r.id]).toBeUndefined()
})

test('forgetFinished removes the worktree tile and runtime entry without touching saved map terminals', async () => {
  const shell = railRecord('web', 'sh')
  useStore.setState({
    serviceInstance: 'test',
    nodes: [
      {
        id: 'web',
        position: { x: 0, y: 0 },
        data: {
          name: 'Web',
          kind: 'frontend',
          path: 'web',
          terminals: [{ id: 'sh', name: 'Shell', command: '', kind: 'shell' }],
        },
      } as never,
    ],
    componentTerminals: [{ componentId: 'web', terminalId: 'sh' }],
    sessionRecords: [shell],
    sessions: { [shell.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [shell.id],
    runtimeTerminals: {
      [shell.id]: {
        projectId: 'p',
        taskId: null,
        componentId: 'web',
        terminal: { id: 'sh', name: 'Shell', command: '', kind: 'shell' },
      },
    },
  })
  await forgetFinished(shell)
  expect(ipc.sessionForget).toHaveBeenCalledWith(shell.id)
  expect(useStore.getState().componentTerminals).toEqual([])
  expect(useStore.getState().keptTerminals).not.toContain(shell.id)
  expect(useStore.getState().runtimeTerminals[shell.id]).toBeUndefined()
  expect(useStore.getState().nodes[0].data.terminals).toHaveLength(1)
})

test('removeTaskTerminal keeps promised terminal and record when protection clears before confirming', async () => {
  const { sessionMetadata } = await import('../types')
  useChatTeams.setState({ teams: { p: [] }, runs: { p: [] } })
  const auto = railRecord(TASK_ROOT_SCOPE, 'worker', { kind: 'agent' })
  sessionMetadata.set(auto.id, { ...auto.metadata, task: null })
  useStore.setState({
    rootTerminals: [{ id: 'worker', name: 'Worker', command: 'claude', kind: 'agent' }],
    sessionRecords: [auto],
    sessions: { [auto.id]: { running: true, generation: 1 } },
    keptTerminals: [auto.id],
    auto: null,
  })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'worker', auto.id, {
    protected: true,
    autoOwned: true,
  })
  expect(ipc.terminalStop).toHaveBeenCalledWith(auto.id)
  expect(useStore.getState().rootTerminals).toHaveLength(1)
  expect(useStore.getState().keptTerminals).toContain(auto.id)
  expect(ipc.sessionForget).not.toHaveBeenCalled()

  vi.mocked(ipc.terminalStop).mockClear()
  const loading = railRecord(TASK_ROOT_SCOPE, 'check', { kind: 'agent' })
  sessionMetadata.set(loading.id, { ...loading.metadata, task: null })
  useStore.setState({
    rootTerminals: [{ id: 'check', name: 'Check', command: 'claude', kind: 'agent' }],
    sessionRecords: [loading],
    sessions: { [loading.id]: { running: true, generation: 1 } },
    keptTerminals: [loading.id],
  })
  await removeTaskTerminal(TASK_ROOT_SCOPE, 'check', loading.id, {
    protected: true,
    autoOwned: false,
  })
  expect(ipc.terminalStop).toHaveBeenCalledWith(loading.id)
  expect(useStore.getState().rootTerminals).toEqual([])
  expect(useStore.getState().keptTerminals).not.toContain(loading.id)
  expect(ipc.sessionForget).not.toHaveBeenCalled()
})

test('reconcileSessions removes a forgotten component shell tile before clearing its session state', async () => {
  const { emptyTaskWorkspace } = await import('../store')
  const { reconcileSessions } = await import('./sessions')
  const shell = railRecord('web', 'sh')
  const taskShell = railRecord('web', 'sh', { task: 't1' })
  useStore.setState({
    serviceInstance: 'test',
    nodes: [
      {
        id: 'web',
        position: { x: 0, y: 0 },
        data: {
          name: 'Web',
          kind: 'frontend',
          path: 'web',
          terminals: [{ id: 'sh', name: 'Shell', command: '', kind: 'shell' }],
        },
      } as never,
    ],
    componentTerminals: [{ componentId: 'web', terminalId: 'sh' }],
    taskWorkspaces: {
      t1: {
        ...emptyTaskWorkspace(),
        componentTerminals: [{ componentId: 'web', terminalId: 'sh' }],
      },
    },
    sessionRecords: [shell, taskShell],
    sessions: {
      [shell.id]: { running: false, generation: 1, exitCode: 0 },
      [taskShell.id]: { running: false, generation: 1, exitCode: 0 },
    },
    keptTerminals: [shell.id, taskShell.id],
    runtimeTerminals: {
      [shell.id]: {
        projectId: 'p',
        taskId: null,
        componentId: 'web',
        terminal: { id: 'sh', name: 'Shell', command: '', kind: 'shell' },
      },
    },
  })
  const observedUnfolded: boolean[] = []
  const unsubscribe = useStore.subscribe((s) => {
    if (
      !s.sessions[shell.id] &&
      s.componentTerminals.some((t) => t.componentId === 'web' && t.terminalId === 'sh')
    )
      observedUnfolded.push(true)
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([])
  try {
    await reconcileSessions()
  } finally {
    unsubscribe()
  }
  expect(observedUnfolded).toEqual([])
  expect(useStore.getState().componentTerminals).toEqual([])
  expect(useStore.getState().taskWorkspaces.t1.componentTerminals).toEqual([])
  expect(useStore.getState().sessions[shell.id]).toBeUndefined()
  expect(useStore.getState().sessions[taskShell.id]).toBeUndefined()
  expect(useStore.getState().keptTerminals).not.toContain(shell.id)
  expect(useStore.getState().keptTerminals).not.toContain(taskShell.id)
  expect(useStore.getState().runtimeTerminals[shell.id]).toBeUndefined()
  expect(useStore.getState().nodes[0].data.terminals).toHaveLength(1)
})

test('reconcileSessions keeps worktree tiles when the service instance changes', async () => {
  const { reconcileSessions } = await import('./sessions')
  const shell = railRecord('web', 'sh')
  useStore.setState({
    serviceInstance: 'old',
    componentTerminals: [{ componentId: 'web', terminalId: 'sh' }],
    sessionRecords: [shell],
    sessions: { [shell.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [shell.id],
  })
  vi.mocked(ipc.sessionsList).mockResolvedValue([])
  vi.stubGlobal('window', { dispatchEvent: vi.fn() })
  try {
    await reconcileSessions()
  } finally {
    vi.unstubAllGlobals()
  }
  expect(useStore.getState().componentTerminals).toEqual([{ componentId: 'web', terminalId: 'sh' }])
})

test('a stale sessionsList cannot remove a launch appended while it was in flight', async () => {
  const { reconcileSessions } = await import('./sessions')
  const launched = {
    ...railRecord('web', 'dev'),
    requestIds: ['req-1'],
    snapshot: { generation: 1, running: false, exitCode: 0, end: 0, data: '' },
  } as SessionRecord
  const listed = deferred()
  vi.mocked(ipc.sessionsList).mockImplementationOnce(async () => {
    await listed.promise
    return []
  })
  useStore.setState({
    serviceInstance: 'test',
    componentTerminals: [{ componentId: 'web', terminalId: 'dev' }],
    sessionRecords: [],
    sessions: {},
    keptTerminals: [],
  })
  const polling = reconcileSessions()
  await vi.waitFor(() => expect(ipc.sessionsList).toHaveBeenCalledOnce())
  // Simulate `launchedRun` completing and `starting` clearing before the older list returns.
  useStore.setState({
    sessionRecords: [launched],
    sessions: { [launched.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [launched.id],
  })
  listed.resolve()
  await polling
  expect(useStore.getState().componentTerminals).toEqual([
    { componentId: 'web', terminalId: 'dev' },
  ])
  expect(useStore.getState().keptTerminals).toContain(launched.id)
  expect(useStore.getState().sessionRecords).toEqual([launched])
  expect(useStore.getState().sessions[launched.id]).toEqual({
    running: false,
    generation: 1,
    exitCode: 0,
  })
})

test('a stale sessionsList cannot remove a session relaunched while it was in flight', async () => {
  const { reconcileSessions } = await import('./sessions')
  const before = {
    ...railRecord('web', 'dev'),
    requestIds: ['req-1'],
    snapshot: { generation: 1, running: false, exitCode: 0, end: 0, data: '' },
  } as SessionRecord
  const after = {
    ...railRecord('web', 'dev'),
    requestIds: ['req-1', 'req-2'],
    snapshot: { generation: 2, running: false, exitCode: 0, end: 0, data: '' },
  } as SessionRecord
  const listed = deferred()
  vi.mocked(ipc.sessionsList).mockImplementationOnce(async () => {
    await listed.promise
    return []
  })
  useStore.setState({
    serviceInstance: 'test',
    componentTerminals: [{ componentId: 'web', terminalId: 'dev' }],
    sessionRecords: [before],
    sessions: { [before.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [before.id],
  })
  const polling = reconcileSessions()
  await vi.waitFor(() => expect(ipc.sessionsList).toHaveBeenCalledOnce())
  useStore.setState({
    sessionRecords: [after],
    sessions: { [after.id]: { running: false, generation: 2, exitCode: 0 } },
    keptTerminals: [after.id],
  })
  listed.resolve()
  await polling
  expect(useStore.getState().componentTerminals).toEqual([
    { componentId: 'web', terminalId: 'dev' },
  ])
  expect(useStore.getState().keptTerminals).toContain(after.id)
  expect(useStore.getState().sessionRecords).toEqual([after])
  expect(useStore.getState().sessions[after.id]).toEqual({
    running: false,
    generation: 2,
    exitCode: 0,
  })
  // If the next reconcile still omits it without another relaunch, it is cleaned up normally.
  vi.mocked(ipc.sessionsList).mockResolvedValueOnce([])
  await reconcileSessions()
  expect(useStore.getState().componentTerminals).toEqual([])
  expect(useStore.getState().sessionRecords).toEqual([])
  expect(useStore.getState().sessions[after.id]).toBeUndefined()
})

test('a stale sessionsList cannot remove a session restarted via sessions[id] while it was in flight', async () => {
  const { reconcileSessions } = await import('./sessions')
  const before = {
    ...railRecord('web', 'dev'),
    requestIds: ['req-1'],
    snapshot: { generation: 1, running: false, exitCode: 0, end: 0, data: '' },
  } as SessionRecord
  const listed = deferred()
  vi.mocked(ipc.sessionsList).mockImplementationOnce(async () => {
    await listed.promise
    return []
  })
  useStore.setState({
    serviceInstance: 'test',
    componentTerminals: [{ componentId: 'web', terminalId: 'dev' }],
    sessionRecords: [before],
    sessions: { [before.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [before.id],
  })
  const polling = reconcileSessions()
  await vi.waitFor(() => expect(ipc.sessionsList).toHaveBeenCalledOnce())
  // Simulate a Resume or ordinary launch advancing sessions[id] without updating sessionRecords.
  useStore.setState({
    sessions: { [before.id]: { running: true, generation: 2 } },
  })
  listed.resolve()
  await polling
  expect(useStore.getState().componentTerminals).toEqual([
    { componentId: 'web', terminalId: 'dev' },
  ])
  expect(useStore.getState().keptTerminals).toContain(before.id)
  expect(useStore.getState().sessionRecords).toEqual([before])
  expect(useStore.getState().sessions[before.id]).toEqual({ running: true, generation: 2 })
  // If the next reconcile still omits it without another relaunch, it is cleaned up normally.
  vi.mocked(ipc.sessionsList).mockResolvedValueOnce([])
  await reconcileSessions()
  expect(useStore.getState().componentTerminals).toEqual([])
  expect(useStore.getState().sessionRecords).toEqual([])
  expect(useStore.getState().sessions[before.id]).toBeUndefined()
})

test('reconcileSessions keeps tiles when the service drops a failed first launch with no snapshot', async () => {
  const { reconcileSessions } = await import('./sessions')
  const pending = {
    ...railRecord(TASK_ROOT_SCOPE, 'rt1'),
    snapshot: null,
  } as SessionRecord
  useStore.setState({
    serviceInstance: 'test',
    rootTerminals: [{ id: 'rt1', name: 'Dev', kind: 'shell', command: 'npm run dev' }],
    sessionRecords: [pending],
    sessions: {},
  })
  vi.mocked(ipc.sessionsList).mockResolvedValueOnce([])
  await reconcileSessions()
  expect(useStore.getState().rootTerminals).toEqual([
    { id: 'rt1', name: 'Dev', kind: 'shell', command: 'npm run dev' },
  ])
  expect(useStore.getState().sessionRecords).toEqual([])
})

test('reconcileSessions cleans up a forgotten record without a snapshot once it had started', async () => {
  const { reconcileSessions } = await import('./sessions')
  const shell = {
    ...railRecord('web', 'sh'),
    snapshot: null,
  } as SessionRecord
  useStore.setState({
    serviceInstance: 'test',
    componentTerminals: [{ componentId: 'web', terminalId: 'sh' }],
    sessionRecords: [shell],
    sessions: { [shell.id]: { running: false, generation: 1, exitCode: 0 } },
    keptTerminals: [shell.id],
  })
  vi.mocked(ipc.sessionsList).mockResolvedValueOnce([])
  await reconcileSessions()
  expect(useStore.getState().componentTerminals).toEqual([])
  expect(useStore.getState().sessionRecords).toEqual([])
  expect(useStore.getState().sessions[shell.id]).toBeUndefined()
  expect(useStore.getState().keptTerminals).not.toContain(shell.id)
})
