import { expect, test, vi } from 'vitest'
import { projectStateOf, useStore } from '../store'
import type { AutoRun } from '../types'
import { pauseAuto } from './auto'
import { orchestrationDamage, orchestrationRecover, sessionHistoryRecover } from './ipc'
import { recoverState } from './stateRecovery'

vi.mock('./auto', () => ({ pauseAuto: vi.fn() }))
vi.mock('./ipc', () => ({
  orchestrationDamage: vi.fn(async (id: string) => ({
    file: id === 'other' ? '/other/orchestration.json' : '/repo/orchestration.json',
    reason: 'invalid',
    previousMs: null,
  })),
  orchestrationRecover: vi.fn(),
  sessionHistoryRecover: vi.fn(),
}))

test('recovery waits for affected Auto runs including scheduled restarts', async () => {
  useStore.setState({
    project: { id: 'p', root: '/p', name: 'P' },
    projectOrder: ['p'],
    activeTask: null,
    auto: { status: 'paused', restartPending: true, implementationLaunch: 'run' } as AutoRun,
  })
  let release!: () => void
  vi.mocked(pauseAuto).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      release = resolve
    }),
  )
  const pending = recoverState('restore', 'p')
  await vi.waitFor(() => expect(pauseAuto).toHaveBeenCalled())
  expect(pauseAuto).toHaveBeenCalledWith('p', null, expect.any(String), 'needsUser')
  expect(orchestrationRecover).not.toHaveBeenCalled()
  release()
  await pending
  expect(orchestrationRecover).toHaveBeenCalledWith('p', 'restore')
  useStore.setState({ auto: { status: 'running' } as AutoRun })
  await recoverState('setAside', 'p')
  expect(pauseAuto).toHaveBeenCalledTimes(1)
  await recoverState('restore')
  expect(pauseAuto).toHaveBeenCalledTimes(2)
  expect(sessionHistoryRecover).toHaveBeenCalledWith('restore')
})

test('setting aside covers every project in the repository and drops builds that are gone', async () => {
  vi.clearAllMocks()
  const auto = { status: 'running', stage: 'implement', implementationRun: 'run' } as AutoRun
  const saved = (id: string) => ({
    state: {
      project: { id, root: '/' + id, name: id },
      activeTask: null,
      auto,
      taskWorkspaces: {},
    },
  })
  useStore.setState({
    project: { id: 'p', root: '/p', name: 'P' },
    projectOrder: ['p', 'sibling', 'other'],
    projects: { sibling: saved('sibling'), other: saved('other') } as never,
    activeProjectId: 'p',
    activeTask: null,
    auto,
  })
  await recoverState('setAside', 'p')
  expect(orchestrationDamage).toHaveBeenCalledTimes(3)
  expect(vi.mocked(pauseAuto).mock.calls.map(([id]) => id)).toEqual(['p', 'sibling'])
  const run = (id: string) => projectStateOf(id)?.auto
  expect(run('p')?.implementationRun).toBeUndefined()
  expect(run('p')?.reason).toContain('set aside')
  expect(run('sibling')?.implementationRun).toBeUndefined()
  expect(run('other')?.implementationRun).toBe('run')
})
