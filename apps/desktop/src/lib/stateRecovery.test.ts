import { expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { AutoRun } from '../types'
import { pauseAuto } from './auto'
import { orchestrationRecover, sessionHistoryRecover } from './ipc'
import { recoverState } from './stateRecovery'

vi.mock('./auto', () => ({ pauseAuto: vi.fn() }))
vi.mock('./ipc', () => ({ orchestrationRecover: vi.fn(), sessionHistoryRecover: vi.fn() }))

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
