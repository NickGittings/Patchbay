import { captureCleanupStories, trackMergeCleanup } from './mergeCleanup'
import {
  MERGE_SCOPE,
  REVIEW_SCOPE,
  isReviewAgentScope,
  type AutoBrief,
  type MergeCleanup,
  type ReviewRequest,
  type Task,
  type DeviceManifest,
  type MergeRequest,
  type Project,
  type SessionRecord,
  type SessionState,
  type TerminalSpec,
  type Worktree,
} from '../types'
import {
  gitWorktrees,
  mergeAgentStart,
  mergeConflicts,
  mergeDestinationResolve,
  mergeSourceChanges,
  reviewAgentStart,
} from './ipc'
import { refreshTasks } from './tasks'
import { useStore } from '../store'
import { listenForTerminals, reconcileFreshSessions } from './sessions'
import { sessionLive, sessionTimeMs } from './sessionList'
import { reviewerBusy } from './review'
export { reviewWorktreeBusy } from './review'
import { defaultMergeDestination, mergeDestinations } from './reviewGate'
export {
  DEFAULT_BRANCHES,
  defaultMergeDestination,
  mergeDestinations,
  reviewBase,
  reviewState,
} from './reviewGate'
import { agentTerminal } from './plan'
import { withModel } from './agentModels'

/** Always start with the branch being reviewed, including the primary checkout. */
export function initialMergeSelection(
  active: Worktree,
  worktrees: Worktree[],
  branches?: string[],
) {
  return { source: active.path, destination: defaultMergeDestination(active, worktrees, branches) }
}

/** Keep an eligible branch selection while worktree metadata refreshes. */
export function reconcileMergeDestination(
  source: Worktree | undefined,
  worktrees: Worktree[],
  destination: string,
  branches?: string[],
) {
  const destinations = mergeDestinations(source, worktrees, branches)
  return !destination || destinations.some((d) => d.branch === destination)
    ? destination
    : source
      ? defaultMergeDestination(source, worktrees, branches)
      : ''
}

/** Live events take precedence over an older session-list snapshot after Stop. */
function jobRunning(
  records: SessionRecord[],
  sessions: Record<string, SessionState>,
  scope: string,
  cwd: string,
) {
  return records.some(
    (r) =>
      r.metadata.componentId === scope &&
      r.spec.cwd === cwd &&
      (sessions[r.id]?.running ?? sessionLive(r)),
  )
}

export const mergeDestinationRunning = (
  records: SessionRecord[],
  sessions: Record<string, SessionState>,
  destination: string,
) => jobRunning(records, sessions, MERGE_SCOPE, destination)

export const reviewWorktreeRunning = (
  records: SessionRecord[],
  sessions: Record<string, SessionState>,
  worktree: string,
) => jobRunning(records, sessions, REVIEW_SCOPE, worktree)

/** Recover review and merge terminals from the session service, even after Review unmounts. */
/**
 * The lanes of `branch`'s review sessions whose process still runs, as a stable key (each lane
 * `+`-prefixed and `\n`-joined; empty when none runs), so a store selector can return it.
 */
export const runningReviewLanes = (
  records: SessionRecord[],
  sessions: Record<string, SessionState>,
  projectId: string | undefined,
  branch: string | null | undefined,
) =>
  records
    .filter(
      (r) =>
        r.metadata.projectId === projectId &&
        r.metadata.componentId === REVIEW_SCOPE &&
        !!branch &&
        r.metadata.branch === branch &&
        (sessions[r.id]?.running ?? sessionLive(r)),
    )
    .map((r) => `+${r.metadata.lane ?? ''}`)
    .join('\n')

/** `runningReviewLanes`, for only the reviewers that may still write findings. */
export function useBusyReviewLanes(branch: string | null | undefined) {
  return useStore((s) =>
    runningReviewLanes(
      s.sessionRecords.filter((r) =>
        reviewerBusy(s.sessions[r.id], s.sessions[r.id]?.running ?? sessionLive(r)),
      ),
      s.sessions,
      s.project?.id,
      branch,
    ),
  )
}

/** Whether a reviewer of `lane` (any, for a single reviewer's `null`) runs, from that key. */
export function laneRunning(key: string, lane: string | null) {
  if (!key) return false
  return lane === null || key.split('\n').includes(`+${lane}`)
}

/** `branch`'s running review lanes (`runningReviewLanes`), re-rendering only when they change. */
export function useRunningReviewLanes(branch: string | null | undefined) {
  return useStore((s) => runningReviewLanes(s.sessionRecords, s.sessions, s.project?.id, branch))
}

export function reviewAgentRecords(records: SessionRecord[], projectId: string | undefined) {
  return records
    .filter((r) => r.metadata.projectId === projectId && isReviewAgentScope(r.metadata.componentId))
    .sort((a, b) => (sessionTimeMs(b) ?? 0) - (sessionTimeMs(a) ?? 0))
}

export function currentReviewAgentRecord(
  records: SessionRecord[],
  sessions: Record<string, SessionState>,
  selected: string | undefined,
) {
  return (
    records.find((r) => r.id === selected) ??
    records.find((r) => sessions[r.id]?.running ?? sessionLive(r))
  )
}

/** Subscribe before launching, and reconcile only a successful start. */
async function startJobAgent<R>(
  start: (
    project: Project,
    request: R,
    terminal: TerminalSpec,
    requestId: string,
    auto?: import('../types').AutoBrief,
  ) => Promise<string>,
  project: Project,
  request: R,
  device: DeviceManifest,
  requestId: string,
  auto?: import('../types').AutoBrief,
) {
  await listenForTerminals()
  const sid = await launchJob(start, project, request, device, requestId, auto)
  await reconcileFreshSessions()
  return sid
}

function launchJob<R>(
  start: Parameters<typeof startJobAgent<R>>[0],
  project: Project,
  request: R,
  device: DeviceManifest,
  requestId: string,
  auto?: import('../types').AutoBrief,
) {
  return start(project, request, agentTerminal(device), requestId, ...(auto ? [auto] : []))
}

export type MergeStart =
  | { kind: 'started'; request: MergeRequest; sessionId: string; requestId: string }
  /** The branches conflict; nothing launched. The heads name what was checked. */
  | { kind: 'conflicts'; paths: string[]; sourceHead: string; destinationHead: string }
  /** The source has uncommitted changes nobody agreed to commit; nothing launched. */
  | { kind: 'uncommitted'; changes: string[] }

interface MergeLaunch {
  project: Project
  device: DeviceManifest
  /** Defaults to a fresh id. */
  requestId?: string
}
export type MergeOptions = MergeLaunch &
  (
    | {
        lead?: boolean
        source: Worktree
        destinationBranch: string
        /** Recheck ownership before resolution commits the source or prepares a checkout. */
        beforeResolve?: () => void
        /** Recheck ownership after destination resolution and before starting the agent. */
        beforeLaunch?: (request: MergeRequest) => void
        /** Stop and report conflicts with the destination instead of launching. */
        checkConflicts?: boolean
        /**
         * The uncommitted changes the user agreed the agent should commit, or `'report'` to
         * return them as `uncommitted` instead of launching. Omitted, the backend refuses them.
         */
        commitSource?: string[] | 'report'
        /** The HEAD a passed review check covered; the backend refuses a source that moved. */
        expectedSourceHead?: string
      }
    | {
        /** A request already pinned by its caller, such as Auto's reviewed head. */
        request: MergeRequest
        /** Set when a backup continues a merge the lead started. */
        lead?: boolean
        /** Recheck ownership immediately before starting the agent. */
        beforeLaunch?: (request: MergeRequest) => void
        auto?: { brief: AutoBrief; cleanup?: MergeCleanup; ownershipId?: string }
      }
  )

/**
 * Every merge, whichever flow starts it: check conflicts and uncommitted changes when asked,
 * resolve the destination (a dirty or busy destination refuses), then launch the merge agent.
 * Resolving refreshes the worktree list even when it fails, and keeps the destination available
 * when the launch does.
 */
export async function startMerge(options: MergeOptions): Promise<MergeStart> {
  const { project } = options
  const requestId = options.requestId ?? crypto.randomUUID()
  if ('request' in options) {
    const { request } = options
    const sessionId = await launchMerge(options, request, requestId)
    return { kind: 'started', request, sessionId, requestId }
  }
  const { source, destinationBranch, checkConflicts, commitSource } = options
  const sourceBranch = source.branch
  if (!sourceBranch) throw new Error('The source worktree has no branch to merge')
  if (checkConflicts) {
    const projectId = project.projectId
    if (!projectId) throw new Error('Project is unavailable')
    const destination = (await gitWorktrees(projectId)).find((w) => w.branch === destinationBranch)
    const destinationHead = destination?.head ?? destinationBranch
    const paths = await mergeConflicts(projectId, source.head, destinationHead)
    if (paths.length) return { kind: 'conflicts', paths, sourceHead: source.head, destinationHead }
  }
  // An approved list applies only while changes remain: committed or cleaned meanwhile, the
  // source merges without a commit grant.
  let approved = Array.isArray(commitSource) ? commitSource : undefined
  if (commitSource !== undefined) {
    const changes = await mergeSourceChanges(project, source.path, sourceBranch)
    if (commitSource === 'report' && changes.length) return { kind: 'uncommitted', changes }
    if (!changes.length) approved = undefined
  }
  let request: MergeRequest
  options.beforeResolve?.()
  try {
    request = await mergeDestinationResolve(
      project,
      source.path,
      sourceBranch,
      destinationBranch,
      ...(approved ? [approved] : []),
    )
  } finally {
    await refreshTasks(project.projectId).catch(() => {})
  }
  if (options.expectedSourceHead)
    request = { ...request, expectedSourceHead: options.expectedSourceHead }
  const sessionId = await launchMerge(options, request, requestId)
  return { kind: 'started', request, sessionId, requestId }
}

async function launchMerge(options: MergeOptions, request: MergeRequest, requestId: string) {
  const { project, device } = options
  const auto = 'request' in options ? options.auto : undefined
  await listenForTerminals()
  const origin = auto
    ? { auto: true as const, autoOwnershipId: auto.ownershipId }
    : options.lead
      ? { lead: true as const }
      : undefined
  const snapshot = origin ? await captureCleanupStories(project, request, origin) : undefined
  options.beforeLaunch?.(request)
  const sid = await launchJob(
    mergeAgentStart,
    project,
    request,
    device.modelOverride ? device : withModel(device, 'merge'),
    requestId,
    auto?.brief,
  )
  // Retain cleanup even if refreshing the successfully launched session fails.
  trackMergeCleanup(project, request, sid, requestId, auto ? auto.cleanup : 'ask', snapshot)
  await reconcileFreshSessions()
  return sid
}

export const startReviewAgent = (
  project: Project,
  request: ReviewRequest,
  device: DeviceManifest,
  requestId: string,
  auto?: import('../types').AutoBrief,
) =>
  startJobAgent(
    reviewAgentStart,
    project,
    request,
    device.modelOverride ? device : withModel(device, 'review'),
    requestId,
    auto,
  )

/**
 * Start one review, or several reviewers at once, each in its own lane of one round so their
 * findings combine. Every reviewer that starts keeps running; the others' errors are returned.
 * Rejects only when none started. Each started reviewer comes with its launch request, which stays
 * the last of its record's `requestIds` until the session is launched again, and its lane (`null`
 * for a single reviewer). Every reviewer, even a single one, shares
 * `round`. The backend recovers a start whose reply was lost once the launch spawned; the
 * reconciliation after every launch settled adopts one that was still spawning then.
 */
export async function startReviewAgents(
  project: Project,
  request: ReviewRequest,
  devices: DeviceManifest[],
  auto?: import('../types').AutoBrief,
  /** Take over one lane of a round already under way, instead of starting a round. */
  replacing?: { round: string; lane?: string },
): Promise<{
  started: { sessionId: string; requestId: string; lane: string | null }[]
  round: string
  errors: string[]
}> {
  if (!devices.length) throw new Error('Choose at least one agent')
  await listenForTerminals()
  const round = replacing?.round ?? crypto.randomUUID()
  const requests = devices.map(() => crypto.randomUUID())
  const results = await Promise.allSettled(
    devices.map((device, index) =>
      launchJob(
        reviewAgentStart,
        project,
        replacing
          ? { ...request, ...(replacing.lane ? { lane: replacing.lane } : {}), round }
          : devices.length > 1
            ? { ...request, lane: device.id, round }
            : { ...request, round },
        device.modelOverride ? device : withModel(device, 'review'),
        requests[index],
        auto,
      ),
    ),
  )
  // One reconciliation for the whole round. A temporary read failure must not discard sessions
  // that already returned successfully.
  await reconcileFreshSessions().catch(() => {})
  const records = useStore.getState().sessionRecords
  const started: { sessionId: string; requestId: string; lane: string | null }[] = []
  const errors: string[] = []
  results.forEach((result, index) => {
    const recovered =
      result.status === 'rejected'
        ? records.find((r) => r.requestIds?.includes(requests[index]))?.id
        : undefined
    if (result.status === 'fulfilled' || recovered) {
      started.push({
        sessionId: result.status === 'fulfilled' ? result.value : recovered!,
        requestId: requests[index],
        lane: replacing ? (replacing.lane ?? null) : devices.length > 1 ? devices[index].id : null,
      })
    } else errors.push(`${devices[index].name}: ${String(result.reason)}`)
  })
  if (!started.length) throw new Error(errors.join('\n'))
  return { started, round, errors }
}

/** Bases a branch can be reviewed against: never the branch itself. */
export function reviewBases(
  source: Worktree,
  tasks: Task[],
  worktrees: Worktree[],
  branches: string[] = [],
) {
  return [
    ...new Set(
      [...worktrees.map((w) => w.branch), ...tasks.map((t) => t.base), ...branches].filter(
        (b): b is string => !!b && b !== source.branch,
      ),
    ),
  ]
}

/** What `reviewBase` decides from, so a change to any of it can be noticed. */
export const reviewBaseInputs = (
  source: Worktree,
  tasks: Task[],
  worktrees: Worktree[],
  branches: string[] = [],
) =>
  JSON.stringify([
    source.path,
    source.branch,
    tasks.find((t) => !t.missing && t.worktree === source.path)?.base ?? null,
    worktrees.find((w) => w.current)?.branch ?? null,
    branches,
  ])
