import { projectStateOf } from '../store'
import { worktreeSetup } from './ipc'

/**
 * Wait for an outcome: ready, skipped, or failed (agents then launch with a warning in their
 * briefing, so a broken setup never blocks them). Never starts or retries on task switch or
 * reconnect.
 */
export async function waitForSetup(
  projectId: string,
  task: string | null | undefined,
  isCancelled: () => boolean = () => false,
) {
  if (!task || !projectStateOf(projectId)?.tasks.find((t) => t.id === task)?.setup) return
  while (!isCancelled()) {
    // What ran, not the edited command the panel offers: launches go by it.
    const setup = await worktreeSetup(projectId, task, 'gate')
    if (
      isCancelled() ||
      !setup ||
      setup.status === 'ready' ||
      setup.status === 'skipped' ||
      setup.status === 'failed'
    )
      return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}
