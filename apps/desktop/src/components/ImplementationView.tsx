import { settledSessions } from '../lib/settledSessions'
import LimitNotice from './LimitNotice'
import ProviderRunsPanel from './ProviderRunsPanel'
import { foldsTile, retainedTerminal, taskTerminals } from '../lib/taskTerminals'
import { BUILD_PANEL_ID, buildTabId, entryTab } from '../lib/buildTabs'
import { useStore } from '../store'
import { parseSessionId } from '../types'
import BuildTabs from './BuildTabs'
import TaskTerminals from './TaskTerminals'
import { ActivityStatus } from './tasks/TaskActivityPanel'

export default function ImplementationView() {
  const sessions = useStore((s) => settledSessions(s.sessions))
  const nodes = useStore((s) => s.nodes)
  const projectId = useStore((s) => s.project?.id) ?? ''
  const rootTerminals = useStore((s) => s.rootTerminals)
  const componentTerminals = useStore((s) => s.componentTerminals)
  const runtimes = useStore((s) => s.runtimeTerminals)
  const task = useStore((s) => s.activeTask)
  const kept = useStore((s) => s.keptTerminals)
  const revealed = useStore((s) => s.revealed)
  const tab = useStore((s) => s.buildTab)
  const pins = useStore((s) => s.buildPins)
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
  const active = useStore((s) => s.activeSession)
  const maximized = useStore((s) => s.maximizedTerminal)
  const expanded = useStore((s) => s.expandedTerminals)
  const tabbed = entries.map((e) => ({
    ...e,
    folded: foldsTile(e, sessions[e.sid], active, maximized, pins, expanded),
    tab: pins[e.sid] ?? entryTab(e, nodes),
  }))
  return (
    <div className="workspace implementation-view">
      <BuildTabs entries={tabbed.filter((e) => !e.folded)} />
      <LimitNotice stages={['build']} />
      <ActivityStatus />
      <ProviderRunsPanel kind="implementation" />
      <div
        className="implementation-terminals"
        id={BUILD_PANEL_ID}
        role="tabpanel"
        aria-labelledby={buildTabId(tab)}
      >
        <TaskTerminals key={`${projectId}/${task}`} entries={tabbed} tab={tab} />
      </div>
    </div>
  )
}
