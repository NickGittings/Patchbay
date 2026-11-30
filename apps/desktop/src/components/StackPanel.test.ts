vi.mock('../lib/chatTeams', () => ({ refreshChatTeams: vi.fn() }))
import { expect, test, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { FlowNode } from '../store'
import { DevelopmentStatus, StackReview } from './StackPanel'
import { revealTerminal } from '../lib/attention'
import { sessionId, type PendingStack } from '../types'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('../lib/windows', () => ({ showsSession: vi.fn() }))
vi.mock('../lib/attention', () => ({ revealTerminal: vi.fn() }))
const state = vi.hoisted(() => ({
  nodes: [] as FlowNode[],
  groups: [],
  projects: {},
  taskActivities: {},
  graphActionBusy: false,
  activeTask: null as string | null,
  sessions: {} as Record<string, unknown>,
}))
vi.mock('../store', () => ({
  useStore: Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
  }),
}))

test('a new proposal matching a renamed terminal reviews the command and readiness replacement', () => {
  state.nodes = [
    {
      id: 'api',
      type: 'component',
      position: { x: 0, y: 0 },
      data: {
        name: 'API',
        path: '.',
        kind: 'backend',
        notes: '',
        terminals: [
          {
            id: 'dev',
            name: 'Local  server',
            kind: 'task',
            command: 'old command',
            readyWhen: 'old ready',
            action: 'development',
          },
        ],
      },
    },
  ]
  const pending: PendingStack = {
    id: 'proposal',
    sessionId: 'agent',
    submittedMs: 1,
    name: 'Local',
    orderedStartup: false,
    terminals: [
      {
        component: 'api',
        name: ' local server ',
        command: 'new command',
        readyWhen: '',
        reason: 'README:1',
      },
    ],
  }
  const html = renderToStaticMarkup(createElement(StackReview, { pending, projectId: 'p' }))
  expect(html).toContain('Local  server')
  expect(html).toContain('Changed')
  expect(html).toContain('Replaces: old command')
  expect(html).toContain('Previous readiness: old ready')
  expect(html).not.toContain('(new)')
})

test("a stack's status dot opens the terminal once it has run", () => {
  const node = {
    id: 'api',
    type: 'component',
    position: { x: 0, y: 0 },
    data: {
      name: 'API',
      path: '.',
      kind: 'backend',
      notes: '',
      terminals: [
        { id: 'dev', name: 'Server', kind: 'task', command: 'npm run dev', action: 'development' },
      ],
    },
  } as unknown as FlowNode
  state.activeTask = 'b'
  state.sessions = {}
  const idle = renderToStaticMarkup(createElement(DevelopmentStatus, { node }))
  expect(idle).not.toContain('<button')
  const sid = sessionId('api', 'dev', 'b')
  state.sessions = { [sid]: { running: true } }
  const [dot] = DevelopmentStatus({ node }) as unknown as {
    props: { 'aria-label': string; onClick: () => void }
  }[]
  expect(dot.props['aria-label']).toBe('Show API › Server output')
  dot.props.onClick()
  expect(revealTerminal).toHaveBeenCalledWith({ sid, componentId: 'api' })
})
