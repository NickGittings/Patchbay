import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('./ipc', () => ({
  gitWorktrees: vi.fn(async () => [{ path: '/p', branch: 'feature' }]),
  gitBranches: vi.fn(async () => ['main', 'feature']),
  reviewRead: vi.fn(async () => null),
  reviewFixSelectionRead: vi.fn(async () => null),
  reviewAgentStart: vi.fn(async () => 'review-session'),
  terminalSnapshot: vi.fn(async () => ({ running: true })),
  terminalStop: vi.fn(async () => {}),
}))
vi.mock('./providerAuth', () => ({ requireProviderAuth: vi.fn(async () => {}) }))
vi.mock('./simpleReview', () => ({
  retireReviewSlots: vi.fn(async () => {}),
  adoptLaunchedGenerations: vi.fn(async () => {}),
}))
const reviewerBackup = vi.hoisted(() => vi.fn())
vi.mock('./limitSwitch', () => ({ reviewerBackup }))
vi.mock('./reviewAgents', () => ({ reviewWorktreeBusy: vi.fn(() => false) }))
vi.mock('./reviewGate', () => ({
  reviewBase: vi.fn(() => 'main'),
  defaultMergeDestination: vi.fn(() => 'main'),
}))
vi.mock('./agentRoles', () => ({ roleDevices: vi.fn(() => []) }))
vi.mock('./stageRecord', () => ({
  recordStageLaunch: vi.fn(async () => {}),
  refuseWhileAutoRuns: vi.fn(),
}))
vi.mock('./sessions', () => ({
  listenForTerminals: vi.fn(async () => {}),
  reconcileFreshSessions: vi.fn(async () => {}),
}))
vi.mock('./chatTeams', () => ({
  controlTeam: vi.fn(async () => {}),
  requireTeamPreset: vi.fn(async () => {}),
  readChatTeams: vi.fn(async () => []),
  useChatTeams: { getState: () => ({ teams: {} }) },
}))
vi.mock('../store', () => ({
  projectOf: vi.fn(() => ({ root: '/p', projectId: 'p' })),
  projectStateOf: vi.fn(() => ({ tasks: [] })),
  useStore: {
    getState: vi.fn(() => ({ sessionRecords: [], sessions: {}, workspaceSettings: {} })),
  },
}))
import {
  cancelCouncil,
  councilSettings,
  driveCouncil,
  savedCouncil,
  showReviewInSettings,
  type CouncilRun,
} from './council'
import { controlTeam, requireTeamPreset, type ChatTeam } from './chatTeams'
import {
  gitBranches,
  gitWorktrees,
  reviewAgentStart,
  reviewRead,
  terminalSnapshot,
  terminalStop,
} from './ipc'
import { requireProviderAuth } from './providerAuth'
import { reviewBase } from './reviewGate'
import { reconcileFreshSessions } from './sessions'
import { useStore } from '../store'
import { roleDevices } from './agentRoles'
import { retireReviewSlots } from './simpleReview'
import { recordStageLaunch } from './stageRecord'
import { REVIEW_SCOPE, type ReviewFindings } from '../types'
const presets = ['codex', 'claude'].map((id) => ({
  id,
  name: id,
  command: id,
  kind: 'agent' as const,
}))
const team = { id: 'team', projectId: 'p', target: '/p', state: 'running' } as ChatTeam
function request() {
  return {
    id: crypto.randomUUID(),
    action: 'startCouncilReview',
    settings: { base: 'main' },
    state: 'starting',
    result: null,
    council: [{ enabled: true, members: ['codex', 'claude'], concurrency: 1 }, presets],
  } as NonNullable<ChatTeam['requests']>[number]
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(reviewRead).mockResolvedValue(null)
  vi.mocked(controlTeam).mockResolvedValue(team)
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions: {},
    workspaceSettings: {},
  } as unknown as ReturnType<typeof useStore.getState>)
})
test('settings restore disabled with independent reviewer defaults and bounded concurrency', () => {
  expect(councilSettings(undefined, ['a', 'b'])).toEqual({
    enabled: false,
    members: ['a', 'b'],
    concurrency: 2,
  })
  expect(councilSettings({ enabled: true, members: ['a', 'a', 9], concurrency: 99 })).toEqual({
    enabled: true,
    members: ['a'],
    concurrency: 2,
  })
})
test('mixed-provider reviewers launch within capacity after durable launch intent', async () => {
  const r = request()
  r.settings.focus = 'Security and authentication'
  const saved: string[] = []
  vi.mocked(controlTeam).mockImplementation(async (_, control) => {
    if (control.kind === 'requestState' && control.result) saved.push(control.result)
    return team
  })
  await driveCouncil(team, r)
  expect(reviewAgentStart).toHaveBeenCalledTimes(1)
  expect(reviewAgentStart).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      base: 'main',
      branch: 'feature',
      lane: 'codex',
      // Every member's lane, so the first one's findings never read as the council's verdict.
      lanes: ['codex', 'claude'],
      focus: 'Security and authentication',
    }),
    presets[0],
    expect.any(String),
  )
  expect(saved.some((s) => JSON.parse(s).members[0].state === 'launching')).toBe(true)
  expect(JSON.parse(saved.at(-1)!).members[1].state).toBe('queued')
})
test('restored pending members fail without launching duplicate reviews', async () => {
  const r = request()
  r.state = 'running'
  r.councilRun = {
    round: 'old-round',
    branch: 'feature',
    base: 'main',
    members: presets.map((preset) => ({ preset, requestId: preset.id, state: 'queued' })),
  }
  await driveCouncil(team, r)
  expect(reviewAgentStart).not.toHaveBeenCalled()
  expect(controlTeam).toHaveBeenLastCalledWith(
    team,
    expect.objectContaining({ state: 'failed', result: expect.stringContaining('INCOMPLETE') }),
  )
})
test('durable council state survives final result text', () => {
  const r = request()
  r.councilRun = { round: 'saved', members: [] } as unknown as CouncilRun
  r.result = 'Final review'
  expect(savedCouncil(r)?.round).toBe('saved')
})

test('cancellation saves failed member outcomes before finalizing so reports can be archived', async () => {
  const r = request()
  r.state = 'running'
  r.councilRun = {
    round: 'cancel-round',
    branch: 'feature',
    base: 'main',
    members: [{ preset: presets[0], requestId: 'member', sessionId: 'review', state: 'running' }],
  }
  await cancelCouncil(team, r)
  const updates = vi.mocked(controlTeam).mock.calls.map(([, control]) => control)
  expect(updates[0]).toMatchObject({ kind: 'requestState', state: 'running' })
  if (updates[0].kind === 'requestState')
    expect(JSON.parse(updates[0].result!).members[0].state).toBe('failed')
  expect(updates[1]).toMatchObject({ kind: 'requestState', state: 'failed' })
})
test('provider setup failures never launch an untrackable reviewer', async () => {
  vi.mocked(requireTeamPreset).mockRejectedValueOnce(new Error('Set up Agent status integration'))
  await driveCouncil(team, request())
  expect(reviewAgentStart).not.toHaveBeenCalled()
  expect(controlTeam).toHaveBeenLastCalledWith(
    team,
    expect.objectContaining({ result: expect.stringContaining('Set up Agent status integration') }),
  )
})

function leadReview(state = 'starting') {
  return {
    id: 'lead-review',
    action: 'startReview',
    settings: {},
    state,
    result: null,
  } as NonNullable<ChatTeam['requests']>[number]
}
const devices = (...ids: string[]) =>
  ids.map((id) => ({ id, name: id, command: id })) as ReturnType<typeof roleDevices>
test('a lead review launches the regular reviewer and appears as its stage', async () => {
  vi.mocked(roleDevices).mockReturnValue(devices('codex'))
  await driveCouncil({ ...team, task: 't1' } as ChatTeam, leadReview())
  const request = vi.mocked(reviewAgentStart).mock.calls[0][1]
  expect(request).toMatchObject({ worktree: '/p', branch: 'feature', base: 'main' })
  expect(request.lane).toBeUndefined()
  expect(retireReviewSlots).toHaveBeenCalledWith('p', '/p', [null])
  expect(recordStageLaunch).toHaveBeenCalledWith({
    projectId: 'p',
    task: 't1',
    action: 'review',
    // The lead started it, so the lead decides what follows.
    origin: 'lead',
    launched: [expect.objectContaining({ sessionId: 'review-session' })],
    base: 'main',
    round: request.round,
  })
  expect(controlTeam).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ kind: 'note', sessions: ['review-session'] }),
  )
})
test('every configured reviewer of a lead review starts in its own lane', async () => {
  vi.mocked(roleDevices).mockReturnValue(devices('codex', 'claude'))
  await driveCouncil(team, leadReview())
  expect(vi.mocked(reviewAgentStart).mock.calls.map(([, r]) => r.lane)).toEqual(['codex', 'claude'])
})
const runningReview = (startedMs = 100) => {
  const r = leadReview('running')
  r.councilRun = {
    round: 'round',
    branch: 'feature',
    base: 'main',
    members: [
      { preset: presets[0], requestId: 'one', sessionId: 'review', startedMs, state: 'running' },
    ],
  }
  return r
}
const withSessions = (sessions: unknown) =>
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions,
  } as unknown as ReturnType<typeof useStore.getState>)
const lastResult = () => {
  const control = vi.mocked(controlTeam).mock.lastCall![1]
  return control.kind === 'requestState' ? control : undefined
}
const stopped = (sinceMs: number) => ({
  review: {
    running: true,
    status: { agent: { state: 'review', sinceMs, authoritative: true } },
  },
})
test('a reviewer that ends its turn without findings fails the review', async () => {
  withSessions(stopped(200))
  await driveCouncil(team, runningReview())
  expect(lastResult()).toMatchObject({ state: 'failed' })
  expect(lastResult()?.result).toContain('stopped without complete findings')
})
test('a turn that ended before this launch does not settle its reviewer', async () => {
  withSessions(stopped(50))
  await driveCouncil(team, runningReview())
  expect(lastResult()).toMatchObject({ state: 'running' })
})
test('a review whose only reviewer exited early settles as failed', async () => {
  withSessions({ review: { running: false } })
  await driveCouncil(team, runningReview())
  expect(lastResult()).toMatchObject({ state: 'failed' })
  expect(lastResult()?.result).toContain('exited without complete findings')
})
test('a reviewer whose session no longer exists fails the review', async () => {
  vi.mocked(terminalSnapshot).mockResolvedValueOnce(null)
  await driveCouncil(team, runningReview())
  expect(lastResult()).toMatchObject({ state: 'failed' })
  expect(lastResult()?.result).toContain('no longer exists')
})
test('a failed refresh after launch leaves the reviewer running and recorded', async () => {
  vi.mocked(roleDevices).mockReturnValue(devices('codex'))
  vi.mocked(reconcileFreshSessions).mockRejectedValueOnce(new Error('refresh failed'))
  await driveCouncil(team, leadReview())
  expect(JSON.parse(lastResult()!.result!).members[0]).toMatchObject({
    state: 'running',
    sessionId: 'review-session',
  })
  expect(recordStageLaunch).toHaveBeenCalledOnce()
})
test('a lead review needs provider sign-in but not status hooks', async () => {
  vi.mocked(roleDevices).mockReturnValue(devices('codex'))
  await driveCouncil(team, leadReview())
  expect(requireProviderAuth).toHaveBeenCalledOnce()
  expect(requireTeamPreset).not.toHaveBeenCalled()
  expect(reviewAgentStart).toHaveBeenCalledOnce()
})
test('an explicit lead review base skips the saved base lookup', async () => {
  vi.mocked(roleDevices).mockReturnValue(devices('codex'))
  const r = leadReview()
  r.settings.base = 'main'
  await driveCouncil(team, r)
  expect(gitWorktrees).toHaveBeenCalledOnce()
  expect(gitBranches).toHaveBeenCalledOnce()
  expect(reviewBase).not.toHaveBeenCalled()
})
test('a finished lead review reports its findings to the lead', async () => {
  const r = leadReview('running')
  r.councilRun = {
    round: 'round',
    branch: 'feature',
    base: 'main',
    members: [{ preset: presets[0], requestId: 'one', sessionId: 'review', state: 'running' }],
  }
  vi.mocked(reviewRead).mockResolvedValue({
    round: 'round',
    text: 'One bug in app.ts',
    verdict: { clean: false, counts: {} },
    reviewers: [{ lane: null, finished: true, verdict: { clean: false, counts: {} } }],
  } as unknown as ReviewFindings)
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions: { review: { running: false } },
  } as unknown as ReturnType<typeof useStore.getState>)
  await driveCouncil(team, r)
  expect(controlTeam).toHaveBeenLastCalledWith(
    team,
    expect.objectContaining({
      kind: 'requestState',
      result: expect.stringContaining('One bug in app.ts'),
    }),
  )
  expect(savedCouncil(r)?.members[0].state).toBe('running')
})
const secondRound = async (reviewers: ReviewFindings['reviewers']) => {
  const r = request()
  await driveCouncil(team, r)
  r.councilRun = JSON.parse(lastResult()!.result!) as CouncilRun
  r.state = 'running'
  // The first member's session ended, which frees its slot for the queued one.
  withSessions({ 'review-session': { running: false } })
  vi.mocked(reviewRead).mockResolvedValue({ round: 'later', reviewers } as ReviewFindings)
  await driveCouncil(team, r)
}
test("a resumed member's own round doesn't stop the council's queued members", async () => {
  await secondRound([{ lane: 'codex', finished: false, verdict: null }])
  expect(vi.mocked(reviewAgentStart).mock.calls.map(([, r]) => r.lane)).toEqual(['codex', 'claude'])
})
test('a newer review of the branch leaves queued members unlaunched', async () => {
  await secondRound([{ lane: null, finished: false, verdict: null }])
  expect(reviewAgentStart).toHaveBeenCalledOnce()
  expect(lastResult()).toMatchObject({ state: 'failed' })
  expect(lastResult()?.result).toContain('claude: failed — A newer review of this branch started')
})

test('reviewers launch with the Review models, and a refused one fails its member', async () => {
  const workspaceSettings = { agentModels: { review: { codex: 'made-up' } } }
  const state = (over: object) =>
    vi.mocked(useStore.getState).mockReturnValue({
      sessionRecords: [],
      sessions: {},
      workspaceSettings,
      ...over,
    } as unknown as ReturnType<typeof useStore.getState>)
  state({})
  const r = request()
  await driveCouncil(team, r)
  expect(vi.mocked(reviewAgentStart).mock.calls[0][2]).toEqual({ ...presets[0], model: 'made-up' })
  r.councilRun = JSON.parse(lastResult()!.result!) as CouncilRun
  expect(r.councilRun.members[1].preset).not.toHaveProperty('model')
  r.state = 'running'
  state({
    sessionRecords: [
      {
        id: 'review-session',
        metadata: {
          componentId: REVIEW_SCOPE,
          kind: 'agent',
          adapter: 'codex',
          model: 'made-up',
        },
        spec: {},
      },
    ],
    sessions: { 'review-session': { running: true, status: { modelRejected: 'Not supported.' } } },
  })
  await driveCouncil(team, r)
  const [refused] = (JSON.parse(lastResult()!.result!) as CouncilRun).members
  expect(refused.state).toBe('failed')
  expect(refused.error).toMatch(
    /^Reviewer can't use model ‘made-up’ \(Codex\): Not supported\. Choose another/,
  )
})

const background = (running = true) => ({
  review: {
    running,
    status: {
      agent: { state: 'review', sinceMs: 200, authoritative: true, backgroundWork: true },
    },
  },
})
const written = (verdict: ReviewFindings['verdict'], finished = true) =>
  ({
    round: 'round',
    text: 'One bug in app.ts',
    verdict,
    reviewedHead: 'abc1234def',
    reviewers: [{ lane: null, finished, verdict }],
  }) as unknown as ReviewFindings
const issues = { clean: false, counts: { critical: 0, high: 1, medium: 0, low: 0 } }
test.each([
  ['nothing', null],
  ['a report without a verdict', written(null)],
])('a reviewer with background work and %s keeps running', async (_name, findings) => {
  withSessions(background())
  vi.mocked(reviewRead).mockResolvedValue(findings)
  await driveCouncil(team, runningReview())
  expect(lastResult()).toMatchObject({ state: 'running' })
})
test('a written verdict settles a reviewer whose background work goes on', async () => {
  withSessions(background())
  vi.mocked(reviewRead).mockResolvedValue(written(issues))
  vi.mocked(gitWorktrees).mockResolvedValue([
    { path: '/p', branch: 'feature', head: 'fff9999000' },
  ] as Awaited<ReturnType<typeof gitWorktrees>>)
  await driveCouncil(team, runningReview())
  // Its review is over, so what it left running stops with it.
  expect(terminalStop).toHaveBeenCalledWith('review')
  expect(lastResult()?.result).toContain('codex: done')
  expect(lastResult()?.result).toContain('Reviewed commit abc1234; the branch head is now fff9999.')
  expect(lastResult()?.result).toContain('One bug in app.ts')
})
test('a failed review does not quote an earlier round', async () => {
  withSessions(background(false))
  vi.mocked(reviewRead).mockResolvedValue(written(null, false))
  await driveCouncil(team, runningReview())
  expect(lastResult()).toMatchObject({ state: 'failed' })
  expect(lastResult()?.result).toContain('This review wrote no findings.')
  expect(lastResult()?.result).not.toContain('One bug in app.ts')
})

test('settings show active reviews and retryable councils without completed history', () => {
  const council = request()
  const lead = { ...council, action: 'startReview' as const }
  for (const review of [lead, council]) {
    for (const state of ['queued', 'starting', 'running', 'waiting'] as const)
      expect(showReviewInSettings({ ...review, state })).toBe(true)
    expect(showReviewInSettings({ ...review, state: 'completed' })).toBe(false)
  }
  expect(showReviewInSettings({ ...lead, state: 'failed' })).toBe(false)
  expect(showReviewInSettings({ ...council, state: 'failed' })).toBe(true)
  expect(showReviewInSettings({ ...lead, action: 'startBuild' })).toBe(false)
})

test.each([
  ['starts', undefined],
  ['can not sign in', 'Signed out'],
])('a member at its limit has switched only once its backup %s', async (_, refused) => {
  const handover = { preset: { id: 'claude', name: 'claude' }, launched: vi.fn(), failed: vi.fn() }
  reviewerBackup.mockResolvedValue(handover)
  const agent = { state: 'idle', authoritative: true, sinceMs: 5, limitStoppedMs: 5 }
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions: { old: { running: true, status: { agent } } },
    workspaceSettings: {},
  } as unknown as ReturnType<typeof useStore.getState>)
  if (refused) vi.mocked(requireTeamPreset).mockRejectedValueOnce(new Error(refused))
  vi.mocked(reviewAgentStart).mockImplementationOnce(async () => {
    expect(handover.launched).not.toHaveBeenCalled()
    return 'review-session'
  })
  const r = request()
  r.state = 'running'
  r.councilRun = {
    round: 'round',
    branch: 'feature',
    base: 'main',
    members: [
      { preset: presets[0], requestId: 'old', sessionId: 'old', startedMs: 1, state: 'running' },
    ],
  }
  await driveCouncil(team, r)
  expect(handover.launched).toHaveBeenCalledTimes(refused ? 0 : 1)
  expect(handover.failed).toHaveBeenCalledTimes(refused ? 1 : 0)
  if (refused) expect(handover.failed).toHaveBeenCalledWith(expect.stringContaining(refused))
  // A failed backup leaves the member naming the launch that stopped, so it can still be offered.
  const saved = vi
    .mocked(controlTeam)
    .mock.calls.map((call) => call[1])
    .findLast((c) => c.kind === 'requestState' && c.state === 'running') as { result: string }
  expect(JSON.parse(saved.result).members[0].replacing).toBe(refused ? 'old' : undefined)
  vi.mocked(reviewAgentStart).mockReset().mockResolvedValue('review-session')
})

test('cancelling stops the reviewer a queued backup was to replace', async () => {
  const r = request()
  r.state = 'running'
  r.councilRun = {
    round: 'round',
    branch: 'feature',
    base: 'main',
    members: [
      { preset: presets[0], requestId: 'new', replacing: 'old', sessionId: 's', state: 'queued' },
      { preset: presets[1], requestId: 'q', state: 'queued' },
    ],
  }
  vi.mocked(terminalStop).mockClear()
  vi.mocked(controlTeam).mockClear()
  await cancelCouncil(team, r)
  expect(vi.mocked(terminalStop).mock.calls).toEqual([['s']])
  const saved = vi.mocked(controlTeam).mock.calls[0][1] as { result: string }
  expect(JSON.parse(saved.result)).toMatchObject({ cancelled: true })
})

test('a backup stopped again because its review ended is not reported as a switch', async () => {
  const handover = { preset: { id: 'claude', name: 'claude' }, launched: vi.fn(), failed: vi.fn() }
  reviewerBackup.mockResolvedValue(handover)
  const agent = { state: 'idle', authoritative: true, sinceMs: 5, limitStoppedMs: 5 }
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions: { old: { running: true, status: { agent } } },
    workspaceSettings: {},
  } as unknown as ReturnType<typeof useStore.getState>)
  const r = request()
  r.state = 'running'
  r.councilRun = {
    round: 'round',
    branch: 'feature',
    base: 'main',
    members: [
      { preset: presets[0], requestId: 'old', sessionId: 'old', startedMs: 1, state: 'running' },
    ],
  }
  // Stop work fails the request while the backup launches, so saving the launch is refused.
  vi.mocked(controlTeam).mockImplementation(async (_, control) => {
    if ('result' in control && control.result?.includes('"state":"running"'))
      throw new Error('This request ended')
    return team
  })
  vi.mocked(terminalStop).mockClear()
  await expect(driveCouncil(team, r)).rejects.toThrow('This request ended')
  expect(terminalStop).toHaveBeenCalledWith('review-session')
  expect(handover.launched).not.toHaveBeenCalled()
  expect(handover.failed).toHaveBeenCalledTimes(1)
})

test('a one-off reviewer model override reaches reviewAgentStart instead of the role default', async () => {
  const claudeDevice = {
    id: 'claude',
    name: 'Claude',
    command: 'claude',
    kind: 'agent' as const,
    adapter: 'claude' as const,
    category: 'Agents',
    source: 'builtin' as const,
  }
  vi.mocked(useStore.getState).mockReturnValue({
    sessionRecords: [],
    sessions: {},
    devices: [claudeDevice],
    agentRoles: { review: ['claude'] },
    workspaceSettings: { agentModels: { review: { claude: 'claude-sonnet-4-5' } } },
  } as unknown as ReturnType<typeof useStore.getState>)
  vi.mocked(reviewAgentStart).mockClear().mockResolvedValue('review-session')
  const r = {
    ...request(),
    action: 'startReview' as const,
    settings: { reviewers: [{ agent: 'claude', model: 'claude-opus-4-6' }] },
  }
  await driveCouncil(team, r)
  expect(reviewAgentStart).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ branch: 'feature', base: 'main' }),
    expect.objectContaining({ id: 'claude', model: 'claude-opus-4-6', modelOverride: true }),
    expect.any(String),
  )
})
