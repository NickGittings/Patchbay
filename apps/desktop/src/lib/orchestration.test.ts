vi.mock('./providerAuth', () => ({
  authenticateInvocation: vi.fn(async () => {}),
  requireProviderAuth: vi.fn(async () => {}),
  requireDeviceAuth: vi.fn(async () => {}),
  ProviderSetupRequired: class extends Error {},
}))
import { beforeEach, expect, test, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { taskWorkspace, useStore } from '../store'
import { setModel } from './agentModels'
import { useChatTeams } from './chatTeams'
import type { AutoRun } from '../types'
import { reconcileFreshSessions } from './sessions'
import { restoredAuto } from './autoRestore'
import { returnedRuns } from './mainWindow'
import {
  controlProviderRun,
  createProviderRun,
  DRIVEN_ELSEWHERE,
  driveProviderRuns,
  readyJobs,
  scanDrift,
  type ProviderJob,
  type ProviderRun,
} from './orchestration'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('./sessions', () => ({ listenForTerminals: vi.fn(), reconcileFreshSessions: vi.fn() }))
const job = (id: string, patch: Partial<ProviderJob> = {}): ProviderJob => ({
  id,
  preset: 'claude',
  terminal: { id: 'claude', name: 'Claude', command: 'claude', kind: 'agent' },
  state: 'pending',
  requestId: `${id}-request`,
  sessionId: null,
  error: null,
  report: null,
  instructions: `Implement ${id}`,
  components: [],
  dependencies: [],
  task: null,
  base: null,
  commit: null,
  summary: null,
  integratedHead: null,
  ...patch,
})
const run = (patch: Partial<ProviderRun> = {}): ProviderRun => ({
  id: 'run',
  projectId: 'p',
  task: null,
  kind: 'implementation',
  state: 'running',
  goal: 'Goal',
  components: [],
  target: '/p',
  branch: 'feature',
  sourceRevision: 'rev',
  integratedHead: 'head',
  jobs: [],
  coordinator: null,
  workers: [],
  sealed: false,
  acceptedPartial: false,
  error: null,
  ...patch,
})
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(reconcileFreshSessions).mockResolvedValue(undefined)
  returnedRuns.clear()
  useStore.setState(useStore.getInitialState())
})
function setup() {
  useStore.setState({
    project: { id: 'p', name: 'P', root: '/p' },
    activeProjectId: 'p',
    projectOrder: ['p'],
  })
  return useStore.getState().toProject()
}
test('independent workers start together and dependents wait for integration rather than submission', () => {
  const a = job('a', { state: 'complete' })
  const b = job('b', { dependencies: ['a'] })
  const c = job('c')
  expect(readyJobs(run({ jobs: [a, b, c] })).map((j) => j.id)).toEqual(['c'])
  expect(readyJobs(run({ jobs: [{ ...a, state: 'integrated' }, b, c] })).map((j) => j.id)).toEqual([
    'b',
    'c',
  ])
  expect(readyJobs(run({ state: 'paused', jobs: [c] }))).toEqual([])
  expect(readyJobs(run({ state: 'stopped', jobs: [c] }))).toEqual([])
})
test('scan drift names the goal and components that changed since the scan', () => {
  const scan = run({ kind: 'scan', components: ['api', 'web'] })
  const names: Record<string, string> = { api: 'API', web: 'Web', docs: 'Docs' }
  const drift = (goal: string, components: string[]) =>
    scanDrift(scan, goal, components, (id) => names[id] ?? id)
  const advice = 'Start a new scan round, or change them back.'
  expect(drift('Goal', ['web', 'api', 'web'])).toBe('')
  expect(drift('Other', ['api', 'web'])).toBe(`Goal changed since this scan. ${advice}`)
  expect(drift('Goal', ['api', 'web', 'docs'])).toBe(`Components added: Docs. ${advice}`)
  expect(drift('Goal', ['web'])).toBe(`Components removed: API. ${advice}`)
  expect(drift('Other', ['web', 'docs'])).toBe(
    `Goal changed since this scan. Components added: Docs. Components removed: API. ${advice}`,
  )
  expect(drift('Goal', ['api', 'web', 'gone'])).toBe(`Components added: gone. ${advice}`)
})
test('a scan a planner already used reports no drift when its plan changes the components', () => {
  const scan = run({ kind: 'scan', components: ['api'], planned: true })
  expect(scanDrift(scan, 'Goal', ['api', 'web'], (id) => id)).toBe('')
  expect(scanDrift({ ...scan, planned: false }, 'Goal', ['api', 'web'], (id) => id)).toContain(
    'Components added: web.',
  )
})
test('a partial scan launch failure preserves the successful launch and does not relaunch a reconciled session', async () => {
  setup()
  let current = run({ kind: 'scan', jobs: [job('a'), job('b')] })
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'provider_runs') return [current] as never
    if (command === 'provider_job_start') {
      const id = (args as { job: string }).job
      current = {
        ...current,
        jobs: current.jobs.map((j) =>
          j.id === id ? { ...j, state: 'running', sessionId: id } : j,
        ),
      }
      if (id === 'b') throw new Error('Reply lost after spawn')
      return current as never
    }
    throw new Error(String(command))
  })
  await driveProviderRuns('p')
  expect(useChatTeams.getState().runs.p?.[0]?.jobs.every((j) => j.state === 'running')).toBe(true)
  await driveProviderRuns('p')
  expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'provider_job_start')).toHaveLength(
    2,
  )
  expect(current.jobs.every((j) => j.state === 'running')).toBe(true)
})
test.each(['scan', 'implementation'] as const)(
  '%s jobs respect the owning Auto run background permission across worktrees and project tabs',
  async (kind) => {
    setup()
    const current = run({ kind, jobs: [job('a')] })
    const auto: AutoRun = {
      runId: 'auto',
      status: 'running',
      stage: kind === 'scan' ? 'scan' : 'implement',
      goal: 'Goal',
      effort: 'standard',
      device: 'claude',
      merge: { mode: 'ask', destinationBranch: 'main' },
      round: 0,
      log: [],
      background: false,
      ...(kind === 'scan' ? { scanRound: current.id } : { implementationRun: current.id }),
    }
    useStore.setState({ auto })
    vi.mocked(invoke).mockResolvedValue([current])
    const starts = () =>
      vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'provider_job_start')
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(1)

    // Selecting another worktree saves the owner outside the active workspace.
    useStore.setState({
      activeTask: 'other',
      auto: null,
      taskWorkspaces: { '': taskWorkspace(useStore.getState()) },
    })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(1)
    useStore.getState().patchTask('p', null, { auto: { ...auto, background: true } })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(2)

    useStore.getState().loadProject({
      projectId: 'q',
      root: '/q',
      name: 'Q',
      schemaVersion: 4,
      components: [],
      links: [],
    })
    useStore.getState().patchTask('p', null, { auto })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(2)
    useStore.getState().patchTask('p', null, { auto: { ...auto, background: true } })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(3)
    useStore.getState().patchTask('p', null, {
      auto: { ...auto, background: true, status: 'paused' },
    })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(3)
    useStore.getState().patchTask('p', null, { auto: { ...auto, autonomous: true } })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(4)

    // A run returned from a closed project window keeps launching jobs while unselected.
    useStore.getState().patchTask('p', null, { auto })
    returnedRuns.set('p', 'other-run')
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(4)
    returnedRuns.set('p', auto.runId)
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(5)
    useStore.getState().patchTask('p', null, { auto: { ...auto, status: 'paused' } })
    await driveProviderRuns('p')
    expect(starts()).toHaveLength(5)
  },
)
test('Stop is routed through the backend so launch ownership and late replies are reconciled together', async () => {
  vi.mocked(invoke).mockResolvedValue(run({ state: 'stopped' }))
  await controlProviderRun('p', 'run', { kind: 'stop' })
  expect(invoke).toHaveBeenCalledWith('provider_run_control', {
    projectId: 'p',
    id: 'run',
    control: { kind: 'stop' },
  })
})
test('round creation has a stable client identity and preserves all selected providers', async () => {
  const project = setup()
  vi.mocked(invoke).mockResolvedValue(run({ kind: 'scan' }))
  await createProviderRun(
    project,
    'scan',
    'Goal',
    ['web'],
    null,
    ['claude', 'codex'].map((id) => ({
      id,
      name: id,
      command: id,
      kind: 'agent',
      category: 'agent',
      source: 'builtin',
    })),
    undefined,
    'stable-id',
  )
  expect(invoke).toHaveBeenCalledWith(
    'provider_run_create',
    expect.objectContaining({
      draft: expect.objectContaining({
        id: 'stable-id',
        components: ['web'],
        presets: [
          expect.objectContaining({ id: 'claude' }),
          expect.objectContaining({ id: 'codex' }),
        ],
      }),
    }),
  )
})
test('unfinished multi-provider runs restore paused with their rounds and assignments attached', () => {
  const saved = {
    runId: 'auto',
    status: 'running',
    stage: 'scan',
    goal: 'Goal',
    effort: 'standard',
    merge: { mode: 'ask', destinationBranch: 'main' },
    device: 'claude',
    round: 0,
    log: [],
    scanners: ['claude', 'codex', 'claude'],
    workers: ['codex', 'claude'],
    scanRound: 'scan-id',
    implementationRun: 'build-id',
    plannerTurn: true,
  }
  expect(restoredAuto(saved)).toMatchObject({
    status: 'paused',
    stage: 'scan',
    scanRound: 'scan-id',
    implementationRun: 'build-id',
    scanners: ['claude', 'codex'],
    workers: ['codex', 'claude'],
    plannerTurn: true,
  })
})

test.each([
  ['scan', undefined, 'scan-model'],
  ['implementation', undefined, 'worker-model'],
] as const)('a %s round launches its presets with their role’s model', async (kind, _, model) => {
  const project = setup()
  setModel('scan', 'claude', 'scan-model')
  setModel('worker', 'claude', 'worker-model')
  setModel('implement', 'claude', 'builder-model')
  vi.mocked(invoke).mockResolvedValue(run({ kind }))
  const device = (id: string) => ({
    id,
    name: id,
    command: id,
    kind: 'agent' as const,
    category: 'agent',
    source: 'builtin',
  })
  await createProviderRun(
    project,
    kind,
    'Goal',
    ['web'],
    null,
    [device('claude'), device('codex')],
    kind === 'implementation' ? device('claude') : undefined,
    'id',
  )
  const { draft } = vi.mocked(invoke).mock.calls.at(-1)![1] as {
    draft: { presets: { model?: string }[]; coordinator?: { model?: string } }
  }
  expect(draft.presets[0].model).toBe(model)
  // Default adds nothing.
  expect(draft.presets[1]).not.toHaveProperty('model')
  expect(draft.coordinator?.model).toBe(kind === 'implementation' ? 'builder-model' : undefined)
})

test('the watcher checks for damage only on failure and clears it after recovery', async () => {
  const { watchProviderRuns } = await import('./orchestration')
  setup()
  useStore.setState({ serviceConnected: true })
  const damage = { file: 'orchestration.json', reason: 'bad json', previousMs: null }
  let broken = true
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'chat_teams' && broken) throw Error('parse')
    if (command === 'chat_teams') return { revision: 'stable', teams: [], runs: [] } as never
    return (command === 'orchestration_damage' ? damage : []) as never
  })
  vi.useFakeTimers()
  const stop = watchProviderRuns()
  try {
    await vi.advanceTimersByTimeAsync(1)
    expect(useStore.getState().orchestrationDamage.p).toEqual(damage)
    broken = false
    await vi.advanceTimersByTimeAsync(1500)
    expect(useStore.getState().orchestrationDamage.p).toBeUndefined()
    expect(vi.mocked(invoke).mock.calls.filter(([c]) => c === 'orchestration_damage')).toHaveLength(
      1,
    )
  } finally {
    stop()
    vi.useRealTimers()
  }
})

test('the watcher reports a project another Patchbay coordinates until it can drive it', async () => {
  // Mirrors orchestration::DRIVEN_ELSEWHERE.
  expect(DRIVEN_ELSEWHERE).toBe(
    'Another Patchbay is coordinating this project. Continue there, or close the project there first.',
  )
  const { watchProviderRuns } = await import('./orchestration')
  setup()
  useStore.setState({ serviceConnected: true })
  let elsewhere = true
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (elsewhere && (command === 'provider_runs' || command === 'chat_teams'))
      throw DRIVEN_ELSEWHERE
    if (command === 'chat_teams') return { revision: 'stable', teams: [], runs: [] } as never
    return [] as never
  })
  vi.useFakeTimers()
  const stop = watchProviderRuns()
  try {
    await vi.advanceTimersByTimeAsync(1)
    expect(useStore.getState().drivenElsewhere.p).toBe(true)
    expect(vi.mocked(invoke).mock.calls.some(([c]) => c === 'orchestration_damage')).toBe(false)
    elsewhere = false
    await vi.advanceTimersByTimeAsync(1500)
    expect(useStore.getState().drivenElsewhere.p).toBeUndefined()
  } finally {
    stop()
    vi.useRealTimers()
  }
})

test('an unresolved project does not delay other projects or overlap itself', async () => {
  const { watchProviderRuns } = await import('./orchestration')
  setup()
  useStore.setState({ serviceConnected: true, projectOrder: ['a', 'b'] })
  const polls: string[] = []
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'chat_teams') {
      const { projectId } = args as { projectId: string }
      polls.push(projectId)
      if (projectId === 'a') return new Promise<never>(() => {})
    }
    if (command === 'chat_teams') return { revision: 'stable', teams: [], runs: [] } as never
    return [] as never
  })
  vi.useFakeTimers()
  const stop = watchProviderRuns()
  try {
    await vi.advanceTimersByTimeAsync(1600)
    expect(polls).toEqual(['a', 'b', 'b'])
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'provider_runs')).toBe(false)
  } finally {
    stop()
    vi.useRealTimers()
  }
})

test('a Chat refresh error still drives provider runs', async () => {
  const { watchProviderRuns } = await import('./orchestration')
  setup()
  useStore.setState({ serviceConnected: true, projectOrder: ['p'] })
  const calls: string[] = []
  vi.mocked(invoke).mockImplementation(async (command) => {
    calls.push(command)
    if (command === 'chat_teams') throw new Error('lead replacement failed')
    if (command === 'provider_runs') return [] as never
    return null as never
  })
  vi.useFakeTimers()
  const stop = watchProviderRuns()
  try {
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toContain('chat_teams')
    expect(calls).toContain('provider_runs')
  } finally {
    stop()
    vi.useRealTimers()
  }
})
