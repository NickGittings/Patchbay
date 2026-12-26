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
  vi.mocked(gitWorktreeFingerprint).mockReset()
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
  expect(controlTeam).not.toHaveBeenCalled()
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
    builder: { running: true, status: { agent: { state: 'working' } } } as SessionState,
  })
  await checkLeadEditGuard('p')
  setLeadSession('idle', [], [builder], {
    builder: { running: true, status: { agent: { state: 'working' } } } as SessionState,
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

test('a fast turn can change an already dirty file between idle polls', async () => {
  vi.mocked(gitWorktreeFingerprint)
    .mockResolvedValueOnce({ head: 'a', entries: [' M file'], signals: { file: '1' } })
    .mockResolvedValueOnce({ head: 'a', entries: [' M file'], signals: { file: '2' } })
  setLeadSession('idle')
  await checkLeadEditGuard('p')
  setLeadSession('idle', [{ sequence: 1, atMs: 2, tool: 'Bash', target: 'command', turn: 'one' }])
  await checkLeadEditGuard('p')
  expect(useLeadEditAlerts.getState().alerts.p?.changedPaths).toEqual(['file'])
  expect(controlTeam).not.toHaveBeenCalled()
})

test('reports the first lead edit even with another working agent', async () => {
  vi.mocked(gitWorktreeFingerprint).mockResolvedValue(null)
  setLeadSession(
    'working',
    [{ sequence: 1, atMs: 2, tool: 'Edit', target: 'file', turn: 'one' }],
    [{ id: 'builder', metadata: { projectId: 'p', task: null, kind: 'agent' } } as SessionRecord],
    { builder: { running: true, status: { agent: { state: 'working' } } } as SessionState },
  )
  await checkLeadEditGuard('p')
  expect(controlTeam).toHaveBeenCalledOnce()
})

test('a Patchbay save explains a change while an idle shell alone does not', async () => {
  const { recordProjectWrite } = await import('./projectWrites')
  const shell = {
    id: 'shell',
    metadata: { projectId: 'p', task: null, kind: 'shell' },
    spec: { cwd: '/p' },
  } as SessionRecord
  vi.mocked(gitWorktreeFingerprint)
    .mockResolvedValueOnce({ head: 'a', entries: [] })
    .mockResolvedValueOnce({ head: 'b', entries: [] })
    .mockResolvedValueOnce({ head: 'c', entries: [] })
  for (const saved of [true, false]) {
    setLeadSession('working', [], [shell], { shell: { running: true } })
    await checkLeadEditGuard('p')
    if (saved) recordProjectWrite('p')
    setLeadSession('idle')
    await checkLeadEditGuard('p')
    expect(!!useLeadEditAlerts.getState().alerts.p).toBe(!saved)
  }
})

test('a finishing poll waits for an in-flight baseline', async () => {
  let finish!: () => void
  vi.mocked(gitWorktreeFingerprint)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ head: 'a', entries: [] })
        }),
    )
    .mockResolvedValueOnce({ head: 'b', entries: [] })
  setLeadSession('working')
  const starting = checkLeadEditGuard('p')
  setLeadSession('idle')
  const ending = checkLeadEditGuard('p')
  finish()
  await Promise.all([starting, ending])
  expect(useLeadEditAlerts.getState().alerts.p?.headChanged).toBe(true)
})

test('an idle lead is fingerprinted again only after a change signal, one read at a time', async () => {
  const { recordGitChange } = await import('./projectWrites')
  const read = vi.mocked(gitWorktreeFingerprint)
  read.mockResolvedValue({ head: 'a', entries: [] })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  setLeadSession('idle')
  for (let i = 0; i < 5; i++) {
    await checkLeadEditGuard('p')
    await settle()
  }
  expect(read).toHaveBeenCalledTimes(1)

  let finish!: () => void
  read.mockImplementationOnce(
    () => new Promise((resolve) => (finish = () => resolve({ head: 'b', entries: [] }))),
  )
  recordGitChange('p')
  await checkLeadEditGuard('p')
  recordGitChange(null)
  await checkLeadEditGuard('p')
  await checkLeadEditGuard('p')
  expect(read).toHaveBeenCalledTimes(2)
  // A prompt waits for the read under way, then takes its own.
  const prompt = checkLeadEditGuard('p', 'lead')
  expect(read).toHaveBeenCalledTimes(2)
  finish()
  await prompt
  expect(read).toHaveBeenCalledTimes(3)
  recordGitChange('other')
  await checkLeadEditGuard('p')
  expect(read).toHaveBeenCalledTimes(3)
})

test('an agent that finished before the lead’s turn does not explain the turn’s changes', async () => {
  const now = vi.spyOn(Date, 'now')
  const builder = {
    id: 'builder',
    metadata: { projectId: 'p', task: null, kind: 'agent' },
    spec: { cwd: '/p' },
  } as unknown as SessionRecord
  const at = (state: string, sinceMs: number) => ({
    builder: { running: true, status: { agent: { state, sinceMs } } } as unknown as SessionState,
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  vi.mocked(gitWorktreeFingerprint)
    .mockResolvedValueOnce({ head: 'a', entries: [] })
    .mockResolvedValueOnce({ head: 'b', entries: [] })
    .mockResolvedValueOnce({ head: 'c', entries: [] })
  now.mockReturnValue(100)
  setLeadSession('idle', [], [builder], at('working', 90))
  await checkLeadEditGuard('p')
  await settle()
  // The builder's last change signal may come late; its end alone refreshes the baseline.
  now.mockReturnValue(300)
  setLeadSession('idle', [], [builder], at('review', 200))
  await checkLeadEditGuard('p')
  await settle()
  now.mockReturnValue(400)
  setLeadSession('working', [], [builder], at('review', 200))
  await checkLeadEditGuard('p')
  setLeadSession('idle', [], [builder], at('review', 200))
  await checkLeadEditGuard('p')
  now.mockRestore()
  expect(gitWorktreeFingerprint).toHaveBeenCalledTimes(3)
  expect(useLeadEditAlerts.getState().alerts.p?.headChanged).toBe(true)
})
