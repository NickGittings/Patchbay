import { projectStateOf, useStore } from '../store'
import type { Choice } from '../types'
import { pauseAuto } from './auto'
import { unfinished } from './autoSettings'
import { autoRuns } from './autoState'
import { orchestrationRecover, sessionHistoryRecover } from './ipc'

export async function recoverState(choice: Choice, projectId?: string) {
  const pauses = []
  for (const id of projectId ? [projectId] : useStore.getState().projectOrder) {
    const project = projectStateOf(id)
    if (!project) continue
    for (const { task, run } of autoRuns(project)) {
      if (projectId && !run.scanRound && !run.implementationRun && !run.implementationLaunch)
        continue
      if (
        !unfinished(run.status) ||
        (run.status === 'paused' && !run.restartPending && !run.resumeTrigger)
      )
        continue
      pauses.push(pauseAuto(id, task, 'Review recovered state before continuing.', 'needsUser'))
    }
  }
  await Promise.all(pauses)
  return projectId ? orchestrationRecover(projectId, choice) : sessionHistoryRecover(choice)
}
