import { useStore } from '../store'
import { useClockTick } from '../lib/clock'
import { terminalStatus } from '../lib/display'
import { ago } from '../lib/review'
import { sessionRole } from '../lib/sessionList'
import { taskRuns, useChatTeams } from '../lib/chatTeams'
import { chatIdentity } from '../lib/chatIdentity'
import type { TaskTerminal } from '../lib/taskTerminals'

export default function FinishedTerminals({
  entries,
  onDiscard,
}: {
  entries: TaskTerminal[]
  onDiscard: () => void
}) {
  useClockTick()
  const records = useStore((s) => s.sessionRecords)
  const coordination = useChatTeams()
  if (!entries.length) return null
  return (
    <section className="finished-terminals">
      <strong>Finished ({entries.length})</strong>
      {entries.map(({ sid, terminal, label, componentId }) => {
        const record = records.find((r) => r.id === sid)
        const owner = record?.metadata.projectId ?? ''
        const session = useStore.getState().sessions[sid]
        const status = terminalStatus(terminal.kind, session)
        const role =
          record && terminal.kind === 'agent'
            ? chatIdentity(record, coordination.teams[owner], taskRuns(owner, coordination)).role
            : sessionRole({ componentId, terminalId: terminal.id, kind: terminal.kind }).role
        const time = session?.exitedMs ?? session?.startedMs
        return (
          <button
            key={sid}
            data-session={sid}
            title={status.detail}
            onClick={() => {
              const s = useStore.getState()
              s.expandTerminalTile(sid)
              s.setActiveSession(sid)
            }}
          >
            {[role, label, terminal.name, status.label, time && ago(time)]
              .filter(Boolean)
              .join(' · ')}
          </button>
        )
      })}
      <button className="discard-finished" onClick={onDiscard}>
        Discard finished…
      </button>
    </section>
  )
}
