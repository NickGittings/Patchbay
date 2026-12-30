import { useStore } from '../store'
import { useClockTick } from '../lib/clock'
import { terminalStatus } from '../lib/display'
import { ago } from '../lib/review'
import { sessionRole } from '../lib/sessionList'
import { useChatTeams } from '../lib/chatTeams'
import { tileLabel, type TaskTerminal } from '../lib/taskTerminals'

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
      {entries.map((entry) => {
        const { sid, terminal, label, componentId } = entry
        const record = records.find((r) => r.id === sid)
        const session = useStore.getState().sessions[sid]
        const status = terminalStatus(terminal.kind, session)
        const role =
          terminal.kind === 'agent'
            ? tileLabel(entry, record, coordination)
            : [
                sessionRole({ componentId, terminalId: terminal.id, kind: terminal.kind }).role,
                label,
              ]
                .filter(Boolean)
                .join(' · ')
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
            {[role, terminal.name, status.label, time && ago(time)].filter(Boolean).join(' · ')}
          </button>
        )
      })}
      <button className="discard-finished" onClick={onDiscard}>
        Discard finished…
      </button>
    </section>
  )
}
