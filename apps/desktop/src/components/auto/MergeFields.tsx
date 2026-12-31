import { shortSha } from '../../lib/commitId'
import type { mergeDestinations } from '../../lib/reviewAgents'
import { useStore } from '../../store'
import type { AutoRun } from '../../types'

/** The merge choices, or for a run in place, which commit it reviews against instead. */
export default function MergeFields({
  inPlaceBase,
  mode,
  autoDisabled = false,
  onMode,
  cleanup,
  decides = false,
  onCleanup,
  destination,
  destinations,
  onDestination,
}: {
  inPlaceBase: { branch: string; head: string } | null
  mode: AutoRun['merge']['mode']
  autoDisabled?: boolean
  onMode: (mode: AutoRun['merge']['mode']) => void
  /** The select's value; empty leaves it to Patchbay, offered when `decides`. */
  cleanup: string
  /** Auto decides cleanup: keep and delete override it for this run only. */
  decides?: boolean
  onCleanup?: (cleanup: AutoRun['merge']['cleanup']) => void
  destination: string
  destinations: ReturnType<typeof mergeDestinations>
  onDestination: (destination: string) => void
}) {
  if (inPlaceBase)
    return (
      <p className="auto-hint">
        Runs in place on {inPlaceBase.branch}, reviewing against {shortSha(inPlaceBase.head)}, no
        merge.
      </p>
    )
  return (
    <>
      <label className="auto-toggle">
        <input
          type="checkbox"
          role="switch"
          disabled={autoDisabled}
          checked={!autoDisabled && mode === 'auto'}
          onChange={(e) => onMode(e.target.checked ? 'auto' : 'ask')}
        />
        Merge automatically after review
      </label>
      {autoDisabled && (
        <small className="auto-hint">Imported tracker stories always ask before merging.</small>
      )}
      <label>
        After merge
        <select
          value={cleanup}
          onChange={(e) => {
            if (decides) onCleanup?.((e.target.value || undefined) as AutoRun['merge']['cleanup'])
            else
              useStore.setState((s) => ({
                workspaceSettings: { ...s.workspaceSettings, mergeCleanup: e.target.value },
              }))
          }}
        >
          {decides ? (
            <option value="">Decide automatically</option>
          ) : (
            <option value="ask">Ask</option>
          )}
          <option value="keep">Keep worktree and branch</option>
          <option value="delete">Delete worktree and branch</option>
        </select>
        <small className="auto-hint">
          {decides
            ? 'Keep and Delete apply to this run only.'
            : 'Remembered for new Auto runs in all projects.'}
        </small>
      </label>
      <label>
        Destination branch
        <select value={destination} onChange={(e) => onDestination(e.target.value)}>
          <option value="">Choose a destination branch</option>
          {destinations.map(({ branch, worktree }) => (
            <option key={branch} value={branch}>
              {branch}
              {!worktree && ' (creates worktree)'}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}
