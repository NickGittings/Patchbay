import { useState } from 'react'
import { reviewWorktreeBusy } from '../../lib/reviewAgents'
import WorkFeedback from '../WorkFeedback'
import { autoBlocker, workError } from '../../lib/workBlocker'
import { launchFix, taskOfWorktree } from '../../lib/launchStage'
import { useStore } from '../../store'
import type { ReviewFindings, SessionRecord } from '../../types'
import { fixRefusal } from '../../lib/reviewGate'
import { assigned } from '../../lib/agentRoles'
import { chooseFix, continueReview, describeFix } from '../../lib/fixOwner'

/**
 * Fix for a review session's findings, once no reviewer still writes: "Fix in Build →" in Review,
 * which follows the fix agent there.
 */
export default function FixFindingsButton({
  record,
  findings,
  primary = false,
}: {
  record: SessionRecord
  /** The reviewed branch's saved findings, which say whether anything is left to fix. */
  findings: ReviewFindings | null | undefined
  /** Fixing is the worktree's next step. */
  primary?: boolean
}) {
  const refused = fixRefusal(findings)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<{ id: string; error: Error }>()
  const blocker = () =>
    autoBlocker(
      record.metadata.projectId,
      taskOfWorktree({ path: record.spec.cwd }, record.metadata.projectId),
    )
  const blocked = useStore(() => blocker()?.message)
  const problem = (blocked && blocker()) || (error?.id === record.id ? error.error : undefined)
  // Any review still writing to this worktree's findings, not only this one.
  const reviewing = useStore((s) =>
    reviewWorktreeBusy(s.sessionRecords, s.sessions, record.spec.cwd),
  )
  const plan = useStore((s) =>
    describeFix(
      chooseFix({
        anchor: record,
        records: s.sessionRecords,
        findings,
        devices: s.devices,
        chosen: assigned(s.devices, s.agentRoles, 'fix')[0],
        continues: continueReview(s.workspaceSettings),
      }),
      continueReview(s.workspaceSettings),
    ),
  )
  return (
    <>
      <button
        className={primary ? 'primary' : undefined}
        disabled={starting || reviewing || !!refused || !!blocked}
        title={
          reviewing
            ? 'Wait for the review to finish (or exit the reviewer); findings may still be partial'
            : refused
              ? refused
              : plan
        }
        onClick={() => {
          setStarting(true)
          setError(undefined)
          void launchFix('manual', record, 'follow')
            .catch((e) => setError({ id: record.id, error: workError(e) }))
            .finally(() => setStarting(false))
        }}
      >
        {starting ? 'Starting…' : 'Fix in Build →'}
      </button>
      {problem && <WorkFeedback error={problem} />}
      {reviewing && !blocked && (
        <p role="status">Wait for the current review to finish before fixing its findings.</p>
      )}
    </>
  )
}
