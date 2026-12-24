import { useStore } from '../store'
import { PLAN_SCOPE, plannerChatTask, type TerminalSpec } from '../types'
import { restartTerminal, startTerminal } from './sessions'
import { recordPlannerStart } from './stageRecord'

export function launchFromControl(
  kind: TerminalSpec['kind'],
  componentId: string,
  terminalId: string,
  existing: boolean,
  task: string | null,
  owner?: string,
) {
  const planner = componentId === PLAN_SCOPE && kind === 'agent'
  const scope = planner ? plannerChatTask(task) : task
  const launch = planner && existing ? restartTerminal : startTerminal
  const origin = useStore.getState().chatMode ? 'chat' : 'manual'
  return launch(componentId, terminalId, scope, owner).then((requestId) => {
    if (requestId && planner) recordPlannerStart(owner, scope, terminalId, requestId, { origin })
  })
}
