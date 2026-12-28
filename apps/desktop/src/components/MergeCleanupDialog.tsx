import ErrorBoundary from './ErrorBoundary'
import { useEffect, useState } from 'react'
import Dialog from './Dialog'
import { projectOf, useStore } from '../store'
import { transferring } from '../lib/mainWindow'
import { mergeCleanupPreview, type MergeCleanupPreview } from '../lib/ipc'
import {
  cleanupJobs,
  deleteMergedWork,
  finishCleanup,
  announceMerge,
  completeMergeChat,
  decideCleanup,
  dismissUnverified,
  failedCleanup,
  isUnverified,
  recheckCleanup,
  runProjectCleanup,
  settleDecidedCleanup,
  settleTaskContext,
  type CleanupJob,
} from '../lib/mergeCleanup'

/** A failed deletion says what Git still has; before any deletion, the error speaks for itself. */
const cleanupError = async (job: CleanupJob, error: unknown) =>
  job.retry ? (await failedCleanup(job, error)).message : String(error)

/** Leave a persisted prompt so a failed deletion can be retried by hand, also after a reload. */
function keepForRetry(job: CleanupJob): CleanupJob {
  const retry = { choice: 'ask', retry: true } as const
  useStore.setState((s) => ({
    workspaceSettings: {
      ...s.workspaceSettings,
      mergeCleanupJobs: cleanupJobs().map((j) => (j.id === job.id ? { ...j, ...retry } : j)),
    },
  }))
  return { ...job, ...retry }
}

/** Mounted once in the main window, independent of the selected project or view. */
export function MergeCleanupDriver() {
  const [job, setJob] = useState<CleanupJob>()
  const [preview, setPreview] = useState<MergeCleanupPreview>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [checkingPreview, setCheckingPreview] = useState(false)
  const [unverifiedId, setUnverifiedId] = useState<string>()
  const unverified = useStore(() =>
    cleanupJobs().find((j) => j.id === unverifiedId && isUnverified(j) && projectOf(j.projectId)),
  )
  useEffect(() => {
    let disposed = false
    let checking = false
    const poll = async () => {
      if (checking || job || useStore.getState().restoring) return
      checking = true
      let prompted = false
      try {
        for (const pending of cleanupJobs().filter((j) => j.contextPending)) {
          if (disposed) break
          if (transferring.has(pending.projectId)) continue
          await runProjectCleanup(pending.projectId, () => settleTaskContext(pending))
        }
        for (const next of cleanupJobs().filter((j) => !j.handled)) {
          if (disposed) break
          if (transferring.has(next.projectId) || !projectOf(next.projectId)) continue
          prompted = await runProjectCleanup(next.projectId, async () => {
            if (!(await completeMergeChat(next).catch(() => false))) return false
            announceMerge(next)
            if (disposed) return false
            const decision = await decideCleanup(next)
            if (disposed) return false
            if (decision.decided) {
              await settleDecidedCleanup(next, decision)
              return false
            }
            if (decision.action === 'ask') {
              setError(undefined)
              setPreview(undefined)
              const project = projectOf(next.projectId)
              if (project) {
                try {
                  setPreview(await mergeCleanupPreview(project, next.request))
                } catch (e) {
                  setError(await cleanupError(next, e))
                }
              }
              setJob(next)
              return true
            }
            if (decision.action === 'delete') {
              try {
                await deleteMergedWork(next)
              } catch (e) {
                const failed = keepForRetry(next)
                setError(await cleanupError(failed, e))
                const project = projectOf(next.projectId)
                setPreview(
                  project
                    ? await mergeCleanupPreview(project, next.request).catch(() => undefined)
                    : undefined,
                )
                setJob(failed)
                return true
              }
            }
            await finishCleanup(next)
            return false
          })
          if (prompted) break
        }
        if (!disposed && !prompted)
          setUnverifiedId(cleanupJobs().find((j) => isUnverified(j) && projectOf(j.projectId))?.id)
      } finally {
        checking = false
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 2000)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [job])
  if (!job) {
    if (!unverified) return null
    const dismiss = () => dismissUnverified(unverified.id)
    return (
      <ErrorBoundary
        name="Cleanup status"
        variant="floating"
        resetKey={unverified.id}
        onClose={dismiss}
      >
        <CleanupUnknownDialog key={unverified.id} job={unverified} onClose={dismiss} />
      </ErrorBoundary>
    )
  }
  const keep = () => {
    if (busy || checkingPreview) return
    void finishCleanup(job)
    setJob(undefined)
  }
  const retryPreview = async () => {
    setCheckingPreview(true)
    setError(undefined)
    try {
      const project = projectOf(job.projectId)
      if (!project) throw new Error('Project is no longer open')
      setPreview(await mergeCleanupPreview(project, job.request))
    } catch (e) {
      setError(await cleanupError(job, e))
    } finally {
      setCheckingPreview(false)
    }
  }
  const remove = () => {
    if (busy || checkingPreview || !preview) return
    setBusy(true)
    setError(undefined)
    void runProjectCleanup(job.projectId, () =>
      deleteMergedWork(job)
        .then(() => {
          void finishCleanup(job)
          setJob(undefined)
        })
        .catch(async (e) => {
          // The validation behind Delete is stale now, so it must be run again first.
          setPreview(undefined)
          const failed = keepForRetry(job)
          setJob(failed)
          setError(await cleanupError(failed, e))
        }),
    ).finally(() => setBusy(false))
  }
  return (
    <ErrorBoundary name="Merge cleanup" variant="floating" resetKey={job.id} onClose={keep}>
      <MergeCleanupDialog
        job={job}
        preview={preview}
        error={error}
        busy={busy}
        checkingPreview={checkingPreview}
        keep={keep}
        remove={remove}
        retryPreview={retryPreview}
      />
    </ErrorBoundary>
  )
}

/** A deletion Patchbay decided on failed, and Git couldn't say what it left. Read-only. */
function CleanupUnknownDialog({ job, onClose }: { job: CleanupJob; onClose: () => void }) {
  const [checking, setChecking] = useState(false)
  const [stillUnknown, setStillUnknown] = useState(false)
  const check = async () => {
    setChecking(true)
    setStillUnknown(false)
    // A known result clears the job, which closes this dialog.
    setStillUnknown(!(await recheckCleanup(job)))
    setChecking(false)
  }
  return (
    <Dialog
      title="Cleanup status unknown"
      className="confirm-dialog"
      onClose={onClose}
      footer={
        <>
          <button autoFocus onClick={onClose}>
            Close
          </button>
          <button disabled={checking} onClick={() => void check()}>
            {checking ? 'Checking…' : 'Check again'}
          </button>
        </>
      }
    >
      <p>
        Couldn’t confirm whether worktree <code>{job.request.sourceBranch}</code> was deleted:{' '}
        {job.unverified}
      </p>
      <p>
        <code>{job.request.source}</code>
      </p>
      <p>Checking again only reads Git. Nothing will be deleted.</p>
      {stillUnknown && <p role="alert">Git still couldn’t list the worktrees. Try again later.</p>}
    </Dialog>
  )
}

function MergeCleanupDialog({
  job,
  preview,
  error,
  busy,
  checkingPreview,
  keep,
  remove,
  retryPreview,
}: {
  job: CleanupJob
  preview?: MergeCleanupPreview
  error?: string
  busy: boolean
  checkingPreview: boolean
  keep: () => void
  remove: () => void
  retryPreview: () => Promise<void>
}) {
  return (
    <Dialog
      title="Merge complete"
      onClose={keep}
      footer={
        <>
          <button autoFocus disabled={busy || checkingPreview} onClick={keep}>
            Keep
          </button>
          {!preview && (
            <button disabled={busy || checkingPreview} onClick={() => void retryPreview()}>
              {checkingPreview ? 'Validating…' : 'Retry validation'}
            </button>
          )}
          <button className="danger" disabled={busy || !preview} onClick={remove}>
            {busy
              ? 'Cleaning up…'
              : preview?.restore
                ? `Return to ${job.request.destinationBranch} and delete feature branch`
                : 'Delete worktree and branch'}
          </button>
        </>
      }
    >
      <p>
        Merged <code>{job.request.sourceBranch}</code> into{' '}
        <code>{job.request.destinationBranch}</code>.
      </p>
      <p>
        {preview?.restore
          ? `Return the original folder to ${job.request.destinationBranch} and delete the merged feature branch?`
          : 'Keep this worktree and branch, or delete them?'}
      </p>
      <p>
        <code>{preview?.removedWorktree ?? job.request.source}</code>
      </p>
      <p>
        {preview?.restore
          ? 'Cleanup preserves the original project folder and removes the generated destination worktree. Affected terminals will stop. Remote branches are kept.'
          : 'Deletion removes the local branch and worktree. Remote branches are kept.'}
      </p>
      {error && <p role="alert">{error}</p>}
    </Dialog>
  )
}
