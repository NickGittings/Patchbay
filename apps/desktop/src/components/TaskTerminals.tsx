import { useState, type CSSProperties } from 'react'
import { chatIdentity, namedBuilder } from '../lib/chatIdentity'
import { useChatTeams } from '../lib/chatTeams'
import { describeTerminal, statusTitle, terminalStatus } from '../lib/display'
import { openComponentWindow } from '../lib/windows'
import { removeTaskTerminal } from '../lib/sessions'
import { tileLabel, type TaskTerminal } from '../lib/taskTerminals'
import { MAP_SCOPE, parseSessionId, TASK_ROOT_SCOPE } from '../types'
import { useStore } from '../store'
import StatusLabel from './status/StatusLabel'
import TerminalPane from './TerminalPane'
import TerminalControl from './TerminalControl'
import { confirmAction } from '../lib/confirm'
import { editTerminal } from '../lib/presetLinks'
import { TILES_TRANSITIONING, tileTransitionName, transitionPanels } from '../lib/panelTransition'
import RailIcon from './RailIcon'

export default function TaskTerminals({ entries }: { entries: TaskTerminal[] }) {
  const sessions = useStore((s) => s.sessions)
  const records = useStore((s) => s.sessionRecords)
  const maximized = useStore((s) => s.maximizedTerminal)
  const hasMaximized = entries.some((e) => e.sid === maximized)
  const focused = useStore((s) => s.activeSession)
  const teams = useChatTeams((s) => s.teams)
  const runs = useChatTeams((s) => s.runs)
  const [editing, setEditing] = useState<string | null>(null)
  const tile = (entry: TaskTerminal) => {
    const { terminal, sid, componentId, label } = entry
    const { task, projectId } = parseSessionId(sid)
    const session = sessions[sid]
    const status = terminalStatus(terminal.kind, session)
    const s = useStore.getState()
    const record = records.find((r) => r.id === sid)
    const owner = record?.metadata.projectId ?? ''
    const identity = record && chatIdentity(record, teams[owner], runs[owner])
    const role =
      identity && (identity.roleKey === 'lead' || namedBuilder(record, identity.roleKey))
        ? identity.role
        : undefined
    const prefix = tileLabel(entry, record, role)
    // Detection runs for the project, so closing its tile reaches every worktree.
    const project = componentId === MAP_SCOPE
    return (
      <section
        className={`terminal-tile health-${status.health} ${focused === sid ? 'focused' : ''} ${maximized === sid ? 'maximized' : ''}`}
        data-component={componentId}
        data-session={sid}
        key={sid}
        // Behind a maximized tile the rest stay mounted, so restoring shows their output at once.
        hidden={hasMaximized && maximized !== sid}
        style={{ '--tile-name': tileTransitionName(sid) } as CSSProperties}
        onFocusCapture={() => useStore.getState().setActiveSession(sid)}
      >
        <div className="terminal-tile-header">
          <span className="status-dot" title={statusTitle(status)} />
          {prefix && <span className="hint">{prefix} ›</span>}
          <strong title={describeTerminal(terminal)}>{terminal.name}</strong>
          <span className="spacer" />
          <StatusLabel status={status} />
          <TerminalControl
            kind={terminal.kind}
            componentId={componentId}
            terminalId={terminal.id}
            sid={sid}
            session={session}
            task={task}
            projectId={projectId}
          />
          <button
            className="tile-icon"
            aria-pressed={maximized === sid}
            aria-label={
              maximized === sid ? `Restore ${terminal.name}` : `Maximize ${terminal.name}`
            }
            title={maximized === sid ? 'Restore' : 'Maximize'}
            onClick={() =>
              transitionPanels(
                () => s.setMaximizedTerminal(maximized === sid ? null : sid),
                TILES_TRANSITIONING,
              )
            }
          >
            <RailIcon name={maximized === sid ? 'restore' : 'maximize'} size={14} />
          </button>
          {label && (
            <button
              className="tile-icon group-popout"
              aria-label={`Open ${label} in its own window`}
              title="Open in its own window"
              onClick={() => void openComponentWindow(componentId, label)}
            >
              <RailIcon name="popout" size={14} />
            </button>
          )}
          {!entry.retained && (
            <button
              className="tile-icon"
              aria-pressed={editing === sid}
              title="Configure terminal command"
              aria-label={`Configure ${terminal.name} command`}
              onClick={() => setEditing(editing === sid ? null : sid)}
            >
              <RailIcon name="settings" size={14} />
            </button>
          )}
          <button
            className="tile-icon"
            aria-label={`Remove ${terminal.name}`}
            title={
              project ? 'Close (detection runs for the whole project)' : 'Remove from this task'
            }
            onClick={async () => {
              if (
                session?.running &&
                !(await confirmAction(
                  project
                    ? {
                        title: `Stop ${terminal.name}`,
                        message: `${terminal.name} runs for the whole project. Stop it in every worktree?`,
                        confirmLabel: 'Stop detection',
                      }
                    : {
                        title: `Remove ${terminal.name}`,
                        message: `Stop ${terminal.name} and remove it from this task?`,
                        confirmLabel: 'Stop and remove',
                      },
                ))
              )
                return
              void removeTaskTerminal(componentId, terminal.id, sid)
            }}
          >
            <RailIcon name="close" size={14} />
          </button>
        </div>
        {editing === sid && (
          <div className="row terminal-command-edit">
            <label className="grow">
              Command
              <input
                disabled={!!session?.running}
                value={terminal.command}
                onChange={(e) => {
                  const s = useStore.getState()
                  if (componentId === TASK_ROOT_SCOPE)
                    useStore.setState({
                      rootTerminals: s.rootTerminals.map((t) =>
                        t.id === terminal.id ? editTerminal(t, { command: e.target.value }) : t,
                      ),
                    })
                  else s.updateTerminal(componentId, terminal.id, { command: e.target.value })
                }}
              />
            </label>
            <button onClick={() => setEditing(null)}>Done</button>
          </div>
        )}
        <TerminalPane
          componentId={componentId}
          terminal={terminal}
          task={task}
          focus={focused === sid}
          existingSessionId={entry.retained ? sid : undefined}
        />
      </section>
    )
  }
  return (
    <div className={`terminal-grid task-terminal-grid ${hasMaximized ? 'has-maximized' : ''}`}>
      {entries.map(tile)}
    </div>
  )
}
