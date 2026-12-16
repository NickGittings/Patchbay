import type { ChatTeam } from '../lib/chatTeams'
import { worktreeLabel } from '../lib/workBlocker'
import Dialog from './Dialog'

/** Shared confirmation dialog for ending Chat coordination from either Chat or the Agents canvas. */
export default function StopTeamDialog({
  projectId,
  team,
  disabled,
  branchChanged,
  onCancel,
  onConfirm,
}: {
  projectId: string
  team: ChatTeam
  disabled?: boolean
  branchChanged?: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <Dialog
      title="Stop team"
      className="centered confirm-dialog"
      onClose={onCancel}
      footer={
        <>
          <button autoFocus onClick={onCancel}>
            Cancel
          </button>
          <button
            className="danger"
            disabled={disabled || branchChanged}
            onClick={() => {
              onCancel()
              onConfirm()
            }}
          >
            Stop team
          </button>
        </>
      }
    >
      <p>Stop the agent team’s work in {worktreeLabel({ projectId, task: team.task })}?</p>
      <ul>
        <li>Chat coordination and its Sub-builder sessions</li>
      </ul>
      {branchChanged && (
        <p role="alert">The branch changed. Close this confirmation and choose Stop team again.</p>
      )}
    </Dialog>
  )
}
