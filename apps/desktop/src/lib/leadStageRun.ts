import type { AutoRun, MergeRequest, WorkflowAction } from '../types'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'
import { launchOrigin, type SimpleState } from './simple'

/** Lead requests that run one agent, tracked until that agent finishes. */
export const LEAD_STAGE_ACTIONS: readonly WorkflowAction[] = [
  'startPlan',
  'startBuild',
  'startFix',
  'startMerge',
]

/** A running stage request's saved result: the agent whose finish settles it. */
export interface StageRun {
  sessionId: string
  startedMs: number
  /** What a merge stage asked for, to check its outcome. */
  merge?: MergeRequest
  /** Human-readable agent/model used for this stage run, shown in results. */
  agentLabel?: string
}

export function savedStage(result: string | null | undefined): StageRun | null {
  try {
    const run = JSON.parse(result ?? '') as Partial<StageRun>
    return typeof run.sessionId === 'string' && typeof run.startedMs === 'number'
      ? (run as StageRun)
      : null
  } catch {
    return null
  }
}

/**
 * The agents of the lead's running stages and reviews (a `startReview` or council's members),
 * whose questions Chat answers.
 */
export const leadStageSessions = (team: ChatTeam | undefined) =>
  (team?.requests ?? []).flatMap((request) => {
    const run =
      LEAD_STAGE_ACTIONS.includes(request.action) && request.state === 'running'
        ? savedStage(request.result)
        : null
    const reviewers =
      request.state === 'running'
        ? (request.councilRun?.members ?? []).flatMap((m) =>
            m.sessionId && m.state === 'running' ? [m.sessionId] : [],
          )
        : []
    return [...(run ? [run.sessionId] : []), ...reviewers]
  })

/** The sessions an unfinished Auto run tracks, whose questions Chat answers too. */
export const autoSessions = (run: AutoRun | null | undefined) =>
  run && ['running', 'waitingOnYou', 'paused'].includes(run.status)
    ? [run.inputSessionId, run.sessionId, ...(run.laneSessions ?? []).map((l) => l.sessionId)]
        .filter((id): id is string => !!id)
        .filter((id, i, all) => all.indexOf(id) === i)
    : []

/** The scanners, Builder and sub-builders of an unfinished Auto run's provider runs. */
export const autoJobSessions = (
  run: AutoRun | null | undefined,
  providerRuns: readonly ProviderRun[],
) =>
  run && ['running', 'waitingOnYou', 'paused'].includes(run.status)
    ? providerRuns
        .filter((r) =>
          [run.scanRound, run.implementationRun ?? run.implementationLaunch].includes(r.id),
        )
        .flatMap((r) => [r.coordinator, ...r.jobs])
        .flatMap((job) => job?.sessionId ?? [])
    : []

/** A running lead Auto request's saved result: the run whose outcome settles it. */
export interface LeadAutoRun {
  /** For a request that creates a worktree, null until the worktree exists. */
  task: string | null
  /**
   * The run's first runId, which its `ownershipId` keeps through every resume. Missing while Auto
   * starts in a worktree the request created, or until it is read back.
   */
  runId?: string
  story?: string
  stories?: string[]
  previousStories?: Pick<import('../types').Story, 'id' | 'task' | 'taskHead' | 'autoRunId'>[]
  /** The branch of a worktree the request created, which the lead names to the user. */
  branch?: string
  /** Verified user citation for `merge.cleanup: "delete"`, saved before creating the worktree. */
  cited?: string
  /** Waiting to start Auto in an existing worktree, so a restart retries it. */
  starting?: boolean
  /** Pre-allocated runId for this request, so adoption never claims a user-started run. */
  plannedRunId?: string
  /** Prior run lineage in an existing worktree, kept only for reading older saved requests. */
  previousRunId?: string
  /** Set when pauseAuto or stopAuto arrives before startAuto settles, so launch honors it. */
  pendingControl?: 'pause' | 'stop'
}

export function requestStories(settings: Record<string, unknown>): string[] {
  if (Array.isArray(settings.stories))
    return settings.stories.filter((id): id is string => typeof id === 'string')
  return typeof settings.story === 'string' ? [settings.story] : []
}

export function savedAutoRun(result: string | null | undefined): LeadAutoRun | null {
  try {
    const run = JSON.parse(result ?? '') as Partial<LeadAutoRun> | null
    return run &&
      (run.stories === undefined ||
        (Array.isArray(run.stories) && run.stories.every((id) => typeof id === 'string'))) &&
      (run.runId === undefined || typeof run.runId === 'string') &&
      (run.cited === undefined || typeof run.cited === 'string') &&
      (run.starting === undefined || typeof run.starting === 'boolean') &&
      (run.plannedRunId === undefined || typeof run.plannedRunId === 'string') &&
      (run.previousRunId === undefined || typeof run.previousRunId === 'string') &&
      (run.pendingControl === undefined ||
        run.pendingControl === 'pause' ||
        run.pendingControl === 'stop') &&
      (typeof run.task === 'string' || run.task === null)
      ? (run as LeadAutoRun)
      : null
  } catch {
    return null
  }
}

/** Ends a settled `startAuto` result whose run the lead still follows (`leadAuto` `FOLLOWED`). */
export const FOLLOWED = 'Patchbay will note how its run ends.'

/**
 * Settled `startAuto` requests whose run the lead still follows: one that paused for the user and
 * that the lead resumes once they agree. While that run (found by the lineage id its `follow`
 * record saved) is unfinished it stays the lead's, so its Lead badge and canvas links stay too.
 */
export function followedAutoRuns(
  requests: ChatTeam['requests'],
  runOf: (task: string | null) => AutoRun | null | undefined,
) {
  return (requests ?? []).flatMap((request) => {
    if (request.action !== 'startAuto' || !request.result?.endsWith(FOLLOWED)) return []
    const follow = request.follow as { task?: unknown; ownershipId?: unknown } | undefined
    if (!follow || (typeof follow.task !== 'string' && follow.task !== null)) return []
    const task = follow.task as string | null
    const run = runOf(task)
    const alive =
      !!run &&
      (run.ownershipId ?? run.runId) === follow.ownershipId &&
      ['running', 'waitingOnYou', 'paused'].includes(run.status)
    return alive
      ? [
          {
            task,
            story: requestStories(request.settings)[0],
            stories: requestStories(request.settings),
          },
        ]
      : []
  })
}

/**
 * The agents the lead started or took on, beyond its assignments: its stages' and reviews' agents,
 * the sessions it adopted, and the worktrees its running Auto runs work in, including runs it
 * follows after they paused for the user (`followedAutoRuns`, given `runOf`). A settled request's
 * result is its outcome text, so only stages and Auto runs still under way count. `autoRuns` holds
 * the ids of every Auto run it started, ended ones included, and `autoSince` when the
 * one each worktree has now started, both for `leadReview`.
 */
export function leadLaunches(
  team: ChatTeam | undefined,
  runOf?: (task: string | null) => AutoRun | null | undefined,
) {
  const sessions = new Set(Object.keys(team?.scopes ?? {}))
  const tasks = new Set<string | null>()
  const autoRuns = new Set<string>()
  const autoSince = new Map<string | null, number>()
  for (const request of team?.requests ?? []) {
    const stage = LEAD_STAGE_ACTIONS.includes(request.action) ? savedStage(request.result) : null
    if (stage) sessions.add(stage.sessionId)
    for (const member of request.councilRun?.members ?? [])
      if (member.sessionId) sessions.add(member.sessionId)
    const auto = request.action === 'startAuto' ? savedAutoRun(request.result) : null
    if (auto) tasks.add(auto.task)
    if (request.action !== 'startAuto') continue
    const follow = request.follow as
      { task?: string | null; ownershipId?: string; runId?: string } | null | undefined
    const ids = [auto?.runId, follow?.ownershipId, follow?.runId].filter((id) => !!id) as string[]
    for (const id of ids) autoRuns.add(id)
    // Launches logged by earlier builds name the runId of the time, not the lasting ownership id.
    const task = auto ? auto.task : follow?.task
    const run = task === undefined ? undefined : runOf?.(task)
    if (!run || !(ids.includes(run.ownershipId ?? run.runId) || ids.includes(run.runId))) continue
    for (const id of [run.runId, run.ownershipId]) if (id) autoRuns.add(id)
    // Not when the lead asked: a held request starts later, after runs the user may have had here.
    // A capped log starts later than the run did, which can only leave a reviewer unlinked.
    const started = run.log?.[0]?.atMs
    if (task !== undefined && started !== undefined) autoSince.set(task, started)
  }
  if (runOf) for (const { task } of followedAutoRuns(team?.requests, runOf)) tasks.add(task)
  return { sessions, tasks, autoRuns, autoSince }
}

/**
 * Whether the lead started the newest known review in `sessionId`: undefined when none is known.
 * Review sessions are reused, so an older launch says nothing about who started the current one.
 * Council members come from the team's requests, every other review from the worktrees' chat logs
 * (`simples`), which outlive the request, the Auto run and a restart. `autoRuns` are the lead's
 * (`leadLaunches`). `autoSince` is when its run in the session's worktree started: a
 * worktree has one run at a time, so Auto's later launches there are that run's, even logged by an
 * earlier build under an id from a resume in between. Generations are not compared: resuming a
 * reviewer keeps its launch.
 */
export function leadReview(
  sessionId: string,
  team: ChatTeam | undefined,
  autoRuns: ReadonlySet<string>,
  simples: readonly (SimpleState | null | undefined)[],
  autoSince?: number,
): boolean | undefined {
  let newest: { atMs: number; lead: boolean } | undefined
  const launched = (atMs: number, lead: boolean) => {
    if (!newest || atMs >= newest.atMs) newest = { atMs, lead }
  }
  for (const request of team?.requests ?? [])
    for (const member of request.councilRun?.members ?? [])
      if (member.sessionId === sessionId && member.startedMs !== undefined)
        launched(member.startedMs, true)
  // Unsorted (`workflowLog` sorts), since this runs for every reviewer on each render.
  for (const simple of simples)
    for (const entries of [simple?.retainedWorkflow, simple?.log])
      for (const entry of entries ?? []) {
        if (entry.kind !== 'action' || entry.action !== 'review' || entry.sessionId !== sessionId)
          continue
        const origin = launchOrigin(entry)
        launched(
          entry.atMs,
          origin === 'lead' ||
            (origin === 'auto' &&
              ((!!entry.autoRunId && autoRuns.has(entry.autoRunId)) ||
                (autoSince !== undefined && entry.atMs >= autoSince))),
        )
      }
  return newest?.lead
}
