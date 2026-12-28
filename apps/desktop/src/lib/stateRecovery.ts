import { forgetCoordination } from './chatRevisions'
import { projectStateOf, useStore } from '../store'
import type { Choice } from '../types'
import { pauseAuto } from './auto'
import { unfinished } from './autoSettings'
import { autoRuns } from './autoState'
import { orchestrationDamage, orchestrationRecover, sessionHistoryRecover } from './ipc'

/** Open projects in the same repository read the same coordination file. */
async function sharing(projectId: string) {
  const file = (await orchestrationDamage(projectId))?.file
  const others = useStore.getState().projectOrder.filter((id) => file && id !== projectId)
  const files = await Promise.all(others.map((id) => orchestrationDamage(id).catch(() => null)))
  return [projectId, ...others.filter((_, i) => files[i]?.file === file)]
}

export async function recoverState(choice: Choice, projectId?: string) {
  const affected = projectId ? await sharing(projectId) : useStore.getState().projectOrder
  const pauses = []
  for (const id of affected) {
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
  if (!projectId) return sessionHistoryRecover(choice)
  await orchestrationRecover(projectId, choice)
  forgetCoordination()
  if (choice === 'setAside') affected.forEach(forgetBuilds)
}

/** A fresh store has no provider runs, and Auto can't resume a build whose run is missing. */
function forgetBuilds(projectId: string) {
  const project = projectStateOf(projectId)
  if (!project) return
  for (const { task, run } of autoRuns(project)) {
    if (!unfinished(run.status) || (!run.implementationRun && !run.implementationLaunch)) continue
    useStore.getState().patchTask(projectId, task, {
      auto: {
        ...run,
        implementationRun: undefined,
        implementationLaunch: undefined,
        reason:
          'The coordinated build was set aside. Check for finished work; Resume may build again.',
      },
    })
  }
}
