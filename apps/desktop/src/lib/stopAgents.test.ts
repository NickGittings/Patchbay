import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { AutoRun, SessionState } from '../types'
import { stopAuto } from './auto'
import type { AgentCard } from './chatAgents'
import { controlTeam, useChatTeams, type ChatTeam } from './chatTeams'
import { settleLeadStage } from './leadStages'
import { providerRuns, type ProviderJob, type ProviderRun } from './orchestration'
import { stopTerminal } from './sessions'
import { recordAutoControl } from './stageRecord'
import { cardStoppable, stopCard, stopLane, useStoppedCards } from './stopAgents'

vi.mock('./chatTeams', () => ({
  setChatRuns: vi.fn(),
  controlTeam: vi.fn(),
  requestTeam: vi.fn((team: ChatTeam) => team),
  useChatTeams: {
    getState: vi.fn(() => ({ runs: {} })),
    setState: vi.fn(),
  },
}))
vi.mock('./orchestration', () => ({
  providerRuns: vi.fn(async () => []),
}))
vi.mock('./sessions', () => ({
  stopTerminal: vi.fn(async () => {}),
}))
vi.mock('./auto', () => ({
  autoRun: vi.fn(),
  stopAuto: vi.fn(async () => {}),
}))
vi.mock('./stageRecord', () => ({
  recordAutoControl: vi.fn(async () => {}),
}))
vi.mock('./leadStages', () => ({
  settleLeadStage: vi.fn(async () => {}),
}))

const team: ChatTeam = {
  id: 'team-1',
  projectId: 'p',
  task: null,
  target: '/p',
  lead: { sessionId: 'lead-1', generation: 1, conversation: null, preset: {} as never },
  state: 'running',
  workers: [],
  limit: 2,
  rounds: [],
  requests: [
    {
      id: 'req-plan',
      action: 'startPlan',
      settings: {},
      state: 'running',
      result: JSON.stringify({ sessionId: 'planner-1', startedMs: 100 }),
    },
  ],
  checkpoint: { goal: '', constraints: '', decisions: '', remaining: '', validation: '' },
  messages: [],
  reset: null,
  handoff: null,
  error: null,
}

const card = (extra: Partial<AgentCard>): AgentCard => ({
  id: 'session:x',
  row: 'other',
  role: 'Agent',
  roleKey: 'agent',
  detail: '',
  worktree: null,
  place: 'main',
  ...extra,
})

beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState(useStore.getInitialState())
  useStoppedCards.setState({ entries: {} })
  vi.mocked(controlTeam).mockResolvedValue(team)
  vi.mocked(providerRuns).mockResolvedValue([] as ProviderRun[])
  vi.mocked(useChatTeams.getState).mockReturnValue({ runs: { p: [] } } as never)
})

test('cardStoppable hides Stop on finished, ended, stopped, and failed cards', () => {
  const running: SessionState = { running: true, generation: 1 }
  expect(cardStoppable(card({ sessionId: 'a' }), running)).toBe(true)
  expect(cardStoppable(card({ sessionId: 'a', ended: true }), running)).toBe(false)
  expect(cardStoppable(card({ sessionId: 'a', stopped: true }), running)).toBe(false)
  expect(cardStoppable(card({ sessionId: 'a', row: 'finished' }), running)).toBe(false)
  expect(cardStoppable(card({ sessionId: 'a' }), { running: false })).toBe(false)
  expect(
    cardStoppable(card({ job: { id: 'j', state: 'running' } as ProviderJob }), undefined),
  ).toBe(true)
  expect(cardStoppable(card({ job: { id: 'j', state: 'failed' } as ProviderJob }), undefined)).toBe(
    false,
  )
  expect(
    cardStoppable(
      card({ job: { id: 'j', state: 'failed', stopped: true } as ProviderJob }),
      undefined,
    ),
  ).toBe(false)
  // Core refuses to stop a result while it is being merged.
  expect(
    cardStoppable(card({ job: { id: 'j', state: 'integrating' } as ProviderJob }), undefined),
  ).toBe(false)
})

test('stopCard picks the right action for each card type', async () => {
  const run = { runId: 'auto-1', status: 'running', sessionId: 'auto-s1' } as AutoRun
  useStore.setState({
    sessions: {
      'lead-1': { running: true, generation: 1 },
      'auto-s1': { running: true, generation: 1 },
      'planner-1': { running: true, generation: 1 },
      'plain-1': { running: true, generation: 2 },
    },
  })

  // Team worker with a job -> Control::Cancel + refresh runs
  await stopCard(
    card({ id: 'job:j1', row: 'worker', job: { id: 'j1', state: 'running' } as ProviderJob }),
    team,
    { projectId: 'p' },
  )
  expect(controlTeam).toHaveBeenCalledWith(team, { kind: 'cancel', assignment: 'j1' })
  expect(providerRuns).toHaveBeenCalledWith('p')

  // Lead -> stopTerminal(lead)
  await stopCard(card({ id: 'session:lead-1', row: 'lead', sessionId: 'lead-1' }), team, {
    projectId: 'p',
  })
  expect(stopTerminal).toHaveBeenCalledWith('lead-1')

  // Auto stage agent -> stopAuto(projectId, task, run, { by: 'user' })
  await stopCard(
    card({ id: 'session:auto-s1', sessionId: 'auto-s1', worktree: 'feat', auto: true }),
    team,
    { projectId: 'p', autoOf: (task) => (task === 'feat' ? run : null) },
  )
  expect(stopAuto).toHaveBeenCalledWith('p', 'feat', run, { by: 'user' })
  expect(recordAutoControl).toHaveBeenCalledWith('p', 'feat', 'stopAuto', run, 'manual')

  // Lead stage agent -> stopTerminal + settleLeadStage("Stopped by you")
  await stopCard(card({ id: 'session:planner-1', sessionId: 'planner-1' }), team, {
    projectId: 'p',
  })
  expect(stopTerminal).toHaveBeenCalledWith('planner-1')
  expect(settleLeadStage).toHaveBeenCalledWith(team, team.requests![0], 'Stopped by you')

  // Plain running agent -> stopTerminal + remembered as stopped
  await stopCard(card({ id: 'session:plain-1', sessionId: 'plain-1' }), team, { projectId: 'p' })
  expect(stopTerminal).toHaveBeenCalledWith('plain-1')
  expect(useStoppedCards.getState().entries['p\0plain-1']).toEqual({ generation: 2 })
})

test('stopLane stops every active card in the lane and dedupes Auto per worktree', async () => {
  const run = {
    runId: 'auto-1',
    status: 'running',
    sessionId: 'auto-1',
    laneSessions: [{ sessionId: 'auto-2' }],
  } as unknown as AutoRun
  useStore.setState({
    sessions: {
      'auto-1': { running: true, generation: 1 },
      'auto-2': { running: true, generation: 1 },
      'plain-1': { running: true, generation: 1 },
    },
  })
  const laneCards = [
    card({ id: 'session:auto-1', sessionId: 'auto-1', worktree: 'feat', auto: true }),
    card({ id: 'session:auto-2', sessionId: 'auto-2', worktree: 'feat', auto: true }),
    card({
      id: 'job:w1',
      row: 'worker',
      worktree: 'feat',
      job: { id: 'w1', state: 'running' } as ProviderJob,
    }),
    card({ id: 'session:plain-1', sessionId: 'plain-1', worktree: 'feat' }),
    card({
      id: 'job:done',
      row: 'finished',
      worktree: 'feat',
      job: { id: 'done', state: 'integrated' } as ProviderJob,
    }),
  ]

  await stopLane(laneCards, team, {
    projectId: 'p',
    autoOf: (task) => (task === 'feat' ? run : null),
  })

  expect(stopAuto).toHaveBeenCalledTimes(1)
  expect(stopAuto).toHaveBeenCalledWith('p', 'feat', run, { by: 'user' })
  expect(controlTeam).toHaveBeenCalledTimes(1)
  expect(controlTeam).toHaveBeenCalledWith(team, { kind: 'cancel', assignment: 'w1' })
  expect(stopTerminal).toHaveBeenCalledTimes(1)
  expect(stopTerminal).toHaveBeenCalledWith('plain-1')
})

test('stopLane stops the remaining agents when one fails, then reports every failure', async () => {
  useStore.setState({
    sessions: {
      'plain-1': { running: true, generation: 1 },
      'plain-2': { running: true, generation: 1 },
    },
  })
  vi.mocked(controlTeam).mockRejectedValueOnce(new Error('worker would not stop'))
  vi.mocked(stopTerminal).mockRejectedValueOnce(new Error('terminal gone'))
  const laneCards = [
    card({ id: 'job:w1', row: 'worker', job: { id: 'w1', state: 'running' } as ProviderJob }),
    card({ id: 'session:plain-1', sessionId: 'plain-1' }),
    card({ id: 'session:plain-2', sessionId: 'plain-2' }),
  ]

  await expect(stopLane(laneCards, team, { projectId: 'p' })).rejects.toThrow(
    '2 agents could not be stopped: worker would not stop; terminal gone',
  )
  expect(stopTerminal).toHaveBeenCalledWith('plain-1')
  expect(stopTerminal).toHaveBeenCalledWith('plain-2')
})

test('stopping Auto marks only its running agents as stopped', async () => {
  const run = {
    runId: 'auto-1',
    status: 'running',
    sessionId: 'auto-build',
    laneSessions: [{ sessionId: 'auto-scan' }],
  } as unknown as AutoRun
  useStore.setState({
    sessions: {
      'auto-build': { running: true, generation: 3 },
      'auto-scan': { running: false, generation: 1 },
    },
  })

  await stopCard(
    card({ id: 'session:auto-build', sessionId: 'auto-build', worktree: 'feat', auto: true }),
    team,
    { projectId: 'p', autoOf: () => run },
  )

  const entries = useStoppedCards.getState().entries
  expect(entries['p\0auto-build']).toEqual({ generation: 3 })
  expect(entries['p\0auto-scan']).toBeUndefined()
})
