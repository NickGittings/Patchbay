import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { LEAD_HOME_TASK, RESTART_NOTICE, useChatTeams, type ChatTeam } from './chatTeams'
import { continueTeam, teamAutoResumeBlocker } from './chatWork'
import { sendTeamNotification } from './notifications'
import type { ProviderRun } from './orchestration'
import {
  attemptTeamAutoResume,
  resetAutoResumeState,
  resumedSummary,
  useTeamAutoResume,
  watchTeamAutoResume,
} from './teamAutoResume'
import { WorkBlocker } from './workBlocker'

vi.mock('./chatWork', () => ({
  continueTeam: vi.fn(),
  teamAutoResumeBlocker: vi.fn(),
}))
vi.mock('./notifications', () => ({
  sendTeamNotification: vi.fn(async () => {}),
}))

const pausedTeam = (extra: Partial<ChatTeam> = {}): ChatTeam =>
  ({
    id: 'team-1',
    projectId: 'p',
    task: LEAD_HOME_TASK,
    target: '/p',
    lead: { sessionId: 'lead-1', generation: 1, conversation: null, preset: {} as never },
    state: 'paused',
    workers: [],
    limit: 2,
    rounds: [],
    requests: [],
    checkpoint: { goal: '', constraints: '', decisions: '', remaining: '', validation: '' },
    messages: [],
    reset: null,
    handoff: null,
    error: RESTART_NOTICE,
    ...extra,
  }) as ChatTeam

beforeEach(() => {
  vi.clearAllMocks()
  useStore.setState(useStore.getInitialState())
  useChatTeams.setState({ teams: {}, runs: {} })
  resetAutoResumeState()
})

test('attemptTeamAutoResume continues once per restart notice and notifies visibly', async () => {
  const team = pausedTeam()
  const running = { ...team, state: 'running' as const, error: null }
  vi.mocked(continueTeam).mockResolvedValue(running)
  useStore.setState({ sessions: { 'lead-1': { running: true, generation: 1 } } })
  useChatTeams.setState({
    runs: {
      p: [
        {
          id: 'r1',
          chatTeam: 'team-1',
          state: 'running',
          jobs: [{ id: 'j1', state: 'running', sessionId: 'w1' }],
        } as unknown as ProviderRun,
      ],
    },
  })

  expect(await attemptTeamAutoResume(team)).toBe('resumed')
  // Second call for the same team + restart notice is ignored.
  expect(await attemptTeamAutoResume(team)).toBe('skipped')
  expect(continueTeam).toHaveBeenCalledTimes(1)

  const notice = useTeamAutoResume.getState().notices.p
  expect(notice).toEqual({ teamId: 'team-1', kind: 'resumed', activeCount: 2 })
  expect(resumedSummary(2)).toBe('Agent team resumed after restart · 2 agents working')
  expect(useStore.getState().message).toBe('Agent team resumed after restart · 2 agents working')
  expect(sendTeamNotification).toHaveBeenCalledWith(
    'Agent team resumed',
    'Agent team resumed after restart · 2 agents working',
  )
})

test('attemptTeamAutoResume records refusal when continuation is blocked', async () => {
  const team = pausedTeam()
  vi.mocked(continueTeam).mockRejectedValue(
    new WorkBlocker(
      'Helper job j1 (Codex) failed. Retry or discard it before continuing Chat coordination.',
    ),
  )

  expect(await attemptTeamAutoResume(team)).toBe('refused')
  expect(sendTeamNotification).not.toHaveBeenCalled()
  expect(useTeamAutoResume.getState().notices.p).toEqual({
    teamId: 'team-1',
    kind: 'refused',
    activeCount: 0,
    reason:
      'Helper job j1 (Codex) failed. Retry or discard it before continuing Chat coordination.',
  })
})

test('watchTeamAutoResume runs on team load and clears refusal once the team leaves paused', async () => {
  const team = pausedTeam()
  vi.mocked(continueTeam).mockRejectedValueOnce(new WorkBlocker('Blocked by failure'))
  const stop = watchTeamAutoResume()
  try {
    useChatTeams.setState({ teams: { p: [team] } })
    await vi.waitFor(() => expect(useTeamAutoResume.getState().notices.p?.kind).toBe('refused'))

    useChatTeams.setState({ teams: { p: [{ ...team, state: 'running', error: null }] } })
    expect(useTeamAutoResume.getState().notices.p).toBeUndefined()
  } finally {
    stop()
  }
})

test('watchTeamAutoResume updates or clears a stale refusal when failed jobs change', async () => {
  const team = pausedTeam()
  const failedRun = {
    id: 'r1',
    chatTeam: 'team-1',
    state: 'paused',
    jobs: [{ id: 'j1', state: 'failed', discarded: false }],
  } as unknown as ProviderRun
  const retriedRun = {
    id: 'r1',
    chatTeam: 'team-1',
    state: 'running',
    jobs: [{ id: 'j1', state: 'pending', discarded: false }],
  } as unknown as ProviderRun
  vi.mocked(continueTeam).mockRejectedValueOnce(new WorkBlocker('Helper job j1 failed.'))
  const stop = watchTeamAutoResume()
  try {
    useChatTeams.setState({ teams: { p: [team] }, runs: { p: [failedRun] } })
    await vi.waitFor(() =>
      expect(useTeamAutoResume.getState().notices.p?.reason).toBe('Helper job j1 failed.'),
    )

    vi.mocked(teamAutoResumeBlocker).mockReturnValueOnce(new WorkBlocker('Helper job j2 failed.'))
    useChatTeams.setState({
      runs: {
        p: [
          {
            id: 'r1',
            chatTeam: 'team-1',
            state: 'paused',
            jobs: [{ id: 'j2', state: 'failed', discarded: false }],
          } as unknown as ProviderRun,
        ],
      },
    })
    expect(useTeamAutoResume.getState().notices.p?.reason).toBe('Helper job j2 failed.')

    vi.mocked(teamAutoResumeBlocker).mockReturnValueOnce(undefined)
    useChatTeams.setState({ runs: { p: [retriedRun] } })
    expect(useTeamAutoResume.getState().notices.p).toEqual({
      teamId: 'team-1',
      kind: 'refused',
      activeCount: 0,
    })
  } finally {
    stop()
  }
})
