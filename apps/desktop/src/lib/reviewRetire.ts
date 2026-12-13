import { projectStateOf, useStore } from '../store'
import { REVIEW_SCOPE, type SessionRecord } from '../types'
import { autoRuns } from './autoState'
import { reviewRead, terminalStop } from './ipc'
import { waitingOnBackground } from './review'

/**
 * Reviewers, by session id, whose process generation already ended a turn with nothing left
 * running. What a later turn leaves running is the user's follow-up, not the review's.
 */
const settled = new Map<string, number | undefined>()

/** Auto judges its own round's reviewers, and reads a stopped one as a failure. */
function autoReviews(projectId: string, record: SessionRecord) {
  const state = projectStateOf(projectId)
  return (
    !!state &&
    autoRuns(state).some(
      ({ run }) =>
        ['running', 'waitingOnYou'].includes(run.status) &&
        (run.sessionId === record.id || run.laneSessions?.some((l) => l.sessionId === record.id)),
    )
  )
}

/**
 * Stop reviewers whose verdict is written but that left background work running, whichever view
 * started them: the review is over, and the worktree would otherwise read as under review until
 * that work ends. Reads findings only while such a reviewer exists.
 */
export async function retireFinishedReviewers(projectId: string) {
  const { sessionRecords, sessions } = useStore.getState()
  const waiting = sessionRecords.filter((r) => {
    if (r.metadata.projectId !== projectId || r.metadata.componentId !== REVIEW_SCOPE) return false
    const session = sessions[r.id]
    if (!session?.running) {
      settled.delete(r.id)
      return false
    }
    if (!waitingOnBackground(session)) {
      const agent = session.status?.agent
      if (agent?.authoritative && agent.state === 'review') settled.set(r.id, session.generation)
      return false
    }
    const followUp = settled.has(r.id) && settled.get(r.id) === session.generation
    return !followUp && !!r.metadata.branch && !autoReviews(projectId, r)
  })
  await Promise.allSettled(
    waiting.map(async (r) => {
      const { generation, startedMs } = sessions[r.id]
      const findings = await reviewRead(projectId, r.metadata.branch!)
      const lane = findings?.reviewers.find((l) => (l.lane ?? null) === (r.metadata.lane ?? null))
      // An older run of the branch, such as in another checkout, didn't write this round.
      if (!lane?.finished || !lane.verdict || (startedMs ?? 0) < findings!.startedMs) return
      // It may have started another turn, or been launched again, during the read.
      const now = useStore.getState().sessions[r.id]
      if (now?.running && now.generation === generation && waitingOnBackground(now))
        await terminalStop(r.id)
    }),
  )
}
