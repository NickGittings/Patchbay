import type { ProviderJob, ProviderRun } from './orchestration'
import type { SessionRecord, SessionState } from '../types'

export function teamJobs(runs: ProviderRun[], teamId: string): ProviderJob[] {
  return runs.filter((run) => run.chatTeam === teamId).flatMap((run) => run.jobs)
}
/** A job still queued, starting, working or merging: core's not-done, not-failed states. */
export const activeJob = (job: Pick<ProviderJob, 'state'>) =>
  job.state === 'pending' ||
  job.state === 'launching' ||
  job.state === 'running' ||
  job.state === 'integrating'
/** A job stopped by the user from the Agents canvas. */
export const stoppedJob = (job: ProviderJob) => !!job.stopped && job.state === 'failed'
/** A job that needs a retry, including a launch that could not be confirmed. */
export const failedJob = (job: ProviderJob) =>
  (job.state === 'failed' && !job.stopped) || (job.state === 'launching' && !!job.error)
/** What Discard job does, wherever a failed assignment offers it. */
export const DISCARD_JOB_HINT =
  'Give up on this job so it no longer blocks the team. Its files and commits are kept.'
/**
 * Failed jobs that were discarded or closed, or whose round stopped: given up on, so there is
 * nothing left to retry or discard. Jobs stopped individually from the canvas stay visible until
 * dismissed.
 */
export const abandonedJobs = (runs: readonly ProviderRun[], teamId: string) =>
  new Set(
    runs
      .filter((run) => run.chatTeam === teamId)
      .flatMap((run) =>
        run.jobs.filter(
          (job) => !job.stopped && failedJob(job) && (job.discarded || run.state === 'stopped'),
        ),
      ),
  )
export function workerStatus(job: ProviderJob, sessions: Record<string, SessionState>) {
  if (
    activeJob(job) &&
    job.sessionId &&
    sessions[job.sessionId]?.running &&
    sessions[job.sessionId]?.status?.agent?.state === 'needsInput'
  )
    return 'awaiting input'
  switch (job.state) {
    case 'pending':
      return 'queued'
    case 'launching':
      return 'starting'
    case 'running':
      return 'working'
    case 'integrating':
      return 'integrating'
    case 'failed':
      return job.stopped ? 'stopped' : 'failed'
    case 'complete':
      return job.resultKind === 'code' && !job.sharedWorktree ? 'integrating' : 'complete'
    case 'integrated':
      return 'complete'
  }
}
export function workerSession(job: ProviderJob, records: SessionRecord[], projectId: string) {
  return records.find(
    (record) => record.id === job.sessionId && record.metadata.projectId === projectId,
  )
}
