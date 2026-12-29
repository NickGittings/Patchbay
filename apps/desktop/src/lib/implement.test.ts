vi.mock('./providerAuth', () => ({
  requireProviderAuth: vi.fn(async () => {}),
  requireDeviceAuth: vi.fn(async () => {}),
  ProviderSetupRequired: class extends Error {},
}))
import { expect, test, vi } from 'vitest'
import type { DeviceManifest, TerminalSpec } from '../types'

const terminal = (id: string, command: string, kind: TerminalSpec['kind']): TerminalSpec => ({
  id,
  name: id,
  command,
  kind,
})
const rootTerminals = [terminal('root-agent', 'claude', 'agent')]
const apiTerminals = [terminal('api-test', 'npm test', 'task')]
const nodes = [{ id: 'api', data: { name: 'API', terminals: apiTerminals } }]
const addRootTerminal = vi.fn(() => 'root-new')
const addTerminal = vi.fn((_c: string, d: DeviceManifest | null) => {
  const t = terminal(`api-${d?.id ?? 'custom'}`, d?.command ?? '', d?.kind ?? 'task')
  apiTerminals.push(t)
  return t.id
})
const keptTerminals: string[] = []
const componentTerminals: { componentId: string; terminalId: string }[] = []
const sessions: Record<string, { running: boolean; exitCode?: number; exitedMs?: number }> = {}
const sessionRecords: { id: string; metadata: Record<string, unknown> }[] = []
let activeSession: string | null = null
let expandedTerminals: string[] = []
let collapsedTerminals: string[] = []
const addTaskComponentTerminal = vi.fn((componentId: string, terminalId: string) => {
  componentTerminals.push({ componentId, terminalId })
})
const setMaximizedTerminal = vi.fn()
const setActiveSession = vi.fn()
const showBuildTab = vi.fn()
const startTerminal = vi.fn(() => Promise.resolve())
const mockStoreState = () => ({
  project: { id: 'p' },
  projects: {},
  remoteProjects: [] as string[],
  drivenElsewhere: {} as Record<string, boolean>,
  auto: null,
  taskWorkspaces: {},
  simple: null,
  sessions,
  sessionRecords,
  componentTerminals,
  keptTerminals,
  revealed: null,
  activeSession,
  maximizedTerminal: null,
  buildPins: {},
  expandedTerminals,
  collapsedTerminals,
  rootTerminals,
  nodes,
  addRootTerminal,
  addTerminal,
  addTaskComponentTerminal,
  activeTask: 't1',
  setMaximizedTerminal,
  setActiveSession,
  showBuildTab,
})
vi.mock('../store', () => ({
  projectStateOf: (id: string, s: ReturnType<typeof mockStoreState>) =>
    s.project.id === id ? s : undefined,
  workspaceOf: (s: ReturnType<typeof mockStoreState>) => s,
  useStore: {
    getState: mockStoreState,
  },
}))
vi.mock('./chatTeams', () => ({
  teamFor: () => undefined,
  useChatTeams: { getState: () => ({ teams: { p: [] }, runs: { p: [] } }) },
}))
vi.mock('./sessions', () => ({ startTerminal }))
const { addTaskTerminal, matching, nextCopy, startTaskAgent } = await import('./implement')
const { sessionId } = await import('../types')

const claude: DeviceManifest = {
  id: 'claude',
  name: 'Claude',
  category: 'agent',
  command: 'claude',
  kind: 'agent',
  source: 'builtin',
}

test('task implementation defaults to one root agent and reuses its configured provider', async () => {
  await startTaskAgent(claude)
  expect(addRootTerminal).not.toHaveBeenCalled()
  expect(startTerminal.mock.calls).toEqual([['@task', 'root-agent', 't1']])
  startTerminal.mockClear()
  const codex = { ...claude, id: 'codex', command: 'codex', adapter: 'codex' as const }
  await startTaskAgent(codex)
  expect(addRootTerminal).toHaveBeenCalledWith(codex)
  expect(startTerminal.mock.calls).toEqual([['@task', 'root-new', 't1']])
})

test('starting an existing root agent focuses it and opens its tab', async () => {
  await startTaskAgent(claude)
  expect(setActiveSession.mock.lastCall?.[0]).toBeTruthy()
  expect(showBuildTab.mock.lastCall).toEqual(setActiveSession.mock.lastCall)
  expect(setMaximizedTerminal).toHaveBeenLastCalledWith(null)
})

const dev: DeviceManifest = {
  id: 'dev',
  name: 'Dev',
  category: 'terminal',
  command: 'npm run dev',
  kind: 'task',
  source: 'builtin',
}

test('a root agent from Add terminal starts another copy beside the one already there', async () => {
  startTerminal.mockClear()
  addRootTerminal.mockClear()
  await addTaskTerminal('@task', { kind: 'device', device: claude })
  expect(addRootTerminal).toHaveBeenCalledWith(claude)
  expect(startTerminal.mock.calls).toEqual([['@task', 'root-new', 't1']])
})

test('a component preset is saved once, joins the task stopped, and is reused', async () => {
  startTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: dev })
  await addTaskTerminal('api', { kind: 'device', device: dev })
  expect(addTerminal).toHaveBeenCalledTimes(1)
  expect(addTaskComponentTerminal.mock.calls).toEqual([
    ['api', 'api-dev'],
    ['api', 'api-dev'],
  ])
  expect(startTerminal).not.toHaveBeenCalled()
})

test('a saved component terminal joins the task without touching the map', async () => {
  addTerminal.mockClear()
  addTaskComponentTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'saved', terminalId: 'api-test' })
  expect(addTerminal).not.toHaveBeenCalled()
  expect(addTaskComponentTerminal).toHaveBeenCalledWith('api', 'api-test')
})

test('a component agent is saved on the component and starts there', async () => {
  startTerminal.mockClear()
  addTaskComponentTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  expect(addTaskComponentTerminal).toHaveBeenCalledWith('api', 'api-claude')
  expect(startTerminal.mock.calls).toEqual([['api', 'api-claude', 't1']])
})

test('adding a component agent again starts a second copy instead of reusing the first', async () => {
  startTerminal.mockClear()
  addTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  expect(addTerminal).toHaveBeenCalledTimes(1)
  expect(startTerminal).toHaveBeenCalledTimes(1)
})

test('adding a component agent reuses a saved copy this task left idle', async () => {
  componentTerminals.length = 0
  addTerminal.mockClear()
  startTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  expect(addTerminal).not.toHaveBeenCalled()
  expect(startTerminal.mock.calls).toEqual([['api', 'api-claude', 't1']])
})

test('adding a component agent never reuses a copy the task keeps as an exited tile', async () => {
  componentTerminals.length = 0
  keptTerminals.push(sessionId('api', 'api-claude', 't1'))
  addTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  keptTerminals.length = 0
  expect(addTerminal).toHaveBeenCalledTimes(1)
})

test('adding a component agent does not replace a folded finished copy still in Build', async () => {
  const sid = sessionId('api', 'api-claude', 't1')
  componentTerminals.length = 0
  componentTerminals.push({ componentId: 'api', terminalId: 'api-claude' })
  keptTerminals.length = 0
  keptTerminals.push(sid)
  sessions[sid] = { running: false, exitCode: 0 }
  activeSession = null
  expandedTerminals = []
  collapsedTerminals = []
  addTerminal.mockClear()
  startTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  expect(addTerminal).toHaveBeenCalledTimes(1)

  // Once dismissed from Build, the saved copy is idle and reused.
  componentTerminals.length = 0
  keptTerminals.length = 0
  addTerminal.mockClear()
  startTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  expect(addTerminal).not.toHaveBeenCalled()
  expect(startTerminal.mock.calls).toEqual([['api', 'api-claude', 't1']])

  delete sessions[sid]
  componentTerminals.length = 0
  collapsedTerminals = []
})

test('adding a component agent does not reuse a dismissed copy whose ownership is unknown', async () => {
  const sid = sessionId('api', 'api-claude', 't1')
  componentTerminals.length = 0
  keptTerminals.length = 0
  sessions[sid] = { running: false, exitCode: 0 }
  sessionRecords.length = 0
  sessionRecords.push({
    id: sid,
    metadata: { projectId: 'elsewhere', componentId: 'api', task: 't1', kind: 'agent' },
  })
  activeSession = null
  expandedTerminals = []
  collapsedTerminals = []
  addTerminal.mockClear()
  startTerminal.mockClear()
  await addTaskTerminal('api', { kind: 'device', device: claude })
  expect(addTerminal).toHaveBeenCalledTimes(1)

  sessionRecords.length = 0
  delete sessions[sid]
  keptTerminals.length = 0
  componentTerminals.length = 0
})

test('copies of a preset are numbered after the names already taken', () => {
  const named = (name: string): TerminalSpec => ({ id: name, name, kind: 'agent', command: '' })
  expect(nextCopy(claude, []).name).toBe('Claude')
  expect(nextCopy(claude, [named('Claude')]).name).toBe('Claude 2')
  expect(nextCopy(claude, [named('Claude'), named('Claude 2')]).name).toBe('Claude 3')
  expect(nextCopy(claude, [named('Claude')]).id).toBe('claude')
})

test('provider setup blocks terminal creation, focus and launch', async () => {
  const { requireDeviceAuth } = await import('./providerAuth')
  vi.mocked(requireDeviceAuth).mockRejectedValueOnce(new Error('Provider setup required'))
  addRootTerminal.mockClear()
  setActiveSession.mockClear()
  startTerminal.mockClear()
  await expect(startTaskAgent({ ...claude, id: 'signed-out', command: 'codex' })).rejects.toThrow(
    'Provider setup required',
  )
  expect(addRootTerminal).not.toHaveBeenCalled()
  expect(setActiveSession).not.toHaveBeenCalled()
  expect(startTerminal).not.toHaveBeenCalled()
})

test('a preset finds its terminal by link before command', () => {
  const linked: TerminalSpec = {
    id: 'a',
    name: 'Local',
    kind: 'agent',
    command: 'PATCHBAY_LOCAL_MODEL=lm claude --model old',
    device: 'lm',
  }
  const copy: TerminalSpec = { id: 'b', name: 'Copy', kind: 'agent', command: 'claude --model new' }
  const preset = { id: 'lm', kind: 'agent' as const, command: 'claude --model new' }
  expect(matching([copy, linked], preset)?.id).toBe('a')
  expect(matching([copy], preset)?.id).toBe('b')
  expect(matching([linked], { kind: 'agent', command: 'codex' })).toBeUndefined()
})
