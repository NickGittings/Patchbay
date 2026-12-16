import { beforeEach, expect, test, vi } from 'vitest'
const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0 }))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const i = hooks.cursor++
    if (!(i in hooks.states)) hooks.states[i] = initial
    return [
      hooks.states[i],
      (value: unknown) => {
        hooks.states[i] = typeof value === 'function' ? value(hooks.states[i]) : value
      },
    ]
  },
}))
vi.mock('./chatTeams', () => ({
  controlTeam: vi.fn(),
  readChatTeams: vi.fn(),
  resetLead: vi.fn(),
  teamFor: vi.fn(),
}))
vi.mock('./auto', () => ({
  autoRun: vi.fn(),
  pauseAuto: vi.fn(),
  resumeAuto: vi.fn(),
  stopAuto: vi.fn(),
}))
import { useStore } from '../store'
import { simpleKey, useSimpleUi } from './simpleUi'
import { useChatModeWorkflow } from './useChatModeWorkflow'
import { controlTeam, readChatTeams, resetLead, teamFor, type ChatTeam } from './chatTeams'
import type { Task } from '../types'
type Context = Parameters<typeof useChatModeWorkflow>[0]
let context: Context
const other = 'other'
const makeTeam = (task: string | null): ChatTeam =>
  ({
    id: task ?? 'main',
    projectId: 'p',
    task,
    target: '/p',
    state: 'running',
    lead: { sessionId: task ?? 'main' },
    reset: null,
  }) as ChatTeam
function render({ team, ...overrides }: Partial<Context> & { team?: ChatTeam } = {}) {
  hooks.cursor = 0
  // The project's lead is the conversation's team wherever the focus is.
  const chat = { ...context.chat, team: team ?? context.chat.team }
  return Workflow({ ...context, chat, ...overrides })
}
function Workflow(props: Context) {
  return useChatModeWorkflow(props)
}
const idle = async () => {
  await vi.waitFor(() =>
    expect(useSimpleUi.getState().worktrees[context.chat.key]?.pendingWorkflow).toBe(false),
  )
}
beforeEach(() => {
  vi.clearAllMocks()
  hooks.states = []
  useStore.setState(useStore.getInitialState())
  useSimpleUi.setState({ worktrees: {} })
  useStore.setState({
    project: { id: 'p', name: 'P', root: '/p' },
    tasks: [{ id: other, branch: other, worktree: '/other' } as Task],
  })
  context = {
    projectId: 'p',
    chat: { key: simpleKey('p', null), task: null, team: undefined },
  }
})
test('a pending reset blocks another reset in the same worktree and releases the lock after failure', async () => {
  let reject!: (error: Error) => void
  vi.mocked(resetLead).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail
    }),
  )
  const team = makeTeam(null)
  const first = render({ team }).newChat()
  expect(render({ team }).canChangeChat()).toBe(false)
  await expect(render({ team }).newChat()).resolves.toBe(false)
  expect(resetLead).toHaveBeenCalledOnce()
  reject(new Error('reset failed'))
  await expect(first).resolves.toBe(false)
  await idle()
  expect(render({ team }).failure?.message).toBe('reset failed')
  expect(render({ team }).canChangeChat()).toBe(true)
  await expect(render({ team }).newChat()).resolves.toBe(true)
  expect(resetLead).toHaveBeenCalledTimes(2)
})

test('the team’s Stop still applies after the focus moves to another worktree', async () => {
  const team = makeTeam(null)
  vi.mocked(readChatTeams).mockResolvedValue([team])
  vi.mocked(teamFor).mockReturnValue(team)
  const workflow = render({ team })
  useStore.setState({ activeTask: other })

  await workflow.work('stop', team, workflow.tree)

  expect(controlTeam).toHaveBeenCalledExactlyOnceWith(team, { kind: 'stop' })
  expect(render({ team }).workOutcomes).toEqual([
    { target: 'Chat coordination', result: 'stopped' },
  ])
})

test('an earlier per-worktree team stays controllable from Chat by its own worktree', async () => {
  const earlier = { ...makeTeam(other), target: '/other' }
  vi.mocked(readChatTeams).mockResolvedValue([earlier])
  vi.mocked(teamFor).mockReturnValue(earlier)
  const workflow = render()

  await workflow.work('pause', earlier)

  expect(controlTeam).toHaveBeenCalledExactlyOnceWith(earlier, { kind: 'pause' })
  expect(render().workOutcomes).toEqual([{ target: 'Chat coordination', result: 'paused' }])
})

test('Clear lead context resets the project’s lead whichever worktree is in focus', async () => {
  const team = makeTeam(null)
  useStore.setState({ activeTask: other })
  // A different conversation's chat key cannot confirm a reset for this project.
  expect(
    render({ team, chat: { ...context.chat, key: simpleKey('p', other) } }).canChangeChat(),
  ).toBe(false)
  await expect(
    render({ team, chat: { ...context.chat, key: simpleKey('p', other) } }).newChat(),
  ).resolves.toBe(false)
  expect(resetLead).not.toHaveBeenCalled()
  await expect(render({ team }).newChat()).resolves.toBe(true)
  expect(resetLead).toHaveBeenCalledExactlyOnceWith(team)
})
