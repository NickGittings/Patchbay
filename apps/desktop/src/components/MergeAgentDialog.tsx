import { useState } from 'react'
import {
  initialMergeSelection,
  reconcileMergeDestination,
  mergeDestinations,
  mergeDestinationRunning,
  reviewWorktreeBusy,
} from '../lib/reviewAgents'
import { mergeReadiness } from '../lib/reviewGate'
import { launchMerge, mergeAutoBlocker, taskOfWorktree } from '../lib/launchStage'
import { useMergeSourceChanges } from '../lib/useMergeSourceChanges'
import { useReviewFindings } from '../lib/useReviewFindings'
import { useStore } from '../store'
import type { Worktree } from '../types'
import AgentJobDialog from './AgentJobDialog'

export default function MergeAgentDialog({
  source: active,
  worktrees,
  branches,
  close,
  launched,
  onError,
  origin = 'manual',
}: {
  source: Worktree
  worktrees: Worktree[]
  branches: string[]
  close: () => void
  launched: (sid: string) => void
  onError?: (error: Error) => void
  /** Where the merge was asked for, recorded with its launch. */
  origin?: 'chat' | 'manual'
}) {
  // Capture this dialog's project so switching tabs cannot redirect a pending launch.
  const [project] = useState(() => useStore.getState().toProject())
  const [selection, setSelection] = useState(() =>
    initialMergeSelection(active, worktrees, branches),
  )
  const source = worktrees.find((w) => w.path === selection.source && w.branch)
  const destination = reconcileMergeDestination(source, worktrees, selection.destination, branches)
  // Drop invalid destinations immediately so a later source change cannot restore an old choice.
  if (destination !== selection.destination) setSelection({ ...selection, destination })
  const loaded = useReviewFindings(project.projectId, source?.branch)
  const records = useStore((s) => s.sessionRecords)
  const sessions = useStore((s) => s.sessions)
  const destinations = mergeDestinations(source, worktrees, branches)
  const target = destinations.find((d) => d.branch === destination)
  const reviewing = !!source && reviewWorktreeBusy(records, sessions, source.path)
  // The same review gate as every merge path; here it asks for confirmation instead of refusing.
  const gate = mergeReadiness({
    findings: loaded?.findings,
    source,
    destination: target?.branch,
    busy: reviewing,
  })
  // Confirmed for exactly this source, destination and set of reasons.
  const gateKey = JSON.stringify([source?.path, source?.head, target?.branch, gate.reasons])
  const [confirmed, setConfirmed] = useState<string>()
  const mergeAnyway = !gate.ready && confirmed === gateKey
  const sourceTask = source && taskOfWorktree(source, project.projectId)
  const blockedMessage = useStore(
    () => mergeAutoBlocker(project.projectId, sourceTask, target?.worktree)?.message,
  )
  const blocker = blockedMessage
    ? mergeAutoBlocker(project.projectId, sourceTask, target?.worktree)
    : undefined
  const sourceChanges = useMergeSourceChanges(project, source?.path, source?.branch)
  const changes = sourceChanges.changes
  const commitFirst = !!changes?.length
  return (
    <AgentJobDialog
      role="merge"
      title="Start merge agent"
      source={source}
      sourceField={({ busy, clearError }) => (
        <label>
          Source worktree
          <select
            autoFocus
            aria-label="Source worktree"
            disabled={busy}
            value={source?.path ?? ''}
            onChange={(e) => {
              setSelection({ source: e.target.value, destination })
              clearError()
            }}
          >
            <option value="">Choose a source…</option>
            {worktrees
              .filter((w) => w.branch)
              .map((w) => (
                <option key={w.path} value={w.path}>
                  {w.branch} · {w.path}
                  {w.current ? ' (open worktree)' : ''}
                </option>
              ))}
          </select>
        </label>
      )}
      ready={
        !!source?.branch && !!target?.branch && !!changes && !!loaded && (gate.ready || mergeAnyway)
      }
      running={mergeDestinationRunning(records, sessions, target?.worktree?.path ?? '')}
      runningText={`A merge agent is running in ${target?.branch}. Finish the merge or stop that agent first.`}
      blocker={blocker}
      onError={onError}
      offlineText="Reconnect before starting a merge agent."
      hint="Merges the whole committed branch, resolves conflicts, and runs relevant checks before completing the local merge. The destination worktree must be clean; uncommitted source changes can be committed first. Leaves pushing to you."
      submitLabel={
        mergeAnyway
          ? commitFirst
            ? 'Commit and merge anyway'
            : 'Merge anyway'
          : commitFirst
            ? 'Commit and merge'
            : undefined
      }
      launch={async ([device]) => {
        const requestId = crypto.randomUUID()
        try {
          const started = await launchMerge(origin, sourceTask, {
            project,
            source: source!,
            destinationBranch: target!.branch,
            device,
            requestId,
            force: mergeAnyway,
            ...(commitFirst ? { commitSource: changes } : {}),
          })
          if (started.kind !== 'started') throw new Error('The merge did not start')
          return started.sessionId
        } catch (e) {
          // The confirmed list may be what went stale; show the current one for the retry.
          sourceChanges.reload()
          throw e
        }
      }}
      close={close}
      launched={launched}
    >
      {({ busy, clearError }) => (
        <>
          <p className="hint" aria-label="Source review status">
            {!source
              ? 'Choose a source worktree.'
              : loaded?.error
                ? loaded.error
                : !loaded
                  ? 'Loading review status…'
                  : gate.ready
                    ? 'Reviewed with no issues; the review covers the branch as it is now.'
                    : gate.reasons.join(' ')}
          </p>
          {source && loaded && !gate.ready && (
            <label className="merge-anyway">
              <input
                type="checkbox"
                disabled={busy}
                checked={mergeAnyway}
                onChange={(e) => {
                  setConfirmed(e.target.checked ? gateKey : undefined)
                  clearError()
                }}
              />
              Merge anyway
            </label>
          )}
          {!target && source && !destinations.length && (
            <p role="status">Create another local branch before merging this worktree.</p>
          )}
          {sourceChanges.error && (
            <p className="file-tree-error" role="alert">
              Couldn’t check for uncommitted changes: {sourceChanges.error}
            </p>
          )}
          {commitFirst && (
            <div
              className="merge-commit-changes"
              role="group"
              aria-label="Uncommitted source changes"
            >
              <p>
                {changes.length} uncommitted {changes.length === 1 ? 'change' : 'changes'} in{' '}
                <strong>{source?.branch}</strong>. Commit {changes.length === 1 ? 'it' : 'them'}{' '}
                with the merge agent before merging?
              </p>
              {/* Every entry stays reachable: confirming commits all of them. */}
              <pre tabIndex={0}>{changes.join('\n')}</pre>
            </div>
          )}
          <label>
            Destination branch
            <select
              aria-label="Destination branch"
              disabled={busy}
              value={destination}
              onChange={(e) => {
                setSelection({ ...selection, destination: e.target.value })
                clearError()
              }}
            >
              <option value="">Choose a destination…</option>
              {destinations.map(({ branch, worktree }) => (
                <option key={branch} value={branch}>
                  {branch} · {worktree ? worktree.path : 'Create worktree'}
                  {worktree?.current ? ' (open worktree)' : ''}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
    </AgentJobDialog>
  )
}
