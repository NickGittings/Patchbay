import type { SessionRecord, SessionState, TerminalSnapshot } from '../types'
import { hydrateReplies } from './simpleReplies'
import { hydrateActivity, hydrateProgress } from './activity'

/**
 * A snapshot's run as session state: every field comes from the snapshot, while replies and
 * activity merge with what this window already holds of the same run. A listing may predate the
 * snapshot, so its `interrupted` applies only when it lists that same run.
 */
export function sessionFromSnapshot(
  previous: SessionState | undefined,
  snapshot: TerminalSnapshot,
  record: Pick<SessionRecord, 'interrupted' | 'snapshot'> | undefined,
): SessionState {
  const interrupted =
    record?.snapshot?.generation === snapshot.generation ? record.interrupted : undefined
  return {
    generation: snapshot.generation,
    chatStartup: snapshot.chatStartup,
    running: snapshot.running,
    exitCode: snapshot.exitCode ?? undefined,
    startedMs: snapshot.startedMs,
    exitedMs: snapshot.exitedMs ?? undefined,
    status: snapshot.status,
    replies: hydrateReplies(previous, snapshot.generation, snapshot.replies),
    activity: hydrateActivity(previous, snapshot.generation, snapshot.activity),
    progress: hydrateProgress(previous, snapshot.generation, snapshot.progress),
    notice: snapshot.notice ?? undefined,
    interrupted,
  }
}
