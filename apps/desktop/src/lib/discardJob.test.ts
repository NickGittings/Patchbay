import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./windows', () => ({}))
vi.mock('./sessions', () => ({}))
vi.mock('./reviewRetire', () => ({}))
import { invoke } from '@tauri-apps/api/core'
import { useChatTeams, type ChatTeam } from './chatTeams'
import { teamResumeBlocker } from './chatWork'
import { discardJob } from './discardJob'
import type { ProviderRun } from './orchestration'

const team = {
  id: 'team',
  projectId: 'p',
  task: null,
  state: 'paused',
  lead: { sessionId: 'lead', generation: 1 },
} as ChatTeam
const run = (state: ProviderRun['state']) =>
  ({
    id: 'round',
    chatTeam: 'team',
    state,
    jobs: [{ id: 'job', state: 'failed', terminal: { name: 'Claude' } }],
  }) as ProviderRun
const blocker = () => teamResumeBlocker(team, useChatTeams.getState().runs.p)

beforeEach(() => {
  vi.mocked(invoke).mockReset()
  useChatTeams.setState({ teams: { p: [team] }, runs: { p: [run('paused')] } })
})

test('a discarded job stops blocking Continue work at once', async () => {
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'provider_runs' ? [run('stopped')] : team,
  )
  expect(blocker()).toBeDefined()
  await discardJob(team, 'job')
  expect(invoke).toHaveBeenCalledWith('chat_team_control', {
    projectId: 'p',
    id: 'team',
    control: { kind: 'discard', assignment: 'job' },
  })
  expect(blocker()).toBeUndefined()
})

test('a refused discard is reported and keeps the job blocking', async () => {
  vi.mocked(invoke).mockRejectedValue(new Error('Other assignments are unfinished'))
  await expect(discardJob(team, 'job')).rejects.toThrow('Other assignments are unfinished')
  expect(blocker()).toBeDefined()
})
