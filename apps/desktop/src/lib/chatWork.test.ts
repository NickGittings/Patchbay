import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { AutoRun, Task } from '../types'
import { canContinueAuto } from './autoSettings'
import { autoRun, pauseAuto, resumeAuto, stopAuto } from './auto'
import { controlTeam, readChatTeams, teamFor, type ChatTeam } from './chatTeams'
import {
  applyWorkSelection,
  autoSelection,
  autoToggle,
  controlWork,
  coordinationToggle,
  heldRequests,
  leadAutoControl,
  releasableHeld,
  resumeHeld,
  teamResumeBlocker,
  workSelection,
} from './chatWork'
import type { ProviderRun } from './orchestration'
import { worktreeIdentity } from './workBlocker'

vi.mock('./chatTeams', () => ({
  controlTeam: vi.fn(),
  readChatTeams: vi.fn(),
  teamFor: vi.fn(),
  UNSETTLED_REQUESTS: ['queued', 'waiting', 'starting', 'running'],
  useChatTeams: { getState: () => ({ runs: {} }) },
}))
vi.mock('./auto', () => ({
  autoRun: () => useStore.getState().auto,
  stopAuto: vi.fn(),
  pauseAuto: vi.fn(async () => {}),
  resumeAuto: vi.fn(async () => {}),
  PAUSED_BY_LEAD: 'Paused by the lead',
}))

const target = { projectId: 'p', task: 'feature' }
const team = (state: ChatTeam['state']): ChatTeam =>
  ({
    ...target,
    id: 'team',
    target: '/feature',
    lead: { sessionId: 'lead', generation: 1 },
    state,
    reset: null,
  }) as ChatTeam
const auto = (status: AutoRun['status']): AutoRun =>
  ({
    runId: 'auto',
    goal: 'Ship',
    status,
    stage: 'review',
    branch: 'feature',
  }) as AutoRun

beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState(useStore.getInitialState())
  useStore.setState({
    project: { id: 'p', root: '/p', name: 'Patchbay' },
    activeTask: 'feature',
    tasks: [{ id: 'feature', branch: 'feature', worktree: '/feature' } as Task],
  })
})

test('Continue applies to paused Auto even while Chat coordination is running', () => {
  const paused = auto('paused')
  expect(workSelection('continue', team('running'), paused)).toEqual({
    team: undefined,
    auto: paused,
  })
  const starting = auto('waitingOnYou')
  expect(workSelection('pause', team('paused'), starting)).toEqual({
    team: undefined,
    auto: starting,
  })
})

test('Stop only includes eligible work in the confirmation', () => {
  const paused = auto('paused')
  expect(workSelection('stop', team('stopped'), paused)).toEqual({ team: undefined, auto: paused })
  const running = team('running')
  expect(workSelection('stop', running, auto('done'))).toEqual({ team: running, auto: undefined })
})

test('a refused Chat continuation retains its recovery action when Auto succeeds', async () => {
  const coordination = team('paused')
  const run = auto('paused')
  const failedWorker = teamResumeBlocker(coordination, [
    {
      chatTeam: coordination.id,
      state: 'paused',
      jobs: [{ id: 'job', state: 'failed', terminal: { name: 'Sub-builder A' } }],
    } as ProviderRun,
  ])
  const operations = {
    team: vi.fn(async () => {
      throw failedWorker
    }),
    auto: vi.fn(async () => {}),
  }
  expect(
    await applyWorkSelection('continue', workSelection('continue', coordination, run), operations),
  ).toEqual([
    { target: 'Chat coordination', result: failedWorker },
    { target: 'Auto', result: 'continued' },
  ])
  expect(failedWorker?.recovery).toEqual({
    kind: 'failedWorker',
    assignment: 'job',
    name: 'Sub-builder A',
    target,
  })
  expect(operations.auto).toHaveBeenCalledWith(run)
})

test('an outdated team confirmation leaves the new lead running while the selected Auto run stops', async () => {
  const coordination = team('running')
  const run = auto('paused')
  const newTeam = { ...coordination, lead: { ...coordination.lead, generation: 2 } }
  useStore.setState({ auto: run })
  vi.mocked(readChatTeams).mockResolvedValue([newTeam])
  vi.mocked(teamFor).mockReturnValue(newTeam)
  const selected = workSelection('stop', coordination, run)
  expect(await controlWork('stop', target, worktreeIdentity(target), selected)).toEqual([
    { target: 'Auto', result: 'stopped' },
    {
      target: 'Chat coordination',
      result: expect.objectContaining({ recovery: { kind: 'refreshLead', projectId: 'p' } }),
    },
  ])
  expect(stopAuto).toHaveBeenCalledWith('p', 'feature', run)
  expect(controlTeam).not.toHaveBeenCalled()
})

test('Stop refuses a changed checkout or replacement run', async () => {
  const tree = worktreeIdentity(target)
  const run = auto('paused')
  const selected = workSelection('stop', undefined, run)
  useStore.setState({ auto: { ...run, runId: 'replacement' } })
  expect(await controlWork('stop', target, tree, selected)).toEqual([
    { target: 'Auto', result: expect.objectContaining({ recovery: { kind: 'auto', target } }) },
  ])
  useStore.setState({ auto: run })
  useStore.setState((s) => ({ tasks: s.tasks.map((task) => ({ ...task, branch: 'moved' })) }))
  expect(await controlWork('stop', target, tree, selected)).toEqual([
    {
      target: 'Auto',
      result: expect.objectContaining({ message: expect.stringContaining('worktree changed') }),
    },
  ])
  expect(stopAuto).not.toHaveBeenCalled()
  expect(autoRun('p', 'feature')).toBe(run)
})

test('the lead controls Auto through the same guards as the user, credited to the lead', async () => {
  useStore.setState({ auto: auto('done') })
  await expect(leadAutoControl('p', 'feature', 'pause')).rejects.toThrow("can't be paused")
  expect(pauseAuto).not.toHaveBeenCalled()
  useStore.setState({ auto: auto('running') })
  await expect(leadAutoControl('p', 'feature', 'pause')).resolves.toContain('paused')
  expect(pauseAuto).toHaveBeenCalledWith('p', 'feature', 'Paused by the lead', 'lead', {
    reportFailure: true,
  })
  // A Stop still pending is the user's to resume, never the lead's.
  useStore.setState({ auto: { ...auto('paused'), stopPending: true } })
  await expect(leadAutoControl('p', 'feature', 'continue')).rejects.toThrow('still stopping')
  expect(resumeAuto).not.toHaveBeenCalled()
  useStore.setState({ auto: auto('running') })
  await leadAutoControl('p', 'feature', 'stop')
  expect(stopAuto).toHaveBeenCalledWith('p', 'feature', auto('running'), { by: 'lead' })
})

test('Continue moves on any run continuable names, never one waiting on an agent', () => {
  expect(workSelection('continue', undefined, auto('paused')).auto).toBeDefined()
  expect(
    workSelection('continue', undefined, { ...auto('waitingOnYou'), waitingFor: 'fixBudget' }).auto,
  ).toBeDefined()
  expect(
    workSelection('continue', undefined, { ...auto('waitingOnYou'), waitingFor: 'agentInput' })
      .auto,
  ).toBeUndefined()
  // The user may retry a failed run, as the Auto panel's Resume does; the lead may not.
  expect(workSelection('continue', undefined, auto('failed')).auto).toBeDefined()
  expect(canContinueAuto(auto('failed'), 'lead')).toBe(false)
})

test('the power toggle pauses a running team and continues a paused or stopped one', () => {
  expect(coordinationToggle(team('running'), false)).toMatchObject({ on: true, command: 'pause' })
  expect(coordinationToggle(team('paused'), false)).toMatchObject({
    on: false,
    command: 'continue',
    label: 'Agent team paused. Click to continue.',
  })
  expect(coordinationToggle(team('paused'), true)?.label).toBe(
    'Agent team paused after restart. Click to continue.',
  )
  expect(coordinationToggle(team('stopped'), false)).toMatchObject({
    on: false,
    command: 'continue',
    label: 'Agent team stopped. Click to start.',
  })
  expect(coordinationToggle(team('complete'), false)).toBeUndefined()
  expect(coordinationToggle(undefined, false)).toBeUndefined()
})

test('held requests resume only after work continues, and only those chosen', async () => {
  const stopped = {
    ...team('stopped'),
    requests: [
      { id: 'plan', action: 'startPlan', settings: {}, state: 'held', result: null },
      { id: 'done', action: 'startBuild', settings: {}, state: 'completed', result: null },
    ],
  } as ChatTeam
  expect(heldRequests(stopped).map((r) => r.id)).toEqual(['plan'])
  vi.mocked(readChatTeams).mockResolvedValue([stopped])
  const running = { ...stopped, state: 'running' } as ChatTeam
  vi.mocked(controlTeam).mockResolvedValueOnce(running)
  useStore.setState({ sessions: { lead: { generation: 1 } as never } })
  await resumeHeld(stopped, ['plan'])
  expect(vi.mocked(controlTeam).mock.calls).toEqual([
    [stopped, { kind: 'resume' }],
    [running, { kind: 'releaseHeld', ids: ['plan'] }],
  ])
})

test('Resume continues nothing when every chosen stage waits on another in its worktree', async () => {
  const paused = {
    ...team('paused'),
    requests: [
      { id: 'build', action: 'startBuild', settings: {}, state: 'running', result: null },
      { id: 'plan', action: 'startPlan', settings: {}, state: 'held', result: null },
    ],
  } as ChatTeam
  vi.mocked(controlTeam).mockClear()
  vi.mocked(readChatTeams).mockResolvedValue([paused])
  await expect(resumeHeld(paused, ['plan'])).rejects.toThrow('another stage is under way')
  expect(vi.mocked(controlTeam)).not.toHaveBeenCalled()
})

test('Resume all queues one stage per worktree and keeps the rest held', () => {
  const held = (id: string, worktree?: string) => ({
    id,
    action: 'startPlan',
    settings: worktree ? { worktree } : {},
    state: 'held',
    result: null,
  })
  const paused = {
    ...team('paused'),
    requests: [
      held('a'),
      held('b'),
      held('c', 'story-1'),
      { id: 'auto', action: 'startAuto', settings: {}, state: 'held', result: null },
    ],
  } as ChatTeam
  expect(releasableHeld(paused, ['a', 'b', 'c', 'auto'])).toEqual({
    ready: ['a', 'c', 'auto'],
    blocked: ['b'],
  })
})

test('Resume says so when work continued but the leftover work stays held', async () => {
  const stopped = {
    ...team('stopped'),
    requests: [{ id: 'plan', action: 'startPlan', settings: {}, state: 'held', result: null }],
  } as ChatTeam
  const running = { ...stopped, state: 'running' } as ChatTeam
  vi.mocked(controlTeam).mockReset()
  vi.mocked(readChatTeams).mockResolvedValue([stopped])
  vi.mocked(controlTeam)
    .mockResolvedValueOnce(running)
    .mockRejectedValueOnce(new Error('Another stage is under way'))
  useStore.setState({ sessions: { lead: { generation: 1 } as never } })
  await expect(resumeHeld(stopped, ['plan'])).rejects.toThrow(
    'Work continued, but the leftover work stays held',
  )
})

test('Resume on running work says nothing continued when the release is refused', async () => {
  const running = {
    ...team('running'),
    requests: [{ id: 'plan', action: 'startPlan', settings: {}, state: 'held', result: null }],
  } as ChatTeam
  vi.mocked(controlTeam).mockReset()
  vi.mocked(readChatTeams).mockResolvedValue([running])
  vi.mocked(controlTeam).mockRejectedValueOnce(new Error('Another stage is under way'))
  await expect(resumeHeld(running, ['plan'])).rejects.toThrow(
    'Not resumed: the leftover work stays held',
  )
  expect(vi.mocked(controlTeam).mock.calls).toEqual([
    [running, { kind: 'releaseHeld', ids: ['plan'] }],
  ])
})

test('the Auto toggle pauses a working run, continues a paused one and hands off with none', () => {
  expect(autoToggle(undefined)).toMatchObject({ on: false, command: 'handoff' })
  expect(autoToggle(auto('done'))).toMatchObject({ on: false, command: 'handoff' })
  expect(autoToggle(auto('running'))).toMatchObject({ on: true, command: 'pause' })
  expect(autoToggle(auto('waitingOnYou'))).toMatchObject({ on: true, text: 'Auto waiting' })
  expect(autoToggle(auto('paused'))).toMatchObject({ on: false, command: 'continue' })
  expect(autoToggle(auto('failed'))).toMatchObject({ text: 'Auto failed', command: 'continue' })
  expect(autoSelection('stop', auto('running'))).toEqual({ team: undefined, auto: auto('running') })
})
