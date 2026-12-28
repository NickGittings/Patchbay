import { notifyUser } from './notifications'
import { logSimple } from './simpleActions'
import type { SimpleStage } from './simple'

/** Tell the user about usage handling nobody clicked, under their usage-limit preference. */
export function notifyUsage(message: string) {
  void notifyUser('usageLimits', { message, kind: 'warning', heading: 'Usage limit' })
}

/** Record a switch in its worktree's timeline, and announce one that was automatic. */
export function recordSwitch(
  projectId: string,
  task: string | null,
  stage: SimpleStage,
  text: string,
  automatic: boolean,
) {
  logSimple(projectId, task, { kind: 'action', action: 'handoff', stage, text })
  if (automatic) notifyUsage(text)
}
