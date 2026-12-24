import LimitNotice from './LimitNotice'
import ProviderRunsPanel from './ProviderRunsPanel'
import { retainedTerminal, taskTerminals } from '../lib/taskTerminals'
import { useStore } from '../store'
import { parseSessionId } from '../types'
import EmptyState from './EmptyState'
import TaskTerminals from './TaskTerminals'
import { ActivityStatus, RunSelect } from './tasks/TaskActivityPanel'
import TaskActions from './tasks/TaskActions'

export default function ImplementationView() {
  const sessions = useStore((s) => s.sessions)
  const nodes = useStore((s) => s.nodes)
  const projectId = useStore((s) => s.project?.id) ?? ''
  const rootTerminals = useStore((s) => s.rootTerminals)
  const componentTerminals = useStore((s) => s.componentTerminals)
  const runtimes = useStore((s) => s.runtimeTerminals)
  const task = useStore((s) => s.activeTask)
  const kept = useStore((s) => s.keptTerminals)
  const revealed = useStore((s) => s.revealed)
  const entries = taskTerminals(
    { rootTerminals, componentTerminals },
    nodes,
    runtimes,
    projectId,
    task,
    sessions,
    kept,
  )
  if (revealed && !entries.some((e) => e.sid === revealed.sid)) {
    const node = nodes.find((n) => n.id === revealed.componentId)
    const terminal = node?.data.terminals.find(
      (t) => t.id === parseSessionId(revealed.sid).terminalId,
    )
    if (node && terminal)
      entries.push({ componentId: node.id, label: node.data.name, terminal, sid: revealed.sid })
    else if (runtimes[revealed.sid])
      entries.push(retainedTerminal(revealed.sid, runtimes[revealed.sid], nodes))
  }
  return (
    <div className="workspace implementation-view">
      <div className="task-controls row">
        <RunSelect />
        <span className="spacer" />
        <TaskActions />
      </div>
      <LimitNotice stages={['build']} />
      <ActivityStatus />
      <ProviderRunsPanel kind="implementation" />
      <div className="implementation-terminals">
        {entries.length ? (
          <TaskTerminals key={`${projectId}/${task}`} entries={entries} />
        ) : (
          <EmptyState icon="›_" title="No terminals in this task">
            Start an agent or add a terminal above.
          </EmptyState>
        )}
      </div>
    </div>
  )
}
