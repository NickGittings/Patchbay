import type { AutoRun, MergeRequest, WorkflowAction } from '../types'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'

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
  /** The branch of a worktree the request created, which the lead names to the user. */
  branch?: string
}

export function savedAutoRun(result: string | null | undefined): LeadAutoRun | null {
  try {
    const run = JSON.parse(result ?? '') as Partial<LeadAutoRun> | null
    return run &&
      (run.runId === undefined || typeof run.runId === 'string') &&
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
            story: typeof request.settings.story === 'string' ? request.settings.story : undefined,
          },
        ]
      : []
  })
}

/**
 * The agents the lead started or took on, beyond its assignments: its stages' and reviews' agents,
 * the sessions it adopted, and the worktrees its running Auto runs work in, including runs it
 * follows after they paused for the user (`followedAutoRuns`, given `runOf`). A settled request's
 * result is its outcome text, so only stages and Auto runs still under way count.
 */
export function leadLaunches(
  team: ChatTeam | undefined,
  runOf?: (task: string | null) => AutoRun | null | undefined,
) {
  const sessions = new Set(Object.keys(team?.scopes ?? {}))
  const tasks = new Set<string | null>()
  for (const request of team?.requests ?? []) {
    const stage = LEAD_STAGE_ACTIONS.includes(request.action) ? savedStage(request.result) : null
    if (stage) sessions.add(stage.sessionId)
    for (const member of request.councilRun?.members ?? [])
      if (member.sessionId) sessions.add(member.sessionId)
    const auto = request.action === 'startAuto' ? savedAutoRun(request.result) : null
    if (auto) tasks.add(auto.task)
  }
  if (runOf) for (const { task } of followedAutoRuns(team?.requests, runOf)) tasks.add(task)
  return { sessions, tasks }
}
