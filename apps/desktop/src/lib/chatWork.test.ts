import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { AutoRun, Task } from '../types'
import { canContinueAuto } from './autoSettings'
import { pauseAuto, resumeAuto, stopAuto } from './auto'
import { controlTeam, readChatTeams, teamFor, type ChatTeam } from './chatTeams'
import {
  controlWork,
  heldRequests,
  leadAutoControl,
  releasableHeld,
  resumeHeld,
  teamAutoResumeBlocker,
  teamResumeBlocker,
} from './chatWork'
import type { ProviderRun } from './orchestration'
import { worktreeIdentity } from './workBlocker'

vi.mock('./chatTeams', () => ({
  controlTeam: vi.fn(),
  readChatTeams: vi.fn(),
  teamFor: vi.fn(),
  PENDING_REQUESTS: ['queued', 'waiting'],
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

test('team controls leave the worktree’s Auto run alone', async () => {
  const running = team('running')
  useStore.setState({ auto: auto('running') })
  vi.mocked(readChatTeams).mockResolvedValue([running])
  vi.mocked(teamFor).mockReturnValue(running)
  for (const command of ['pause', 'stop'] as const)
    expect((await controlWork(command, target, worktreeIdentity(target), running)).result).toBe(
      command === 'pause' ? 'paused' : 'stopped',
    )
  expect(vi.mocked(controlTeam).mock.calls).toEqual([
    [running, { kind: 'pause' }],
    [running, { kind: 'stop' }],
  ])
  expect(pauseAuto).not.toHaveBeenCalled()
  expect(stopAuto).not.toHaveBeenCalled()
})

test('a refused continuation names the failed worker to retry', async () => {
  const coordination = team('paused')
  const blocker = teamResumeBlocker(coordination, [
    {
      chatTeam: coordination.id,
      state: 'paused',
      jobs: [{ id: 'job', state: 'failed', terminal: { name: 'Sub-builder A' } }],
    } as ProviderRun,
  ])
  expect(blocker?.message).toBe(
    'Helper job job (Sub-builder A) failed. Retry or discard it before continuing Chat coordination.',
  )
  expect(blocker?.recovery).toEqual({
    kind: 'failedWorker',
    assignment: 'job',
    name: 'Sub-builder A',
    target,
  })
})

test('a discarded job does not block continuing while its round goes on', () => {
  const coordination = team('paused')
  const job = { id: 'job', state: 'failed', terminal: { name: 'Sub-builder A' } }
  const blocker = (jobs: object[]) =>
    teamResumeBlocker(coordination, [
      { chatTeam: coordination.id, state: 'paused', jobs } as ProviderRun,
    ])
  expect(blocker([{ ...job, discarded: true }])).toBeUndefined()
  expect(
    blocker([
      { ...job, discarded: true },
      { ...job, id: 'other' },
    ])?.message,
  ).toContain('Helper job other')
})

test('an outdated team confirmation leaves the new lead running', async () => {
  const coordination = team('running')
  const newTeam = { ...coordination, lead: { ...coordination.lead, generation: 2 } }
  vi.mocked(readChatTeams).mockResolvedValue([newTeam])
  vi.mocked(teamFor).mockReturnValue(newTeam)
  expect(await controlWork('stop', target, worktreeIdentity(target), coordination)).toEqual({
    target: 'Chat coordination',
    result: expect.objectContaining({ recovery: { kind: 'refreshLead', projectId: 'p' } }),
  })
  expect(controlTeam).not.toHaveBeenCalled()
})

test('the project folder’s team stays controllable while another worktree is in focus', async () => {
  const home = { projectId: 'p', task: null }
  const lead = { ...team('running'), task: null, target: '/p' }
  vi.mocked(readChatTeams).mockResolvedValue([lead])
  vi.mocked(teamFor).mockReturnValue(lead)
  const tree = worktreeIdentity(home)
  expect(useStore.getState().activeTask).toBe('feature')
  expect((await controlWork('pause', home, tree, lead)).result).toBe('paused')
  expect(vi.mocked(controlTeam).mock.calls).toEqual([[lead, { kind: 'pause' }]])
})

test('Stop refuses a changed checkout', async () => {
  const tree = worktreeIdentity(target)
  useStore.setState((s) => ({ tasks: s.tasks.map((task) => ({ ...task, branch: 'moved' })) }))
  expect(await controlWork('stop', target, tree, team('running'))).toEqual({
    target: 'Chat coordination',
    result: expect.objectContaining({
      message: 'The worktree changed. Check it and try again.',
    }),
  })
  expect(controlTeam).not.toHaveBeenCalled()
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
  expect(canContinueAuto(auto('paused'))).toBe(true)
  expect(canContinueAuto({ ...auto('waitingOnYou'), waitingFor: 'fixBudget' })).toBe(true)
  expect(canContinueAuto({ ...auto('waitingOnYou'), waitingFor: 'agentInput' })).toBe(false)
  // The user may retry a failed run, as the Auto panel's Resume does; the lead may not.
  expect(canContinueAuto(auto('failed'))).toBe(true)
  expect(canContinueAuto(auto('failed'), 'lead')).toBe(false)
  expect(canContinueAuto({ ...auto('waitingOnYou'), stage: 'mergeGate' }, 'lead')).toBe(false)
})

test('auto-resume blocks on uncertain deliveries, uncertain requests, and failed lead replacement', () => {
  const paused = team('paused')
  expect(teamAutoResumeBlocker(paused, [])).toBeUndefined()
  expect(
    teamAutoResumeBlocker(
      {
        ...paused,
        reset: {
          id: 'r',
          nextSession: 'lead',
          phase: 'failed',
          clearHistory: false,
          error: 'Replacement interrupted',
        },
      },
      [],
    )?.message,
  ).toContain('Replacement interrupted')
  expect(
    teamAutoResumeBlocker(
      {
        ...paused,
        messages: [
          {
            id: 'm',
            sequence: 1,
            sender: 'u',
            recipient: 'lead',
            assignment: null,
            text: 'hi',
            state: 'uncertain',
            generation: 1,
          },
        ],
      },
      [],
    )?.message,
  ).toContain('message delivery could not be confirmed')
  expect(
    teamAutoResumeBlocker(
      {
        ...paused,
        requests: [
          { id: 'req', action: 'startPlan', settings: {}, state: 'uncertain', result: null },
        ],
      },
      [],
    )?.message,
  ).toContain('lead request could not be confirmed')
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

test('unanswered merge confirmations do not block resuming a held stage in the same worktree', () => {
  const held = { id: 'plan', action: 'startPlan', settings: {}, state: 'held', result: null }
  const withMerge = (state: string, settings: Record<string, unknown>) =>
    ({
      ...team('paused'),
      requests: [{ id: 'merge', action: 'startMerge', settings, state, result: null }, held],
    }) as ChatTeam

  expect(
    releasableHeld(withMerge('queued', { mergeAnyway: true, instruction: 'Merge anyway' }), [
      'plan',
    ]),
  ).toEqual({ ready: ['plan'], blocked: [] })
  expect(
    releasableHeld(
      withMerge('waiting', { commitSource: [' M a.ts'], instruction: 'Commit and merge' }),
      ['plan'],
    ),
  ).toEqual({ ready: ['plan'], blocked: [] })
  // Running confirmable merges and clean merges still block the worktree.
  expect(
    releasableHeld(withMerge('running', { mergeAnyway: true, instruction: 'Merge anyway' }), [
      'plan',
    ]),
  ).toEqual({ ready: [], blocked: ['plan'] })
  expect(
    releasableHeld(withMerge('queued', { instruction: 'Merge when clean' }), ['plan']),
  ).toEqual({ ready: [], blocked: ['plan'] })
})
