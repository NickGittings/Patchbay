import { useStore } from '../store'
import { PLAN_SCOPE, plannerChatTask, plannerSessionId, type TerminalSpec } from '../types'
import { restartTerminal, startTerminal } from './sessions'
import { recordPlannerStart } from './stageRecord'

/** The worktree a session's recorded task names; a main planner's record has its own sentinel. */
export const controlTask = (componentId: string, task: string | null) =>
  componentId === PLAN_SCOPE ? plannerChatTask(task) : task

/** ▶ Start, or ▶ Restart of `existing`, the stopped session it shows. Only planners resume. */
export function launchFromControl(
  kind: TerminalSpec['kind'],
  componentId: string,
  terminalId: string,
  existing: string | undefined,
  task: string | null,
  owner?: string,
) {
  const planner = componentId === PLAN_SCOPE && kind === 'agent'
  const scope = controlTask(componentId, task)
  const s = useStore.getState()
  // A planner from before each worktree had its own runs under an id no launch uses any more.
  const legacy = planner && !!existing && existing !== plannerSessionId(terminalId, owner, scope)
  if (legacy)
    s.setMessage(
      'This planner predates worktree plans, so Restart starts the worktree’s own planner. To continue the earlier conversation, choose Resume in its Sessions menu.',
    )
  const launch = planner && existing && !legacy ? restartTerminal : startTerminal
  const origin = s.chatMode ? 'chat' : 'manual'
  return launch(componentId, terminalId, scope, owner).then((requestId) => {
    if (requestId && planner) recordPlannerStart(owner, scope, terminalId, requestId, { origin })
  })
}
