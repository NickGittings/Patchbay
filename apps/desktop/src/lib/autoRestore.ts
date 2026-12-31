import type { AutoRun } from '../types'
import { restoredAgents, restoredPresetIds } from './agentRoles'
import { SEVERITIES } from '../types'
import { isCommitId } from './commitId'
import { EFFORT, finished as ended, STAGES, validOverrides } from './autoSettings'
import { isAgentProvider } from './providers'

const finite = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined)

/** A brief the backend can read, so a tracked terminal can still start. */
function restoredBrief(value: AutoRun['sessionBrief']): AutoRun['sessionBrief'] {
  const auto = value?.auto
  const kickoff = value?.kickoff
  if (
    typeof value?.sessionId !== 'string' ||
    !auto ||
    typeof auto.goal !== 'string' ||
    typeof auto.effortNote !== 'string' ||
    typeof auto.commit !== 'boolean' ||
    !(auto.fixFloor === null || SEVERITIES.includes(auto.fixFloor)) ||
    (kickoff !== undefined && kickoff?.kind !== 'plan')
  )
    return undefined
  return {
    sessionId: value.sessionId,
    auto: {
      ...(auto.autonomous === true ? { autonomous: true } : {}),
      goal: auto.goal,
      ...(typeof auto.importedFrom === 'string' ? { importedFrom: auto.importedFrom } : {}),
      fixFloor: auto.fixFloor,
      effortNote: auto.effortNote,
      commit: auto.commit,
    },
    kickoff: kickoff ? { kind: 'plan' } : undefined,
  }
}

/** The planner whose plan Build accepted. Owned only with a generation to check, as sessions are. */
function restoredPlanner(value: AutoRun['handoffPlanner']): AutoRun['handoffPlanner'] {
  if (typeof value?.sessionId !== 'string') return undefined
  const startedMs = finite(value.startedMs)
  const requestId = typeof value.requestId === 'string' ? value.requestId : undefined
  return {
    sessionId: value.sessionId,
    startedMs,
    requestId,
    generation: finite(value.generation),
    owned: value.owned === true && (startedMs !== undefined || requestId !== undefined),
  }
}

/** Restored controllers are inert; pause kinds preserve choices a scheduler must never override. */
export function restoredAuto(value: unknown, live = false): AutoRun | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const r = value as AutoRun
  if (
    (live &&
      !['running', 'paused', 'waitingOnYou', 'done', 'stopped', 'failed'].includes(r.status)) ||
    typeof r.runId !== 'string' ||
    typeof r.goal !== 'string' ||
    typeof r.device !== 'string' ||
    !STAGES.includes(r.stage) ||
    !Object.hasOwn(EFFORT, r.effort) ||
    !Number.isInteger(r.round) ||
    r.round < 0 ||
    !r.merge ||
    !['ask', 'auto'].includes(r.merge.mode) ||
    typeof r.merge.destinationBranch !== 'string' ||
    !Array.isArray(r.log)
  )
    return null
  if (r.overrides && (typeof r.overrides !== 'object' || !validOverrides(r.overrides))) return null
  const finished = ended(r.status)
  // Legacy pauses have no provenance: treat them as deliberate, rather than resuming them later.
  const pauseKind =
    r.status === 'waitingOnYou'
      ? 'needsUser'
      : r.status === 'paused'
        ? r.pauseKind === 'user' || r.pauseKind === 'lead' || r.pauseKind === 'needsUser'
          ? r.pauseKind
          : ['restored', 'inactive', 'interrupted'].includes(r.pauseKind ?? '')
            ? 'restored'
            : 'user'
        : 'restored'
  const usageWait =
    r.usageWait &&
    Number.isFinite(r.usageWait.atMs) &&
    Array.isArray(r.usageWait.providers) &&
    r.usageWait.providers.length > 0 &&
    r.usageWait.providers.every(isAgentProvider)
      ? {
          providers: r.usageWait.providers,
          atMs: r.usageWait.atMs,
          // A malformed list only loses the early resume, never the wait itself.
          ...(Array.isArray(r.usageWait.windows) &&
          r.usageWait.windows.length > 0 &&
          r.usageWait.windows.every(
            (w) => isAgentProvider(w?.provider) && (w?.key === 'fiveHour' || w?.key === 'weekly'),
          )
            ? { windows: r.usageWait.windows }
            : {}),
        }
      : undefined
  const limitedProviders =
    r.status === 'paused' &&
    r.pauseKind === 'usage' &&
    Array.isArray(r.limitedProviders) &&
    r.limitedProviders.length > 0 &&
    r.limitedProviders.every(isAgentProvider)
      ? r.limitedProviders
      : undefined
  const choice = r.usageChoice
  const usageChoice =
    r.status === 'paused' &&
    r.pauseKind === 'usage' &&
    (usageWait || (limitedProviders && choice === 'stay'))
      ? choice === 'stay' || choice === 'resume'
        ? choice
        : choice &&
            typeof choice === 'object' &&
            !Array.isArray(choice) &&
            typeof choice.wakeId === 'string' &&
            /^[a-f0-9]{32}$/.test(choice.wakeId)
          ? { wakeId: choice.wakeId }
          : undefined
      : undefined
  const trigger = r.resumeTrigger
  const scheduled =
    !finished &&
    r.status === 'paused' &&
    trigger &&
    Number.isFinite(trigger.atMs) &&
    ((trigger.kind === 'time' && r.pauseKind === 'scheduled') ||
      (trigger.kind === 'usage' &&
        r.pauseKind === 'usage' &&
        usageChoice !== 'stay' &&
        (r.resumeOnUsageReset === true || !!usageChoice) &&
        trigger.atMs === usageWait?.atMs &&
        usageWait))
      ? trigger
      : undefined
  const validationChecks = Array.isArray(r.validationChecks)
    ? r.validationChecks.flatMap((check) => {
        if (typeof check?.id !== 'string' || !['passed', 'failed', 'notRun'].includes(check.status))
          return []
        return [
          {
            id: check.id,
            status: check.status,
            title: typeof check.title === 'string' ? check.title : undefined,
            detail: typeof check.detail === 'string' ? check.detail : undefined,
          },
        ]
      })
    : undefined
  const restoredPause =
    r.status === 'paused' &&
    ((r.pauseKind === 'usage' && (usageWait || limitedProviders)) ||
      (r.pauseKind === 'scheduled' && scheduled))
      ? r.pauseKind
      : pauseKind
  const importedFrom = typeof r.importedFrom === 'string' ? r.importedFrom : undefined
  return {
    autonomous: r.autonomous === true,
    restartPending:
      r.autonomous === true &&
      (r.status === 'running' ||
        (r.status === 'paused' && r.pauseKind === 'restored' && r.restartPending === true)),
    recovery:
      r.recovery &&
      STAGES.includes(r.recovery.stage) &&
      typeof r.recovery.mark === 'string' &&
      Number.isInteger(r.recovery.attempts) &&
      r.recovery.attempts >= 0 &&
      r.recovery.attempts <= 3 &&
      typeof r.recovery.reason === 'string'
        ? {
            stage: r.recovery.stage,
            mark: r.recovery.mark,
            attempts: r.recovery.attempts,
            action: typeof r.recovery.action === 'string' ? r.recovery.action : undefined,
            atMs: finite(r.recovery.atMs),
            pending: r.recovery.pending === true,
            reason: r.recovery.reason,
          }
        : undefined,
    resumeOnUsageReset: r.resumeOnUsageReset === true,
    usageWait:
      !finished && r.status === 'paused' && r.pauseKind === 'usage' ? usageWait : undefined,
    resumeTrigger: scheduled,
    limitedProviders,
    usageChoice: scheduled || usageChoice === 'stay' ? usageChoice : undefined,
    runId: r.runId,
    ...(typeof r.ownershipId === 'string' ? { ownershipId: r.ownershipId } : {}),
    // Without its request a resumed run could not find the Builder it already dispatched.
    ...(typeof r.buildRequest === 'string' && r.buildRequest
      ? { buildRequest: r.buildRequest }
      : {}),
    ...(typeof r.continueReview === 'boolean' ? { continueReview: r.continueReview } : {}),
    ...(typeof r.fixChosen === 'boolean' ? { fixChosen: r.fixChosen } : {}),
    handoffPlanner: r.stage === 'implement' ? restoredPlanner(r.handoffPlanner) : undefined,
    stage: r.stage,
    goal: r.goal,
    ...(importedFrom !== undefined ? { importedFrom } : {}),
    ...(r.revalidate === true ? { revalidate: true } : {}),
    ...(Array.isArray(r.reviewChecks) && r.reviewChecks.every((c) => typeof c === 'string')
      ? { reviewChecks: r.reviewChecks }
      : {}),
    effort: r.effort,
    overrides: r.overrides,
    defaultOverrides: Array.isArray(r.defaultOverrides) ? r.defaultOverrides : undefined,
    merge: {
      ...r.merge,
      mode: importedFrom ? 'ask' : r.merge.mode,
      // A run that named no cleanup stays that way, for the setting to decide.
      cleanup: (['ask', 'keep', 'delete'] as const).find((c) => c === r.merge.cleanup),
    },
    device: r.device,
    agents: restoredAgents(r.agents),
    scanners: Array.isArray(r.scanners) ? restoredPresetIds(r.scanners) : undefined,
    workers: Array.isArray(r.workers) ? restoredPresetIds(r.workers) : undefined,
    scanRound: typeof r.scanRound === 'string' ? r.scanRound : undefined,
    implementationRun: typeof r.implementationRun === 'string' ? r.implementationRun : undefined,
    implementationLaunch:
      typeof r.implementationLaunch === 'string' ? r.implementationLaunch : undefined,
    reviewers: Array.isArray(r.reviewers) ? restoredPresetIds(r.reviewers) : undefined,
    // Reviewers beside the tracked session keep running in the service too.
    laneSessions: Array.isArray(r.laneSessions)
      ? r.laneSessions.flatMap((l) =>
          l && typeof l.sessionId === 'string'
            ? [
                {
                  sessionId: l.sessionId,
                  startedMs: finite(l.startedMs),
                  ...(typeof l.requestId === 'string' ? { requestId: l.requestId } : {}),
                  ...(typeof l.lane === 'string' || l.lane === null ? { lane: l.lane } : {}),
                  ...(finite(l.turnSince) !== undefined ? { turnSince: finite(l.turnSince) } : {}),
                  ...(l.observedWorking === true ? { observedWorking: true } : {}),
                },
              ]
            : [],
        )
      : undefined,
    branch: typeof r.branch === 'string' ? r.branch : undefined,
    // Without its Start commit, a run in place has nothing to review against.
    ...(typeof r.baseCommit === 'string' && isCommitId(r.baseCommit)
      ? { baseCommit: r.baseCommit }
      : {}),
    round: r.round,
    status: finished ? r.status : 'paused',
    background: r.background === true,
    pauseKind: finished ? undefined : restoredPause,
    pausedMs: finished
      ? undefined
      : ((r.status === 'paused' ? finite(r.pausedMs) : undefined) ?? Date.now()),
    // Agents outlive the app in the session service, so Auto keeps tracking (and owning) them.
    sessionId: typeof r.sessionId === 'string' ? r.sessionId : undefined,
    // Ownership needs the launch's start time, or a later session under the same id would count.
    // Owned only with a generation to check: its start time, else its launch request.
    sessionOwned:
      r.sessionOwned === true &&
      (finite(r.sessionStartedMs) !== undefined || typeof r.sessionRequestId === 'string'),
    sessionStartedMs: finite(r.sessionStartedMs),
    sessionRequestId: typeof r.sessionRequestId === 'string' ? r.sessionRequestId : undefined,
    sessionLane:
      typeof r.sessionLane === 'string' || r.sessionLane === null ? r.sessionLane : undefined,
    reviewRound: typeof r.reviewRound === 'string' ? r.reviewRound : undefined,
    turnSince: finite(r.turnSince),
    launchAtMs: finite(r.launchAtMs),
    observedWorking: r.observedWorking === true,
    sessionBrief: restoredBrief(r.sessionBrief),
    planMark: typeof r.planMark === 'string' ? r.planMark : undefined,
    plannerTurn: typeof r.plannerTurn === 'boolean' ? r.plannerTurn : undefined,
    waitingFor:
      r.waitingFor === 'fixBudget'
        ? 'fixBudget'
        : // A pause made on an agent's question stays one. A live input wait is not kept: the
          // question may have been answered while the app was closed.
          r.waitingFor === 'agentInput' && r.status === 'paused' && restoredPause === 'needsUser'
          ? 'agentInput'
          : undefined,
    validationChecks,
    validationOverridden:
      (r.validationOverridden === true && !!validationChecks?.length) || undefined,
    validationMark: typeof r.validationMark === 'string' ? r.validationMark : undefined,
    validationHead: typeof r.validationHead === 'string' ? r.validationHead : undefined,
    reviewedHead: typeof r.reviewedHead === 'string' ? r.reviewedHead : undefined,
    validation: Array.isArray(r.validation)
      ? r.validation.filter(
          (report) =>
            report &&
            report.plan &&
            Array.isArray(report.plan.skipped) &&
            Array.isArray(report.results),
        )
      : undefined,
    validationFindings: typeof r.validationFindings === 'string' ? r.validationFindings : undefined,
    log: r.log
      .filter((l) => l && Number.isFinite(l.atMs) && typeof l.text === 'string')
      .slice(-100),
    // `gateError` isn't restored: only a live approval wait reports one, and it polls again.
    reason: finished
      ? typeof r.reason === 'string'
        ? r.reason
        : undefined
      : restoredPause === 'usage' ||
          restoredPause === 'scheduled' ||
          pauseKind === 'user' ||
          pauseKind === 'lead' ||
          pauseKind === 'needsUser'
        ? typeof r.reason === 'string'
          ? r.reason
          : 'Paused — Resume?'
        : 'Restored after restart — Resume?',
    ...(live
      ? {
          status: r.status,
          pauseKind: r.pauseKind,
          pausedMs: finite(r.pausedMs),
          restartPending: r.restartPending,
          waitingFor: r.waitingFor,
          stopPending: r.stopPending,
          reason: r.reason,
          ...(usageWait &&
          r.usageWait?.keep === true &&
          !finished &&
          r.status === 'paused' &&
          r.pauseKind === 'usage'
            ? { usageWait: { ...usageWait, keep: true } }
            : {}),
          ...(r.backup ? { backup: r.backup } : {}),
          ...(finite(r.taskDoneAtMs) !== undefined ? { taskDoneAtMs: finite(r.taskDoneAtMs) } : {}),
        }
      : {}),
  }
}
