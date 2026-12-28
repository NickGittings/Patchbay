import { settledSessions } from '../lib/settledSessions'
import { useFixSelection } from '../lib/fixSelection'
import { useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { statusTitle, terminalStatus } from '../lib/display'
import { terminalStop } from '../lib/ipc'
import { reviewAgentRecords, reviewWorktreeBusy } from '../lib/reviewAgents'

import { useStore } from '../store'
import { REVIEW_SCOPE, type SessionRecord, type TerminalSpec } from '../types'
import { useReviewFindings, type LoadedFindings } from '../lib/useReviewFindings'
import TerminalPane from './TerminalPane'
import StatusLabel from './status/StatusLabel'
import FindingsPanel, { type FindingsStatus } from './findings/FindingsPanel'
import FixFindingsButton from './findings/FixFindingsButton'

export default function ReviewAgentPanel({
  selected,
  select,
  hide,
  sourceBranch,
  sourceFindings,
  sourceStatus,
  openFindings,
}: {
  selected: SessionRecord
  select: (sid: string) => void
  hide: () => void
  /** Review already polls the source branch's findings; reuse them for that branch. */
  sourceBranch?: string | null
  sourceFindings?: LoadedFindings
  sourceStatus?: FindingsStatus
  /** Show the source branch's findings in Review's main pane. */
  openFindings?: () => void
}) {
  const records = useStore(
    useShallow((s) => reviewAgentRecords(s.sessionRecords, selected.metadata.projectId)),
  )
  const session = useStore((s) => settledSessions(s.sessions)[selected.id])
  const status = terminalStatus('agent', session)
  const isReview = selected.metadata.componentId === REVIEW_SCOPE
  const [findings, setFindings] = useState(false)
  const branch = selected.metadata.branch ?? undefined
  const shared = !!branch && branch === sourceBranch
  // Any review still writing to this worktree's findings, not only the selected one.
  const reviewing = useStore((s) =>
    reviewWorktreeBusy(s.sessionRecords, s.sessions, selected.spec.cwd),
  )
  // Interactive reviewers write findings without exiting, so poll while one is busy (and while the
  // findings are open); settling re-reads at once, for the fix handoff.
  const own = useReviewFindings(
    selected.metadata.projectId,
    isReview && !shared ? branch : undefined,
    findings || reviewing,
    reviewing,
  )
  const loaded = shared ? sourceFindings : own
  const fixSelection = useFixSelection(
    selected.metadata.projectId,
    branch,
    loaded?.findings?.reviewedHead,
    loaded?.findings?.round,
  )
  const [stopping, setStopping] = useState(false)
  const terminal: TerminalSpec = {
    id: selected.metadata.terminalId,
    name: selected.metadata.name,
    kind: 'agent',
    command: selected.spec.command,
    device: selected.metadata.device ?? undefined,
  }
  return (
    <section
      className="review-merge-terminal"
      aria-label={isReview ? 'Review agent terminal' : 'Merge agent terminal'}
      data-session={selected.id}
    >
      <header className={`terminal-tile-header health-${status.health}`}>
        <span className="status-dot" title={statusTitle(status)} />
        <strong>{isReview ? 'Review agent' : 'Merge agent'}</strong>
        <select
          aria-label="Agent session"
          title={selected.spec.cwd}
          value={selected.id}
          onChange={(e) => select(e.target.value)}
        >
          {records.map((r) => (
            <option key={r.id} value={r.id}>
              {r.metadata.name} · {r.spec.cwd}
            </option>
          ))}
        </select>
        <StatusLabel status={status} />
        <span className="spacer" />
        {isReview && branch && <FixFindingsButton record={selected} findings={loaded?.findings} />}
        {isReview && shared && openFindings && (
          <button onClick={openFindings} title="Show these findings beside the changes">
            Open in Review
          </button>
        )}
        {isReview && (
          <button aria-pressed={findings} onClick={() => setFindings(!findings)}>
            Findings
          </button>
        )}
        {session?.running && (
          <button
            disabled={stopping}
            onClick={() => {
              setStopping(true)
              void terminalStop(selected.id)
                .catch((e) =>
                  useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
                )
                .finally(() => setStopping(false))
            }}
          >
            {stopping ? 'Stopping…' : '■ Stop'}
          </button>
        )}
        <button onClick={hide} title="Hide panel; the agent keeps running">
          Hide
        </button>
      </header>
      {fixSelection.error && (
        <div role="alert">
          Fix selection error — {fixSelection.error}{' '}
          <button onClick={fixSelection.retry}>Retry</button>
        </div>
      )}
      {isReview && findings && (
        <FindingsPanel
          selectionControls={
            loaded?.findings?.reviewedHead && fixSelection.loaded
              ? {
                  selection: fixSelection.selection,
                  onChangeChoice: fixSelection.setFindingChoice,
                  onDeleteComment: fixSelection.deleteComment,
                  onReset: fixSelection.resetSelection,
                }
              : undefined
          }
          loaded={loaded}
          status={shared ? sourceStatus : undefined}
          branch={branch}
        />
      )}
      {/* Stays mounted while findings show, so toggling never re-hydrates the terminal. */}
      <div className="review-agent-terminal" hidden={isReview && findings}>
        <TerminalPane
          componentId={selected.metadata.componentId}
          terminal={terminal}
          existingSessionId={selected.id}
          task={null}
        />
      </div>
    </section>
  )
}
