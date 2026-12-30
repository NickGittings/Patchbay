import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { approvePermissionsEnabled } from './agentPermissions'
import { workspaceLoad } from './ipc'
import { setModel } from './agentModels'
import { DEFAULT_USAGE } from '../types'
import { SIMPLE_VERSION } from './simple'
vi.mock('./ipc', () => ({ quitPatchbay: vi.fn(), workspaceLoad: vi.fn(), workspaceSave: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ onCloseRequested: vi.fn() }),
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: vi.fn(async () => () => {}) }),
}))
vi.mock('./windows', () => ({ openComponentWindow: vi.fn() }))
vi.mock('./sessions', () => ({ reconcileSessions: vi.fn() }))
const { workspaceDocument, restoredLayout, applySettings } = await import('./workspace')
const defaultAgentSettings = { agentRoles: {} }
beforeEach(() => {
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'P',
    schemaVersion: 4,
    links: [],
    components: ['a', 'b', 'c'].map((id) => ({
      id,
      name: id,
      path: id,
      kind: 'app',
      notes: '',
      terminals: [],
      position: { x: 0, y: 0 },
    })),
  })
})
test('pills and groups retain one order when toggled through Plan', () => {
  const s = useStore.getState()
  s.toggleHighlight('b')
  s.toggleHighlight('a')
  s.toggleHighlight('b')
  expect(useStore.getState().implementationComponents).toEqual([
    { id: 'b', visible: false },
    { id: 'a', visible: true },
  ])
  s.toggleHighlight('b')
  expect(useStore.getState().highlighted).toEqual(['b', 'a'])
})
test('entering Implementation leaves highlights, the task scope, alone', () => {
  const s = useStore.getState()
  s.setImplementationScope([])
  s.select('c')
  s.setView('implementation')
  expect(useStore.getState().highlighted).toEqual([])
  expect(useStore.getState().implementationComponents).toEqual([])
})
test('workspace round-trip preserves hidden entries, removal, order and visibility', () => {
  const components = [
    { id: 'c', visible: false },
    { id: 'a', visible: true },
  ]
  useStore.getState().setImplementationScope(components)
  const layout = workspaceDocument().projects[0].layout
  expect(restoredLayout(layout).implementationComponents).toEqual(components)
  expect(restoredLayout(layout).highlighted).toEqual(['a'])
  useStore.getState().setImplementationScope([])
  expect(restoredLayout(workspaceDocument().projects[0].layout).implementationComponents).toEqual(
    [],
  )
})
test('the Build tab is saved, and an unknown one is ignored', () => {
  useStore.getState().setBuildTab('tests')
  const layout = workspaceDocument().projects[0].layout
  expect(restoredLayout(layout)).toMatchObject({
    buildTab: 'tests',
    taskWorkspaces: { '': { buildTab: 'tests' } },
  })
  expect(restoredLayout({ buildTab: 'gone' }).buildTab).toBeUndefined()
  expect(restoredLayout({}).taskWorkspaces?.[''].buildTab).toBe('agents')
})
test('legacy layouts retain fallback and malformed entries are ignored', () => {
  expect(restoredLayout({ highlighted: ['a'] }).implementationComponents).toBeUndefined()
  expect(
    restoredLayout({
      implementationComponents: [
        null,
        3,
        {},
        { id: 'b', visible: false },
        { id: 'b', visible: true },
      ],
    }).implementationComponents,
  ).toEqual([{ id: 'b', visible: false }])
})

test('Auto persists per worktree without dirtying the map and restores paused', () => {
  const run = {
    runId: 'run',
    status: 'running' as const,
    stage: 'review' as const,
    goal: 'Ship the task',
    effort: 'light' as const,
    merge: { mode: 'ask' as const, destinationBranch: 'main' },
    device: 'codex',
    round: 1,
    sessionId: 'old-session',
    sessionOwned: true,
    sessionStartedMs: 5,
    log: [{ atMs: 1, text: 'Review' }],
  }
  useStore.getState().patchTask('p', null, { auto: run })
  expect(useStore.getState().dirty).toBe(false)
  const layout = restoredLayout(workspaceDocument().projects[0].layout)
  expect(layout.auto).toMatchObject({ status: 'paused', stage: 'review', round: 1 })
  // Its agent keeps running in the session service, so Auto still tracks and owns it.
  expect(layout.auto).toMatchObject({
    sessionId: 'old-session',
    sessionOwned: true,
    sessionStartedMs: 5,
  })
  expect(layout.taskWorkspaces?.[''].auto?.status).toBe('paused')
  expect(restoredLayout({ auto: { ...run, overrides: { maxRounds: -1 } } }).auto).toBeNull()
  // Finished runs stay finished, so a new run can start without Stop.
  for (const status of ['done', 'stopped', 'failed'] as const)
    expect(restoredLayout({ auto: { ...run, status, reason: 'Finished' } }).auto).toMatchObject({
      status,
      reason: 'Finished',
    })
})

test('notification settings stay global, persist without projects and never dirty the map', () => {
  const settings = {
    ...useStore.getState().notifications,
    enabled: false,
    finished: true,
    needsInput: false,
    failed: true,
    usageLimits: true,
    toastPosition: 'top-left' as const,
  }
  expect(useStore.getState().dirty).toBe(false)
  useStore.getState().setNotifications(settings)
  expect(workspaceDocument().settings).toEqual({
    ...defaultAgentSettings,
    notifications: settings,
    usage: DEFAULT_USAGE,
  })
  expect(useStore.getState().dirty).toBe(false)
  expect(workspaceDocument().projects[0].layout).not.toHaveProperty('notifications')
  useStore.getState().loadProject({
    projectId: 'second',
    root: '/second',
    name: 'Second',
    schemaVersion: 4,
    links: [],
    components: [],
  })
  expect(useStore.getState().notifications).toEqual(settings)
  useStore.getState().closeProject('second')
  useStore.getState().closeProject('p')
  expect(workspaceDocument().settings).toEqual({
    ...defaultAgentSettings,
    notifications: settings,
    usage: DEFAULT_USAGE,
  })
})

test('saving notifications retains opaque workspace settings', () => {
  const workspaceSettings = {
    future: 42,
    nested: { untouched: true },
    notifications: { enabled: false },
  }
  useStore.setState({ workspaceSettings })
  const notifications = { ...useStore.getState().notifications, needsInput: false }
  useStore.getState().setNotifications(notifications)
  expect(workspaceDocument().settings).toEqual({
    ...workspaceSettings,
    ...defaultAgentSettings,
    notifications,
    usage: DEFAULT_USAGE,
  })
  expect(workspaceSettings.notifications).toEqual({ enabled: false })
})

test('showing and dismissing notifications preserves persistent errors', () => {
  useStore.getState().setMessage('Could not save the workspace')
  const original = useStore.getState().messageId
  useStore.getState().setNotificationToast({ message: 'Agent finished', sessions: [] })
  expect(useStore.getState()).toMatchObject({
    message: 'Could not save the workspace',
    messageId: original,
    messageTransient: false,
    notificationToast: { message: 'Agent finished', sessions: [] },
  })
  useStore.getState().setNotificationToast(null)
  expect(useStore.getState()).toMatchObject({
    message: 'Could not save the workspace',
    messageId: original,
    messageTransient: false,
  })
})
test('a layout saved with the retired plannedFromProject flag restores without it', () => {
  const layout = restoredLayout({
    activeTask: 'old',
    plannedFromProject: true,
    taskWorkspaces: { old: { plannedFromProject: true }, '': {} },
  })
  expect(layout.activeTask).toBe('old')
  expect(layout).not.toHaveProperty('plannedFromProject')
  expect(layout.taskWorkspaces?.old).not.toHaveProperty('plannedFromProject')
})

test('agent roles persist globally across projects without dirtying maps', () => {
  const firstProject = useStore.getState().toProject()
  useStore.getState().setAgentRoles({ plan: ['codex'], review: ['codex', 'claude'] })
  expect(useStore.getState().dirty).toBe(false)
  expect(useStore.getState().toProject()).toEqual(firstProject)
  const layout = workspaceDocument().projects[0].layout
  expect(layout).not.toHaveProperty('agentRoles')
  expect(workspaceDocument().settings).toMatchObject({
    agentRoles: { plan: ['codex'], review: ['codex', 'claude'] },
  })
  useStore.getState().loadProject({
    projectId: 'second',
    root: '/second',
    name: 'Second',
    schemaVersion: 4,
    links: [],
    components: [],
  })
  expect(useStore.getState().agentRoles.review).toEqual(['codex', 'claude'])
  useStore.getState().setAgentRoles({ review: ['claude'] })
  useStore.getState().activateProject('p')
  expect(useStore.getState().agentRoles).toEqual({ review: ['claude'] })
  useStore.getState().closeProject('second')
  useStore.getState().closeProject('p')
  expect(workspaceDocument().settings).toMatchObject({
    agentRoles: { review: ['claude'] },
  })
})

test('declining dependency detection persists per project without dirtying the map', () => {
  const firstProject = useStore.getState().toProject()
  useStore.getState().patchProject('p', { dependencyPromptDismissed: true })
  expect(useStore.getState().dirty).toBe(false)
  expect(useStore.getState().toProject()).toEqual(firstProject)
  const layout = workspaceDocument().projects[0].layout
  expect(restoredLayout(layout).dependencyPromptDismissed).toBe(true)
  expect(restoredLayout({}).dependencyPromptDismissed).toBe(false)
  expect(restoredLayout({ dependencyPromptDismissed: 'yes' }).dependencyPromptDismissed).toBe(false)
  const restored = restoredLayout({
    dependencyPromptDismissed: true,
    taskWorkspaces: { other: { dependencyPromptDismissed: true } },
  })
  expect(restored.taskWorkspaces?.other).not.toHaveProperty('dependencyPromptDismissed')
})

test('Chat mode restores from a layout saved before the chatMode rename', () => {
  expect(restoredLayout({ simpleMode: true }).chatMode).toBe(true)
  expect(restoredLayout({ chatMode: false, simpleMode: true }).chatMode).toBe(false)
})

test('Simple defaults off, preserves the Full view and restores the complete worktree log', () => {
  expect(restoredLayout({}).chatMode).toBe(false)
  expect(restoredLayout({}).simple).toBeNull()
  const s = useStore.getState()
  s.setView('review')
  s.setChatMode(true)
  expect(useStore.getState().view).toBe('review')
  const simple = {
    startedMs: 1,
    selectedAgent: 'selected-chat-agent',
    log: [
      {
        id: 'one',
        atMs: 2,
        stage: 'plan' as const,
        kind: 'prompt' as const,
        text: ' exact\n ',
        mentions: ['a'],
      },
    ],
  }
  useStore.setState({ simple, dirty: false })
  const restored = restoredLayout(workspaceDocument().projects[0].layout)
  expect(restored.chatMode).toBe(true)
  expect(restored.simple).toEqual({ ...simple, version: SIMPLE_VERSION })
  expect(restored.taskWorkspaces?.[''].simple).toEqual({ ...simple, version: SIMPLE_VERSION })
  s.setView('implementation')
  expect(useStore.getState().chatMode).toBe(false)
  expect(useStore.getState().dirty).toBe(false)
})

test('story board persists per project and planner story persists in task layouts without map dirtiness', () => {
  useStore.getState().select('a')
  useStore.getState().setStoryBoard(true)
  useStore.setState({ planStory: 'story1', planStoryTerminal: 'claude' })
  expect(useStore.getState()).toMatchObject({
    selectedId: null,
    selectedEdgeId: null,
    view: 'navigation',
    dirty: false,
  })
  const layout = restoredLayout(workspaceDocument().projects[0].layout)
  expect(layout).toMatchObject({
    storyBoard: true,
    planStory: 'story1',
    planStoryTerminal: 'claude',
  })
  expect(layout.taskWorkspaces?.['']).not.toHaveProperty('storyBoard')
  expect(layout.taskWorkspaces?.['']).toHaveProperty('planStory', 'story1')
  expect(workspaceDocument().projects[0]).not.toHaveProperty('stories')
  expect(restoredLayout({ storyBoard: 'true', planStory: 3 })).toMatchObject({
    storyBoard: false,
    planStory: null,
  })
  useStore.getState().loadProject({
    projectId: 'q',
    root: '/q',
    name: 'Q',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  expect(useStore.getState().storyBoard).toBe(false)
  useStore.getState().activateProject('p')
  expect(useStore.getState().storyBoard).toBe(true)
})

test('usage thresholds persist without projects and never dirty the map', () => {
  const usage = { warnPercent: 75, pausePercent: 90, gateAuto: false }
  useStore.getState().setUsageSettings(usage)
  expect(workspaceDocument().settings?.usage).toEqual(usage)
  expect(useStore.getState().dirty).toBe(false)
  expect(workspaceDocument().projects[0].layout).not.toHaveProperty('usage')
  useStore.getState().closeProject('p')
  expect(workspaceDocument().settings?.usage).toEqual(usage)
})

test.each(['navigation', 'plan', 'implementation', 'review'] as const)(
  'entering Chat from %s requests a reveal without rewriting saved layouts',
  (view) => {
    const s = useStore.getState()
    s.setChatMode(false)
    s.setView(view)
    useStore.setState({
      panels: {
        'App-simple': { 'App-pane-2': 76, 'App-simple-chat': 0, 'App-pane-5': 24 },
        'App-simple-open': { 'App-simple-chat': 42 },
        'App-1': { 'App-pane-2': 76, 'App-simple-chat': 0, 'App-pane-5': 24 },
      },
    })
    const panels = useStore.getState().panels
    s.setChatMode(true)
    expect(useStore.getState().panels).toBe(panels)
    expect(useStore.getState()).toMatchObject({
      chatMode: true,
      chatReveal: { projectId: 'p', task: null },
      view,
      panels: {
        'App-simple': { 'App-pane-2': 76, 'App-simple-chat': 0, 'App-pane-5': 24 },
        'App-1': { 'App-pane-2': 76, 'App-simple-chat': 0, 'App-pane-5': 24 },
      },
    })
  },
)

test('setting Chat on again never requests another reveal', () => {
  const s = useStore.getState()
  s.setChatMode(true)
  s.clearChatReveal()
  s.setChatMode(true)
  expect(useStore.getState().chatReveal).toBeNull()
})

test('repeated View requests each supply a fresh reveal token', () => {
  const s = useStore.getState()
  s.revealChat({ projectId: 'p', task: null })
  const first = useStore.getState().chatReveal
  s.revealChat({ projectId: 'p', task: null })
  expect(useStore.getState().chatReveal).toEqual({ projectId: 'p', task: null })
  expect(useStore.getState().chatReveal).not.toBe(first)
})

test('history retention is saved locally and preserves unrelated settings', async () => {
  const { saveHistorySettings } = await import('./workspace')
  const { workspaceSave } = await import('./ipc')
  useStore.setState({ restoring: false, workspaceSettings: { custom: 'kept' } })
  await saveHistorySettings(0)
  expect(workspaceSave).toHaveBeenLastCalledWith(
    expect.objectContaining({ settings: expect.objectContaining({ historyDays: 0 }) }),
  )
  expect(workspaceDocument().settings).toMatchObject({ historyDays: 0, custom: 'kept' })
})

test.each([0, 30])(
  'shortening from %i waits for confirmation before saving',
  async (historyDays) => {
    const { saveHistorySettings } = await import('./workspace')
    const { workspaceSave } = await import('./ipc')
    const core = await import('@tauri-apps/api/core')
    const confirm = await import('./confirm')
    useStore.setState({ restoring: false, workspaceSettings: { historyDays } })
    vi.mocked(workspaceSave).mockClear()
    const preview = vi.mocked(core.invoke).mockResolvedValue({ messages: 5, runs: 1 })
    let decide!: (accepted: boolean) => void
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve
    })
    const prompt = vi.spyOn(confirm, 'confirmAction').mockReturnValueOnce(decision)
    try {
      const saving = saveHistorySettings(7)
      await vi.waitFor(() =>
        expect(prompt).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('5 Chat messages and 1 archived run'),
          }),
        ),
      )
      expect(preview).toHaveBeenCalledWith('preview_history', { days: 7 })
      expect(workspaceSave).not.toHaveBeenCalled()
      expect(workspaceDocument().settings?.historyDays).toBe(historyDays)
      decide(false)
      await saving
      expect(workspaceSave).not.toHaveBeenCalled()
      expect(workspaceDocument().settings?.historyDays).toBe(historyDays)

      preview.mockRejectedValueOnce(new Error('unreadable'))
      prompt.mockResolvedValueOnce(true)
      await saveHistorySettings(7)
      expect(prompt.mock.lastCall?.[0].message).toContain('Could not count')
      expect(workspaceDocument().settings?.historyDays).toBe(7)
      await saveHistorySettings(90)
      await saveHistorySettings(0)
      expect(prompt).toHaveBeenCalledTimes(2)
      expect(preview).toHaveBeenCalledTimes(2)
    } finally {
      preview.mockRestore()
      prompt.mockRestore()
    }
  },
)

test('Auto publishes local wake authorization only after a successful workspace save', async () => {
  const { saveAutoSettings } = await import('./workspace')
  const { workspaceSave } = await import('./ipc')
  useStore.setState({ restoring: false, workspaceSettings: { custom: 'kept' } })
  vi.mocked(workspaceSave).mockRejectedValueOnce(new Error('disk full'))
  const failed = saveAutoSettings('always', true, {}, true)
  expect(useStore.getState().workspaceSettings.autoWake).toBeUndefined()
  await expect(failed).rejects.toThrow('disk full')
  expect(useStore.getState().workspaceSettings.autoWake).toBeUndefined()
  expect(useStore.getState().workspaceSettings.chatAutoMerge).toBeUndefined()
  await saveAutoSettings('always', true, {}, true)
  expect(useStore.getState().workspaceSettings.chatAutoMerge).toBe(true)
  expect(workspaceSave).toHaveBeenLastCalledWith(
    expect.objectContaining({ settings: expect.objectContaining({ autoWake: 'always' }) }),
  )

  expect(workspaceDocument().settings).toMatchObject({
    autoKeepAwake: true,
    chatAutoMerge: true,
    autoWake: 'always',
    custom: 'kept',
  })
})

test('a concurrent flush during saveAutoSettings preserves the committed wake settings', async () => {
  const { flushWorkspace, saveAutoSettings } = await import('./workspace')
  const { workspaceSave } = await import('./ipc')
  useStore.setState({ restoring: false, workspaceSettings: { custom: 'kept' } })
  let started!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  let finishFirst!: () => void
  vi.mocked(workspaceSave).mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishFirst = resolve
        started()
      }),
  )
  const saving = saveAutoSettings('always', true)
  const concurrent = flushWorkspace()
  await firstStarted
  expect(useStore.getState().workspaceSettings.autoWake).toBeUndefined()
  finishFirst()
  await Promise.all([saving, concurrent])
  const saves = vi.mocked(workspaceSave).mock.calls.slice(-2)
  expect(saves[0][0].settings).toMatchObject({ autoWake: 'always', autoKeepAwake: true })
  expect(saves[1][0].settings).toEqual({})
})

test('agent models are saved with the workspace settings', () => {
  setModel('review', 'codex', 'gpt-5')
  expect(workspaceDocument().settings).toMatchObject({
    agentModels: { review: { codex: 'gpt-5' } },
  })
})

test('explicit settings saves roll back a failed write and can be retried', async () => {
  const { saveWorkspaceSettings } = await import('./workspace')
  const { workspaceSave } = await import('./ipc')
  useStore.setState({ restoring: false })
  const before = useStore.getState().notifications
  const draft = { ...before, enabled: !before.enabled }
  const apply = () => useStore.getState().setNotifications(draft)
  vi.mocked(workspaceSave).mockRejectedValueOnce(new Error('disk full'))
  await expect(saveWorkspaceSettings(apply)).rejects.toThrow('disk full')
  expect(useStore.getState().notifications).toEqual(before)
  await saveWorkspaceSettings(apply)
  expect(workspaceDocument().settings?.notifications).toEqual(draft)
})

test('incoming preferences update without echoing the same keys', async () => {
  const { applySettings, flushWorkspace } = await import('./workspace')
  const { workspaceSave } = await import('./ipc')
  useStore.setState({ restoring: false })
  applySettings({ notifications: { ...useStore.getState().notifications, finished: true } })
  expect(useStore.getState().notifications.finished).toBe(true)
  await flushWorkspace(true)
  expect(vi.mocked(workspaceSave).mock.calls.at(-1)?.[0].settings).not.toHaveProperty(
    'notifications',
  )
})
test('workspace recovery shows auto-approval off even on Windows', async () => {
  const { initializeWorkspace, workspaceSaveBlocked } = await import('./workspace')
  vi.mocked(workspaceLoad).mockRejectedValueOnce(new Error('Invalid workspace'))
  await initializeWorkspace()
  expect(workspaceSaveBlocked()).toBeTruthy()
  expect(approvePermissionsEnabled(useStore.getState().workspaceSettings, true)).toBe(false)
})

test('planner models round trip separately for active and saved worktrees', () => {
  useStore.setState({ planModels: { planner: 'one' } })
  const layout = workspaceDocument().projects[0].layout
  const restored = restoredLayout({
    ...layout,
    taskWorkspaces: { other: { planModels: { planner: 'two', invalid: 42, option: '--bad' } } },
  })
  expect(restored.planModels).toEqual({ planner: 'one' })
  expect(restored.taskWorkspaces?.other.planModels).toEqual({ planner: 'two' })
})

test('switching to a new worktree clears the previous planner override and switching back restores it', () => {
  const state = useStore.getState()
  state.setTasks([
    {
      id: 'other',
      title: 'Other',
      worktree: '/other',
      components: [],
      notes: '',
      createdMs: 1,
      missing: false,
      current: false,
    },
  ])
  useStore.setState({ planModels: { planner: 'first' } })
  state.setActiveTask('other')
  expect(useStore.getState().planModels).toBeUndefined()
  useStore.setState({ planModels: { planner: 'second' } })
  state.setActiveTask(null, true)
  expect(useStore.getState().planModels).toEqual({ planner: 'first' })
  const layout = restoredLayout(workspaceDocument().projects[0].layout)
  expect(layout.taskWorkspaces?.other.planModels).toEqual({ planner: 'second' })
})

test('applySettings keeps agentRoles, notifications, and usage out of workspaceSettings', () => {
  useStore.setState({ workspaceSettings: { existing: true } })
  applySettings({
    existing: false,
    agentRoles: { build: ['claude'] },
    notifications: { enabled: false } as never,
    usage: { enabled: false } as never,
  })
  const state = useStore.getState()
  expect(state.workspaceSettings).toEqual({ existing: false })
  expect(state.agentRoles).toEqual({ build: ['claude'] })
  expect(state.notifications.enabled).toBe(false)
})
