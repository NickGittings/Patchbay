import { settledSessions } from '../lib/settledSessions'
import { describeTerminal, statusTitle, terminalStatus } from '../lib/display'
import { presetLabel, recordedModel, useAgentModels } from '../lib/agentModels'
import { useStore } from '../store'
import { plannerSessionId, type TerminalSpec } from '../types'
import Menu, { MenuItem } from './Menu'

/** The Plan view's planner switcher: the shown planner as a pill, every planner preset in its menu. */
export default function PlannerPicker({
  terminals,
  activeId,
  task,
  onPick,
}: {
  terminals: TerminalSpec[]
  activeId: string
  task: string | null
  onPick: (id: string) => void
}) {
  const projectId = useStore((s) => s.project?.id)
  const sessions = useStore((s) => settledSessions(s.sessions))
  const records = useStore((s) => s.sessionRecords)
  useAgentModels()
  const statusOf = (t: TerminalSpec) =>
    terminalStatus(t.kind, sessions[plannerSessionId(t.id, projectId, task)])
  // A running planner keeps the model it launched with, whatever Settings says now.
  const labelOf = (t: TerminalSpec) => {
    const sid = plannerSessionId(t.id, projectId, task)
    const record = sessions[sid]?.running ? records.find((r) => r.id === sid) : undefined
    if (!record) return presetLabel(t, 'plan')
    const model = recordedModel(record.metadata)
    return model ? `${t.name} · ${model}` : t.name
  }
  const active = terminals.find((t) => t.id === activeId) ?? terminals[0]
  if (!active) return null
  const activeStatus = statusOf(active)
  // Planners not shown that want the user, so the collapsed pill still says so.
  const others = terminals.filter((t) => t.id !== active.id && statusOf(t).attention > 0)
  const attention = others.length
    ? `${others.map((t) => t.name).join(', ')} ${others.length === 1 ? 'needs' : 'need'} attention`
    : ''
  const title = [statusTitle(activeStatus, describeTerminal(active)), attention]
    .filter(Boolean)
    .join('\n')
  return (
    <Menu
      className="planner-picker"
      triggerClassName={`planner-picker-pill health-${activeStatus.health}`}
      listClassName="planner-picker-menu"
      title="Switch planner"
      triggerLabel={`Planner: ${active.name}${attention ? `; ${attention}` : ''}`}
      portal
      label={
        <span className="planner-picker-label" title={title}>
          <span className="status-dot" />
          <span className="planner-picker-name">{labelOf(active)}</span>
          {attention && <span className="planner-picker-attention" aria-hidden />}
        </span>
      }
    >
      {terminals.map((t) => {
        const status = statusOf(t)
        return (
          <MenuItem
            key={t.id}
            radio
            checked={t.id === active.id}
            className={`menu-item planner-picker-option health-${status.health}`}
            title={statusTitle(status, describeTerminal(t))}
            onClick={() => onPick(t.id)}
          >
            <span className="status-dot" />
            <span className="planner-picker-name">{labelOf(t)}</span>
          </MenuItem>
        )
      })}
    </Menu>
  )
}
