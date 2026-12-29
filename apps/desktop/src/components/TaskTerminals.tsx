import { useShallow } from 'zustand/react/shallow'
import FinishedTerminals from './FinishedTerminals'
import DiscardTerminalsDialog from './DiscardTerminalsDialog'
import { terminalSeen } from '../lib/ipc'
import { isAutoOwned, isUnknownProtection, sessionProtection } from '../lib/sessionProtection'
import { taskRuns } from '../lib/chatTeams'
import { settledSessions } from '../lib/settledSessions'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { chatIdentity, namedByRole } from '../lib/chatIdentity'
import { useChatTeams } from '../lib/chatTeams'
import { describeTerminal, statusTitle, terminalStatus } from '../lib/display'
import { openComponentWindow } from '../lib/windows'
import { removeTaskTerminal } from '../lib/sessions'
import { finished, tileLabel, type TaskTerminal } from '../lib/taskTerminals'
import { BUILD_TABS, type BuildTab, type BuildTileTab } from '../lib/buildTabs'
import { MAP_SCOPE, parseSessionId, TASK_ROOT_SCOPE } from '../types'
import { useStore } from '../store'
import EmptyState from './EmptyState'
import StatusLabel from './status/StatusLabel'
import TerminalPane from './TerminalPane'
import TerminalControl from './TerminalControl'
import { confirmAction } from '../lib/confirm'
import { editTerminal } from '../lib/presetLinks'
import { TILES_TRANSITIONING, tileTransitionName, transitionPanels } from '../lib/panelTransition'
import RailIcon from './RailIcon'

export interface TabbedTerminal extends TaskTerminal {
  folded: boolean
  tab: BuildTileTab
}

/**
 * Build's tiles. Those outside `tab` stay mounted but hidden, like the ones behind a maximized
 * tile, so switching tabs shows their output at once.
 */
export default function TaskTerminals({
  entries,
  tab,
}: {
  entries: TabbedTerminal[]
  tab: BuildTab
}) {
  const sessions = useStore((s) => settledSessions(s.sessions))
  const records = useStore((s) => s.sessionRecords)
  const maximized = useStore((s) => s.maximizedTerminal)
  const focused = useStore((s) => s.activeSession)
  const coordination = useChatTeams()
  const [editing, setEditing] = useState<string[]>([])
  const previousUnseen = useRef<string[]>([])
  const taskId = useStore((s) => s.activeTask)
  const pins = useStore((s) => s.buildPins)
  const inTab = (e: TabbedTerminal) => tab === 'all' || e.tab === tab
  const hasMaximized = entries.some((e) => e.sid === maximized && inTab(e))
  const [discard, setDiscard] = useState<TabbedTerminal[]>()
  const done = entries.filter((e) => finished(sessions[e.sid]))
  const unseenKey = done
    .filter((e) => terminalStatus(e.terminal.kind, sessions[e.sid]).unseenSince)
    .map((e) => e.sid)
    .join('\n')
  useEffect(() => {
    const unseen = unseenKey ? unseenKey.split('\n') : []
    for (const id of unseen)
      if (!previousUnseen.current.includes(id)) useStore.getState().expandTerminalTile(id)
    previousUnseen.current = unseen
  }, [unseenKey])
  const tileState = useStore(
    useShallow((s) => {
      const out: Record<string, string> = {}
      for (const entry of entries) {
        const { sid, componentId, terminal } = entry
        const { task, projectId } = parseSessionId(sid)
        const record = records.find((r) => r.id === sid)
        const candidate = record ?? {
          id: sid,
          metadata: { projectId, componentId, task, kind: terminal.kind },
        }
        const p = sessionProtection(candidate, s)
        const auto = p?.kind === 'auto' || isAutoOwned(candidate, s)
        const saved = s.nodes.some(
          (n) => n.id === componentId && n.data.terminals.some((t) => t.id === terminal.id),
        )
        out[sid] = [p?.kind ?? '', p?.reason ?? '', auto ? '1' : '0', saved ? '1' : '0'].join('\0')
      }
      return out
    }),
  )
  const empty = !entries.some(inTab) && BUILD_TABS.find((t) => t.id === tab)
  // A tile keeps its tab from the first edit of its command until Done, a start or a reveal.
  const finishEditing = (sid: string) => {
    useStore.getState().releaseBuildTile(sid)
    setEditing((open) => open.filter((id) => id !== sid))
  }
  useEffect(() => {
    for (const sid of Object.keys(pins))
      if (sessions[sid]?.running) useStore.getState().releaseBuildTile(sid)
  }, [pins, sessions])
  // Leaving Build or the worktree closes its editors.
  useEffect(
    () => () => {
      previousUnseen.current = []
      useStore.setState({ buildPins: {}, expandedTerminals: [], collapsedTerminals: [] })
    },
    [],
  )
  const tile = (entry: TabbedTerminal) => {
    const { terminal, sid, componentId, label } = entry
    const { task, projectId } = parseSessionId(sid)
    const session = sessions[sid]
    const status = terminalStatus(terminal.kind, session)
    const s = useStore.getState()
    const record = records.find((r) => r.id === sid)
    const owner = record?.metadata.projectId ?? ''
    const identity =
      record && chatIdentity(record, coordination.teams[owner], taskRuns(owner, coordination))
    const role =
      identity && (identity.roleKey === 'lead' || namedByRole(record, identity.roleKey))
        ? identity.role
        : undefined
    const prefix = tileLabel(entry, record, role)
    // Detection runs for the project, so closing its tile reaches every worktree.
    const project = componentId === MAP_SCOPE
    const exited = finished(session)
    const [kind = '', reason = '', autoFlag = '0', savedFlag = '0'] = (tileState[sid] ?? '').split(
      '\0',
    )
    const protection = kind ? { kind, reason } : null
    const autoOwned = autoFlag === '1'
    const saved = savedFlag === '1'
    const protectedDismissible =
      exited && !!protection && !autoOwned && !isUnknownProtection(protection)
    const canDismiss = protectedDismissible || (exited && saved && !protection && !autoOwned)
    const warning = protection
      ? 'Its record will be kept. ' + protection.reason
      : saved
        ? 'Its record stays with the map terminal.'
        : 'Output and the option to resume will be lost.'
    return (
      <section
        className={`terminal-tile health-${status.health} ${focused === sid ? 'focused' : ''} ${maximized === sid ? 'maximized' : ''}`}
        data-component={componentId}
        data-session={sid}
        key={sid}
        hidden={!inTab(entry) || (hasMaximized && maximized !== sid)}
        style={{ '--tile-name': tileTransitionName(sid) } as CSSProperties}
        onClickCapture={() => useStore.getState().setActiveSession(sid)}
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
              aria-pressed={editing.includes(sid)}
              title="Configure terminal command"
              aria-label={`Configure ${terminal.name} command`}
              onClick={() =>
                editing.includes(sid) ? finishEditing(sid) : setEditing([...editing, sid])
              }
            >
              <RailIcon name="settings" size={14} />
            </button>
          )}
          {canDismiss && (
            <button
              title={
                protection
                  ? 'Dismiss from Build — its record is kept. ' + protection.reason
                  : 'Dismiss from Build — its record stays with the map terminal.'
              }
              onClick={() => {
                setEditing((open) => open.filter((id) => id !== sid))
                void removeTaskTerminal(componentId, terminal.id, sid, {
                  protected: !!protection,
                  autoOwned,
                })
              }}
            >
              Dismiss
            </button>
          )}
          {exited && !protectedDismissible && (
            <button disabled={!record} onClick={() => setDiscard([entry])}>
              Discard…
            </button>
          )}
          <button
            className="tile-icon"
            disabled={session?.disconnected}
            aria-label={exited ? `Collapse ${terminal.name}` : `Remove ${terminal.name}`}
            title={
              exited
                ? 'Collapse'
                : project
                  ? 'Close (detection runs for the whole project)'
                  : 'Remove from this task'
            }
            onClick={async () => {
              if (exited) {
                void terminalSeen(sid).catch((e) =>
                  useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
                )
                setEditing((open) => open.filter((id) => id !== sid))
                s.collapseTerminalTile(sid)
                return
              }
              const shown = session?.running ? { protected: !!protection, autoOwned } : undefined
              if (
                shown &&
                !(await confirmAction(
                  project
                    ? {
                        title: `Stop ${terminal.name}`,
                        message: `${terminal.name} runs for the whole project. Stop it in every worktree? ${warning}`,
                        confirmLabel: 'Stop detection',
                      }
                    : autoOwned
                      ? {
                          title: `Stop ${terminal.name}?`,
                          message: 'Its terminal and record will be kept. Auto is still using it.',
                          confirmLabel: 'Stop',
                        }
                      : {
                          title: `Remove ${terminal.name}`,
                          message: `Stop ${terminal.name} and remove it from this task? ${warning}`,
                          confirmLabel: 'Stop and remove',
                        },
                ))
              )
                return
              setEditing((open) => open.filter((id) => id !== sid))
              void removeTaskTerminal(componentId, terminal.id, sid, shown)
            }}
          >
            <RailIcon name="close" size={14} />
          </button>
        </div>
        {editing.includes(sid) && (
          <div className="row terminal-command-edit">
            <label className="grow">
              Command
              <input
                disabled={!!session?.running}
                value={terminal.command}
                onChange={(e) => {
                  const s = useStore.getState()
                  if (!(sid in s.buildPins)) s.pinBuildTile(sid, entry.tab)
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
            <button onClick={() => finishEditing(sid)}>Done</button>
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
    <>
      {empty && (
        <EmptyState icon="›_" title={empty.title}>
          {empty.empty}
        </EmptyState>
      )}
      <div
        className={`terminal-grid task-terminal-grid ${hasMaximized ? 'has-maximized' : ''}`}
        hidden={!!empty}
      >
        {entries.filter((e) => !e.folded).map(tile)}
      </div>
      {!hasMaximized && (
        <FinishedTerminals
          entries={entries.filter((e) => inTab(e) && e.folded)}
          onDiscard={() =>
            setDiscard(
              entries.filter((e) => {
                const session = sessions[e.sid]
                return (
                  (e.componentId === MAP_SCOPE || parseSessionId(e.sid).task === taskId) &&
                  (finished(session) || !!session?.running || !!session?.disconnected)
                )
              }),
            )
          }
        />
      )}
      {discard && (
        <DiscardTerminalsDialog entries={discard} onClose={() => setDiscard(undefined)} />
      )}
    </>
  )
}
