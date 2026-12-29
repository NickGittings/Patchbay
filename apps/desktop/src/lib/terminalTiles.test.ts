import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { sessionId, sessionMetadata, type Project } from '../types'

vi.mock('./ipc', () => ({ quitPatchbay: vi.fn(), workspaceLoad: vi.fn(), workspaceSave: vi.fn() }))
vi.mock('./windows', () => ({ openComponentWindow: vi.fn() }))
vi.mock('./sessions', () => ({ refreshSession: vi.fn(), reconcileSessions: vi.fn() }))

const project: Project = {
  projectId: 'p',
  name: 'P',
  root: '/p',
  schemaVersion: 4,
  links: [],
  components: [
    {
      id: 'web',
      name: 'Web',
      path: '.',
      kind: 'app',
      notes: '',
      position: { x: 0, y: 0 },
      terminals: [
        { id: 'claude', name: 'Claude', command: 'claude', kind: 'agent' },
        { id: 'dev', name: 'Dev', command: 'npm run dev', kind: 'shell' },
      ],
    },
  ],
}
const agent = sessionId('web', 'claude', null, 'p')
const shell = sessionId('web', 'dev', null, 'p')

beforeEach(() => {
  useStore.getState().loadProject(project)
  sessionMetadata.set(agent, {
    projectId: 'p',
    componentId: 'web',
    terminalId: 'claude',
    task: null,
  })
  sessionMetadata.set(shell, { projectId: 'p', componentId: 'web', terminalId: 'dev', task: null })
  useStore.setState({
    chatMode: false,
    keptTerminals: [],
    revealed: null,
    maximizedTerminal: null,
    activeSession: null,
  })
})

test('a terminal revealed outside Chat keeps its Build tile', () => {
  useStore.getState().setActiveSession(agent)
  expect(useStore.getState().keptTerminals).toEqual([agent])
})

test('an agent opened in Chat is not kept in Build, but a shell is', () => {
  useStore.setState({ chatMode: true })
  useStore.getState().setActiveSession(agent)
  useStore.getState().keepTerminal(agent)
  useStore.getState().setActiveSession(shell)
  expect(useStore.getState().keptTerminals).toEqual([shell])
})

test('closing a tile drops every state that would bring it back', () => {
  useStore.getState().setActiveSession(shell)
  useStore.setState({
    revealed: { componentId: 'web', sid: shell },
    maximizedTerminal: shell,
  })
  useStore.getState().closeTerminalTile(shell)
  const s = useStore.getState()
  expect(s.keptTerminals).toEqual([])
  expect(s.revealed).toBeNull()
  expect(s.maximizedTerminal).toBeNull()
  expect(s.activeSession).toBeNull()
  // An exit after the close is no longer the watched run, so nothing keeps it again.
})

test('collapse keeps output listed and a new run clears expansion and collapse state', () => {
  const s = useStore.getState()
  s.setActiveSession(shell)
  s.expandTerminalTile(shell)
  s.collapseTerminalTile(shell)
  expect(useStore.getState()).toMatchObject({
    keptTerminals: [shell],
    activeSession: null,
    expandedTerminals: [],
    collapsedTerminals: [shell],
  })
  s.expandTerminalTile(shell)
  expect(useStore.getState().collapsedTerminals).toEqual([])
  s.collapseTerminalTile(shell)
  s.setSession(shell, { running: true })
  expect(useStore.getState().collapsedTerminals).toEqual([])
  s.expandTerminalTile(shell)
  s.setSession(shell, { running: true })
  expect(useStore.getState().expandedTerminals).toEqual([])
  s.collapseTerminalTile(shell)
  s.closeTerminalTile(shell)
  expect(useStore.getState().collapsedTerminals).toEqual([])
})
