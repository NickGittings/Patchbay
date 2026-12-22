import { expect, test } from 'vitest'
import {
  MAP_SCOPE,
  TASK_ROOT_SCOPE,
  sessionId,
  sessionMetadata,
  setProjectIdentity,
  type SessionRecord,
  type TerminalSpec,
} from '../types'
import { buildTabOf, entryTab, isBuildTab, sessionBuildTab, tabShowing } from './buildTabs'

const terminal = (command: string, extra: Partial<TerminalSpec> = {}): TerminalSpec => ({
  id: 't',
  name: 'T',
  command,
  kind: 'task',
  ...extra,
})

test.each<[string, TerminalSpec]>([
  ['agents', terminal('claude', { kind: 'agent' })],
  ['agents', terminal('npm test', { kind: 'agent' })],
  ['tests', terminal('vite', { action: 'validation' })],
  ['stack', terminal('npm test', { action: 'development' })],
  ['tests', terminal('cargo test')],
  ['tests', terminal('vitest --watch')],
  ['tests', terminal('npm run test:watch')],
  ['stack', terminal('npm run dev')],
  ['stack', terminal('npm run dev', { kind: 'shell' })],
  ['stack', terminal('./run.sh', { readyWhen: 'listening' })],
  ['stack', terminal('docker compose up -d', { stopCommand: 'docker compose down' })],
  ['stack', terminal('./run.sh', { id: 'serve' })],
  ['stack', terminal('uvicorn main:app --reload')],
  ['stack', terminal('uv run flask --app web run')],
  ['stack', terminal('bundle exec rails s')],
  ['stack', terminal('python manage.py runserver')],
  ['stack', terminal('python3.11 manage.py runserver')],
  ['stack', terminal('python3 -u manage.py runserver')],
  ['stack', terminal('docker compose -f dev.yml up')],
  ['stack', terminal('tsc && vite', { id: 'dev' })],
  ['stack', terminal('npm run typecheck && npm run dev')],
  ['stack', terminal('npm test', { readyWhen: 'ready' })],
  ['tests', terminal('vitest --watch', { id: 'watch' })],
  ['tests', terminal('npm start & cypress run', { id: 'test' })],
  ['tests', terminal('./run.sh', { id: 'test' })],
  ['shell', terminal('vite build')],
  ['shell', terminal('flask db upgrade')],
  ['shell', terminal('python manage.py migrate')],
  ['shell', terminal('pip install uvicorn')],
  ['shell', terminal('docker compose down')],
  ['shell', terminal('', { kind: 'shell' })],
  ['shell', terminal('npm install')],
  ['shell', terminal('')],
])('places a terminal in %s: %o', (tab, spec) => {
  expect(buildTabOf(spec)).toBe(tab)
})

const nodes = [
  {
    id: 'api',
    data: { name: 'API', terminals: [terminal('./check.sh', { action: 'validation' })] },
  },
]

test("a recorded session takes its map terminal's role, else its own command", () => {
  const recorded = terminal('./check.sh')
  expect(entryTab({ componentId: 'api', terminal: recorded }, nodes)).toBe('tests')
  expect(entryTab({ componentId: 'gone', terminal: recorded }, nodes)).toBe('shell')
})

test('a session opens its own tab, All when nothing names it, and All stays open', () => {
  setProjectIdentity('p')
  const sid = (componentId: string, terminalId: string) => {
    const id = sessionId(componentId, terminalId, null, 'p')
    sessionMetadata.set(id, { projectId: 'p', componentId, terminalId, task: null })
    return id
  }
  const runtime = sid('gone', 'dev')
  const mapAgent = sid(MAP_SCOPE, 'stack')
  const record = (
    id: string,
    componentId: string,
    terminalId: string,
    kind: TerminalSpec['kind'],
    command: string,
  ): SessionRecord => ({
    id,
    metadata: {
      projectId: 'p',
      projectRoot: '/p',
      projectName: 'P',
      componentId,
      terminalId,
      name: terminalId,
      kind,
      adapter: null,
      conversationId: null,
    },
    snapshot: null,
    history: [],
    interrupted: false,
    spec: { cwd: '/p', command },
  })
  const state = {
    nodes,
    rootTerminals: [terminal('claude', { id: 'claude', kind: 'agent' })],
    runtimeTerminals: { [runtime]: { componentId: 'gone', terminal: terminal('vite') } },
    sessionRecords: [
      // Unregistered in sessionMetadata, resolved via record metadata to the map terminal's role.
      record('record-map-check', 'api', 't', 'task', './check.sh'),
      // Retained session not on the map or in runtimeTerminals.
      record('record-retained-agent', TASK_ROOT_SCOPE, 'builder', 'agent', 'claude'),
    ],
  }
  expect(sessionBuildTab(state, sid('api', 't'))).toBe('tests')
  expect(sessionBuildTab(state, sid(TASK_ROOT_SCOPE, 'claude'))).toBe('agents')
  expect(sessionBuildTab(state, runtime)).toBe('stack')
  expect(sessionBuildTab(state, mapAgent)).toBe('agents')
  expect(sessionBuildTab(state, 'record-map-check')).toBe('tests')
  expect(sessionBuildTab(state, 'record-retained-agent')).toBe('agents')
  expect(sessionBuildTab(state, 'unknown')).toBe('all')
  expect(tabShowing('agents', 'tests')).toBe('tests')
  expect(tabShowing('all', 'tests')).toBe('all')
})

test('only known tabs are restored', () => {
  expect(isBuildTab('stack')).toBe(true)
  expect(isBuildTab('other')).toBe(false)
  expect(isBuildTab(null)).toBe(false)
})
