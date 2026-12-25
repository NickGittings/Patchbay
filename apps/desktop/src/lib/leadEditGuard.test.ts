import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('./ipc', () => ({ gitWorktreeFingerprint: vi.fn() }))
vi.mock('./chatTeams', () => ({
  controlTeam: vi.fn(async () => ({})),
  useChatTeams: { getState: vi.fn() },
}))
vi.mock('./git', () => ({ requestGitRefresh: vi.fn(async () => {}) }))
vi.mock('./simpleActions', () => ({ logSimple: vi.fn() }))
import { useStore } from '../store'
import type { Activity, SessionRecord, SessionState } from '../types'
import { controlTeam, useChatTeams, type ChatTeam } from './chatTeams'
import { gitWorktreeFingerprint } from './ipc'
import {
  checkLeadEditGuard,
  diffFingerprints,
  resetLeadEditGuardForTests,
  useLeadEditAlerts,
} from './leadEditGuard'
import { logSimple } from './simpleActions'

const team = {
  id: 'team',
  projectId: 'p',
  task: null,
  target: '/p',
  lead: { sessionId: 'lead', generation: 1 },
  state: 'running',
  messages: [],
} as unknown as ChatTeam

function setLeadSession(
  state: 'working' | 'idle',
  activity: Activity[] = [],
  extraRecords: SessionRecord[] = [],
  extraSessions: Record<string, SessionState> = {},
) {
  useStore.setState({
    sessionRecords: extraRecords,
    sessions: {
      lead: {
        running: true,
        generation: 1,
        status: { agent: { state, sinceMs: 1 } },
        activity,
      } as unknown as SessionState,
      ...extraSessions,
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetLeadEditGuardForTests()
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  vi.mocked(useChatTeams.getState).mockReturnValue({
    teams: { p: [team] },
    runs: {},
  } as unknown as ReturnType<typeof useChatTeams.getState>)
})

test('diffFingerprints reports HEAD moves and changed paths', () => {
  expect(
    diffFingerprints(
      { head: 'aaa', entries: [' M src/a.rs'] },
      { head: 'bbb', entries: [' M src/a.rs', '?? src/new.rs'] },
    ),
  ).toEqual({ headChanged: true, changedPaths: ['src/new.rs'] })
})

test('warns when project files or HEAD change during an unexplained lead turn', async () => {
  vi.mocked(gitWorktreeFingerprint)
    .mockResolvedValueOnce({ head: 'aaa', entries: [] })
    .mockResolvedValueOnce({ head: 'bbb', entries: [' M src/main.rs'] })
  setLeadSession('working')
  await checkLeadEditGuard('p')
  setLeadSession('idle')
  await checkLeadEditGuard('p')
  const alert = useLeadEditAlerts.getState().alerts.p
  expect(alert).toMatchObject({ headChanged: true, changedPaths: ['src/main.rs'] })
  expect(alert?.message).toContain('HEAD moved')
  expect(alert?.message).toContain('src/main.rs')
  expect(logSimple).toHaveBeenCalledOnce()
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('suppresses the warning when another writer or Auto run is active in the project folder', async () => {
  vi.mocked(gitWorktreeFingerprint)
    .mockResolvedValueOnce({ head: 'aaa', entries: [] })
    .mockResolvedValueOnce({ head: 'bbb', entries: [' M src/main.rs'] })
  const builder = {
    id: 'builder',
    metadata: { projectId: 'p', task: null, kind: 'agent' },
    spec: { cwd: '/p' },
  } as unknown as SessionRecord
  setLeadSession('working', [], [builder], {
    builder: { running: true } as SessionState,
  })
  await checkLeadEditGuard('p')
  setLeadSession('idle', [], [builder], {
    builder: { running: true } as SessionState,
  })
  await checkLeadEditGuard('p')
  expect(useLeadEditAlerts.getState().alerts.p).toBeUndefined()
  expect(logSimple).not.toHaveBeenCalled()
})

test('alerts immediately on an edit tool inside project root and ignores sibling worktrees', async () => {
  vi.mocked(gitWorktreeFingerprint).mockResolvedValue({ head: 'aaa', entries: [] })
  setLeadSession('working')
  await checkLeadEditGuard('p')
  setLeadSession('working', [
    { sequence: 1, atMs: 2, tool: 'Edit', target: '/p-other/src/a.rs', turn: 't1' },
  ])
  await checkLeadEditGuard('p')
  expect(useLeadEditAlerts.getState().alerts.p).toBeUndefined()

  setLeadSession('working', [
    { sequence: 1, atMs: 2, tool: 'Edit', target: '/p-other/src/a.rs', turn: 't1' },
    { sequence: 2, atMs: 3, tool: 'Write', target: '/p/src/a.rs', turn: 't1' },
  ])
  await checkLeadEditGuard('p')
  expect(useLeadEditAlerts.getState().alerts.p?.editTool).toBe('Write')
  expect(controlTeam).toHaveBeenCalledTimes(1)
  setLeadSession('idle', [
    { sequence: 2, atMs: 3, tool: 'Write', target: '/p/src/a.rs', turn: 't1' },
  ])
  vi.mocked(gitWorktreeFingerprint).mockResolvedValueOnce({
    head: 'aaa',
    entries: ['?? src/a.rs'],
  })
  await checkLeadEditGuard('p')
  expect(useLeadEditAlerts.getState().alerts.p?.changedPaths).toEqual(['src/a.rs'])
  expect(controlTeam).toHaveBeenCalledTimes(1)
})
