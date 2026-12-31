import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import {
  announceMerge,
  cleanupJobs,
  completeMergeChat,
  completeTaskContext,
  deleteMergedWork,
  dismissUnverified,
  failedCleanup,
  finishCleanup,
  handledCleanup,
  readyCleanup,
  recheckCleanup,
  decideCleanup,
  settleDecidedCleanup,
  captureCleanupStories,
  trackMergeCleanup,
} from './mergeCleanup'
import {
  gitBranches,
  gitWorktrees,
  mergeCleanup,
  mergeCleanupPreview,
  mergeOutcome,
  storyList,
  terminalStop,
} from './ipc'
import {
  completeTeamTask,
  controlTeam,
  forgetTeamChat,
  projectTeam,
  saveProjectChat,
} from './chatTeams'
import { forgetMainWorktree, refreshMainWorktree, useMainWorktree } from './mainWorktree'
import { refreshTasks } from './tasks'
import type { Project, SessionRecord, SessionState, Story, Task } from '../types'
import { restoredSimple, visibleReply, type SimpleState } from './simple'
import { simpleKey, useSimpleUi } from './simpleUi'

vi.mock('./ipc', () => ({
  mergeOutcome: vi.fn(),
  mergeCleanup: vi.fn(),
  mergeCleanupPreview: vi.fn(),
  reviewPrune: vi.fn(async () => {}),
  gitWorktrees: vi.fn(),
  gitBranches: vi.fn(),
  storyList: vi.fn(async () => []),
  terminalStop: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('./chatTeams', () => ({
  completeTeamTask: vi.fn().mockResolvedValue(undefined),
  forgetTeamChat: vi.fn().mockResolvedValue(undefined),
  saveProjectChat: vi.fn().mockResolvedValue('next-chat'),
  controlTeam: vi.fn(),
  projectTeam: vi.fn(),
}))
vi.mock('./sessions', () => ({ reconcileFreshSessions: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./tasks', () => ({ refreshTasks: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./git', () => ({ requestGitRefresh: vi.fn().mockResolvedValue(undefined) }))

const project: Project = {
  schemaVersion: 4,
  projectId: 'p',
  name: 'P',
  root: '/p',
  components: [],
  links: [],
  groups: [],
}
const request = {
  source: '/feature',
  sourceBranch: 'feature',
  destination: '/p',
  destinationBranch: 'main',
}
beforeEach(() => {
  forgetMainWorktree('p')
  vi.mocked(gitWorktrees).mockReset()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject(project)
  useStore.setState({ workspaceSettings: {}, sessions: {}, sessionRecords: [] })
  vi.mocked(mergeCleanupPreview)
    .mockReset()
    .mockResolvedValue({ restore: false, retry: false, removedWorktree: '/feature' })
  vi.mocked(mergeOutcome).mockReset().mockResolvedValue('merged')
})

test.each([false, true])(
  'restoration refreshes the cached branch, including partial failure (%s)',
  async (partialFailure) => {
    const tree = (branch: string) => [
      { path: project.root, branch, head: 'head', current: true, main: true },
    ]
    vi.mocked(gitWorktrees)
      .mockResolvedValueOnce(tree('feature'))
      .mockResolvedValueOnce(tree('main'))
    refreshMainWorktree('p')
    await vi.waitFor(() => expect(useMainWorktree.getState().p?.branch).toBe('feature'))
    trackMergeCleanup(project, request, 'session', 'merge', 'ask')
    const failure = new Error('Original folder restored; branch deletion failed')
    if (partialFailure) vi.mocked(mergeCleanup).mockRejectedValueOnce(failure)
    else vi.mocked(mergeCleanup).mockResolvedValueOnce(true)
    const cleanup = deleteMergedWork(cleanupJobs()[0])
    if (partialFailure) await expect(cleanup).rejects.toThrow(failure.message)
    else await cleanup
    await vi.waitFor(() => expect(useMainWorktree.getState().p?.branch).toBe('main'))
  },
)

test('a merge into main stops its agent and starts the next task with a fresh lead', async () => {
  vi.mocked(completeTeamTask).mockClear()
  vi.mocked(terminalStop).mockClear()
  trackMergeCleanup(project, { ...request, source: project.root }, 'session', 'merge', 'keep')
  useStore.setState({ sessions: { session: { running: true } } as never })
  expect(await completeTaskContext(cleanupJobs()[0])).toBe(true)
  expect(terminalStop).toHaveBeenCalledWith('session')
  expect(completeTeamTask).toHaveBeenCalledWith(
    'p',
    null,
    'task-done-merge',
    cleanupJobs()[0].startedMs,
  )
})

test('a cleanup decision stands while the lead completion waits for a retry', async () => {
  vi.mocked(completeTeamTask).mockRejectedValueOnce(new Error('pending'))
  trackMergeCleanup(project, { ...request, source: project.root }, 'session', 'merge', 'keep')
  await finishCleanup(cleanupJobs()[0])
  expect(cleanupJobs()[0]).toMatchObject({ handled: true, contextPending: true })
  // A later merge must not forget the retry.
  trackMergeCleanup(project, { ...request, source: '/other' }, 'next', 'later', 'keep')
  expect(cleanupJobs().map((j) => j.id)).toEqual(['merge', 'later'])
  await finishCleanup(cleanupJobs()[0])
  expect(cleanupJobs()[0].contextPending).toBe(false)
})

test('a failed lead reset rejects so cleanup can retry it', async () => {
  vi.mocked(completeTeamTask).mockRejectedValueOnce(new Error('pending'))
  trackMergeCleanup(project, { ...request, source: project.root }, 'session', 'merge', 'keep')
  await expect(completeTaskContext(cleanupJobs()[0])).rejects.toThrow('pending')
})

test('merges into other branches and unattached worktrees keep the lead', async () => {
  vi.mocked(completeTeamTask).mockClear()
  trackMergeCleanup(
    project,
    { ...request, source: project.root, destinationBranch: 'develop' },
    'session',
    'develop',
    'keep',
  )
  trackMergeCleanup(project, request, 'session', 'unattached', 'keep')
  for (const job of cleanupJobs()) expect(await completeTaskContext(job)).toBe(true)
  expect(completeTeamTask).not.toHaveBeenCalled()
})

test('deleting merged work prunes its findings even when Review isn’t open', async () => {
  const { reviewPrune } = await import('./ipc')
  vi.mocked(gitWorktrees).mockResolvedValue([])
  trackMergeCleanup(project, request, 'session', 'merge', 'delete')
  vi.mocked(mergeCleanup).mockResolvedValueOnce(true)
  await deleteMergedWork(cleanupJobs()[0])
  expect(reviewPrune).toHaveBeenCalledWith('p')
})

test('deleting merged work starts its Chat over only once cleanup succeeds', async () => {
  vi.mocked(forgetTeamChat).mockClear()
  vi.mocked(gitWorktrees).mockResolvedValue([])
  trackMergeCleanup(project, { ...request, source: project.root }, 'session', 'merge', 'delete')
  const [job] = cleanupJobs()
  vi.mocked(mergeCleanup).mockRejectedValueOnce(new Error('dirty'))
  await expect(deleteMergedWork(job)).rejects.toThrow('dirty')
  expect(forgetTeamChat).not.toHaveBeenCalled()
  vi.mocked(mergeCleanup).mockResolvedValueOnce(true)
  await deleteMergedWork(job)
  expect(forgetTeamChat).toHaveBeenCalledWith('p', null)
})

test('a cleanup that fails after removing the task still starts its Chat over', async () => {
  vi.mocked(forgetTeamChat).mockClear()
  vi.mocked(gitWorktrees).mockResolvedValue([])
  useStore.setState({ tasks: [{ id: 'task', worktree: request.source } as Task] })
  trackMergeCleanup(project, request, 'session', 'merge', 'delete')
  vi.mocked(mergeCleanup).mockRejectedValueOnce(new Error('branch not deleted'))
  vi.mocked(refreshTasks).mockImplementationOnce(async () => useStore.setState({ tasks: [] }))
  await expect(deleteMergedWork(cleanupJobs()[0])).rejects.toThrow('branch not deleted')
  expect(forgetTeamChat).toHaveBeenCalledWith('p', 'task')
})

test('a cleanup that fails with the task intact keeps its Chat', async () => {
  vi.mocked(forgetTeamChat).mockClear()
  vi.mocked(gitWorktrees).mockResolvedValue([])
  useStore.setState({ tasks: [{ id: 'task', worktree: request.source } as Task] })
  trackMergeCleanup(project, request, 'session', 'merge', 'delete')
  vi.mocked(mergeCleanup).mockRejectedValueOnce(new Error('dirty'))
  await expect(deleteMergedWork(cleanupJobs()[0])).rejects.toThrow('dirty')
  expect(forgetTeamChat).not.toHaveBeenCalled()
})

test('deleting an unattached worktree has no Chat to start over', async () => {
  vi.mocked(forgetTeamChat).mockClear()
  vi.mocked(gitWorktrees).mockResolvedValue([])
  vi.mocked(mergeCleanup).mockResolvedValueOnce(true)
  trackMergeCleanup(project, request, 'session', 'merge', 'delete')
  await deleteMergedWork(cleanupJobs()[0])
  expect(forgetTeamChat).not.toHaveBeenCalled()
})

test('tracks cleanup independently of the visible view and remembers dismissal', () => {
  trackMergeCleanup(project, request, 'session', 'merge', 'ask')
  expect(cleanupJobs()[0]).toMatchObject({ choice: 'ask', projectId: 'p' })
  handledCleanup('merge')
  expect(cleanupJobs()[0].handled).toBe(true)
})

test('waits for a finished session and confirmed Git integration', async () => {
  trackMergeCleanup(project, request, 'session', 'merge', 'ask')
  const job = cleanupJobs()[0]
  expect(await readyCleanup(job)).toBe(false)
  useStore.setState({ sessions: { session: { running: true } } as never })
  expect(await readyCleanup(job)).toBe(false)
  expect(mergeOutcome).not.toHaveBeenCalled()
  useStore.setState({ sessions: { session: { running: false } } as never })
  expect(await readyCleanup(job)).toBe(true)
  vi.mocked(mergeOutcome).mockResolvedValue('notMerged')
  expect(await readyCleanup(job)).toBe(false)
  vi.mocked(mergeOutcome).mockResolvedValue('inProgress')
  expect(await readyCleanup(job)).toBe(false)
})

test('a merge agent’s background work does not hold up a confirmed merge', async () => {
  trackMergeCleanup(project, request, 'session', 'merge', 'ask')
  const agent = { state: 'review', authoritative: true, sinceMs: 1 }
  const show = (status: object) =>
    useStore.setState({ sessions: { session: { running: true, status } } as never })
  show({ agent: { ...agent, backgroundWork: true } })
  expect(await readyCleanup(cleanupJobs()[0])).toBe(true)
  vi.mocked(mergeOutcome).mockResolvedValue('notMerged')
  expect(await readyCleanup(cleanupJobs()[0])).toBe(false)
  vi.mocked(mergeOutcome).mockResolvedValue('merged')
  show({ agent: { ...agent, state: 'working' } })
  expect(await readyCleanup(cleanupJobs()[0])).toBe(false)
})

test.each(['ask', 'delete'] as const)(
  'Auto %s cleanup survives normal completion and controller resumes',
  async (choice) => {
    trackMergeCleanup(project, request, 'session', 'merge', choice, {
      auto: true,
      autoOwnershipId: 'owner',
    })
    useStore.setState({
      sessions: { session: { running: false } } as never,
      auto: {
        runId: 'first',
        ownershipId: 'owner',
        sessionId: 'session',
        status: 'running',
      } as never,
    })
    expect(await readyCleanup(cleanupJobs()[0])).toBe(false)
    useStore.setState({
      auto: { runId: 'resumed', ownershipId: 'owner', status: 'done' } as never,
    })
    expect(await readyCleanup(cleanupJobs()[0])).toBe(true)
  },
)

test('a different Auto run cannot authorize cleanup through a reused merge session', async () => {
  trackMergeCleanup(project, request, 'session', 'merge', 'delete', {
    auto: true,
    autoOwnershipId: 'original',
  })
  useStore.setState({
    sessions: { session: { running: false } } as never,
    auto: { runId: 'new', sessionId: 'session', status: 'done' } as never,
  })
  expect(await readyCleanup(cleanupJobs()[0])).toBe(false)
  expect(mergeOutcome).not.toHaveBeenCalled()
})

test('completed Auto cleanup follows its run in an inactive task workspace', async () => {
  trackMergeCleanup(project, request, 'session', 'merge', 'ask', {
    auto: true,
    autoOwnershipId: 'run',
  })
  useStore.setState({
    sessions: { session: { running: false } } as never,
    auto: null,
    taskWorkspaces: { task: { auto: { runId: 'run', status: 'done' } } } as never,
  })
  expect(await readyCleanup(cleanupJobs()[0])).toBe(true)
})

test('a newer merge replaces an older pending prompt for the same branch pair', () => {
  trackMergeCleanup(project, request, 'old-session', 'old', 'ask')
  trackMergeCleanup(project, request, 'new-session', 'new', 'ask')
  expect(cleanupJobs().map((j) => j.id)).toEqual(['new'])
})

test('partial restoration remains available after its merge session was retired', async () => {
  trackMergeCleanup(project, request, 'retired-session', 'merge', 'ask')
  expect(await readyCleanup(cleanupJobs()[0])).toBe(false)
  vi.mocked(mergeCleanupPreview).mockResolvedValue({
    restore: true,
    retry: true,
    removedWorktree: '/generated-main',
  })
  expect(await readyCleanup(cleanupJobs()[0])).toBe(true)
})

const chat = (): SimpleState => ({
  startedMs: 1,
  selectedAgent: 'lead',
  log: [
    {
      id: 'request',
      kind: 'prompt',
      stage: 'build',
      atMs: 10,
      text: 'Build the feature',
      mentions: [],
    },
    {
      id: 'reply',
      kind: 'reply',
      stage: 'build',
      sessionId: 'lead',
      generation: 1,
      sequence: 1,
      atMs: 20,
      text: 'Feature built',
    },
  ],
})
const rootMerge = { ...request, source: '/p', destination: '/generated-main' }
function prepareChatMerge(choice: 'ask' | 'keep' | 'delete' = 'ask') {
  useStore.setState({
    simple: chat(),
    sessions: {
      session: { running: false },
      lead: { running: true, generation: 1 },
      shell: { running: true, generation: 1 },
    } as Record<string, SessionState>,
    sessionRecords: [{ id: 'lead' }, { id: 'shell' }] as SessionRecord[],
  })
  trackMergeCleanup(project, rootMerge, 'session', 'merge', choice)
  return cleanupJobs()[0]
}

test.each(['ask', 'keep', 'delete'] as const)(
  'an unattached source worktree allows %s cleanup without clearing the project Chat',
  async (choice) => {
    prepareChatMerge(choice)
    trackMergeCleanup(project, request, 'session', 'external-merge', choice)
    const job = cleanupJobs().find((j) => j.id === 'external-merge')!
    const { simple, taskWorkspaces } = useStore.getState()
    expect(await completeMergeChat(job)).toBe(true)
    expect(useStore.getState().simple).toBe(simple)
    expect(useStore.getState().taskWorkspaces).toBe(taskWorkspaces)
    expect(cleanupJobs().find((j) => j.id === job.id)?.handled).not.toBe(true)
  },
)

test.each(['ask', 'keep', 'delete'] as const)(
  'a confirmed merge into main clears Chat with %s cleanup and preserves terminals',
  async (choice) => {
    const job = prepareChatMerge(choice)
    const { sessions, sessionRecords, rootTerminals, componentTerminals } = useStore.getState()
    const key = simpleKey('p', null)
    useSimpleUi.getState().patch(key, { draft: 'Next request', terminal: 'user' })
    const ui = useSimpleUi.getState().worktrees[key]
    expect(await completeMergeChat(job)).toBe(true)
    const state = useStore.getState()
    expect(state.simple?.log).toEqual([])
    expect(saveProjectChat).toHaveBeenCalledWith('p', `merge-${job.id}`)
    expect(state.simple?.chatId).toBe('next-chat')
    expect(state.simple?.selectedAgent).toBe('lead')
    expect(state.sessions).toBe(sessions)
    expect(state.sessionRecords).toBe(sessionRecords)
    expect(state.rootTerminals).toBe(rootTerminals)
    expect(state.componentTerminals).toBe(componentTerminals)
    expect(useSimpleUi.getState().worktrees[key]).toBe(ui)
    expect(cleanupJobs()[0]).toMatchObject({ choice, chatCleared: true })
    expect(cleanupJobs()[0].handled).not.toBe(true)
    const restored = restoredSimple(JSON.parse(JSON.stringify(state.simple)))!
    expect(restored.log).toEqual([])
    expect(visibleReply(restored, 'lead', 1, { atMs: 20, sequence: 1 })).toBe(false)
  },
)

test.each(['notMerged', 'inProgress', 'dirty'] as const)(
  'Chat stays intact while Git reports %s',
  async (outcome) => {
    const job = prepareChatMerge()
    const simple = useStore.getState().simple
    vi.mocked(mergeOutcome).mockResolvedValue(outcome)
    expect(await completeMergeChat(job)).toBe(false)
    expect(useStore.getState().simple).toBe(simple)
    expect(cleanupJobs()[0].chatCleared).toBeUndefined()
  },
)

test('Chat waits for the merge agent and a failed Git read preserves history', async () => {
  const job = prepareChatMerge()
  const simple = useStore.getState().simple
  useStore.getState().setSession('session', { running: true })
  expect(await completeMergeChat(job)).toBe(false)
  expect(mergeOutcome).not.toHaveBeenCalled()
  useStore.getState().setSession('session', { running: false })
  vi.mocked(mergeOutcome).mockRejectedValue(new Error('Git unavailable'))
  await expect(completeMergeChat(job)).rejects.toThrow('Git unavailable')
  expect(useStore.getState().simple).toBe(simple)
})

test('a merge before Chat was opened still prevents old snapshot replies from appearing', async () => {
  const job = prepareChatMerge()
  useStore.setState({ simple: null })
  expect(await completeMergeChat(job)).toBe(true)
  const simple = useStore.getState().simple!
  expect(simple.log).toEqual([])
  expect(visibleReply(simple, 'lead', 1, { atMs: 20, sequence: 1 })).toBe(false)
})

test('a merge into another branch preserves Chat', async () => {
  prepareChatMerge()
  trackMergeCleanup(
    project,
    { ...rootMerge, destinationBranch: 'integration' },
    'session',
    'integration',
    'ask',
  )
  const simple = useStore.getState().simple
  expect(await completeMergeChat(cleanupJobs().find((j) => j.id === 'integration')!)).toBe(true)
  expect(useStore.getState().simple).toBe(simple)
})

test('repeated completion after restoring saved state preserves the next conversation', async () => {
  const job = prepareChatMerge()
  vi.mocked(mergeOutcome).mockResolvedValue('alreadyIntegrated')
  expect(await completeMergeChat(job)).toBe(true)
  // Restore the persisted completion marker, then start another conversation in the same folder.
  useStore.setState({
    workspaceSettings: JSON.parse(JSON.stringify(useStore.getState().workspaceSettings)),
  })
  const next = { ...useStore.getState().simple!, log: chat().log }
  useStore.setState({ simple: next })
  expect(await completeMergeChat(job)).toBe(true)
  expect(useStore.getState().simple).toBe(next)
})

test('completion clears only its source Chat after switching worktrees or projects', async () => {
  prepareChatMerge()
  useStore.setState({ tasks: [{ id: 'feature', worktree: '/feature' }] as never })
  useStore.getState().patchTask('p', 'feature', { simple: chat() })
  const rootChat = useStore.getState().simple
  trackMergeCleanup(project, request, 'session', 'feature-merge', 'ask')
  const job = cleanupJobs().find((j) => j.id === 'feature-merge')!
  useStore.getState().loadProject({ ...project, projectId: 'q', root: '/q' })
  useStore.setState({ simple: chat() })
  const otherChat = useStore.getState().simple
  expect(await completeMergeChat(job)).toBe(true)
  const saved = useStore.getState().captureProjects().p.state!
  expect(saved.taskWorkspaces.feature.simple?.log).toEqual([])
  expect(saved.simple).toBe(rootChat)
  expect(useStore.getState().simple).toBe(otherChat)
})

test('a superseded merge cannot clear Chat after its Git read completes', async () => {
  const job = prepareChatMerge()
  const simple = useStore.getState().simple
  let resolve!: (value: 'merged') => void
  vi.mocked(mergeOutcome).mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r
      }),
  )
  const pending = completeMergeChat(job)
  trackMergeCleanup(project, rootMerge, 'new-session', 'new-merge', 'ask')
  resolve('merged')
  expect(await pending).toBe(false)
  expect(useStore.getState().simple).toBe(simple)
})

test('deleting a merged worktree still completes its task context on the project team', async () => {
  vi.mocked(completeTeamTask).mockClear()
  vi.mocked(gitWorktrees).mockResolvedValue([])
  useStore.setState({ tasks: [{ id: 'wt-1', worktree: '/feature' } as Task] })
  trackMergeCleanup(project, request, 'session', 'merge-wt1', 'delete')
  const tracked = cleanupJobs()[0]
  expect(tracked.task).toBe('wt-1')

  vi.mocked(mergeCleanup).mockResolvedValueOnce(true)
  vi.mocked(refreshTasks).mockImplementationOnce(async () => {
    useStore.setState({ tasks: [] })
  })
  await deleteMergedWork(tracked)
  expect(useStore.getState().tasks).toEqual([])
  await finishCleanup(tracked)
  expect(completeTeamTask).toHaveBeenCalledWith(
    'p',
    'wt-1',
    'task-done-merge-wt1',
    tracked.startedMs,
  )

  // Older persisted jobs without a saved `task` still capture it before deletion, even when
  // `finishCleanup` is called with the pre-deletion job object from dialog state.
  vi.mocked(completeTeamTask).mockClear()
  useStore.setState({ tasks: [{ id: 'wt-2', worktree: '/feature' } as Task] })
  const legacyJob = { ...tracked, id: 'legacy-merge', task: undefined, handled: false }
  useStore.setState({ workspaceSettings: { mergeCleanupJobs: [legacyJob] } })
  vi.mocked(mergeCleanup).mockResolvedValueOnce(true)
  vi.mocked(refreshTasks).mockImplementationOnce(async () => {
    useStore.setState({ tasks: [] })
  })
  await deleteMergedWork(legacyJob)
  await finishCleanup(legacyJob)
  expect(completeTeamTask).toHaveBeenCalledWith(
    'p',
    'wt-2',
    'task-done-legacy-merge',
    legacyJob.startedMs,
  )
})

test('onlyIfUnused rejection does not persist a replacement task onto a job without job.task', async () => {
  vi.mocked(mergeCleanup).mockClear()
  vi.mocked(gitWorktrees).mockResolvedValue([])
  useStore.setState({ tasks: [{ id: 'wt-replacement', worktree: request.source } as Task] })
  const untrackedJob = {
    id: 'untracked-merge',
    projectId: 'p',
    request,
    sessionId: 'session',
    startedMs: 1,
    auto: true,
    task: undefined,
    handled: false,
  }
  useStore.setState({ workspaceSettings: { mergeCleanupJobs: [untrackedJob] } })
  await expect(deleteMergedWork(untrackedJob, { spare: [] })).rejects.toThrow(
    'the source worktree no longer belongs to the original task',
  )
  expect(cleanupJobs()[0].task).toBeUndefined()
  expect(mergeCleanup).not.toHaveBeenCalled()
})

const decidingJob = async (lead = false) => {
  useStore.setState({
    workspaceSettings: { autoWorktreeCleanup: true },
    tasks: [{ id: 'task', worktree: request.source } as Task],
  })
  vi.mocked(projectTeam).mockReturnValue({ id: 'team', projectId: 'p' } as never)
  vi.mocked(controlTeam)
    .mockReset()
    .mockResolvedValue(undefined as never)
  vi.mocked(mergeCleanup).mockReset().mockResolvedValue(true)
  vi.mocked(gitWorktrees).mockResolvedValue([])
  const snapshot = await captureCleanupStories(
    project,
    request,
    lead ? { lead: true } : { auto: true, autoOwnershipId: 'owner' },
  )
  trackMergeCleanup(project, request, 'session', 'merge', lead ? 'ask' : undefined, snapshot)
  return cleanupJobs()[0]
}
const settle = async () => {
  const job = cleanupJobs()[0]
  const decision = await decideCleanup(job)
  if (!decision.decided) throw new Error('not decided')
  await settleDecidedCleanup(job, decision)
  return useStore.getState().message
}

test('a decided delete refuses a worktree in use and reports once to the lead', async () => {
  await decidingJob()
  const message = await settle()
  expect(mergeCleanup).toHaveBeenCalledWith(expect.anything(), request, { spare: ['session'] })
  expect(message).toBe('Deleted worktree feature: merged into main with nothing left in it')
  expect(cleanupJobs()[0].handled).toBe(true)
  expect(controlTeam).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    kind: 'note',
    id: 'worktree-cleanup-merge',
    text: message,
    sessions: [],
  })
})

test.each([
  [
    'the worktree stays',
    [{ path: '/feature' }],
    'Kept worktree feature: an agent is still open',
    ['feature'],
  ],
  [
    'only the branch stays',
    [{ path: '/p' }],
    'Worktree feature deleted, branch kept: an agent is still open',
    ['feature'],
  ],
  [
    'the branch went too',
    [{ path: '/p' }],
    'Deleted worktree and branch feature, but cleanup was incomplete: an agent is still open',
    ['main'],
  ],
  [
    'the branches couldn’t be read',
    [{ path: '/p' }],
    'Worktree feature deleted, but cleanup was incomplete: an agent is still open',
    [],
  ],
])(
  'a failed decided delete says when %s and never prompts',
  async (_case, trees, expected, branches) => {
    await decidingJob()
    vi.mocked(gitBranches).mockResolvedValue(branches)
    vi.mocked(mergeCleanup).mockRejectedValue('an agent is still open there')
    vi.mocked(gitWorktrees).mockResolvedValue(trees as never)
    expect(await settle()).toContain(expected)
    expect(cleanupJobs()[0]).toMatchObject({ handled: true })
  },
)

const unlisted = [
  ['empty', async () => []],
  ['failed', () => Promise.reject(new Error('git unavailable'))],
] as const

test.each(unlisted)(
  'a failed decided delete is unknown after an %s worktree listing',
  async (_case, listing) => {
    await decidingJob()
    vi.mocked(mergeCleanup).mockRejectedValue('service disconnected')
    vi.mocked(gitWorktrees).mockImplementation(listing)
    const message = await settle()
    expect(message).toBe(
      'Couldn’t confirm whether worktree feature was deleted: service disconnected',
    )
    expect(cleanupJobs()[0]).toMatchObject({ handled: true, unverified: 'service disconnected' })
    expect(controlTeam).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ text: message }),
    )
    // Still unknown: nothing changes, and the deletion isn't tried again.
    expect(await recheckCleanup(cleanupJobs()[0])).toBe(false)
    expect(cleanupJobs()[0].unverified).toBe('service disconnected')
    expect(mergeCleanup).toHaveBeenCalledOnce()
    expect(controlTeam).toHaveBeenCalledOnce()
  },
)

test.each([
  ['kept', '/feature', 'Kept worktree feature: service disconnected'],
  ['deleted', '/p', 'Worktree feature deleted, branch kept: service disconnected'],
])(
  'rechecking an unknown cleanup reports it %s once Git answers',
  async (_case, path, expected) => {
    await decidingJob()
    vi.mocked(gitBranches).mockResolvedValue(['main', 'feature'])
    vi.mocked(mergeCleanup).mockRejectedValue('service disconnected')
    await settle()
    vi.mocked(gitWorktrees).mockResolvedValue([{ path }] as never)
    expect(await recheckCleanup(cleanupJobs()[0])).toBe(true)
    expect(useStore.getState().message).toBe(expected)
    expect(controlTeam).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'worktree-cleanup-merge-recheck', text: expected }),
    )
    expect(cleanupJobs()[0].unverified).toBeUndefined()
    expect(mergeCleanup).toHaveBeenCalledOnce()
  },
)

test('an unknown cleanup outlives other merges until dismissed or merged again', async () => {
  await decidingJob()
  vi.mocked(mergeCleanup).mockRejectedValue('service disconnected')
  await settle()
  expect(cleanupJobs()[0].contextPending).toBe(false)
  const other = { ...request, source: '/other' }
  trackMergeCleanup(project, other, 'next', 'later', 'keep')
  expect(cleanupJobs().map((j) => j.id)).toEqual(['merge', 'later'])
  trackMergeCleanup(project, request, 'again', 'newer', 'keep')
  expect(cleanupJobs().map((j) => j.id)).toEqual(['later', 'newer'])
  useStore.setState({
    workspaceSettings: {
      mergeCleanupJobs: cleanupJobs().map((j) => ({ ...j, handled: true, unverified: 'x' })),
    },
  })
  dismissUnverified('later')
  trackMergeCleanup(project, { ...request, source: '/third' }, 'third', 'third', 'keep')
  expect(cleanupJobs().map((j) => j.id)).toEqual(['newer', 'third'])
})

test('explicit Auto deletion checks ownership even when automatic cleanup is off', async () => {
  const job = await decidingJob()
  useStore.setState({
    workspaceSettings: {
      autoWorktreeCleanup: false,
      mergeCleanupJobs: [{ ...job, choice: 'delete' }],
    },
    tasks: [{ id: 'replacement', worktree: request.source } as Task],
  })
  vi.mocked(gitWorktrees).mockResolvedValue([{ path: request.source }] as never)
  expect(await settle()).toContain('no longer belongs to the original task')
  expect(mergeCleanup).not.toHaveBeenCalled()
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('decideCleanup keeps on ownership mismatch without reading replacement task stories', async () => {
  const job = await decidingJob()
  vi.mocked(storyList).mockClear()
  vi.mocked(storyList).mockResolvedValue([
    {
      id: 's-other',
      kind: 'story',
      task: 'replacement',
      title: 'Other',
      status: 'planned',
    } as Story,
  ])
  useStore.setState({
    tasks: [{ id: 'replacement', worktree: request.source } as Task],
  })
  const decision = await decideCleanup(job)
  expect(decision).toEqual({
    decided: true,
    action: 'keep',
    reason: 'the source worktree no longer belongs to the original task',
  })
  expect(storyList).not.toHaveBeenCalled()
})

test('decideCleanup keeps when job.task is missing even if another task owns the source path', async () => {
  const job = await decidingJob()
  vi.mocked(storyList).mockClear()
  useStore.setState({
    workspaceSettings: {
      autoWorktreeCleanup: true,
      mergeCleanupJobs: [{ ...job, task: undefined }],
    },
    tasks: [{ id: 'replacement', worktree: request.source } as Task],
  })
  const decision = await decideCleanup(cleanupJobs()[0])
  expect(decision).toEqual({
    decided: true,
    action: 'keep',
    reason: 'the source worktree could not be identified',
  })
  expect(storyList).not.toHaveBeenCalled()
})

test.each(unlisted)(
  'a TOCTOU ownership mismatch in settleDecidedCleanup is kept, never unverified, after %s gitWorktrees',
  async (_case, listing) => {
    const job = await decidingJob()
    vi.mocked(gitWorktrees).mockImplementation(listing)
    const decision = await decideCleanup(job)
    expect(decision).toEqual({ decided: true, action: 'delete' })
    // Worktree reassigned between decideCleanup and deleteMergedWork.
    useStore.setState({
      tasks: [{ id: 'replacement', worktree: request.source } as Task],
    })
    await settleDecidedCleanup(job, decision as Extract<typeof decision, { decided: true }>)
    expect(useStore.getState().message).toBe(
      'Kept worktree feature: the source worktree no longer belongs to the original task',
    )
    expect(cleanupJobs()[0].handled).toBe(true)
    expect(cleanupJobs()[0].unverified).toBeUndefined()
    expect(mergeCleanup).not.toHaveBeenCalled()
  },
)

test('a second story saved on the board keeps the worktree, even once it is done', async () => {
  const other = { id: 's2', title: 'Other', kind: 'story', task: 'task', status: 'planned' }
  vi.mocked(storyList).mockResolvedValueOnce([other as Story])
  await decidingJob()
  await vi.waitFor(() => expect(cleanupJobs()[0].openStories).toHaveLength(1))
  expect(await settle()).toBe('Kept worktree feature: story "Other" is still unfinished there')
  expect(mergeCleanup).not.toHaveBeenCalled()
})

test('a restored lead merge waits for integration and cleans up without an Auto run', async () => {
  await decidingJob(true)
  const workspaceSettings = JSON.parse(JSON.stringify(useStore.getState().workspaceSettings))
  useStore.setState({ workspaceSettings, sessions: { session: { running: false } } as never })
  const job = cleanupJobs()[0]
  vi.mocked(mergeOutcome).mockResolvedValueOnce('notMerged')
  expect(await readyCleanup(job)).toBe(false)
  expect(await readyCleanup(job)).toBe(true)
  expect(await settle()).toContain('Deleted worktree feature')
  expect(mergeCleanup).toHaveBeenCalledExactlyOnceWith(expect.anything(), request, {
    spare: ['session'],
  })
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('a single story completed by a Chat lead merge into main deletes the worktree', async () => {
  const story = {
    id: 's',
    kind: 'story',
    task: 'task',
    title: 'Pending',
    status: 'planned',
  } as Story
  vi.mocked(storyList).mockResolvedValueOnce([story]).mockResolvedValueOnce([])
  await decidingJob(true)
  expect(await settle()).toContain('Deleted worktree feature')
  expect(mergeCleanup).toHaveBeenCalledExactlyOnceWith(expect.anything(), request, {
    spare: ['session'],
  })
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('a second unfinished story at launch or cleanup protects a lead worktree', async () => {
  const s1 = { id: 's1', kind: 'story', task: 'task', title: 'Merged', status: 'planned' } as Story
  const s2 = { id: 's2', kind: 'story', task: 'task', title: 'Other', status: 'planned' } as Story
  vi.mocked(storyList).mockResolvedValueOnce([s1, s2]).mockResolvedValueOnce([s2])
  await decidingJob(true)
  expect(await settle()).toContain('story "Other" is still unfinished')
  expect(mergeCleanup).not.toHaveBeenCalled()
})

test('a story still unfinished at cleanup protects a lead worktree', async () => {
  const story = {
    id: 's',
    kind: 'story',
    task: 'task',
    title: 'Pending',
    status: 'planned',
  } as Story
  vi.mocked(storyList).mockResolvedValueOnce([]).mockResolvedValueOnce([story])
  await decidingJob(true)
  expect(await settle()).toContain('story "Pending" is still unfinished')
  expect(mergeCleanup).not.toHaveBeenCalled()
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('an incomplete merge deletes nothing', async () => {
  vi.mocked(storyList).mockResolvedValueOnce([])
  await decidingJob(true)
  const job = cleanupJobs()[0]
  vi.mocked(mergeOutcome).mockResolvedValueOnce('notMerged')
  expect(await readyCleanup(job)).toBe(false)
  expect(mergeCleanup).not.toHaveBeenCalled()
})

test('a failed launch board read keeps the worktree even if the board later appears empty', async () => {
  vi.mocked(storyList).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce([])
  await decidingJob(true)
  expect(await settle()).toContain('could not be verified at merge launch')
  expect(mergeCleanup).not.toHaveBeenCalled()
})

test.each([
  ['the project folder', '/p', { path: '/p' }],
  ['the main worktree of a project in a linked one', '/main', { path: '/main', main: true }],
])('a failed return of %s to its branch shows only its own error', async (_case, source, tree) => {
  trackMergeCleanup(
    project,
    { ...request, source, destination: '/generated-main' },
    's',
    'm',
    'ask',
  )
  vi.mocked(gitWorktrees).mockResolvedValue([tree] as never)
  const why = 'Destination worktree removed; retry cleanup'
  expect(await failedCleanup(cleanupJobs()[0], why)).toEqual({ message: why, unknown: false })
})

test.each([
  { auto: false, status: undefined, reason: undefined, expected: 1 },
  { auto: true, status: 'done', reason: 'Branch is integrated', expected: 0 },
  { auto: true, status: 'done', reason: 'Stopped early', expected: 1 },
  { auto: true, status: 'stopped', reason: 'Branch is integrated', expected: 1 },
])(
  'announces a merge once unless a finished integrated Auto run covers it (%o)',
  ({ auto, status, reason, expected }) => {
    useStore.setState({
      auto: status
        ? ({
            runId: 'run-1',
            ownershipId: 'run-1',
            sessionId: 'session',
            status,
            reason,
          } as never)
        : null,
    })
    trackMergeCleanup(project, request, 'session', 'merge', 'ask')
    const job = { ...cleanupJobs()[0], auto, ...(auto ? { autoOwnershipId: 'run-1' } : {}) }
    announceMerge(job)
    announceMerge(job)
    expect(cleanupJobs()[0].notified).toBe(true)
    expect(useStore.getState().notificationHistory).toHaveLength(expected)
  },
)
