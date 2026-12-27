vi.mock('./providerAuth', () => ({
  requireProviderAuth: vi.fn(async () => {}),
  requireDeviceAuth: vi.fn(async () => {}),
  ProviderSetupRequired: class extends Error {},
}))
import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { PLAN_SCOPE, TASK_ROOT_SCOPE, sessionId, type DeviceManifest } from '../types'

vi.mock('./ipc', () => ({
  buildControl: vi.fn(),
  planRead: vi.fn(),
  planWrite: vi.fn(),
  proposalRead: vi.fn(),
  proposalApply: vi.fn(),
  terminalStop: vi.fn(),
  finishPlanning: vi.fn(),
  storyList: vi.fn(),
  storyUpdate: vi.fn(),
}))
vi.mock('./sessions', () => ({ startTerminal: vi.fn() }))
vi.mock('./tasks', () => ({ refreshTasks: vi.fn() }))
vi.mock('./orchestration', () => ({
  findProviderRun: async (
    project: string,
    id: string,
    live?: import('./orchestration').ProviderRun[],
  ) =>
    (live ?? (await (await import('./orchestration')).providerRuns(project)))?.find(
      (r) => r.id === id,
    ),
  providerRuns: vi.fn(),
  createProviderRun: vi.fn(),
  startProviderJob: vi.fn(),
}))
const ipc = await import('./ipc')
const { startTerminal } = await import('./sessions')
const { implementPlannerPlan } = await import('./planHandoff')
const { planDrafts } = await import('./planDrafts')
const claude: DeviceManifest = {
  id: 'claude',
  name: 'Claude',
  command: 'claude --model sonnet',
  adapter: 'claude',
  category: 'Agents',
  kind: 'agent',
  source: 'builtin',
}

beforeEach(() => {
  vi.resetAllMocks()
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  vi.mocked(ipc.buildControl).mockImplementation(async (_, __, action) =>
    action.kind === 'release' ? { ...attempt, state: 'failedBeforeDelivery' } : null,
  )
  vi.mocked(ipc.storyList).mockImplementation(async () => useStore.getState().stories)
  planDrafts.clear()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'Project',
    root: '/p',
    schemaVersion: 4,
    links: [],
    components: [
      {
        id: 'web',
        name: 'Web',
        path: '.',
        kind: 'app',
        notes: '',
        position: { x: 0, y: 0 },
        terminals: [],
      },
    ],
  })
  useStore.getState().setDevices([claude])
  useStore.getState().setView('plan')
  vi.mocked(ipc.planRead).mockResolvedValue({ text: '# Plan', cut: false })
  vi.mocked(ipc.planWrite).mockResolvedValue(true)
  vi.mocked(ipc.proposalRead).mockResolvedValue(null)
})

test('one click hands off a whole-project plan using the planner provider', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({ sessions: { [sid]: { running: true } } })
  await implementPlannerPlan('claude')
  const s = useStore.getState()
  expect(s.highlighted).toEqual([])
  expect(s.view).toBe('implementation')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(s.rootTerminals.at(-1)).toMatchObject({
    kind: 'agent',
    command: claude.command,
    adapter: 'claude',
  })
  expect(startTerminal).toHaveBeenCalledWith(
    TASK_ROOT_SCOPE,
    s.rootTerminals.at(-1)!.id,
    null,
    'p',
    {
      build: expect.objectContaining({ approvedMs: expect.any(Number) }),
      beforeBuild: expect.any(Function),
      buildRequest: expect.any(String),
      kickoff: { kind: 'implementPlan' },
    },
  )
})

test('the implement role, or an explicit preset, picks the implementation agent', async () => {
  const codex: DeviceManifest = { ...claude, id: 'codex', command: 'codex', adapter: 'codex' }
  const shell: DeviceManifest = { ...claude, id: 'zsh', command: 'zsh', kind: 'shell' }
  useStore.getState().setDevices([claude, codex, shell])
  useStore.getState().setAgentRoles({ implement: ['codex'] })
  await implementPlannerPlan('claude')
  expect(useStore.getState().rootTerminals.at(-1)).toMatchObject({ command: 'codex' })
  useStore.getState().setAgentRoles({ implement: ['gone'] })
  await implementPlannerPlan('codex')
  expect(useStore.getState().rootTerminals.at(-1)).toMatchObject({ command: 'codex' })
  useStore.getState().setAgentRoles({ implement: ['codex'] })
  await implementPlannerPlan('codex', undefined, 'claude')
  expect(useStore.getState().rootTerminals.at(-1)).toMatchObject({ command: claude.command })
  // Only agent presets count.
  await implementPlannerPlan('claude', undefined, 'zsh')
  expect(useStore.getState().rootTerminals.at(-1)).toMatchObject({ command: 'codex' })
})

test('each accepted plan receives a fresh briefing instead of reusing a running agent', async () => {
  useStore.getState().addRootTerminal(claude)
  const before = useStore.getState().rootTerminals.length
  await implementPlannerPlan('claude')
  expect(useStore.getState().rootTerminals).toHaveLength(before + 1)
})

test('Implement accepts the pending plan and assignments before starting', async () => {
  const proposal = {
    version: 1,
    plan: '# Scoped plan',
    assignments: [{ componentId: 'web', assignment: 'Fix login' }],
  }
  vi.mocked(ipc.proposalRead).mockResolvedValue(proposal)
  vi.mocked(ipc.proposalApply).mockResolvedValue(['web'])
  await implementPlannerPlan('claude')
  expect(ipc.proposalApply).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p' }),
    undefined,
    proposal,
    undefined,
  )
  expect(useStore.getState().highlighted).toEqual(['web'])
  expect(startTerminal).toHaveBeenCalledOnce()
})

test('a missing plan leaves the planner open and starts no agent', async () => {
  vi.mocked(ipc.planRead).mockResolvedValue({ text: ' ', cut: false })
  await expect(implementPlannerPlan('claude')).rejects.toThrow('No plan received yet')
  expect(useStore.getState().view).toBe('plan')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test('a Builder preflight failure leaves the planner alone and stays in Plan and reports the error', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({ sessions: { [sid]: { running: true } } })
  vi.mocked(startTerminal).mockRejectedValue(new Error('Launch failed'))
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Launch failed')
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(useStore.getState().view).toBe('plan')
})

test('an empty worktree plan cannot use a project draft', async () => {
  useStore.setState({ activeTask: 'later' })
  vi.mocked(ipc.planRead).mockImplementation(async (_, task) => ({
    text: task ? ' ' : '# Project draft',
    cut: false,
  }))
  await expect(implementPlannerPlan('claude')).rejects.toThrow('No plan received yet')
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
  expect(useStore.getState().view).toBe('plan')
})

test('saving an edited draft still applies the pending scope assignments', async () => {
  planDrafts.set('p\n', { text: 'Edited plan', base: '# Plan', overwrite: false })
  const proposal = {
    version: 1,
    plan: '# Earlier proposal',
    assignments: [{ componentId: 'web', assignment: 'Fix login' }],
  }
  vi.mocked(ipc.proposalRead).mockResolvedValue(proposal)
  vi.mocked(ipc.proposalApply).mockResolvedValue(['web'])
  await implementPlannerPlan('claude')
  expect(ipc.planWrite).toHaveBeenCalledWith('p', undefined, 'Edited plan', '# Plan')
  expect(ipc.proposalApply).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p' }),
    undefined,
    proposal,
    undefined,
  )
  expect(vi.mocked(ipc.planWrite).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(ipc.proposalApply).mock.invocationCallOrder[0],
  )
  expect(useStore.getState().highlighted).toEqual(['web'])
})

test('editor changes are saved first and conflicts block implementation', async () => {
  planDrafts.set('p\n', { text: 'Edited plan', base: '# Plan', overwrite: false })
  vi.mocked(ipc.planWrite).mockResolvedValue(false)
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Review and save your edits')
  expect(startTerminal).not.toHaveBeenCalled()
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test('switching tasks while reading the plan cannot launch into another task', async () => {
  vi.mocked(ipc.planRead).mockImplementation(async () => {
    useStore.setState({ activeTask: 'another-task' })
    return { text: '# Plan', cut: false }
  })
  await expect(implementPlannerPlan('claude')).rejects.toThrow('The task changed')
  expect(startTerminal).not.toHaveBeenCalled()
  expect(ipc.terminalStop).not.toHaveBeenCalled()
})

test('Build uses the worktree plan without copying the project draft', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', 'later', 'p')
  useStore.setState({ sessions: { [sid]: { running: true } }, activeTask: 'later' })
  vi.mocked(ipc.planRead).mockImplementation(async (_, task) =>
    task ? { text: '# Copied', cut: false } : { text: '# Plan', cut: false },
  )
  await implementPlannerPlan('claude')
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(startTerminal).toHaveBeenCalledWith(
    TASK_ROOT_SCOPE,
    useStore.getState().rootTerminals.at(-1)!.id,
    'later',
    'p',
    {
      build: expect.objectContaining({ approvedMs: expect.any(Number) }),
      beforeBuild: expect.any(Function),
      buildRequest: expect.any(String),
      kickoff: { kind: 'implementPlan' },
    },
  )
})

test('a worktree proposal is applied within that worktree', async () => {
  useStore.setState({ activeTask: 'later' })
  const proposal = {
    version: 1,
    plan: '# Scoped plan',
    assignments: [{ componentId: 'web', assignment: 'Fix login' }],
  }
  vi.mocked(ipc.proposalRead).mockResolvedValue(proposal)
  vi.mocked(ipc.proposalApply).mockResolvedValue(['web'])
  await implementPlannerPlan('claude')
  expect(ipc.proposalRead).toHaveBeenCalledWith('p', 'later')
  expect(ipc.proposalApply).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p' }),
    'later',
    proposal,
    'later',
  )
  expect(ipc.planWrite).not.toHaveBeenCalled()
})

test('implementing in the project folder copies nothing', async () => {
  await implementPlannerPlan('claude')
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect(ipc.planRead).toHaveBeenCalledWith('p', undefined)
})

test('Auto implements the project plan and returns the launched session', async () => {
  useStore.setState({ activeTask: 'later' })
  const auto = {
    goal: 'Finish the worktree task',
    fixFloor: null,
    effortNote: 'Add tests',
    commit: true,
  }
  vi.mocked(startTerminal).mockImplementationOnce(async (...args) => args[4]?.buildRequest)
  const launched = await implementPlannerPlan('claude', auto)
  const terminalId = useStore.getState().rootTerminals.at(-1)!.id
  expect(launched).toEqual({
    sessionId: sessionId(TASK_ROOT_SCOPE, terminalId, 'later', 'p'),
    requestId: vi.mocked(startTerminal).mock.lastCall?.[4]?.buildRequest,
  })
  expect(startTerminal).toHaveBeenCalledWith(TASK_ROOT_SCOPE, terminalId, 'later', 'p', {
    build: expect.objectContaining({ approvedMs: expect.any(Number) }),
    beforeBuild: expect.any(Function),
    buildRequest: expect.any(String),
    kickoff: { kind: 'implementPlan' },
    auto,
  })
})

test('Auto does not use a project draft when its worktree has no plan', async () => {
  useStore.setState({ activeTask: 'later' })
  vi.mocked(ipc.planRead).mockImplementation(async (_, task) => ({
    text: task ? '' : '# Draft',
    cut: false,
  }))
  await expect(
    implementPlannerPlan('claude', { goal: 'g', fixFloor: null, effortNote: '', commit: true }),
  ).rejects.toThrow('No plan received yet')
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test('Auto hands a manual planner to the service for a generation-checked stop', async () => {
  const planner = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({ sessions: { [planner]: { running: true } } })
  await implementPlannerPlan('claude', {
    goal: 'Goal',
    fixFloor: null,
    effortNote: '',
    commit: true,
  })
  expect(ipc.terminalStop).not.toHaveBeenCalled()
  expect(startTerminal).toHaveBeenCalledOnce()
})

test('overlapping Auto and manual plan approvals launch only one implementation', async () => {
  let finish!: () => void
  vi.mocked(startTerminal).mockImplementation(
    () =>
      new Promise<undefined>((resolve) => {
        finish = () => resolve(undefined)
      }),
  )
  const auto = implementPlannerPlan('claude', {
    goal: 'Goal',
    fixFloor: null,
    effortNote: '',
    commit: true,
  })
  await vi.waitFor(() => expect(startTerminal).toHaveBeenCalledOnce())
  await expect(implementPlannerPlan('claude')).rejects.toThrow('already being implemented')
  finish()
  await auto
  expect(startTerminal).toHaveBeenCalledOnce()
})

test('manual and Auto implementation send the same kickoff', async () => {
  const auto = { goal: 'Ship the task', fixFloor: null, effortNote: '', commit: false }
  for (const brief of [undefined, auto]) {
    await implementPlannerPlan('claude', brief)
    expect(startTerminal).toHaveBeenLastCalledWith(
      TASK_ROOT_SCOPE,
      useStore.getState().rootTerminals.at(-1)!.id,
      null,
      'p',
      {
        build: expect.objectContaining({ approvedMs: expect.any(Number) }),
        beforeBuild: expect.any(Function),
        buildRequest: expect.any(String),
        kickoff: { kind: 'implementPlan' },
        auto: brief,
      },
    )
  }
})

const plannedStory = {
  id: 'story1',
  kind: 'story' as const,
  parent: null,
  title: 'Story',
  description: '',
  acceptance: [],
  components: [],
  task: null,
  status: 'planned' as const,
  createdMs: 1,
  order: 0,
}
test('Implement saves Building and links a worktree only after launch succeeds', async () => {
  const item = plannedStory
  useStore.setState({
    stories: [item],
    activeTask: 'task1',
    planStory: 'story1',
    planStoryTerminal: 'claude',
  })
  vi.mocked(ipc.storyUpdate).mockResolvedValue({ ...item, task: 'task1', status: 'building' })
  vi.mocked(startTerminal).mockRejectedValueOnce(new Error('Failed'))
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Failed')
  expect(ipc.storyUpdate).not.toHaveBeenCalled()
  await implementPlannerPlan('claude')
  expect(ipc.storyUpdate).toHaveBeenCalledWith('p', 'story1', {
    task: 'task1',
    status: 'building',
    expectedProgress: { status: 'planned', task: null },
  })
  expect(useStore.getState().stories[0]).toMatchObject({ task: 'task1', status: 'building' })
})

test('Implement keeps the baseline for a story already linked to its worktree', async () => {
  const item = { ...plannedStory, task: 'task1', taskHead: 'baseline' }
  useStore.setState({
    stories: [item],
    activeTask: 'task1',
    planStory: item.id,
    planStoryTerminal: 'claude',
  })
  vi.mocked(ipc.storyUpdate).mockResolvedValueOnce({ ...item, status: 'building' })
  await implementPlannerPlan('claude')
  expect(ipc.storyUpdate).toHaveBeenCalledWith('p', item.id, {
    status: 'building',
    expectedProgress: { status: 'planned', task: 'task1' },
  })
  expect(useStore.getState().stories[0].taskHead).toBe('baseline')
})

test('Implement links a completed story to its worktree without reopening it', async () => {
  const item = { ...plannedStory, status: 'done' as const }
  useStore.setState({
    stories: [item],
    activeTask: 'task1',
    planStory: item.id,
    planStoryTerminal: 'claude',
  })
  vi.mocked(ipc.storyUpdate).mockResolvedValueOnce({ ...item, task: 'task1' })
  await implementPlannerPlan('claude')
  expect(ipc.storyUpdate).toHaveBeenCalledWith('p', item.id, { task: 'task1' })
  expect(useStore.getState().stories[0]).toMatchObject({ task: 'task1', status: 'done' })
  expect(useStore.getState().planStory).toBeNull()
})

test('a handoff preserves a pending story belonging to another planner', async () => {
  const item = { id: 'story', task: null } as unknown as import('../types').Story
  useStore.setState({
    stories: [item],
    activeTask: 'task',
    planStory: 'story',
    planStoryTerminal: 'different',
  })
  await implementPlannerPlan('claude', undefined, undefined, 'stay')
  expect(ipc.storyUpdate).not.toHaveBeenCalled()
  expect(useStore.getState()).toMatchObject({
    planStory: 'story',
    planStoryTerminal: 'different',
  })
})

test('an explicit handoff copies the plan and creates a terminal in a background worktree', async () => {
  const before = useStore.getState().rootTerminals
  const target = { projectId: 'p', task: 'background' }
  await implementPlannerPlan('claude', undefined, undefined, 'stay', target)
  const s = useStore.getState()
  const terminal = s.taskWorkspaces.background.rootTerminals.at(-1)!
  expect(s.rootTerminals).toBe(before)
  expect(s.activeTask).toBeNull()
  expect(s.activeSession).toBeNull()
  expect(s.view).toBe('plan')
  expect(s.dirty).toBe(false)
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect(startTerminal).toHaveBeenCalledWith(TASK_ROOT_SCOPE, terminal.id, 'background', 'p', {
    build: expect.objectContaining({ approvedMs: expect.any(Number) }),
    beforeBuild: expect.any(Function),
    buildRequest: expect.any(String),
    kickoff: { kind: 'implementPlan' },
  })
})

test('an explicit handoff stays pinned across project and worktree changes during a read', async () => {
  vi.mocked(ipc.planRead).mockImplementation(async () => {
    useStore.getState().loadProject({
      projectId: 'other',
      root: '/other',
      name: 'Other',
      schemaVersion: 4,
      components: [],
      links: [],
    })
    return { text: '# Plan', cut: false }
  })
  await implementPlannerPlan('claude', undefined, undefined, 'stay', { projectId: 'p', task: 'bg' })
  const s = useStore.getState()
  expect(s.project?.id).toBe('other')
  expect(s.rootTerminals.some((t) => t.command === claude.command)).toBe(false)
  expect(s.projects.p.state!.taskWorkspaces.bg.rootTerminals).toHaveLength(2)
  expect(startTerminal).toHaveBeenCalledWith(TASK_ROOT_SCOPE, expect.any(String), 'bg', 'p', {
    build: expect.objectContaining({ approvedMs: expect.any(Number) }),
    beforeBuild: expect.any(Function),
    buildRequest: expect.any(String),
    kickoff: { kind: 'implementPlan' },
  })
})

test('an explicit background proposal updates only the target workspace', async () => {
  const proposal = { version: 1, plan: '# Scoped', assignments: [] }
  vi.mocked(ipc.proposalRead).mockResolvedValue(proposal)
  vi.mocked(ipc.proposalApply).mockResolvedValue(['web'])
  await implementPlannerPlan('claude', undefined, undefined, 'stay', { projectId: 'p', task: 'bg' })
  expect(ipc.proposalApply).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'p' }),
    'bg',
    proposal,
    'bg',
  )
  expect(useStore.getState().highlighted).toEqual([])
  expect(useStore.getState().taskWorkspaces.bg.highlighted).toEqual(['web'])
})

test('a manual plan handoff cannot adopt the lead of a chat-owned round', async () => {
  const providers = await import('./orchestration')
  vi.mocked(providers.providerRuns).mockResolvedValue([
    {
      id: 'chat-round',
      chatTeam: 'team',
      kind: 'implementation',
      task: null,
      goal: '# Plan',
      state: 'running',
      coordinator: { id: 'coordinator', sessionId: 'chat-lead', requestId: 'request' },
    } as unknown as import('./orchestration').ProviderRun,
  ])
  vi.mocked(providers.createProviderRun).mockRejectedValue(
    new Error('This worktree is controlled by coordinated chat'),
  )
  await expect(
    implementPlannerPlan('claude', undefined, 'claude', 'stay', undefined, ['claude']),
  ).rejects.toThrow('controlled by coordinated chat')
  expect(providers.createProviderRun).toHaveBeenCalledOnce()
  expect(providers.startProviderJob).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test.each([false, true])(
  'Auto hands off using its reserved build identity (saved: %s)',
  async (saved) => {
    const providers = await import('./orchestration')
    const building = (id: string) =>
      ({
        id,
        kind: 'implementation',
        task: null,
        goal: 'Goal',
        state: 'running',
        coordinator: { id: 'coordinator', sessionId: null, requestId: 'request' },
      }) as unknown as import('./orchestration').ProviderRun
    vi.mocked(providers.providerRuns).mockResolvedValue([
      building('unrelated'),
      ...(saved ? [building('reserved')] : []),
    ])
    vi.mocked(providers.createProviderRun).mockResolvedValue(building('reserved'))
    vi.mocked(providers.startProviderJob).mockResolvedValue({
      ...building('reserved'),
      coordinator: { ...building('reserved').coordinator!, sessionId: 'coordinator-session' },
    })
    const launched = await implementPlannerPlan(
      'claude',
      { goal: 'Goal', fixFloor: null, effortNote: '', commit: true },
      'claude',
      'stay',
      { projectId: 'p', task: null, providerRunId: 'reserved' },
      ['claude'],
    )
    expect(launched.implementationRun).toBe('reserved')
    expect(providers.startProviderJob).toHaveBeenCalledWith(
      expect.anything(),
      'reserved',
      'coordinator',
    )
    if (saved) expect(providers.createProviderRun).not.toHaveBeenCalled()
    else
      expect(providers.createProviderRun).toHaveBeenCalledWith(
        expect.anything(),
        'implementation',
        'Goal',
        [],
        null,
        [claude],
        claude,
        'reserved',
      )
  },
)

test('the Builder is added for the implement role, whose model each launch takes', async () => {
  await implementPlannerPlan('claude')
  expect(useStore.getState().rootTerminals.at(-1)).toMatchObject({ role: 'implement' })
  expect(useStore.getState().rootTerminals.at(-1)).not.toHaveProperty('model')
})

test('Build sends the accepted editor revision and recorded generation to Build', async () => {
  const sid = sessionId(PLAN_SCOPE, 'claude', null, 'p')
  useStore.setState({
    sessions: { [sid]: { generation: 12, running: false } },
  })
  const plan = { text: 'Edited plan', cut: false, savedMs: 34 }
  vi.mocked(ipc.planRead).mockResolvedValue(plan)
  await implementPlannerPlan('claude')
  expect(vi.mocked(startTerminal).mock.lastCall?.[4]?.build).toMatchObject({
    planner: sid,
    generation: 12,
    plan,
  })
})

test('Stop cancels after extension preparation', async () => {
  const auto = {
    runId: 'run',
    status: 'running',
    stage: 'implement',
  } as import('../types').AutoRun
  useStore.setState({ auto })
  vi.mocked(startTerminal).mockImplementationOnce(
    async (_component, _terminal, _task, _project, options) => {
      useStore.setState({ auto: { ...auto, status: 'stopped' } })
      options?.beforeBuild?.()
      return 'unexpected'
    },
  )
  await expect(
    implementPlannerPlan(
      'claude',
      { goal: 'Goal', fixFloor: null, effortNote: '', commit: true },
      undefined,
      'stay',
      { projectId: 'p', task: null, autoRunId: 'run' },
    ),
  ).rejects.toThrow('no longer owns')
  expect(ipc.storyUpdate).not.toHaveBeenCalled()
})

test('Auto reconciles an exact request across controller restart before accepting any newer edits', async () => {
  const auto = {
    runId: 'resumed',
    ownershipId: 'lease',
    stage: 'implement',
    status: 'running',
  } as import('../types').AutoRun
  const record = {
    id: 'original',
    metadata: { componentId: TASK_ROOT_SCOPE, projectId: 'p', task: null },
    snapshot: { generation: 3 },
    requestIds: ['build-lease'],
  } as import('../types').SessionRecord
  useStore.setState({ auto, sessionRecords: [record] })
  const result = await implementPlannerPlan(
    'claude',
    { goal: 'g', fixFloor: null, effortNote: '', commit: true },
    undefined,
    'stay',
    { projectId: 'p', task: null, autoRunId: 'resumed' },
  )
  expect(result.sessionId).toBe('original')
  expect(ipc.planRead).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

const attempt = {
  requestId: 'original',
  destination: 'builder',
  state: 'confirmed',
  launchConfirmed: true,
  current: true,
  running: false,
  working: false,
  source: 'planner',
  generation: 3,
  approvedMs: 1,
  updatedMs: 2,
  revision: 'digest',
  outcome: 'Started fresh',
  providerTurnConfirmed: null,
  story: null,
} satisfies import('./buildTransition').BuildStatus

test.each(['prepared', 'pending'] as const)(
  'pauses %s without a current record before accepting edits',
  async (state) => {
    vi.mocked(ipc.buildControl).mockResolvedValueOnce({
      ...attempt,
      state,
      current: false,
      launchConfirmed: false,
    })
    const terminals = useStore.getState().rootTerminals
    planDrafts.set('p\n', { text: 'Newer', base: 'Old', overwrite: false })
    await expect(implementPlannerPlan('claude')).rejects.toThrow('Build delivery uncertain')
    expect(ipc.planWrite).not.toHaveBeenCalled()
    expect(startTerminal).not.toHaveBeenCalled()
    expect(useStore.getState().rootTerminals).toBe(terminals)
  },
)

test('a new plan never adopts an earlier Builder this window is not waiting for', async () => {
  vi.mocked(ipc.buildControl).mockResolvedValueOnce(attempt)
  const result = await implementPlannerPlan('claude')
  expect(result.sessionId).not.toBe('builder')
  expect(startTerminal).toHaveBeenCalledOnce()
})

test('a lost launch reply recovers the original destination without using a newer story or draft', async () => {
  localStorage.setItem('patchbay.buildDispatch["p",null]', 'original')
  vi.mocked(ipc.buildControl).mockResolvedValueOnce(attempt)
  useStore.setState({ planStory: 'new', planStoryTerminal: 'claude' })
  const result = await implementPlannerPlan('claude')
  expect(result).toMatchObject({ sessionId: 'builder', requestId: 'original' })
  expect(ipc.planRead).not.toHaveBeenCalled()
  expect(ipc.storyUpdate).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test('a missing receipt after IPC prevents a second dispatch', async () => {
  vi.mocked(startTerminal).mockRejectedValueOnce(new Error('lost reply'))
  vi.mocked(ipc.buildControl).mockResolvedValue(null)
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Missing original receipt')
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Missing original receipt')
  expect(startTerminal).toHaveBeenCalledOnce()
  expect(ipc.planRead).toHaveBeenCalledOnce()
})

const autoBrief = { goal: 'Goal', fixFloor: null, effortNote: '', commit: true }
const autoBuild = () =>
  implementPlannerPlan('claude', autoBrief, undefined, 'stay', {
    projectId: 'p',
    task: null,
    autoRunId: 'run',
  })
const loggedBuild = () =>
  useStore.setState({
    simple: {
      startedMs: 1,
      log: [
        { id: 'e', atMs: 1, kind: 'action', action: 'implement', sessionId: 'builder' },
      ] as unknown as import('./simple').SimpleEntry[],
    },
  })

test.each([
  ['closed or resumed', { current: false }],
  ['left open at its prompt', { running: true }],
])('a new plan builds after a confirmed Builder was %s', async (_, status) => {
  loggedBuild()
  vi.mocked(ipc.buildControl).mockResolvedValueOnce({ ...attempt, ...status })
  const result = await implementPlannerPlan('claude')
  expect(startTerminal).toHaveBeenCalledOnce()
  expect(result.sessionId).not.toBe('builder')
  expect(vi.mocked(startTerminal).mock.lastCall?.[4]?.build).toMatchObject({ manual: true })
})

test('a Builder still working refuses another plan before accepting edits', async () => {
  loggedBuild()
  planDrafts.set('p\n', { text: 'Newer', base: 'Old', overwrite: false })
  vi.mocked(ipc.buildControl).mockResolvedValueOnce({ ...attempt, running: true, working: true })
  await expect(implementPlannerPlan('claude')).rejects.toThrow('still working in this worktree')
  expect(ipc.planWrite).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test.each([
  ['was cancelled', { state: 'failedBeforeDelivery' as const, launchConfirmed: false }],
  ['lost its Builder', { current: false }],
])('Auto builds under a recorded new request when its last one %s', async (_, status) => {
  useStore.setState({
    auto: {
      runId: 'run',
      status: 'running',
      stage: 'implement',
      buildRequest: 'original',
    } as import('../types').AutoRun,
  })
  vi.mocked(ipc.buildControl).mockResolvedValueOnce({ ...attempt, ...status })
  const result = await autoBuild()
  expect(result.requestId).not.toBe('original')
  expect(useStore.getState().auto?.buildRequest).toBe(result.requestId)
  expect(vi.mocked(startTerminal).mock.lastCall?.[4]).toMatchObject({
    buildRequest: result.requestId,
    build: { manual: false },
  })
})

test('Auto gets a new request when its own was cancelled before it was reserved', async () => {
  useStore.setState({
    auto: {
      runId: 'run',
      status: 'running',
      stage: 'implement',
      buildRequest: 'original',
    } as import('../types').AutoRun,
  })
  vi.mocked(ipc.buildControl).mockImplementation(async (_, __, action) => {
    if (action.kind === 'reserve') throw new Error('Build cancelled')
    return null
  })
  await expect(autoBuild()).rejects.toThrow('Build cancelled')
  expect(useStore.getState().auto?.buildRequest).toEqual(expect.any(String))
  expect(useStore.getState().auto?.buildRequest).not.toBe('original')
})

test('a missing receipt offers a Clear warning action that unblocks a subsequent Build', async () => {
  vi.mocked(startTerminal).mockRejectedValueOnce(new Error('lost reply'))
  vi.mocked(ipc.buildControl).mockResolvedValue(null)
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Missing original receipt')
  await expect(implementPlannerPlan('claude')).rejects.toThrow('Missing original receipt')
  const action = useStore.getState().messageAction
  expect(action?.label).toBe('Clear warning')
  action!.run()
  vi.mocked(ipc.buildControl).mockImplementation(async (_, __, req) =>
    req.kind === 'release' ? { ...attempt, state: 'failedBeforeDelivery' } : null,
  )
  await implementPlannerPlan('claude')
  expect(startTerminal).toHaveBeenCalledTimes(2)
})

test('a superseded localStorage request clears when its archived receipt is settled', async () => {
  localStorage.setItem('patchbay.buildDispatch["p",null]', 'older')
  loggedBuild()
  vi.mocked(ipc.buildControl).mockImplementation(async (_, __, action) => {
    if (action.kind === 'inspect' && !action.requestId) return { ...attempt, requestId: 'newer' }
    if (action.kind === 'inspect' && action.requestId === 'older')
      return { ...attempt, requestId: 'older', state: 'confirmed', current: false }
    return null
  })
  const result = await implementPlannerPlan('claude')
  expect(startTerminal).toHaveBeenCalledOnce()
  expect(result.sessionId).not.toBe('builder')
  expect(localStorage.getItem('patchbay.buildDispatch["p",null]')).toBeNull()
})
