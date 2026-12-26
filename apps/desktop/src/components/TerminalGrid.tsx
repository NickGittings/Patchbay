import { settledSessions } from '../lib/settledSessions'
import { useState, type CSSProperties } from 'react'
import { describeTerminal, statusTitle, terminalStatus } from '../lib/display'
import { useClockTick } from '../lib/clock'
import { useStore } from '../store'
import { sessionId, type TerminalSpec } from '../types'
import StatusLabel from './status/StatusLabel'
import TerminalPane from './TerminalPane'
import TerminalControl from './TerminalControl'
import EmptyState from './EmptyState'
import RailIcon from './RailIcon'
import { confirmAction } from '../lib/confirm'
import { TILES_TRANSITIONING, tileTransitionName, transitionPanels } from '../lib/panelTransition'

/**
 * Shared tiled sessions for the implementation view and component pop-outs.
 * `maximized`/`onMaximize` let a parent showing several grids keep one tile
 * maximized across them.
 */
export default function TerminalGrid({
  componentId,
  terminals,
  maximized: controlled,
  onMaximize,
  onClose,
  emptyMessage = 'Add a dev server, test runner or agent using the “+ Add terminal…” menu above.',
}: {
  componentId: string
  terminals: TerminalSpec[]
  maximized?: string | null
  onMaximize?: (sid: string | null) => void
  onClose?: (terminalId: string) => Promise<boolean>
  emptyMessage?: string
}) {
  const sessions = useStore((s) => settledSessions(s.sessions))
  const task = useStore((s) => s.activeTask)
  const [local, setLocal] = useState<string | null>(null)
  const [closing, setClosing] = useState<string | null>(null)
  const maximized = onMaximize ? (controlled ?? null) : local
  const setMaximized = onMaximize ?? setLocal
  useClockTick()
  const sids = terminals.map((t) => sessionId(componentId, t.id, task))
  const solo = maximized && sids.includes(maximized) ? maximized : null
  return (
    <div className={`terminal-grid ${solo ? 'has-maximized' : ''}`}>
      {terminals.map((terminal, i) => {
        const sid = sids[i]
        const session = sessions[sid]
        const status = terminalStatus(terminal.kind, session)
        return (
          <section
            key={sid}
            className={`terminal-tile health-${status.health} ${solo === sid ? 'maximized' : ''}`}
            // Behind a maximized tile the rest stay mounted, so restoring shows their output at once.
            hidden={!!solo && solo !== sid}
            style={{ '--tile-name': tileTransitionName(sid) } as CSSProperties}
          >
            <div className="terminal-tile-header">
              <span className="status-dot" title={statusTitle(status)} />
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
              />
              <button
                className="tile-icon"
                title={solo ? 'Show all terminals' : 'Maximize this terminal'}
                aria-label={solo ? `Restore ${terminal.name}` : `Maximize ${terminal.name}`}
                aria-pressed={!!solo}
                onClick={() =>
                  transitionPanels(() => setMaximized(solo ? null : sid), TILES_TRANSITIONING)
                }
              >
                <RailIcon name={solo ? 'restore' : 'maximize'} size={14} />
              </button>
              {onClose && (
                <button
                  className="tile-icon terminal-close"
                  title={`Close ${terminal.name}`}
                  aria-label={`Close ${terminal.name}`}
                  disabled={closing !== null}
                  onClick={async () => {
                    if (
                      !(await confirmAction({
                        title: `Remove ${terminal.name}`,
                        message: `Remove ${terminal.name} from the saved map? This stops its processes in every worktree.`,
                        confirmLabel: 'Remove terminal',
                      }))
                    )
                      return
                    setClosing(sid)
                    try {
                      if ((await onClose(terminal.id)) && maximized === sid) setMaximized(null)
                    } finally {
                      setClosing(null)
                    }
                  }}
                >
                  <RailIcon name="close" size={14} />
                </button>
              )}
            </div>
            <TerminalPane componentId={componentId} terminal={terminal} focus={false} />
          </section>
        )
      })}
      {terminals.length === 0 && (
        <EmptyState icon="›_" title="No terminals">
          {emptyMessage}
        </EmptyState>
      )}
    </div>
  )
}
