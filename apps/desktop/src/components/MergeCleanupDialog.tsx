import ErrorBoundary from './ErrorBoundary'
import { useEffect, useState } from 'react'
import Dialog from './Dialog'
import { projectOf, useStore } from '../store'
import { mergeCleanupPreview, type MergeCleanupPreview } from '../lib/ipc'
import {
  cleanupJobs,
  deleteMergedWork,
  finishCleanup,
  completeMergeChat,
  decideCleanup,
  settleDecidedCleanup,
  settleTaskContext,
  type CleanupJob,
} from '../lib/mergeCleanup'

/** Mounted once in the main window, independent of the selected project or view. */
export function MergeCleanupDriver() {
  const [job, setJob] = useState<CleanupJob>()
  const [preview, setPreview] = useState<MergeCleanupPreview>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [checkingPreview, setCheckingPreview] = useState(false)
  useEffect(() => {
    let disposed = false
    let checking = false
    const poll = async () => {
      if (checking || job || useStore.getState().restoring) return
      checking = true
      try {
        for (const pending of cleanupJobs().filter((j) => j.contextPending)) {
          if (disposed) break
          await settleTaskContext(pending)
        }
        for (const next of cleanupJobs().filter((j) => !j.handled)) {
          if (disposed) break
          if (!(await completeMergeChat(next).catch(() => false))) continue
          if (disposed) break
          const decision = await decideCleanup(next)
          if (disposed) break
          if (decision.decided) {
            await settleDecidedCleanup(next, decision)
            continue
          }
          if (decision.action === 'ask') {
            setError(undefined)
            setPreview(undefined)
            const project = projectOf(next.projectId)
            if (project) {
              try {
                setPreview(await mergeCleanupPreview(project, next.request))
              } catch (e) {
                setError(String(e))
              }
            }
            setJob(next)
            break
          }
          if (decision.action === 'delete') {
            try {
              await deleteMergedWork(next)
            } catch (e) {
              // Leave a persisted prompt so partial cleanup can be retried after a reload.
              useStore.setState((s) => ({
                workspaceSettings: {
                  ...s.workspaceSettings,
                  mergeCleanupJobs: cleanupJobs().map((j) =>
                    j.id === next.id ? { ...j, choice: 'ask', retry: true } : j,
                  ),
                },
              }))
              setError(String(e))
              const project = projectOf(next.projectId)
              setPreview(
                project
                  ? await mergeCleanupPreview(project, next.request).catch(() => undefined)
                  : undefined,
              )
              setJob(next)
              break
            }
          }
          await finishCleanup(next)
        }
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
  if (!job) return null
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
      setError(String(e))
    } finally {
      setCheckingPreview(false)
    }
  }
  const remove = () => {
    if (busy || checkingPreview || !preview) return
    setBusy(true)
    setError(undefined)
    void deleteMergedWork(job)
      .then(() => {
        void finishCleanup(job)
        setJob(undefined)
      })
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(false))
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
