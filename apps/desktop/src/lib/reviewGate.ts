import {
  REVIEW_SCOPE,
  SEVERITIES,
  type ReviewFindings,
  type SessionRecord,
  type Severity,
  type Task,
  type Verdict,
  type Worktree,
} from '../types'
import { sessionTimeMs } from './sessionList'

/** A repository's usual default branches, in the order they are preferred. */
export const DEFAULT_BRANCHES = ['main', 'master']

/** Existing local branches, with a checkout when one is already available. */
export function mergeDestinations(
  source: Worktree | undefined,
  worktrees: Worktree[],
  branches?: string[],
) {
  return [...new Set(branches ?? worktrees.flatMap((w) => (w.branch ? [w.branch] : [])))]
    .filter((branch) => branch !== source?.branch)
    .map((branch) => ({
      branch,
      worktree: worktrees.find((w) => w.branch === branch && w.path !== source?.path),
    }))
}

/** Prefer the open checkout, then local main/master; otherwise require a choice. */
export function defaultMergeDestination(
  source: Worktree | undefined,
  worktrees: Worktree[],
  branches?: string[],
) {
  const destinations = mergeDestinations(source, worktrees, branches)
  return (
    destinations.find((d) => d.worktree?.current)?.branch ??
    DEFAULT_BRANCHES.find((branch) => destinations.some((d) => d.branch === branch)) ??
    ''
  )
}

/**
 * The branch a review compares against, the same for the review dialog, the Review view, Chat, the
 * lead and Auto: review what the merge will bring in. In order: the merge `destination` the caller
 * already chose (Auto's), the base the saved findings used, the default merge destination (the open
 * checkout's branch, else a local `DEFAULT_BRANCHES` one), else the worktree's task base. Never the
 * source branch, and only a local branch when `branches` are known. Empty when none fits.
 */
export function reviewBase(
  source: Worktree | undefined,
  tasks: Task[],
  worktrees: Worktree[],
  branches: string[] | undefined,
  { destination, saved }: { destination?: string | null; saved?: string | null } = {},
) {
  if (!source) return ''
  const exists = (b: string | null | undefined): b is string =>
    !!b && b !== source.branch && (!branches || branches.includes(b))
  if (exists(destination)) return destination
  if (exists(saved)) return saved
  const merge = defaultMergeDestination(source, worktrees, branches)
  if (exists(merge)) return merge
  const task = tasks.find((t) => !t.missing && t.worktree === source.path)?.base
  return exists(task) ? task : ''
}

/** How a review verdict reads, the same in Chat, the stage strip, Review and Auto. */
export type VerdictKind = 'none' | 'clean' | 'issues' | 'unreadable'

/** Every finding the verdict counts, across severities. */
export const verdictTotal = (verdict: Verdict) =>
  SEVERITIES.reduce((sum, s) => sum + (verdict.counts[s] ?? 0), 0)

/**
 * `clean` only with no counted finding; `issues` with any; `unreadable` for issues reported
 * without a single counted finding, which nothing can weigh or fix with confidence.
 */
export function verdictKind(verdict: Verdict | null | undefined): VerdictKind {
  if (!verdict) return 'none'
  const total = verdictTotal(verdict)
  if (total > 0) return 'issues'
  return verdict.clean ? 'clean' : 'unreadable'
}

/** The verdict in a few words, for status lines: "no issues", "3 issues", "no verdict". */
export function verdictLabel(verdict: Verdict | null | undefined) {
  const kind = verdictKind(verdict)
  if (kind === 'clean') return 'no issues'
  if (kind === 'issues') {
    const total = verdictTotal(verdict!)
    return `${total} ${total === 1 ? 'issue' : 'issues'}`
  }
  return kind === 'unreadable' ? 'issues not counted' : 'no verdict'
}

/** Findings at or above `floor`. */
export function blockingCount(verdict: Verdict | null | undefined, floor: Severity) {
  return SEVERITIES.slice(0, SEVERITIES.indexOf(floor) + 1).reduce(
    (sum, s) => sum + (verdict?.counts[s] ?? 0),
    0,
  )
}

/**
 * Why the saved findings leave nothing to fix, or undefined when they do (a verdict with findings,
 * or one that couldn't be read). A clean verdict leaves nothing, and neither does no text at all,
 * nor text an earlier round wrote while none of the latest round's reviewers wrote (it died or
 * never started): that review is the one to repeat.
 */
export function fixRefusal(findings: ReviewFindings | null | undefined) {
  if (!findings?.text.trim()) return 'The review found nothing to fix'
  if (findings.reviewers.length && findings.reviewers.every((r) => !r.finished))
    return 'The latest review wrote no findings; review again before fixing'
  if (verdictKind(findings.verdict) === 'clean' && !findings.truncated)
    return 'The review found nothing to fix'
  return undefined
}

export const fixableFindings = (findings: ReviewFindings | null | undefined) =>
  !fixRefusal(findings)

/**
 * Why the latest round has no verdict, once no reviewer may still write (`writing` tells whether a
 * lane's reviewer still runs): each reviewer that stopped without findings, with its launch error,
 * or one that wrote something unreadable. Undefined while it has a verdict or a reviewer writes.
 */
export function noVerdictReason(
  findings: ReviewFindings | null | undefined,
  writing: (lane: string | null) => boolean,
) {
  if (!findings || findings.verdict) return undefined
  const name = (lane: string | null) => (lane ? `Reviewer ${lane}` : 'The reviewer')
  const reasons = findings.reviewers.flatMap((r) => {
    if (r.finished)
      return r.verdict ? [] : [`${name(r.lane)} wrote findings without a readable verdict.`]
    if (r.error) return [`${name(r.lane)} didn't start: ${r.error.replace(/\.?$/, '.')}`]
    // A council member still queued, or one whose launch never got that far.
    if (r.pending) return [`${name(r.lane)} hasn't started.`]
    if (writing(r.lane)) return []
    return [`${name(r.lane)} stopped without writing findings.`]
  })
  if (findings.reviewers.some((r) => !r.finished && !r.error && writing(r.lane))) return undefined
  return reasons.length ? `${reasons.join(' ')} Review again for a verdict.` : undefined
}

export type ReviewFreshness = 'none' | 'writing' | 'current' | 'stale'

/**
 * Whether the findings cover the branch as it is now. `writing` while a reviewer of its worktree
 * may still write (`reviewWorktreeBusy`), which is never stale: the review isn't done yet.
 */
export function reviewState(
  findings: ReviewFindings | null | undefined,
  source: Worktree | undefined,
  busy = false,
): ReviewFreshness {
  if (busy) return 'writing'
  if (!findings) return 'none'
  if (
    !findings.reviewedHead ||
    findings.reviewedHead !== source?.head ||
    // Uncommitted edits made since the review started, during it or after, weren't reviewed.
    findings.editedSinceStart
  )
    return 'stale'
  return 'current'
}

/**
 * The review session a fix of `source` hands off: the newest one that reviewed this branch in this
 * worktree. A review of the branch in another checkout, or of another branch here, can't be fixed
 * here (the backend refuses it), so neither counts.
 */
export function reviewRecordForFix(
  records: SessionRecord[],
  projectId: string | undefined,
  source: Pick<Worktree, 'path' | 'branch'> | undefined,
) {
  if (!source?.branch) return undefined
  return records
    .filter(
      (r) =>
        r.metadata.projectId === projectId &&
        r.metadata.componentId === REVIEW_SCOPE &&
        r.spec.cwd === source.path &&
        r.metadata.branch === source.branch,
    )
    .sort((a, b) => timeOf(b) - timeOf(a))[0]
}

const timeOf = (r: SessionRecord) =>
  (r.snapshot || r.history?.length ? sessionTimeMs(r) : undefined) ?? 0

export interface MergeReadiness {
  /** Nothing about the review holds the merge back. */
  ready: boolean
  freshness: ReviewFreshness
  verdict: VerdictKind
  /** Why the merge isn't ready, one sentence each, most important first. */
  reasons: string[]
}

/**
 * Whether the review lets `source` merge into `destination`, for every merge path: the merge
 * dialog, the Review view, Chat, the lead and Auto. A reviewer still writing, findings for an older
 * HEAD or another base, no readable verdict, findings at or above `floor`, a Codex review that left
 * out untracked files, and cut-off findings all hold it back. Manual merges ask to merge anyway;
 * the lead is refused unless the user asked; Auto pauses.
 */
export function mergeReadiness({
  findings,
  source,
  destination,
  busy = false,
  floor = 'low',
}: {
  findings: ReviewFindings | null | undefined
  source: Worktree | undefined
  /** The merge's destination branch; the review must have compared against it. */
  destination?: string | null
  busy?: boolean
  /** The lowest severity that holds the merge back (Auto's fix floor; any finding otherwise). */
  floor?: Severity
}): MergeReadiness {
  const freshness = reviewState(findings, source, busy)
  const verdict = verdictKind(findings?.verdict)
  const reasons: string[] = []
  if (freshness === 'writing') reasons.push('A reviewer is still writing its findings.')
  else if (freshness === 'none') reasons.push('This branch has not been reviewed.')
  else if (freshness === 'stale') reasons.push('The branch changed since its review.')
  if (findings && destination && findings.base !== destination)
    reasons.push(`It was reviewed against ${findings.base}, not ${destination}.`)
  if (findings && freshness !== 'writing') {
    if (verdict === 'none') reasons.push('The review has no verdict.')
    else if (verdict === 'unreadable')
      reasons.push('The review reported issues without counting any findings.')
    else if (verdict === 'issues') {
      const count = blockingCount(findings.verdict, floor)
      if (count > 0)
        reasons.push(`The review found ${count} ${count === 1 ? 'issue' : 'issues'} to fix.`)
    }
    if (findings.uncovered) reasons.push('The Codex review left out untracked files.')
    if (findings.truncated) reasons.push('The findings were cut off, so some may be missing.')
  }
  return { ready: !reasons.length, freshness, verdict, reasons }
}

/** A merge the review holds back, refused until the caller confirms it (`force`). */
export class MergeNotReady extends Error {
  readonly readiness: MergeReadiness
  constructor(readiness: MergeReadiness) {
    super(`The review holds this merge back: ${readiness.reasons.join(' ')}`)
    this.readiness = readiness
  }
}
