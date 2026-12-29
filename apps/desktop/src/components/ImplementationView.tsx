import { useEffect, useState } from 'react'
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

/** Holds the active tile ID across pointer interactions so a click never reflows under the cursor. */
function useFoldActive() {
  const [active, setActive] = useState(() => useStore.getState().activeSession)
  useEffect(() => {
    let pointerDown = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const sync = () => {
      const next = useStore.getState().activeSession
      setActive((current) => (current === next ? current : next))
    }
    const release = () => {
      timer = undefined
      if (!pointerDown) return
      pointerDown = false
      sync()
    }
    const down = () => {
      clearTimeout(timer)
      pointerDown = true
    }
    const up = () => {
      clearTimeout(timer)
      timer = setTimeout(release, 0)
    }
    const blur = () => {
      clearTimeout(timer)
      release()
    }
    const unsubscribe = useStore.subscribe(() => {
      if (!pointerDown) sync()
    })
    sync()
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    window.addEventListener('blur', blur)
    return () => {
      clearTimeout(timer)
      unsubscribe()
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
      window.removeEventListener('blur', blur)
    }
  }, [])
  return active
}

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
  const active = useFoldActive()
  const maximized = useStore((s) => s.maximizedTerminal)
  const expanded = useStore((s) => s.expandedTerminals)
  const collapsed = useStore((s) => s.collapsedTerminals)
  const tabbed = entries.map((e) => ({
    ...e,
    folded: foldsTile(e, sessions[e.sid], active, maximized, pins, expanded, collapsed),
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
