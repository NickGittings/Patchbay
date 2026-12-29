import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import { MAP_SCOPE } from '../types'
import { useChatTeams } from './chatTeams'
import { isAutoOwned, isUnknownProtection, sessionProtection } from './sessionProtection'

vi.mock('./sessions', () => ({}))
const agent = { id: 'a', metadata: { projectId: 'p', componentId: 'api', kind: 'agent' as const } }
const check = () => sessionProtection(agent)?.kind
beforeEach(() => {
  useStore.setState(useStore.getInitialState())
  useStore.setState({ project: { id: 'p' } as never })
  useChatTeams.setState({ teams: { p: [] }, runs: { p: [] } })
})
test('detection, the lead and its queued replacement are retained', () => {
  expect(
    sessionProtection({ ...agent, metadata: { ...agent.metadata, componentId: MAP_SCOPE } })?.kind,
  ).toBe('detection')
  useChatTeams.setState({
    teams: { p: [{ task: null, lead: { sessionId: 'a' }, reset: { nextSession: 'b' } } as never] },
  })
  expect(check()).toBe('lead')
  expect(sessionProtection({ ...agent, id: 'b' })?.kind).toBe('lead')
})
test.each([
  { sessionId: 'a' },
  { inputSessionId: 'a' },
  { laneSessions: [{ sessionId: 'a' }] },
  { sessionBrief: { sessionId: 'a' } },
  { handoffPlanner: { sessionId: 'a' } },
  { scanRound: 'scan' },
])('Auto retains %j until done', (field) => {
  useChatTeams.setState({
    runs: { p: [{ id: 'scan', state: 'complete', jobs: [{ sessionId: 'a' }] } as never] },
  })
  useStore.setState({ auto: { status: 'paused', ...field } as never })
  expect(check()).toBe('auto')
  useStore.setState({ auto: { status: 'done', ...field } as never })
  expect(check()).toBeUndefined()
})
test('a stage protects its agent until settled', () => {
  for (const state of ['running', 'complete']) {
    useChatTeams.setState({
      teams: {
        p: [
          {
            task: null,
            lead: { sessionId: 'other' },
            requests: [
              {
                state,
                action: 'startBuild',
                result: JSON.stringify({ sessionId: 'a', startedMs: 1 }),
              },
            ],
          } as never,
        ],
      },
    })
    expect(check()).toBe(state === 'running' ? 'stage' : undefined)
  }
})
test.each(['running', 'paused', 'stopped', 'complete'])(
  '%s provider jobs and coordinator',
  (state) => {
    useChatTeams.setState({
      runs: {
        p: [{ state, coordinator: { sessionId: 'b' }, jobs: [{ sessionId: 'a' }] } as never],
      },
    })
    for (const id of ['a', 'b'])
      expect(sessionProtection({ ...agent, id })?.kind).toBe(
        ['running', 'paused'].includes(state) ? 'provider' : undefined,
      )
  },
)
test('unknown ownership blocks agents until loaded locally', () => {
  useChatTeams.setState({ runs: {} })
  expect(check()).toBe('loading')
  useStore.setState({ drivenElsewhere: { p: true } })
  expect(check()).toBe('unknown')
  useStore.setState({ drivenElsewhere: {}, remoteProjects: ['p'] })
  expect(check()).toBe('unknown')
  useStore.setState({ remoteProjects: [], project: null })
  expect(check()).toBe('unknown')
  expect(isUnknownProtection({ kind: 'unknown' })).toBe(true)
  expect(isUnknownProtection({ kind: 'loading' })).toBe(true)
  expect(isUnknownProtection({ kind: 'auto' })).toBe(false)
})

test('isAutoOwned stays true even when lead protection wins', () => {
  useStore.setState({
    simple: { selectedAgent: 'a' } as never,
    auto: { status: 'paused', sessionId: 'a' } as never,
  })
  expect(check()).toBe('lead')
  expect(isAutoOwned(agent)).toBe(true)
})
