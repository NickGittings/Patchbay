import { wakeChoice } from './usageResume'
import { continuingRun, transferring } from './mainWindow'
import { LEAD_BUSY_ELSEWHERE, autoOwnership, completeAutoTask } from './chatTeams'
import { requireDeviceAuth, ProviderSetupRequired } from './providerAuth'
import { waitForSetup } from './worktreeSetup'
import { agentGoal, untrusted } from './untrusted'
import { emitAutoChange, runReviewChecks, type CheckOutcome } from '../extensions/autoEvents'
import {
  createProviderRun,
  controlProviderRun,
  driveProviderRuns,
  hasFailedJob,
  findProviderRun,
  providerRuns,
  type ProviderRun,
} from './orchestration'
import { profileHookProvider, commandProfile } from './agentProfiles'
import {
  exhaustedWindows,
  presetProvider,
  providerName,
  usageProvider,
  refreshUsage,
  usageBlock,
  usageClearedSince,
  usageWarnings,
  useUsage,
} from './usage'
import { shallow } from 'zustand/shallow'
import { projectOf, projectStateOf, useStore } from '../store'
import {
  AUTO_AGENT_ROLES,
  type TerminalSpec,
  PLAN_SCOPE,
  SET_AUTO_STAGE,
  TASK_ROOT_SCOPE,
  REVIEW_SCOPE,
  MERGE_SCOPE,
  MAIN_PLANNING_TASK,
  TERMINAL_RUNNING,
  LEGACY_WORKTREE_BUSY,
  WORKTREE_BUSY,
  plannerSessionId,
  type AgentRole,
  type AutoBrief,
  type AutoLaunch,
  type AutoRun,
  type AutoStage,
  type Continuation,
  type MergeRequest,
  type Project,
  type Severity,
  type ReviewFindings,
  type MergeOutcome,
  type ActionReport,
  type Worktree,
  type DeviceManifest,
  type SessionRecord,
  type SessionState,
  ACTION_BUSY,
} from '../types'
import {
  agentProvider,
  buildControl,
  gitBranches,
  gitReview,
  gitWorktrees,
  mergeBranchOutcome,
  mergeDestinationResolve,
  mergeOutcome,
  planRead,
  proposalRead,
  reviewRead,
  terminalSnapshot,
  terminalPrompt,
  terminalStop,
  graphValidationCancel,
} from './ipc'
import { graphActionIn } from './actions'
import {
  backupContext,
  decideBackup,
  firstUsable,
  loadBackupModels,
  matchedPreset,
  nearResetMs,
  presetSpent,
  recordPreset,
  savedBackups,
  switchText,
  takingOver,
} from './agentBackups'
import { agentDevices, agentTerminal, planTerminals } from './plan'
import {
  jobRole,
  jobTerminal,
  namesRejection,
  recordedModel,
  rejectionText,
  withModel,
  type ModelRole,
} from './agentModels'
import { simpleStageOf } from './simple'
import { recordSwitch } from './backupNotice'
import { CONTINUE_PROMPT } from './limitState'
import {
  BUILD_UNCERTAIN,
  BUILDER_ACCEPTED,
  BUILDER_WORKING,
  PLANNER_WAIT,
  PLANNER_QUESTION,
} from './buildTransition'
import { implementPlannerPlan } from './planHandoff'
import { refreshTasks } from './tasks'
import { fixReviewFindings } from './reviewHandoff'
import { chooseFix, continueReview, FIXER_WORKING, REVIEWER_WORKING } from './fixOwner'
import { assigned } from './agentRoles'
import { waitingOnBackground } from './review'
import {
  DEFAULT_BRANCHES,
  defaultMergeDestination,
  reviewBaseInputs,
  reviewState,
  startMerge,
  startReviewAgent,
  startReviewAgents,
} from './reviewAgents'
import {
  blockingCount as verdictBlocking,
  mergeReadiness,
  reviewBase,
  reviewRecordForFix,
  verdictKind,
} from './reviewGate'
import { reconcileFreshSessions, startTerminal } from './sessions'

import {
  EFFORT,
  automaticMerge,
  incompleteChecks,
  hasActionFailures,
  hasValidationFailures,
  canOverrideValidation,
  effortSettings,
  integrated,
  STAGE_LABELS,
  redirectBlocker,
  type RedirectStage,
  STATUS_LABELS,
  taskPassed,
  unfinished,
  validOverrides,
  mergeApprovalPrompt,
  overrideMessage,
} from './autoSettings'
import { fnv1a } from './hash'
import { checkHooks, hooksUsable, type HookProvider } from './agentHooks'
import { autoRuns, autoWorkspace, offersUsageWake, sameAutoRun, wakePreference } from './autoState'
import { recordStageLaunch, refuseWhileAutoRuns, type StageAction } from './stageRecord'
import { taskOfWorktree } from './launchStage'
import { completeAutoStories, relinkAutoStories } from './stories'
import { cleanupJobs, reportWorktreeCleanup } from './mergeCleanup'
import { autoWorktreeCleanupEnabled } from './worktreeCleanup'
import { withTerminalAuthority } from './simpleComposer'
import type { AgentProvider } from '../types'
export { EFFORT, STAGES, STAGE_LABELS, effortSettings } from './autoSettings'

export const blockingCount = (findings: ReviewFindings | null, floor: Severity) =>
  verdictBlocking(findings?.verdict, floor)
/** One finding per failed validation terminal, for the fix agent's briefing. */
export function validationFailures(reports: ActionReport[], name: (sessionId: string) => string) {
  return reports
    .flatMap((report) =>
      report.results
        .filter((r) => !taskPassed(r))
        .map(
          (r) =>
            `[high] Validation failed: ${name(r.sessionId)} ${r.outcome}${r.exitCode === null ? '' : ` (exit ${r.exitCode})`}${r.message ? `: ${r.message}` : ''}`,
        ),
    )
    .join('\n')
}
// Redirects clear the attempt, but Fix still needs the failures if its summary was lost.
function recordedFailures(run: AutoRun) {
  if (run.validationFindings) return run.validationFindings
  const failures = [
    validationFailures(run.validation ?? [], (id) => id),
    ...(run.validationChecks ?? [])
      .filter((check) => check.status === 'failed')
      .map((check) => `Review check failed: ${check.id}`),
  ].filter(Boolean)
  return failures.length ? untrusted('validation', failures.join('\n')) : undefined
}

export interface AutoSnapshot {
  plan: string
  proposal: boolean
  /** Fingerprint of the project plan and proposal, to tell whether a planner wrote new ones. */
  planMark: string
  goal: string
  source: Worktree
  worktrees: Worktree[]
  branches: string[]
  base: string
  changedComponents: string[]
  hasChanges: boolean
  /** HEAD plus changed paths and modification stamps, including uncommitted work. */
  workMark?: string
  findings: ReviewFindings | null
  freshness: import('./reviewGate').ReviewFreshness
  outcome: MergeOutcome
  agents: {
    sessionId: string
    stage: AutoStage
    state: string
    sinceMs: number
    backgroundWork?: boolean
  }[]
  reviewRecord?: SessionRecord
  /** The run works in place: `base` is a commit, not a branch, and nothing is merged. */
  inPlace: boolean
  /** What the base was judged from (`reviewBaseInputs`), to notice when a branch base appears. */
  baseInputs: string
}
/** A run working in place reviews against its Start commit and finishes without merging. */
export const inPlace = (run: Pick<AutoRun, 'baseCommit'>) => !!run.baseCommit
/** A run in place merges nothing, so it has no destination or cleanup. */
export const IN_PLACE_MERGE: AutoRun['merge'] = { mode: 'ask', destinationBranch: '' }
/** Where a run goes once review leaves nothing to fix: the merge gate, or Done for a run in place. */
export const afterReview = (run: Pick<AutoRun, 'baseCommit'>): 'mergeGate' | 'done' =>
  inPlace(run) ? 'done' : 'mergeGate'
export type Decision = {
  stage: AutoStage
  status: AutoRun['status']
  reason: string
  sessionId?: string
  turnSince?: number
  observedWorking?: boolean
  waitingFor?: AutoRun['waitingFor']
}
export function reviewDecision(run: AutoRun, findings: ReviewFindings | null): Decision {
  // Issues without a single counted finding can't be weighed against the severity floor.
  const verdict = verdictKind(findings?.verdict)
  if (verdict === 'none' || verdict === 'unreadable' || findings?.truncated)
    return {
      stage: 'review',
      status: 'paused',
      reason: noVerdictPause(findings),
    }
  const count = blockingCount(findings, effortSettings(run).severityFloor)
  if (count > 0 || run.validationFindings) {
    if (run.round >= effortSettings(run).maxRounds)
      return {
        stage: 'fix',
        status: run.autonomous ? 'failed' : 'waitingOnYou',
        waitingFor: 'fixBudget',
        reason: `Fix budget exhausted (${run.round} rounds). ${count} blocking finding(s) remain.${run.validationFindings ? ' Validation still needs attention.' : ''}`,
      }
    return {
      stage: 'fix',
      status: 'running',
      reason: `${count} blocking finding(s)${run.validationFindings ? '; validation needs attention' : ''}`,
    }
  }
  return afterReview(run) === 'done'
    ? { stage: 'done', status: 'done', reason: 'Review is clean' }
    : { stage: 'mergeGate', status: 'running', reason: 'No blocking findings remain' }
}
/** The run's reason while its agent's turn ended with background work still running. */
export const BACKGROUND_WAIT = "Waiting for the agent's background work"
/** Why a finished review has no verdict to act on. */
const noVerdictPause = (findings: ReviewFindings | null) =>
  findings?.reviewers.length && findings.reviewers.every((r) => !r.finished)
    ? 'The review wrote no findings'
    : "Couldn't read the review verdict — open findings"
/** Whether the plan was saved since this run's planner launched. */
const savedNewPlan = (run: AutoRun, snapshot: AutoSnapshot) =>
  run.planMark !== undefined &&
  snapshot.planMark !== run.planMark &&
  !!(snapshot.plan.trim() || snapshot.proposal)
/**
 * Existing manual work takes precedence over a remembered stage. A `fresh` run (just started, with
 * its own goal) treats a branch whose earlier work is already merged as a new start, not as done.
 */
export function inferStage(snapshot: AutoSnapshot, run: AutoRun, fresh = false): Decision {
  const busy = snapshot.agents.find((a) => a.state === 'working' || a.state === 'needsInput')
  if (busy)
    return {
      stage: busy.stage,
      status: busy.state === 'needsInput' ? 'waitingOnYou' : 'running',
      reason: busy.state === 'needsInput' ? 'Agent needs input' : 'Waiting for the current agent',
      sessionId: busy.sessionId,
      turnSince: busy.sinceMs,
      observedWorking: busy.state === 'working',
      waitingFor: busy.state === 'needsInput' ? 'agentInput' : undefined,
    }
  // The run's own agent hasn't finished while its background work goes on, unless what it was
  // asked for already exists. Review rounds judge their reviewers themselves.
  const waiting = snapshot.agents.find(
    (a) => a.backgroundWork && a.sessionId === run.sessionId && a.stage !== 'review',
  )
  if (
    waiting &&
    !(waiting.stage === 'plan' && savedNewPlan(run, snapshot)) &&
    !(waiting.stage === 'merge' && integrated(snapshot.outcome))
  )
    return {
      stage: waiting.stage,
      status: 'running',
      reason: BACKGROUND_WAIT,
      sessionId: waiting.sessionId,
      // Before this report, so the turn still counts as the one being waited on.
      turnSince: waiting.sinceMs - 1,
    }
  if (run.stage === 'plan' && !fresh) {
    // A planner that answered after Auto paused may have saved its plan since.
    if (
      run.planMark !== undefined &&
      snapshot.planMark !== run.planMark &&
      (snapshot.plan.trim() || snapshot.proposal)
    )
      return { stage: 'implement', status: 'running', reason: 'Planner saved a new plan' }
    // Otherwise keep waiting on the run's own planner, at its prompt, for its next turn.
    const planner = snapshot.agents.find((a) => a.sessionId === run.sessionId && a.stage === 'plan')
    if (planner)
      return {
        stage: 'plan',
        status: 'running',
        reason: "Waiting for the planner's next turn",
        sessionId: planner.sessionId,
        turnSince: planner.sinceMs,
      }
  }
  if (integrated(snapshot.outcome)) {
    // A new goal on merged work: a fresh run, or one still planning or implementing it, starts
    // over; findings of the merged work don't apply to it.
    const startingOver =
      !snapshot.hasChanges && (fresh || run.stage === 'plan' || run.stage === 'implement')
    if (!startingOver) return { stage: 'done', status: 'done', reason: 'Branch is integrated' }
    if (run.stage === 'implement' && (snapshot.plan.trim() || snapshot.proposal))
      return { stage: 'implement', status: 'running', reason: 'Saved plan is ready' }
    return { stage: 'plan', status: 'running', reason: 'Earlier work is merged; plan the new goal' }
  }
  if (
    !fresh &&
    snapshot.hasChanges &&
    (snapshot.freshness !== 'current' ||
      blockingCount(snapshot.findings, effortSettings(run).severityFloor) === 0) &&
    run.stage === 'validate' &&
    !run.validationOverridden &&
    incompleteChecks(run).length
  )
    return { stage: 'validate', status: 'running', reason: 'Retry validation' }
  if (snapshot.freshness === 'current') {
    const decision = reviewDecision(run, snapshot.findings)
    // In place, clean findings of an unchanged HEAD are the last run's; a new goal starts over.
    if (
      inPlace(run) &&
      decision.stage === 'done' &&
      !snapshot.hasChanges &&
      (fresh || run.stage === 'plan' || run.stage === 'implement')
    )
      return run.stage === 'implement' && (snapshot.plan.trim() || snapshot.proposal)
        ? { stage: 'implement', status: 'running', reason: 'Saved plan is ready' }
        : {
            stage: 'plan',
            status: 'running',
            reason: 'Earlier work is reviewed; plan the new goal',
          }
    if (decision.stage === 'mergeGate' && needsValidation(snapshot, run))
      return { stage: 'validate', status: 'running', reason: 'Validate the current changes' }
    return decision
  }
  if (snapshot.hasChanges) {
    const accepted =
      !fresh &&
      run.validationOverridden &&
      run.validationHead === snapshot.source.head &&
      run.validationMark === snapshot.workMark &&
      !needsValidation(snapshot, run)
    return {
      stage: validates(run) && !accepted ? 'validate' : 'review',
      status: 'running',
      reason: `Findings are ${snapshot.freshness}`,
    }
  }
  if (run.stage === 'implement' && (snapshot.plan.trim() || snapshot.proposal))
    return { stage: 'implement', status: 'running', reason: 'Saved plan is ready' }
  return { stage: 'plan', status: 'running', reason: 'Describe the task to plan' }
}
const INTERRUPTED = 'Finishing the stage its usage limit interrupted'
/**
 * An agent stopped mid-turn by a limit may leave changes that look like finished work, or a merge
 * the user already approved. The run goes back to that stage rather than past it.
 */
function interruptedStage(decision: Decision, snapshot: AutoSnapshot, run: AutoRun): Decision {
  const unfinishedWork =
    ['implement', 'fix'].includes(run.stage) && ['validate', 'review'].includes(decision.stage)
  const approvedMerge =
    run.stage === 'merge' &&
    decision.stage === 'mergeGate' &&
    !!run.reviewedHead &&
    mergeableHead(snapshot, run) === run.reviewedHead
  // Reviewers change nothing, so the validation before them still stands for the same work.
  const validatedReview =
    run.stage === 'review' &&
    decision.stage === 'validate' &&
    !!run.validation &&
    !hasValidationFailures(run) &&
    run.validationHead === snapshot.source.head &&
    run.validationMark === snapshot.workMark
  // Its backup may itself be held before launch: `backup` lasts only for this stage.
  const held = !run.sessionId && Object.values(run.backup?.agents ?? {}).some((b) => b.continuation)
  return (run.limitedProviders?.length || held) &&
    !decision.sessionId &&
    (unfinishedWork || approvedMerge || validatedReview)
    ? { stage: run.stage, status: 'running', reason: INTERRUPTED }
    : decision
}
/** Validation runs the project's checks (by effort) and the extensions' review checks. */
const validates = (run: AutoRun) =>
  effortSettings(run).validate || hasValidationFailures(run) || !!run.reviewChecks?.length
/** Whether validation runs the project's own actions, not only extension checks. */
const runsActions = (run: AutoRun) =>
  effortSettings(run).validate ||
  !!run.revalidate ||
  hasActionFailures(run) ||
  !run.reviewChecks?.length
export function nextStep(
  run: AutoRun,
  findings: ReviewFindings | null = null,
  outcome?: MergeOutcome,
): Decision {
  const step = (stage: AutoStage, reason: string): Decision => ({
    stage,
    status: 'running',
    reason,
  })
  switch (run.stage) {
    case 'scan':
      return step('plan', 'Scan reports are ready')
    case 'plan':
      return step('implement', 'Plan finished')
    case 'implement':
    case 'fix':
      // Only a passing validation (or skipping it) settles failures, whatever the effort.
      return step(validates(run) ? 'validate' : 'review', 'Work finished; review again')
    case 'validate':
      return step('review', 'Validation finished')
    case 'review':
      return reviewDecision(run, findings)
    case 'mergeGate':
      // Automatic merge covers only a branch Auto saw reviewed, never an imported tracker story.
      return !automaticMerge(run) || !run.reviewedHead
        ? {
            stage: 'mergeGate',
            status: 'waitingOnYou',
            reason: mergeApprovalPrompt(run),
          }
        : step('merge', 'Merging automatically')
    case 'merge':
      return integrated(outcome)
        ? { stage: 'done', status: 'done', reason: 'Branch is integrated' }
        : {
            stage: 'merge',
            status: 'waitingOnYou',
            reason:
              outcome === 'inProgress'
                ? 'Merge is still in progress'
                : outcome === 'dirty'
                  ? 'Merge did not complete: destination has uncommitted changes'
                  : outcome === 'notMerged'
                    ? 'Merge did not complete: changes have not been merged'
                    : 'Merge did not complete: unable to confirm the result',
            waitingFor: 'agentInput',
          }
    case 'done':
      return { stage: 'done', status: 'done', reason: 'Finished' }
  }
}
/**
 * The HEAD Auto may merge without asking: only one whose current findings cover the whole worktree
 * and leave nothing to fix at this run's severity floor, with validation passing.
 */
function needsValidation(snapshot: AutoSnapshot, run: AutoRun) {
  return (
    automaticMerge(run) &&
    validates(run) &&
    (run.validationHead !== snapshot.source.head ||
      !run.validation ||
      ((!run.validationOverridden || !run.validationChecks?.length) &&
        incompleteChecks(run).length > 0) ||
      hasValidationFailures(run) ||
      (!!snapshot.workMark && run.validationMark !== snapshot.workMark))
  )
}
export function mergeableHead(snapshot: AutoSnapshot, run: AutoRun) {
  // The same gate as every other merge, at this run's severity floor and against its base.
  const gate = mergeReadiness({
    findings: snapshot.findings,
    source: snapshot.source,
    destination: snapshot.base,
    floor: effortSettings(run).severityFloor,
  })
  return !needsValidation(snapshot, run) &&
    snapshot.freshness === 'current' &&
    gate.ready &&
    reviewDecision(run, snapshot.findings).stage === 'mergeGate'
    ? snapshot.source.head
    : undefined
}
/** The whole plan when there is one, which the user can edit before starting. */
export function inferredGoal(plan: string, title: string, notes: string, branch: string) {
  return plan.trim() || [title, notes].filter(Boolean).join('\n\n') || branch
}

/** Enough to notice a rewritten plan without persisting its text. */
const fingerprint = (text: string) => `${text.length}:${fnv1a(text).toString(16)}`

function workspace(projectId: string, task: string | null) {
  return autoWorkspace(projectStateOf(projectId), task)
}
export const autoRun = (projectId: string, task: string | null) => workspace(projectId, task)?.auto
function pauseDefaults(update: Partial<AutoRun>): Partial<AutoRun> {
  // Any status change settles a pending Stop unless the update keeps it explicitly.
  if (update.status) update = { stopPending: undefined, usageChoice: undefined, ...update }
  if (update.status === 'paused') {
    return {
      resumeTrigger: undefined,
      usageWait: undefined,
      limitedProviders: undefined,
      pauseKind: 'needsUser',
      pausedMs: Date.now(),
      ...update,
    }
  } else if (update.status) {
    return {
      ...update,
      resumeTrigger: undefined,
      usageWait: undefined,
      limitedProviders: undefined,
      pauseKind: undefined,
      pausedMs: undefined,
    }
  }
  return update
}
/** The story linked to `run`, including across a resume before `relinkAutoStories` finishes
 * or immediately after a grouped claim. */
function linkedStoryId(
  projectId: string,
  run: AutoRun,
  previousRunId?: string,
  pendingStoryId?: string,
) {
  const stories = projectStateOf(projectId)?.stories ?? []
  const ids = new Set(
    [run.runId, previousRunId, run.ownershipId].filter((id): id is string => !!id),
  )
  const linked = stories.find((story) => !!story.autoRunId && ids.has(story.autoRunId))
  if (linked) return linked.id
  return pendingStoryId && stories.some((story) => story.id === pendingStoryId)
    ? pendingStoryId
    : null
}
function patch(
  projectId: string,
  task: string | null,
  update: Partial<AutoRun>,
  text?: string,
  releaseOwnership = true,
) {
  const run = autoRun(projectId, task)
  if (!run) return
  update = pauseDefaults(update)
  if (update.stage && update.stage !== run.stage) {
    update.recovery = undefined
    update.backup = undefined
  }
  if ((update.stage && update.stage !== 'implement') || update.sessionId)
    update.handoffPlanner = undefined
  // Dropping a Builder it tracked means giving it up: the same request would adopt it again.
  if (
    run.sessionId &&
    'sessionId' in update &&
    !update.sessionId &&
    !update.buildRequest &&
    (run.stage === 'implement' || update.stage === 'implement')
  )
    update.buildRequest = crypto.randomUUID()
  if (update.status && update.status !== 'running') update.restartPending = false
  // A run in place has no merge to finish its task, so finishing the run does.
  if (update.status === 'done' && inPlace(run)) update.taskDoneAtMs = Date.now()
  const next = { ...run, ...update }
  if (typeof run.usageChoice === 'object' && !next.usageChoice) {
    const wake =
      (run.resumeTrigger?.atMs ?? 0) <= Date.now()
        ? 'Wake deadline reached'
        : 'Cancelling pending wake'
    text = text ? text + '. ' + wake : wake
  }
  // An agent's question outlasts changes that leave its pause alone. A status change (a resume, a
  // new pause, a stop, a failed resume) states its own wait.
  const heldWait =
    run.waitingFor === 'agentInput' &&
    run.status === 'paused' &&
    !update.status &&
    next.pauseKind === 'needsUser' &&
    !('waitingFor' in update)
      ? run.waitingFor
      : undefined
  if (
    next.stage !== 'scan' &&
    next.stage !== 'plan' &&
    (next.stage !== 'implement' || next.sessionId)
  )
    update.plannerTurn = false
  const moved = next.stage !== run.stage || next.status !== run.status
  useStore.getState().patchTask(projectId, task, {
    auto: {
      ...run,
      waitingFor: heldWait,
      inputSessionId: undefined,
      // Only the approval wait reports these, again on its next poll.
      gateError: undefined,
      ...update,
      log: text ? [...run.log, { atMs: Date.now(), text }].slice(-100) : run.log,
    },
  })
  if (moved) {
    emitAutoChange({
      projectId,
      taskId: task,
      runId: next.runId,
      storyId: linkedStoryId(projectId, next, run.runId),
      stage: next.stage,
      status: next.status,
      previousStage: run.stage,
      previousStatus: run.status,
    })
  }
  if (update.status === 'done' || (update.status === 'stopped' && releaseOwnership))
    void autoOwnership(projectId, task, false, run.ownershipId ?? run.runId)
      .then(() => (update.status === 'done' ? completeAutoTask(projectId, task) : undefined))
      .catch((e) => {
        // The refresh retries it once the lead's other work settles.
        if (!String(e).includes(LEAD_BUSY_ELSEWHERE))
          useStore.getState().setMessage(String(e), undefined, undefined, 'error')
      })
  // After any relink still saving, so the stories are found under the id the run now has.
  if (update.status === 'done')
    void completeRunStories(projectId, task, next.runId).catch((e) =>
      useStore
        .getState()
        .setMessage(
          `Could not save the story’s completion: ${String(e)}`,
          undefined,
          undefined,
          'error',
        ),
    )
}
export function driveable(projectId: string, task: string | null, run = autoRun(projectId, task)) {
  const s = useStore.getState()
  return (
    (s.project?.id === projectId && s.activeTask === task) ||
    ((run?.background === true ||
      run?.autonomous === true ||
      continuingRun(projectId, run?.runId)) &&
      s.projectOrder.includes(projectId) &&
      !!projectStateOf(projectId))
  )
}
/** The chat action each launching Auto stage records. */
const AUTO_LAUNCHES = {
  plan: 'plan',
  implement: 'implement',
  review: 'review',
  fix: 'fix',
  merge: 'merge',
} as const satisfies Partial<Record<AutoStage, StageAction>>
function checkedOutMergeRequest(
  { source, worktrees }: Pick<AutoSnapshot, 'source' | 'worktrees'>,
  destinationBranch: string,
): MergeRequest | null {
  const destination = worktrees.find(
    (w) => w.branch === destinationBranch && w.path !== source.path,
  )
  if (!destination) return null
  return {
    source: source.path,
    sourceBranch: source.branch!,
    destination: destination.path,
    destinationBranch,
  }
}

async function resolveAutoMergeRequest(
  project: Project,
  source: AutoSnapshot['source'],
  run: AutoRun,
  /** The checkout a stopped merge agent left its work in, for the agent that continues it. */
  continuing?: Pick<Worktree, 'path'>,
): Promise<MergeRequest> {
  const { destinationBranch } = run.merge
  let request: MergeRequest
  // Resolving refuses a checkout with changes; the launch checks what a stopped agent left.
  if (continuing)
    request = {
      source: source.path,
      sourceBranch: source.branch!,
      destination: continuing.path,
      destinationBranch,
    }
  else
    try {
      request = await mergeDestinationResolve(
        project,
        source.path,
        source.branch!,
        destinationBranch,
      )
    } finally {
      // Publish a newly registered checkout, including when validation failed after creation.
      void refreshTasks(project.projectId).catch(() => {})
    }
  // Pin the reviewed HEAD whenever Auto saw one, also after an ask-mode Merge now: a commit landing
  // between approval and launch must not merge unreviewed.
  return run.reviewedHead ? { ...request, expectedSourceHead: run.reviewedHead } : request
}
const actionBusyElsewhere = (error: unknown) =>
  ACTION_BUSY.some((text) => String(error).includes(text))
/** How long validation waits on another worktree's action before pausing for the user. */
const VALIDATION_WAIT_MS = 10 * 60 * 1000
/** A setup problem that only an explicit user change can resolve. */
class AutoConfigurationError extends Error {}
const validDestination = (destination: string, source: Worktree, branches: string[]) =>
  destination !== source.branch && branches.includes(destination)

function assertMergeDestination(destination: string, source: Worktree, branches: string[]) {
  if (!validDestination(destination, source, branches))
    throw new AutoConfigurationError('Choose a different local destination branch')
}
/** The run's worktree no longer has the run's branch checked out. */
export class BranchMoved extends Error {}
/** The worktree's `branch` has nothing to review against, such as `main` in the project folder. */
export class NoReviewBase extends AutoConfigurationError {
  constructor() {
    super('No review base found; choose another worktree')
  }
}
/**
 * Whether a run works in place when its worktree has no branch to review against: only the project
 * folder on its default (or only) branch, since other worktrees and branches can choose a base.
 */
const worksInPlace = (task: string | null, source: Worktree, branches: string[]) =>
  !task && (branches.length <= 1 || DEFAULT_BRANCHES.includes(source.branch ?? ''))
/** What a snapshot's base was judged from, to notice when it may change (`reviewBaseMoved`). */
export interface JudgedBase {
  task: string | null
  path: string
  /** `AutoSnapshot.baseInputs`. */
  inputs: string
  /** For a base in place, the HEAD it shows, which a new commit moves. */
  head?: string
}
/**
 * Whether what a base was judged from, the worktree's checked-out branch, its task's base, the open
 * worktree's branch and the branches, or for a base in place its HEAD, has changed: two Git reads
 * instead of a whole `autoSnapshot`.
 */
export async function reviewBaseMoved(projectId: string, judged: JudgedBase) {
  const [worktrees, branches] = await Promise.all([gitWorktrees(projectId), gitBranches(projectId)])
  const source = worktrees.find((w) => (judged.task ? w.path === judged.path : w.current))
  const tasks = projectStateOf(projectId)?.tasks ?? []
  return (
    !source ||
    reviewBaseInputs(source, tasks, worktrees, branches) !== judged.inputs ||
    (judged.head !== undefined && source.head !== judged.head)
  )
}
/**
 * The run's worktree: a task's own, else the project folder's current worktree, whose top can sit
 * above a project in a subfolder. A run that recorded its `branch` never judges another branch
 * checked out there.
 */
async function sourceWorktree(
  projectId: string,
  task: string | null,
  worktrees: Worktree[],
  branch?: string,
) {
  // The task list loads after a restored layout, so a run resumed early loads it first.
  if (task && !projectStateOf(projectId)?.tasks.some((t) => t.id === task))
    await refreshTasks(projectId)
  const tasks = projectStateOf(projectId)?.tasks ?? []
  const path = task
    ? tasks.find((t) => t.id === task)?.worktree
    : worktrees.find((w) => w.current)?.path
  const source = worktrees.find((w) => w.path === path)
  if (!path || !source?.branch) throw new AutoConfigurationError('Choose a worktree with a branch')
  if (branch && source.branch !== branch)
    throw new BranchMoved(
      `The worktree has ${source.branch} checked out, not this run's ${branch}; check ${branch} out again or Stop`,
    )
  return { source: { ...source, branch: source.branch }, tasks }
}
// A new control operation must not wait on a stopped or superseded drive's reads.
let snapshotReadEpoch = 0

// Share only pending reads. Completed data must never become a freshness cache.
function shareAutoRead<Args extends unknown[], Result>(read: (...args: Args) => Promise<Result>) {
  const pending = new Map<string, Promise<Result>>()
  return (...args: Args): Promise<Result> => {
    const key = JSON.stringify([snapshotReadEpoch, args])
    let request = pending.get(key)
    if (!request) {
      request = read(...args).finally(() => pending.delete(key))
      pending.set(key, request)
    }
    return request
  }
}
const snapshotReads = { gitWorktrees, gitBranches, planRead, proposalRead, gitReview, reviewRead }
const sharedSnapshotReads = {
  gitWorktrees: shareAutoRead(gitWorktrees),
  gitBranches: shareAutoRead(gitBranches),
  planRead: shareAutoRead(planRead),
  proposalRead: shareAutoRead(proposalRead),
  gitReview: shareAutoRead(gitReview),
  reviewRead: shareAutoRead(reviewRead),
}

/**
 * Pinned read calls; no active-tab state is consulted after capturing the project. The merge
 * outcome scans both worktrees, so it is read only while merging or when `inferring` the stage of
 * a reviewed or merged branch; otherwise it stays `notMerged`.
 */
export async function autoSnapshot(
  projectId: string,
  task: string | null,
  run: AutoRun,
  inferring = false,
  fresh = false,
): Promise<AutoSnapshot> {
  const { gitWorktrees, gitBranches, planRead, proposalRead, gitReview, reviewRead } = fresh
    ? snapshotReads
    : sharedSnapshotReads
  const state = projectStateOf(projectId)
  const project = projectOf(projectId)
  if (!state?.project || !project) throw new Error('Open the project first')
  const legacyPlanner = useStore
    .getState()
    .sessionRecords.find(
      (r) =>
        r.id === run.sessionId &&
        r.metadata.projectId === projectId &&
        r.metadata.componentId === PLAN_SCOPE &&
        !r.metadata.task,
    )
  const plannerArtifact = legacyPlanner ? 'main' : (task ?? undefined)
  const plannerPlanPromise = planRead(projectId, plannerArtifact)
  const [worktrees, branches, saved, proposal, plannerPlan] = await Promise.all([
    gitWorktrees(projectId),
    gitBranches(projectId),
    task ? planRead(projectId, task) : plannerPlanPromise,
    plannerPlanPromise.then(() => proposalRead(projectId, plannerArtifact)),
    plannerPlanPromise,
  ])
  const { source, tasks } = await sourceWorktree(projectId, task, worktrees, run.branch)
  const path = source.path
  // Review what the merge will bring in: the destination when it is a branch, else the default. A
  // run in place reviews against its Start commit; one not started yet, against the current HEAD.
  const destination =
    run.merge.destinationBranch ||
    (inferring && !run.branch ? defaultMergeDestination(source, worktrees, branches) : '')
  const baseInputs = reviewBaseInputs(source, tasks, worktrees, branches)
  const branchBase = run.baseCommit
    ? ''
    : reviewBase(source, tasks, worktrees, branches, { destination })
  const inPlaceBase =
    run.baseCommit ||
    (!branchBase && !run.branch && worksInPlace(task, source, branches) ? source.head : '')
  const base = branchBase || inPlaceBase
  if (!base) throw new NoReviewBase()
  const [review, findings] = await Promise.all([
    gitReview(project, path, base),
    reviewRead(projectId, source.branch),
  ])
  const records = useStore
    .getState()
    .sessionRecords.filter((r) => r.metadata.projectId === projectId)
  const turn = plannerOwner(projectId, task)
  const relevant = records.filter(
    (r) =>
      (r.metadata.kind === 'agent' &&
        !r.metadata.extensionId &&
        !r.metadata.commandId &&
        (r.metadata.task ?? null) === task &&
        (r.metadata.componentId === TASK_ROOT_SCOPE ||
          project.components.some((c) => c.id === r.metadata.componentId))) ||
      (r.spec.cwd === path && r.metadata.componentId === REVIEW_SCOPE) ||
      // The planner is project-wide: it belongs to this run only while it plans or tracks it.
      (r.metadata.componentId === PLAN_SCOPE &&
        ((r.metadata.task ?? null) === (task ?? MAIN_PLANNING_TASK) ||
          (!r.metadata.task && r.id === run.sessionId)) &&
        (r.id === run.sessionId ||
          (run.stage === 'plan' &&
            !run.sessionId &&
            sessionAvailable(projectId, task, r.id, true, turn)))) ||
      (r.metadata.componentId === MERGE_SCOPE && r.spec.merge_source === path),
  )
  const agents = relevant.flatMap((r) => {
    const session = useStore.getState().sessions[r.id]
    if (!(session?.running ?? r.snapshot?.running)) return []
    const status = session?.status ?? r.snapshot?.status
    const a = status?.agent
    const stage: AutoStage =
      r.metadata.componentId === PLAN_SCOPE
        ? 'plan'
        : r.metadata.componentId === REVIEW_SCOPE
          ? 'review'
          : r.metadata.componentId === MERGE_SCOPE
            ? 'merge'
            : run.stage === 'fix'
              ? 'fix'
              : 'implement'
    return [
      {
        sessionId: r.id,
        stage,
        state: status?.stopped ? 'idle' : (a?.state ?? (status?.active ? 'working' : 'idle')),
        sinceMs: a?.sinceMs ?? session?.startedMs ?? r.snapshot?.startedMs ?? Date.now(),
        backgroundWork: !status?.stopped && !!a?.backgroundWork,
      },
    ]
  })
  const snapshot: AutoSnapshot = {
    // Implement hands off the project plan only, never an older worktree plan.
    plan: plannerPlan.text,
    proposal: !!proposal,
    planMark: fingerprint(
      JSON.stringify([
        plannerPlan.text,
        proposal && {
          version: proposal.version,
          plan: proposal.plan,
          assignments: proposal.assignments,
        },
      ]),
    ),
    // A task's goal is its own: the project plan may be left over from earlier work.
    goal: inferredGoal(
      task ? saved.text : plannerPlan.text,
      tasks.find((t) => t.id === task)?.title ?? '',
      tasks.find((t) => t.id === task)?.notes ?? '',
      source.branch,
    ),
    source,
    worktrees,
    branches,
    base,
    changedComponents: Object.keys(review.changes).filter(
      (id) => review.changes[id].length > 0 && project.components.some((c) => c.id === id),
    ),
    workMark: fingerprint(
      JSON.stringify([
        source.head,
        Object.entries(review.changes)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, files]) => [id, [...files].sort((a, b) => a.path.localeCompare(b.path))]),
      ]),
    ),
    hasChanges: !!review.ahead || Object.values(review.changes).some((files) => files.length > 0),
    findings,
    freshness: findings && findings.base !== base ? 'stale' : reviewState(findings, source),
    outcome: 'notMerged',
    agents,
    // The same review session every fix hands off: this branch's, reviewed in this worktree.
    reviewRecord: reviewRecordForFix(records, projectId, source),
    inPlace: !!inPlaceBase,
    baseInputs,
  }
  // A branch with no work yet is trivially "integrated", so inference reads the outcome only once
  // the branch was reviewed or merged. At the gate, also notice a merge done by hand.
  if (
    !snapshot.inPlace &&
    (run.stage === 'merge' ||
      run.stage === 'mergeGate' ||
      (inferring &&
        (findings ||
          records.some(
            (r) => r.metadata.componentId === MERGE_SCOPE && r.spec.merge_source === path,
          )))) &&
    validDestination(destination, source, branches)
  ) {
    const request = checkedOutMergeRequest(snapshot, destination)
    snapshot.outcome = request
      ? await mergeOutcome(project, request)
      : await mergeBranchOutcome(projectId, source.path, source.branch, destination)
  }
  return snapshot
}
export type AutoSettings = Pick<
  AutoRun,
  | 'goal'
  | 'importedFrom'
  | 'effort'
  | 'overrides'
  | 'defaultOverrides'
  | 'merge'
  | 'device'
  | 'agents'
  | 'fixChosen'
  | 'reviewers'
  | 'scanners'
  | 'workers'
  | 'autonomous'
  | 'background'
  | 'resumeOnUsageReset'
> & {
  stage?: AutoStage
  /** Story being linked to this run once it starts, so the initial `auto.onDidChange` names it. */
  storyId?: string
  storyIds?: string[]
  storyGoal?: string
  /** Pre-allocated run id so a caller adopts only the run it started. */
  runId?: string
  /** Lead `startAuto` request driving this launch, excluded from pending-start conflict checks. */
  leadRequestId?: string
}
/** The preset `stage` launches: its own, else the run's single preset. */
export const agentFor = (run: Pick<AutoRun, 'device' | 'agents'>, stage: AgentRole) =>
  run.agents?.[stage] || run.device
/** The presets of the review stage: several reviewing together, else the review agent. */
export const reviewAgents = (run: Pick<AutoRun, 'device' | 'agents' | 'reviewers'>) =>
  run.reviewers && run.reviewers.length > 1 ? run.reviewers : [agentFor(run, 'review')]
/**
 * The reviewer a run's fix continues and the preset it launches. A run fills every role, so a Fix
 * agent counts as chosen when the run or Agent roles named one, or it isn't the default, the first
 * reviewer.
 * A reviewer from outside the run's own agents, or one moved off for its usage limit, never
 * brings its agent into the run: the run's Fix agent then starts instead.
 */
function autoFix(
  run: AutoRun,
  anchor: SessionRecord,
  findings: ReviewFindings | null,
  presets: DeviceManifest[],
) {
  const deviceId = agentFor(run, 'fix')
  const chosen = presets.find((d) => d.id === deviceId)
  const choose = (chosen?: DeviceManifest) =>
    chooseFix({
      anchor,
      records: useStore.getState().sessionRecords,
      findings,
      devices: presets,
      chosen,
      continues: run.continueReview ?? true,
    })
  if (!run.fixChosen && deviceId === reviewAgents(run)[0]) {
    const { owner, device } = choose()
    if (device && runAgents(run).includes(device.id)) return { owner, deviceId: device.id }
  }
  return { owner: choose(chosen).owner, deviceId }
}
/** Every preset a run may launch, each once. */
export const runAgents = (
  run: Pick<AutoRun, 'device' | 'agents' | 'reviewers' | 'scanners' | 'workers'>,
) => [
  ...new Set([
    ...AUTO_AGENT_ROLES.filter((stage) => stage !== 'scan' && stage !== 'worker').map((stage) =>
      agentFor(run, stage),
    ),
    ...reviewAgents(run),
    ...(run.scanners ?? []),
    ...(run.workers ?? []),
  ]),
]
const agentStage = (stage: AutoStage): stage is Exclude<AgentRole, 'worker' | 'task'> =>
  stage !== 'scan' && (AUTO_AGENT_ROLES as string[]).includes(stage)
export class AutoHooksRequired extends Error {
  readonly provider: HookProvider
  constructor(provider: HookProvider) {
    super('Install Agent status integration before starting Auto mode')
    this.provider = provider
  }
}
/** Resolves the preset's provider once its status integration is usable. */
export async function checkAutoHooks(deviceId: string): Promise<HookProvider> {
  const device = agentDevices(useStore.getState().devices).find((d) => d.id === deviceId)
  const provider = device
    ? (profileHookProvider(device.command) ?? (await agentProvider(device)))
    : null
  if (!provider)
    throw new AutoConfigurationError(
      'Choose an agent preset with Claude, Codex, Antigravity or Muse status integration, or an OpenCode local model',
    )
  let usable = false
  try {
    usable = hooksUsable(await checkHooks(provider))
  } catch {
    // A saved source may have moved or disappeared; offer setup for the same provider.
  }
  if (!usable) throw new AutoHooksRequired(provider)
  return provider
}
/** One owner for each worktree's in-flight work and polling state. */
interface AutoController {
  projectId: string
  task: string | null
  phase: 'idle' | 'driving' | 'launching'
  /** Start runs beside a stale drive of a stopped run, which acts only on its own runId. */
  starting: boolean
  pending: boolean
  wake?: () => void
  validating: boolean
  /** Since when validation has waited on another worktree's action, for this run. */
  validationWait?: { runId: string; sinceMs: number }
  stopping?: boolean
  controls: number
  gatePoll?: { runId: string; atMs: number }
  completionPoll?: { turn: string; atMs: number }
  gateRequest?: { key: string; request: MergeRequest }
}
export function drivingProject(id: string) {
  return [...controllers].some(
    ([key, c]) =>
      JSON.parse(key)[0] === id &&
      (c.phase !== 'idle' || c.starting || c.stopping || c.validating || c.controls),
  )
}
const controllers = new Map<string, AutoController>()
/** The worktree's controller, if it has one; checks never create one. */
const peekController = (projectId: string, task: string | null) =>
  controllers.get(JSON.stringify([projectId, task]))
/** A confirmed Stop is under way; a failed or restored one leaves only `stopPending`. */
export const autoStopping = (projectId: string, task: string | null) =>
  !!peekController(projectId, task)?.stopping
function controllerFor(projectId: string, task: string | null) {
  const key = JSON.stringify([projectId, task])
  let controller = controllers.get(key)
  if (!controller) {
    controller = {
      projectId,
      task,
      phase: 'idle',
      starting: false,
      pending: false,
      validating: false,
      controls: 0,
    }
    controllers.set(key, controller)
  }
  return controller
}
function release(controller: AutoController) {
  controller.phase = 'idle'
  if (controller.starting || controller.stopping || controller.controls) return
  if (controller.pending) {
    controller.wake?.()
    return
  }
  // A worktree without an unfinished run keeps no state worth polling; drop its controller.
  const { projectId, task } = controller
  const key = JSON.stringify([projectId, task])
  if (
    !controller.validating &&
    !unfinished(autoRun(projectId, task)?.status) &&
    controllers.get(key) === controller
  )
    controllers.delete(key)
}
/** Let a confirmed Stop settle any existing command before stopping the captured work. */
async function trackAutoControl(
  projectId: string,
  task: string | null,
  command: () => Promise<void>,
) {
  checkAutoStop(projectId, task)
  const controller = controllerFor(projectId, task)
  controller.controls++
  try {
    await command()
  } finally {
    controller.controls--
    if (controller.phase === 'idle') release(controller)
  }
}
export async function startAuto(projectId: string, task: string | null, settings: AutoSettings) {
  snapshotReadEpoch++
  const controller = controllerFor(projectId, task)
  if (controller.starting) throw new Error('Auto is already starting in this worktree')
  checkAutoStop(projectId, task)
  // A launch may still attach its agent to a run; any other drive belongs to a finished run.
  if (controller.phase === 'launching')
    throw new Error('Auto is still starting an agent; Start once it has started')
  controller.starting = true
  try {
    await waitForSetup(projectId, task)
    if (unfinished(autoRun(projectId, task)?.status))
      throw new Error('This worktree already has an Auto run')
    if (!validOverrides(settings.overrides ?? {}))
      throw new Error('Invalid Advanced effort settings')
    for (const id of runAgents(settings)) {
      const device = agentDevices(useStore.getState().devices).find((d) => d.id === id)
      if (device) await requireDeviceAuth(device, projectId, task)
    }
    await Promise.all(runAgents(settings).map(checkAutoHooks))
    const runId = settings.runId || crypto.randomUUID()
    // Extension checks active now run in this run's validation, before each review.
    const reviewChecks = useStore
      .getState()
      .extensions.extensions.filter((e) => e.enabled && !e.errors.length)
      .flatMap((e) => (e.manifest.contributes.reviewChecks ?? []).map((c) => `${e.id}:${c.id}`))
    const {
      storyId,
      storyIds = storyId ? [storyId] : undefined,
      storyGoal,
      runId: _runId,
      leadRequestId,
      ...baseSettings
    } = settings
    const run: AutoRun = {
      ...baseSettings,
      ...(baseSettings.importedFrom ? { merge: { ...baseSettings.merge, mode: 'ask' } } : {}),
      continueReview: continueReview(useStore.getState().workspaceSettings),
      fixChosen:
        settings.fixChosen ||
        !!assigned(useStore.getState().devices, useStore.getState().agentRoles, 'fix').length,
      buildRequest: crypto.randomUUID(),
      ...(reviewChecks.length ? { reviewChecks } : {}),
      runId,
      ownershipId: runId,
      stage: 'plan',
      status: 'running',
      round: 0,
      log: [],
    }
    const snapshot = await autoSnapshot(projectId, task, run, true)
    const { source, worktrees, branches } = snapshot
    if (snapshot.inPlace) {
      if (settings.stage === 'merge' || settings.stage === 'mergeGate')
        throw new Error('Auto runs in place here, with no merge; choose another starting stage')
      run.baseCommit = snapshot.base
      run.merge = IN_PLACE_MERGE
    } else if (run.merge.destinationBranch) {
      assertMergeDestination(run.merge.destinationBranch, source, branches)
    } else {
      run.merge = {
        ...run.merge,
        destinationBranch: defaultMergeDestination(source, worktrees, branches),
      }
    }
    const decision = inferStage(snapshot, run, true)
    let stage =
      settings.stage === 'merge' && !mergeableHead(snapshot, run) ? 'mergeGate' : settings.stage
    if (!settings.stage && decision.stage === 'plan' && !decision.sessionId && run.scanners?.length)
      stage = 'scan'
    assertSessionAvailable(projectId, task, decision.sessionId)
    // Merged work's old plan is no goal for a new run.
    if (
      (settings.stage ?? decision.stage) === 'plan' &&
      integrated(snapshot.outcome) &&
      !run.goal.trim()
    )
      throw new Error("This branch's earlier work is merged; describe the new goal")
    if (settings.stage && decision.sessionId)
      throw new Error('Finish or stop the current agent before overriding its stage')
    if (!run.goal.trim()) run.goal = snapshot.goal
    if ((settings.stage ?? decision.stage) === 'plan' && !run.goal.trim())
      throw new Error('Describe the task first')
    if (!driveable(projectId, task, run)) throw new Error('The task changed')
    const reviewedHead = snapshot.inPlace ? undefined : mergeableHead(snapshot, run)
    // Starting at Merge skips the gate, so a branch not reviewed clean still waits for approval.
    const started: AutoRun = {
      ...run,
      ...pauseDefaults(stage ? { ...decision, stage, status: 'running' } : decision),
      branch: snapshot.source.branch,
      sessionStartedMs: decision.sessionId ? startedOf(decision.sessionId) : undefined,
      reviewedHead,
      // An adopted planner must still save a plan other than the one it started with.
      planMark: decision.stage === 'plan' && decision.sessionId ? snapshot.planMark : undefined,
      plannerTurn: decision.stage === 'plan' && !!decision.sessionId,
      log: [{ atMs: Date.now(), text: decision.reason }],
    }
    if (storyIds && !task) throw new Error('Create a worktree to run linked stories')
    await autoOwnership(projectId, task, true, run.ownershipId)
    let claim: Awaited<ReturnType<typeof import('./stories').claimStories>> | undefined
    try {
      if (storyIds && task) {
        const { claimStories } = await import('./stories')
        claim = await claimStories(
          projectId,
          task,
          runId,
          storyIds,
          started.stage,
          storyGoal,
          run.importedFrom,
          leadRequestId,
        )
      }
      if (!driveable(projectId, task, run)) throw new Error('The task changed')
      const scope = storyIds && storyIds.length > 1 ? claim?.components : undefined
      useStore.getState().patchTask(projectId, task, {
        auto: started,
        ...(scope?.length
          ? {
              highlighted: scope,
              implementationComponents: scope.map((id) => ({ id, visible: true })),
            }
          : {}),
      })
    } catch (error) {
      try {
        await claim?.rollback()
      } finally {
        await autoOwnership(projectId, task, false, run.ownershipId)
      }
      throw error
    }
    emitAutoChange({
      projectId,
      taskId: task,
      runId: started.runId,
      storyId: linkedStoryId(projectId, started, undefined, task ? storyId : undefined),
      stage: started.stage,
      status: started.status,
      previousStage: null,
      previousStatus: null,
    })
  } finally {
    controller.starting = false
    // A drive still running releases the controller itself when it ends.
    if (controller.phase === 'idle') release(controller)
  }
}
/** Who controls a run: the user from the Auto panel, or the lead. */
export type AutoActor = 'user' | 'lead'
export const PAUSED_BY_LEAD = 'Paused by the lead'
export const STOPPED_BY_LEAD = 'Stopped by the lead'
export function pauseAuto(
  projectId: string,
  task: string | null,
  reason = 'Paused by you',
  pauseKind: NonNullable<AutoRun['pauseKind']> = 'user',
  {
    reportFailure = false,
    waitingFor,
  }: {
    reportFailure?: boolean
    /** What the pause waits on, set with it so no subscriber sees the pause without it. */
    waitingFor?: AutoRun['waitingFor']
  } = {},
) {
  if (peekController(projectId, task)?.stopping)
    return reportFailure
      ? Promise.reject(new Error('Auto is already stopping.'))
      : Promise.resolve()
  const run = autoRun(projectId, task)
  // A run that ended stays ended: pausing must not reopen it.
  if (!unfinished(run?.status))
    return reportFailure
      ? Promise.reject(
          new Error(
            `Auto is ${run ? STATUS_LABELS[run.status].toLowerCase() : 'not running'} here; nothing to pause.`,
          ),
        )
      : Promise.resolve()
  patch(
    projectId,
    task,
    {
      status: 'paused',
      // A failed Stop's agents may still run; pausing doesn't settle that.
      stopPending: run?.stopPending,
      reason,
      pauseKind,
      // A new pause states its own wait, replacing any earlier one.
      waitingFor,
      recovery: run?.recovery ? { ...run.recovery, pending: false } : undefined,
    },
    reason,
  )
  const ids = [run?.scanRound, run?.implementationRun ?? run?.implementationLaunch].filter(
    (id): id is string => !!id,
  )
  if (!ids.length) return Promise.resolve()
  return trackAutoControl(projectId, task, async () => {
    const results = await Promise.allSettled(
      ids.map((id) => controlProviderRun(projectId, id, { kind: 'pause' })),
    )
    const failed = results.find((result) => result.status === 'rejected')
    if (reportFailure && failed) throw failed.reason
  })
}
const sessionStatus = (id: string | null | undefined) => {
  if (!id) return undefined
  const state = useStore.getState()
  return (state.sessions[id] ?? state.sessionRecords.find((r) => r.id === id)?.snapshot)?.status
}
const sessionAgent = (id: string | null | undefined) => sessionStatus(id)?.agent
/** Provider jobs that failed because their agent reached its usage limit. */
const limitedJobs = (provider: ProviderRun) =>
  [provider.coordinator, ...provider.jobs].filter(
    (job): job is NonNullable<typeof job> =>
      job?.state === 'failed' && sessionAgent(job.sessionId)?.limitStoppedMs != null,
  )
/**
 * Provider jobs that failed because their provider refused their model. The saved error counts
 * too: a later prompt in the refused terminal clears the session's status, not the job. A
 * complete run, such as one continued with the available findings, takes no retry.
 */
const rejectedJobs = (provider: ProviderRun) =>
  [provider.coordinator, ...provider.jobs].filter(
    (job): job is NonNullable<typeof job> =>
      provider.state !== 'complete' &&
      job?.state === 'failed' &&
      (namesRejection(job.error) || !!sessionStatus(job.sessionId)?.modelRejected),
  )
/** A refused job's agent stays at its prompt, and its replacement would share the checkout. */
const stopJobs = (jobs: ReturnType<typeof rejectedJobs>) =>
  stopLaunches(
    jobs.flatMap((job) =>
      job.sessionId ? [{ sessionId: job.sessionId, requestId: job.requestId, owned: true }] : [],
    ),
  )
interface LimitedAgent {
  sessionId?: string | null
  provider?: AgentProvider | null
  /** The run's own launch, for a stage agent. */
  launch?: AutoLaunch
  /** The provider job it ran, whose retry replaces it. */
  job?: { run: ProviderRun; job: NonNullable<ProviderRun['coordinator']> }
}
/** What the next agent is told of the one a limit cut short in `stage`. */
const unfinishedWork = (agent: string, stage: AutoStage, sinceMs?: number): Continuation => ({
  agent,
  stage: STAGE_LABELS[stage],
  ...(sinceMs !== undefined ? { sinceMs } : {}),
})
/** The preset `id` launches in this stage: its backup while one stands in for it. */
function standIn(run: AutoRun, presets: DeviceManifest[], id: string) {
  const { device, ...takeover } = run.backup?.agents[id] ?? { device: id }
  const preset = presets.find((d) => d.id === device)
  return preset && { ...preset, ...takeover }
}
/** `run.backup` once `to` stands in for `from`, whose own replacement of another also moves. */
function withBackup(run: AutoRun, from: string, to: DeviceManifest): AutoRun['backup'] {
  const entry = {
    device: to.id,
    ...(to.backupModel ? { backupModel: to.backupModel } : {}),
    ...(to.continuation ? { continuation: to.continuation } : {}),
  }
  const agents = Object.fromEntries(
    Object.entries(run.backup?.agents ?? {}).map(([id, current]) => [
      id,
      current.device === from ? entry : current,
    ]),
  )
  return {
    agents: { ...agents, [from]: entry },
    tried: [...new Set([...(run.backup?.tried ?? []), from])],
  }
}
/** A backup that can start now, without asking anyone to sign in. */
const usableBackup = (presets: DeviceManifest[], projectId: string, task: string | null) =>
  firstUsable(presets, async (preset) => {
    await requireDeviceAuth(preset, projectId, task, undefined, false)
    await checkAutoHooks(preset.id)
  })
const backupRole = (stage: AutoStage) => (agentStage(stage) ? (stage as AgentRole) : 'implement')

/** `run` as it is now, unless it was paused, stopped or resumed: another agent may await input. */
function followed(projectId: string, task: string | null, run: AutoRun) {
  const latest = autoRun(projectId, task)
  return latest?.runId === run.runId &&
    (latest.status === 'running' || latest.status === 'waitingOnYou')
    ? latest
    : undefined
}

/**
 * Automatic mode at a limit reached mid-turn: wait out a near reset, or restart the stage's
 * unfinished work on a backup. False leaves the pause, and the choice, to the user.
 */
async function applyBackups(
  projectId: string,
  task: string | null,
  run: AutoRun,
  agents: LimitedAgent[],
): Promise<boolean> {
  const live = () => autoRun(projectId, task) === run
  await Promise.all([
    refreshUsage({ force: agents.some((a) => a.provider === 'antigravity') }),
    loadBackupModels(agentDevices(useStore.getState().devices)),
  ])
  if (!live()) return true
  const records = useStore.getState().sessionRecords
  const reviewing = run.stage === 'review' ? reviewAgents(run) : []
  const taken = reviewing.map((id) => run.backup?.agents[id]?.device ?? id)
  const moves: { agent: LimitedAgent; from: DeviceManifest; to: DeviceManifest }[] = []
  const stopped: { agent: LimitedAgent; record: SessionRecord; from: DeviceManifest }[] = []
  for (const agent of agents) {
    const sid = agent.sessionId ?? agent.job?.job.sessionId
    const record = records.find((r) => r.id === sid)
    if (!record) return false
    stopped.push({ agent, record, from: recordPreset(record) })
  }
  // One near reset must not hold back agents whose own reset is far off. Those move first; the
  // rest are found again by the next drive, and then waited for.
  const waits = stopped.map(({ from }) => nearResetMs(from, backupContext()))
  if (waits.every((atMs) => atMs !== undefined)) {
    // Only one agent can be prompted on; other work restarts at the reset.
    const keep = agents.length === 1 && !agents[0].job && run.stage !== 'review'
    return waitForUsage(projectId, task, run, agents, Math.max(...waits), keep)
  }
  for (const { agent, record, from } of stopped.filter((_, i) => waits[i] === undefined)) {
    const role = agent.job ? jobRole(agent.job.run, agent.job.job) : backupRole(run.stage)
    const decision = decideBackup(
      {
        role,
        stopped: from,
        model: recordedModel(record.metadata),
        exclude: [
          ...(run.backup?.tried ?? []),
          ...taken,
          // Reviewers together are different agents on purpose; several jobs can share one.
          ...(run.stage === 'review' ? moves.map((m) => m.to.id) : []),
        ],
      },
      backupContext(),
    )
    if (decision.kind !== 'switch') return false
    const to = await usableBackup(decision.presets, projectId, task)
    if (!live()) return true
    if (!to) return false
    const startedMs = agent.launch?.startedMs ?? record.snapshot?.startedMs
    moves.push({
      agent,
      from,
      to: takingOver(to, unfinishedWork(from.name, run.stage, startedMs)),
    })
  }
  const switched = (made: typeof moves) => {
    let next = run
    for (const { from, to } of made) next = { ...next, backup: withBackup(next, from.id, to) }
    const text = made
      .map((m) => switchText(STAGE_LABELS[run.stage], m.from.name, m.to.name))
      .join('; ')
    return { backup: next.backup, text }
  }
  const { backup, text } = switched(moves)
  if (moves.some((m) => m.agent.job)) {
    await stopJobs(moves.flatMap((m) => (m.agent.job ? [m.agent.job.job] : [])))
    const retried: typeof moves = []
    try {
      for (const move of moves) {
        // Paused or stopped meanwhile: a retry would queue work nobody asked for.
        if (!live()) return true
        const { agent, to } = move
        if (!agent.job) continue
        await controlProviderRun(projectId, agent.job.run.id, {
          kind: 'retry',
          job: agent.job.job.id,
          terminal: jobTerminal(agent.job.run, agent.job.job, agentTerminal(to)),
        })
        retried.push(move)
      }
    } catch (e) {
      // The jobs already moved stay moved, so the run says so before it pauses for the rest.
      if (retried.length && live()) {
        const { backup, text } = switched(retried)
        patch(projectId, task, { backup, reason: text }, text)
        recordSwitch(projectId, task, simpleStageOf(run.stage), text, true)
      }
      throw e
    }
    if (!live()) return true
    const current = await findProviderRun(projectId, moves[0].agent.job!.run.id)
    if (!live()) return true
    // Core refuses to resume while another job failed for its own reason; Auto pauses on that one.
    if (current?.state === 'paused' && !hasFailedJob(current))
      await controlProviderRun(projectId, current.id, { kind: 'resume' })
    if (live()) patch(projectId, task, { backup, reason: text }, text)
  } else if (run.stage === 'review') {
    if (!(await replaceReviewers(projectId, task, run, moves, backup, text))) return false
  } else {
    const tracked = launches(run)
    const gone = await stopOwned(
      run,
      tracked.map((l) => l.sessionId),
    )
    if (!live()) return true
    if (tracked.some((l) => !gone.includes(l.sessionId))) return false
    // As recovery relaunches a stage: the stage stays, whatever partial work suggests.
    patch(
      projectId,
      task,
      {
        ...track([]),
        // The limit also ended any wait for the user's answer to the stopped agent.
        status: 'running',
        sessionBrief: undefined,
        launchAtMs: undefined,
        observedWorking: false,
        // A fix cut short by its limit takes its round again.
        ...(run.stage === 'fix' ? { round: Math.max(0, run.round - 1) } : {}),
        backup,
        reason: text,
      },
      text,
    )
  }
  recordSwitch(projectId, task, simpleStageOf(run.stage), text, true)
  return true
}

/** Restart only the unfinished reviewers, each in its own lane of the same round. */
async function replaceReviewers(
  projectId: string,
  task: string | null,
  run: AutoRun,
  moves: { agent: LimitedAgent; to: DeviceManifest }[],
  backup: AutoRun['backup'],
  text: string,
) {
  const project = projectOf(projectId)
  if (!project || !run.reviewRound || moves.some((m) => !m.agent.launch)) return false
  const snapshot = await autoSnapshot(projectId, task, run)
  const live = () => autoRun(projectId, task) === run
  if (!live()) return true
  if (!snapshot.source.branch) return false
  const stopping = moves.map((m) => m.agent.sessionId!)
  const gone = await stopOwned(run, stopping)
  if (!live()) return true
  if (stopping.some((id) => !gone.includes(id))) return false
  await waitForExit(stopping)
  if (!live()) return true
  const since = Date.now()
  const started = new Map<string, AutoLaunch>()
  // Nothing tracks the new reviewers until all of them started.
  const abandon = () =>
    Promise.allSettled([...started.values()].map((l) => terminalStop(l.sessionId)))
  for (const { agent, to } of moves) {
    const lane = agent.launch!.lane
    const requestId = crypto.randomUUID()
    try {
      const sessionId = await startReviewAgent(
        project,
        {
          worktree: snapshot.source.path,
          branch: snapshot.source.branch,
          base: snapshot.base,
          ...(lane ? { lane } : {}),
          round: run.reviewRound,
        },
        to,
        requestId,
        briefing(run),
      )
      started.set(agent.sessionId!, {
        sessionId,
        requestId,
        lane: lane ?? null,
        startedMs: startedOf(sessionId),
        turnSince: since,
        observedWorking: false,
      })
    } catch (e) {
      await abandon()
      throw e
    }
  }
  const latest = followed(projectId, task, run)
  if (!latest) {
    // Paused or stopped meanwhile.
    await abandon()
    return true
  }
  // A reviewer that isn't replaced may still wait for the user's answer.
  const waiting = latest.status === 'waitingOnYou' && !started.has(latest.inputSessionId ?? '')
  patch(
    projectId,
    task,
    {
      ...track(
        launches(latest).map(
          (l) => started.get(l.sessionId) ?? { ...l, turnSince: l.turnSince ?? latest.turnSince },
        ),
      ),
      reviewRound: run.reviewRound,
      launchAtMs: since,
      backup,
      ...(waiting
        ? {
            waitingFor: latest.waitingFor,
            inputSessionId: latest.inputSessionId,
            reason: latest.reason,
          }
        : { status: 'running' as const, reason: text }),
    },
    text,
  )
  return true
}

/** Pause until a near reset, then continue: in the same conversation when it is kept open. */
async function waitForUsage(
  projectId: string,
  task: string | null,
  run: AutoRun,
  agents: LimitedAgent[],
  atMs: number,
  /** Set for a turn cut short: whether its agent stays open to be prompted on. */
  keep?: boolean,
) {
  const providers = [...new Set(agents.flatMap((a) => usageProvider(a.provider) ?? []))]
  if (!providers.length) return false
  const windows = providers.flatMap((provider) =>
    exhaustedWindows(useUsage.getState().usage, provider, Date.now()).map(({ key }) => ({
      provider,
      key,
    })),
  )
  const who = providers.map(providerName).join(' and ')
  pauseAuto(projectId, task, `${who} reached its usage limit. Continuing after the reset.`, 'usage')
  patch(projectId, task, {
    ...(keep === undefined ? {} : { limitedProviders: providers }),
    usageWait: {
      providers,
      atMs,
      ...(windows.length ? { windows } : {}),
      ...(keep ? { keep: true } : {}),
    },
    resumeTrigger: { kind: 'usage', atMs },
  })
  if (!keep)
    await stopOwned(
      run,
      agents.flatMap((a) => a.sessionId ?? []),
    )
  return true
}

/** After the reset, prompt the agent that waited. False when it can't take a prompt any more. */
async function continueKept(projectId: string, task: string | null, run: AutoRun) {
  const [agent, ...rest] = observe(run)
  const generation = agent?.snapshot?.generation
  if (
    !agent ||
    rest.length ||
    !agent.owned ||
    agent.relaunched ||
    !agent.snapshot?.running ||
    agent.agent?.limitStoppedMs == null ||
    generation === undefined
  )
    return false
  const since = Date.now()
  try {
    await withTerminalAuthority(
      agent.sessionId,
      () => terminalPrompt(agent.sessionId, generation, CONTINUE_PROMPT),
      { take: false },
    )
  } catch (e) {
    // It may have arrived: a relaunch beside it could do the work twice.
    if ((e as { uncertain?: boolean } | null)?.uncertain) throw e
    return false
  }
  if (autoRun(projectId, task) !== run) return true
  patch(
    projectId,
    task,
    {
      ...track([{ ...agent, turnSince: since, observedWorking: false }]),
      status: 'running',
      reason: 'Continuing after the usage reset',
    },
    'Usage reset; continuing with the same agent',
  )
  return true
}

/**
 * Before a stage launches: put a backup in for each preset with no usage left, or wait for a near
 * reset. True when it changed the run, whose next drive launches what it now names.
 */
async function backupBeforeLaunch(
  projectId: string,
  task: string | null,
  run: AutoRun,
  presets: DeviceManifest[],
) {
  const spent = presets.filter((preset) => presetSpent(preset, backupContext()))
  if (!spent.length) return false
  await loadBackupModels(agentDevices(useStore.getState().devices))
  if (autoRun(projectId, task) !== run) return true
  let next = run
  const texts: string[] = []
  for (const preset of spent) {
    const decision = decideBackup(
      {
        role: backupRole(run.stage),
        stopped: preset,
        model: withModel(preset, backupRole(run.stage)).model,
        exclude: [
          ...(next.backup?.tried ?? []),
          ...(run.stage === 'review' ? presets.map((p) => p.id) : []),
          ...Object.values(next.backup?.agents ?? {}).map((b) => b.device),
        ],
      },
      backupContext(),
    )
    if (decision.kind === 'none') return false
    if (decision.kind === 'wait')
      return waitForUsage(
        projectId,
        task,
        run,
        [{ provider: usageProvider(presetProvider(preset)) }],
        decision.atMs,
      )
    const to = await usableBackup(decision.presets, projectId, task)
    if (autoRun(projectId, task) !== run) return true
    if (!to) return false
    const { continuation } = preset
    next = { ...next, backup: withBackup(next, preset.id, { ...to, continuation }) }
    texts.push(switchText(STAGE_LABELS[run.stage], preset.name, to.name))
  }
  const text = texts.join('; ')
  patch(projectId, task, { backup: next.backup, reason: text }, text)
  recordSwitch(projectId, task, simpleStageOf(run.stage), text, true)
  return true
}
/**
 * Pause on a limit reached mid-turn. Stopping the tracked sessions frees their slots, so Resume
 * starts the stage again on whichever agent it then has, and the reset time drives usage resume.
 */
async function pauseAtUsageLimit(
  projectId: string,
  task: string | null,
  run: AutoRun,
  agents: LimitedAgent[],
) {
  let failure = ''
  if (savedBackups().mode === 'auto')
    try {
      if (await applyBackups(projectId, task, run, agents)) return
    } catch (e) {
      const latest = followed(projectId, task, run)
      if (!latest) return
      // The run still stopped for its limit, so it keeps the reset and the choice of agents.
      run = latest
      failure = ` The backup could not start: ${e instanceof Error ? e.message : String(e)}`
    }
  const providers = [...new Set(agents.flatMap((a) => usageProvider(a.provider) ?? []))]
  const who = providers.map(providerName).join(' and ') || 'The agent'
  pauseAuto(
    projectId,
    task,
    `${who} reached ${providers.length > 1 ? 'their usage limits' : 'its usage limit'}. Resume after the reset, or continue with another agent.${failure}`,
    'usage',
  )
  patch(projectId, task, { limitedProviders: providers })
  await stopOwned(
    run,
    agents.flatMap((a) => a.sessionId ?? []),
  )
  const usage = await refreshUsage({ force: providers.includes('antigravity') })
  const paused = autoRun(projectId, task)
  if (paused?.runId !== run.runId || paused.status !== 'paused' || paused.pauseKind !== 'usage')
    return
  updateUsageDeadline(projectId, task, paused, usage)
}

/** Later provider readings can supply a missing deadline or extend a pending wake. */
function updateUsageDeadline(
  projectId: string,
  task: string | null,
  paused: AutoRun,
  usage: ReturnType<typeof useUsage.getState>['usage'],
) {
  const providers = paused.usageWait?.providers ?? paused.limitedProviders
  if (
    !providers?.length ||
    paused.pauseKind !== 'usage' ||
    paused.status !== 'paused' ||
    paused.stopPending
  )
    return
  const settings = useStore.getState().usageSettings
  const exhausted =
    paused.usageWait && settings.gateAuto
      ? usageWarnings(usage, settings, Date.now()).filter(
          (w) => w.level === 'limit' && providers.includes(w.provider),
        )
      : providers.flatMap((provider) => exhaustedWindows(usage, provider, Date.now()))
  if (
    !exhausted.length ||
    (!paused.usageWait && !providers.every((p) => exhausted.some((w) => w.provider === p)))
  )
    return
  const atMs = Math.max(...exhausted.map((w) => w.window.resetsAtMs))
  if (paused.usageWait && atMs <= paused.usageWait.atMs) return
  const windows = exhausted.map(({ provider, key }) => ({ provider, key }))
  // An extension from one provider cannot prove a missing provider has cleared.
  for (const previous of paused.usageWait?.windows ?? [])
    if (!windows.some((w) => w.provider === previous.provider && w.key === previous.key))
      windows.push(previous)
  const schedule = paused.usageWait
    ? paused.resumeTrigger?.kind === 'usage'
    : paused.resumeOnUsageReset && paused.usageChoice !== 'stay'
  patch(projectId, task, {
    usageWait: { ...(paused.usageWait?.keep ? { keep: true } : {}), providers, atMs, windows },
    resumeTrigger: schedule ? { kind: 'usage', atMs } : undefined,
  })
}
/** The agent a usage pause stopped, when the run still tracks one, and the role it ran as. */
function stoppedAgent(run: AutoRun, runs: readonly ProviderRun[]) {
  const agents: { sid: string; role: ModelRole }[] = [
    ...launches(run).map((l) => ({ sid: l.sessionId, role: backupRole(run.stage) })),
    ...runs
      .filter((r) => r.id === run.implementationRun || r.id === run.scanRound)
      .flatMap((r) =>
        limitedJobs(r).flatMap((job) =>
          job.sessionId ? [{ sid: job.sessionId, role: jobRole(r, job) }] : [],
        ),
      ),
  ]
  const { sessionRecords } = useStore.getState()
  for (const { sid, role } of agents) {
    const record = sessionRecords.find((r) => r.id === sid)
    if (record && sessionAgent(sid)?.limitStoppedMs != null) return { record, role }
  }
  return undefined
}
/**
 * The preset at its limit in a usage pause, which may be a backup standing in for the run's own:
 * the agent that stopped, else the preset the launch gate held. `beside` are the presets of the
 * reviewers still in the round, which can't also replace it.
 */
export function stoppedPreset(run: AutoRun, runs: readonly ProviderRun[]) {
  const devices = agentDevices(useStore.getState().devices)
  const standing = (id: string) => run.backup?.agents[id]?.device ?? id
  const stopped = stoppedAgent(run, runs)
  const preset = stopped && recordPreset(stopped.record)
  const stage = run.stage
  const own =
    stage === 'review'
      ? reviewAgents(run)
      : stage === 'scan'
        ? (run.scanners ?? [])
        : [agentFor(run, backupRole(stage)), ...(stage === 'implement' ? (run.workers ?? []) : [])]
  const spent = run.limitedProviders ?? run.usageWait?.providers
  const onLimited = (id: string) => {
    const device = devices.find((d) => d.id === standing(id))
    const provider = device && presetProvider(device)
    return !!provider && !!spent?.includes(provider)
  }
  const id = (preset && own.find((o) => standing(o) === preset.id)) ?? own.find(onLimited) ?? own[0]
  return {
    /** The run's own preset, whether or not another stood in for it. */
    own: id,
    preset: preset ?? devices.find((d) => d.id === (id && standing(id))),
    role: stopped?.role ?? backupRole(stage),
    record: stopped?.record,
    model: stopped && recordedModel(stopped.record.metadata),
    /** Whether `id`, or its stand-in, is at a limit the pause is for. */
    onLimited,
    beside: stage === 'review' ? own.filter((o) => o !== id && !onLimited(o)).map(standing) : [],
  }
}
/** Move the limited work of a usage pause onto `deviceId`, then resume. */
export async function resumeAutoWithAgent(
  projectId: string,
  task: string | null,
  deviceId: string,
) {
  checkAutoStop(projectId, task)
  const run = autoRun(projectId, task)
  if (!run) return
  const device = agentDevices(useStore.getState().devices).find((d) => d.id === deviceId)
  const terminal = planTerminals(useStore.getState().devices).find((t) => t.id === deviceId)
  if (!device || !terminal) throw new Error('This agent preset is no longer available.')
  // Moved jobs relaunch without passing the launch checks, and a refused agent changes nothing.
  await requireDeviceAuth(device, projectId, task)
  await checkAutoHooks(deviceId)
  if (autoRun(projectId, task) !== run) return
  const ids = [
    ...new Set([run.implementationRun, run.scanRound].filter((id): id is string => !!id)),
  ]
  const live = ids.length ? await providerRuns(projectId) : []
  const jobs = (await Promise.all(ids.map((id) => findProviderRun(projectId, id, live)))).filter(
    (r): r is ProviderRun => !!r,
  )
  await loadBackupModels([device])
  if (autoRun(projectId, task) !== run) return
  const { own, preset, role, record, model, onLimited } = stoppedPreset(run, jobs)
  // An agent outside any known subscription, such as OpenRouter, is replaced where it stopped.
  const limited = runAgents(run).some(onLimited) ? onLimited : (id: string) => id === own
  // A stand-in is only this stage's: the preset it stood for keeps its roles in later stages.
  const stoodIn = (id: string) => (run.backup?.agents[id]?.device ?? id) !== id
  const replaced = (id: string) => limited(id) && !stoodIn(id)
  // Two of the run's own presets can come to be the same agent, which is needed once. One sharing
  // only this stage's stand-in stays: later stages use it.
  const swap = (ids?: string[]) =>
    ids && [...new Set(ids.map((id) => (replaced(id) ? deviceId : id)))]
  const backupModel =
    preset && matchedPreset({ stopped: preset, model, role }, device, backupContext()).backupModel
  // Only a turn cut short leaves work to continue, not a launch the gate held. That launch may
  // itself have been about to continue one.
  const continuation =
    record && run.limitedProviders
      ? unfinishedWork(record.metadata.name, run.stage, record.snapshot?.startedMs)
      : own && run.backup?.agents[own]?.continuation
  const takeover = {
    device: deviceId,
    ...(backupModel ? { backupModel } : {}),
    ...(continuation ? { continuation } : {}),
  }
  const standIns = Object.entries(run.backup?.agents ?? {}).flatMap(([id, current]) =>
    !limited(id) ? [[id, current]] : stoodIn(id) ? [[id, takeover]] : [],
  )
  patch(
    projectId,
    task,
    {
      agents: {
        ...run.agents,
        ...Object.fromEntries(
          AUTO_AGENT_ROLES.filter((role) => replaced(agentFor(run, role))).map((role) => [
            role,
            deviceId,
          ]),
        ),
      },
      reviewers: swap(run.reviewers),
      scanners: swap(run.scanners),
      workers: swap(run.workers),
      backup: {
        agents: {
          ...Object.fromEntries(standIns),
          ...(runAgents(run).some(replaced) ? { [deviceId]: takeover } : {}),
        },
        tried: [...new Set([...(run.backup?.tried ?? []), ...(preset ? [preset.id] : [])])],
      },
    },
    `Continuing with ${terminal.name}`,
  )
  try {
    await resumeAuto(projectId, task, false, { ...terminal, ...takeover })
  } catch (e) {
    // Still paused: a later Resume belongs to the original agents and their reset.
    const latest = autoRun(projectId, task)
    if (latest?.runId === run.runId && latest.status === 'paused')
      patch(projectId, task, {
        agents: run.agents,
        reviewers: run.reviewers,
        scanners: run.scanners,
        workers: run.workers,
        backup: run.backup,
        resumeTrigger: run.resumeTrigger,
      })
    throw e
  }
}
export function resumeAuto(
  projectId: string,
  task: string | null,
  scheduled = false,
  terminal?: TerminalSpec,
) {
  return trackAutoControl(projectId, task, () => resume(projectId, task, scheduled, terminal))
}

async function resume(
  projectId: string,
  task: string | null,
  scheduled: boolean,
  terminal?: TerminalSpec,
) {
  snapshotReadEpoch++
  if (!scheduled) cancelAutoResume(projectId, task)
  const run = autoRun(projectId, task)
  if (!run) return
  // Only the user resumes a run whose Stop has not finished.
  if (scheduled && run.stopPending) return
  for (const id of runAgents(run)) {
    const device = agentDevices(useStore.getState().devices).find((d) => d.id === id)
    if (device) await requireDeviceAuth(device, projectId, task, undefined, !scheduled)
    if (autoRun(projectId, task) !== run) return
  }
  // Resume changes the run id, so let a pending launch attach its session first.
  if (peekController(projectId, task)?.phase === 'launching')
    throw new Error('Auto is still starting an agent; Resume once it has started')
  // Tracked sessions are judged from the service's records; while it is away, nothing is known.
  if (run.sessionId && !useStore.getState().serviceConnected)
    throw new Error('Wait for the session service to reconnect, then Resume')
  if (run.stage === 'implement' && run.implementationLaunch && !run.implementationRun) {
    const build = [await findProviderRun(projectId, run.implementationLaunch)].find(
      (r) =>
        r?.kind === 'implementation' &&
        r.id === run.implementationLaunch &&
        r.task === task &&
        r.goal === agentGoal(run) &&
        r.state !== 'stopped',
    )
    if (build && autoRun(projectId, task) === run) {
      patch(projectId, task, { implementationRun: build.id, ...track([]) })
      return resume(projectId, task, scheduled, terminal)
    }
  }
  if (run.stage === 'scan' || (run.stage === 'implement' && run.implementationRun)) {
    const id = run.stage === 'scan' ? run.scanRound : run.implementationRun
    if (id) {
      const existing = await findProviderRun(projectId, id)
      // A scan ID is saved before creation; a failed write must be retried with that same ID.
      if (!existing && run.stage !== 'scan') throw new Error('The provider run is missing')
      if (autoRun(projectId, task) !== run) return
      // A retry replaces each limited or refused job's stopped turn; Resume refuses failed jobs.
      // Each launches with the model its role has now.
      if (existing) {
        const limited = limitedJobs(existing)
        await stopJobs(limited)
        for (const job of limited)
          await controlProviderRun(projectId, id, {
            kind: 'retry',
            job: job.id,
            terminal: jobTerminal(existing, job, {
              ...(terminal ?? job.terminal),
              continuation: unfinishedWork(
                job.terminal.name,
                run.stage,
                job.sessionId ? startedOf(job.sessionId) : undefined,
              ),
            }),
          })
        const refused = rejectedJobs(existing)
        await stopJobs(refused)
        for (const job of refused)
          await controlProviderRun(projectId, id, {
            kind: 'retry',
            job: job.id,
            terminal: jobTerminal(existing, job),
          })
      }
      if (autoRun(projectId, task) !== run) return
      if (existing?.state === 'paused') await controlProviderRun(projectId, id, { kind: 'resume' })
    }
    if (autoRun(projectId, task) === run)
      patch(projectId, task, { status: 'running', reason: 'Checking provider results' })
    return
  }
  // Read before it stops: its replacement continues its work, even on the same preset.
  const stopped = run.limitedProviders?.length ? stoppedAgent(run, [])?.record : undefined
  // An agent kept open for its reset would hold the slot its replacement needs.
  if (run.stage !== 'review' && run.limitedProviders?.length)
    await stopOwned(
      run,
      observe(run).flatMap((r) => (r.limited ? r.sessionId : [])),
    )
  if (autoRun(projectId, task) !== run) return
  const snapshot = await autoSnapshot(projectId, task, run, true)
  if (peekController(projectId, task)?.phase === 'launching')
    throw new Error('Auto is still starting an agent; Resume once it has started')
  // Pause preserves runId; a new status or another Pause still cancels this Resume.
  if (autoRun(projectId, task) !== run) return
  // A review round that can still finish keeps its reviewers that still work, including ones at an
  // interactive prompt; one that stopped after writing its findings is done. A broken round ends
  // instead: its reviewers stop and the stage is inferred again, so it reviews anew. A superseded
  // round stops only what Auto owns; sessions of the newer review stay, and inference follows it.
  const reviewers = run.stage === 'review' ? observe(run) : []
  const round = reviewers.length ? roundStatus(run, reviewers, snapshot.findings) : undefined
  const restart = round?.status === 'broken' || round?.status === 'superseded'
  const kept = restart ? [] : reviewers.filter((r) => !r.failed)
  const ending = reviewers.filter((r) => !kept.includes(r)).map((r) => r.sessionId)
  const superseded = round?.status === 'superseded'
  const ignored = superseded ? ending.filter((id) => ownsSession(run, id)) : ending
  const decision: Decision = kept.length
    ? {
        stage: 'review',
        status: 'running',
        reason: 'Checking reviewers',
        sessionId: kept[0].sessionId,
        turnSince: kept[0].turnSince,
        observedWorking: kept[0].observedWorking,
      }
    : interruptedStage(
        inferStage(
          { ...snapshot, agents: snapshot.agents.filter((a) => !ignored.includes(a.sessionId)) },
          run,
        ),
        snapshot,
        run,
      )
  let own: string | undefined
  if (decision.stage === 'review') await Promise.all(reviewAgents(run).map(checkAutoHooks))
  else if (agentStage(decision.stage)) {
    own = agentFor(run, decision.stage)
    if (decision.stage === 'fix' && snapshot.reviewRecord) {
      const presets = agentDevices(useStore.getState().devices)
      own = autoFix(run, snapshot.reviewRecord, snapshot.findings, presets).deviceId
    }
    await checkAutoHooks(own)
  }
  const standing = own ? run.backup?.agents[own] : undefined
  const continued =
    own && stopped && decision.stage === run.stage && !decision.sessionId && !standing?.continuation
      ? {
          agents: {
            ...run.backup?.agents,
            [own]: {
              device: own,
              ...standing,
              continuation: unfinishedWork(
                stopped.metadata.name,
                run.stage,
                stopped.snapshot?.startedMs,
              ),
            },
          },
          tried: run.backup?.tried ?? [],
        }
      : undefined
  if (peekController(projectId, task)?.phase === 'launching')
    throw new Error('Auto is still starting an agent; Resume once it has started')
  if (autoRun(projectId, task) !== run) return
  assertSessionAvailable(projectId, task, decision.sessionId)
  await autoOwnership(projectId, task, true)
  // Ownership is checked again as each one stops: a tile restarted by hand meanwhile keeps running.
  const gone = await stopOwned(run, ending)
  if (autoRun(projectId, task) !== run) return
  const left = reviewers.filter((r) => restart && !superseded && !gone.includes(r.sessionId))
  if (left.length)
    throw new Error(
      `Close ${left.map((r) => r.name).join(', ')}, which Auto can't tell it started, then Resume`,
    )
  patch(
    projectId,
    task,
    {
      ...decision,
      ...track(kept.length ? kept : decision.sessionId ? [launchFor(run, decision.sessionId)] : []),
      // A fix cut short by a limit takes its round again, whether or not it changed anything.
      ...(run.stage === 'fix' &&
      decision.stage === 'fix' &&
      !decision.sessionId &&
      run.limitedProviders?.length
        ? { round: Math.max(0, run.round - 1) }
        : {}),
      ...(continued ? { backup: continued } : {}),
      handoffPlanner: currentPlanner(run.handoffPlanner),
      reviewRound: kept.length ? run.reviewRound : undefined,
      // A run restored from before branches were recorded adopts its worktree's.
      branch: run.branch ?? snapshot.source.branch,
      ...(run.importedFrom && run.merge.mode === 'auto'
        ? { merge: { ...run.merge, mode: 'ask' } }
        : {}),
      // Resume cannot grant approval that a skip or redirect deliberately withheld.
      reviewedHead:
        run.stage === 'mergeGate' && !run.reviewedHead ? undefined : mergeableHead(snapshot, run),
      runId: crypto.randomUUID(),
      ownershipId: run.ownershipId ?? run.runId,
      launchAtMs: kept.length || decision.sessionId === run.sessionId ? run.launchAtMs : undefined,
      turnSince: decision.turnSince,
      observedWorking: decision.observedWorking ?? false,
      plannerTurn:
        plannerOwner(projectId, task)?.task === task ||
        (decision.stage === 'plan' && !!decision.sessionId),
    },
    `Resumed: ${
      superseded
        ? "a newer review replaced Auto's round; "
        : restart
          ? 'the review round ended early; '
          : ''
    }${decision.reason}`,
  )
  storiesFollowRun(projectId, task, run.runId, 'Auto resumed')
}

/** Each worktree's story relinks, in order: a later one must find the id an earlier one wrote. */
const relinks = new Map<string, Promise<void>>()
const relinkKey = (projectId: string, task: string | null) => JSON.stringify([projectId, task])
/** Earlier ids whose stories a failed relink left behind, moved again by the next relink. */
const stranded = new Map<string, Set<string>>()
async function moveStories(projectId: string, task: string, from: string[], to: string) {
  const key = relinkKey(projectId, task)
  const sources = [...new Set([...from, ...(stranded.get(key) ?? [])])].filter((id) => id !== to)
  try {
    for (const id of sources) await relinkAutoStories(projectId, task, id, to)
    stranded.delete(key)
  } catch (e) {
    stranded.set(key, new Set(sources))
    throw e
  }
}
/** Run `then` once the worktree's queued relinks have settled. */
const afterRelinks = <T>(projectId: string, task: string | null, then: () => Promise<T>) =>
  (relinks.get(relinkKey(projectId, task)) ?? Promise.resolve()).then(then)
/** Complete a finished run's stories, first gathering any a failed relink left on an older id. */
const completeRunStories = (projectId: string, task: string | null, runId: string) =>
  afterRelinks(projectId, task, async () => {
    if (task && stranded.has(relinkKey(projectId, task)))
      await moveStories(projectId, task, [], runId)
    await completeAutoStories(projectId, task, runId)
  })
/**
 * Move the stories linked to run `from` onto the worktree's run that replaced it under a new id
 * (a resume, a skipped stage), so finishing it still completes them and the lead's note follows.
 */
function storiesFollowRun(
  projectId: string,
  task: string | null,
  from: string,
  what: string,
  to = autoRun(projectId, task)?.runId,
) {
  if (!task || !to || to === from) return
  const key = relinkKey(projectId, task)
  const next = (relinks.get(key) ?? Promise.resolve())
    .then(async () => {
      await moveStories(projectId, task, [from], to)
      // A run that was already done before its stories followed it completes them now.
      const now = autoRun(projectId, task)
      if (now?.runId === to && now.status === 'done') await completeAutoStories(projectId, task, to)
    })
    .catch((e) =>
      useStore
        .getState()
        .setMessage(
          `${what}, but its story could not be relinked: ${String(e)}`,
          undefined,
          undefined,
          'error',
        ),
    )
  relinks.set(key, next)
  void next.finally(() => {
    if (relinks.get(key) === next) relinks.delete(key)
  })
}
/** The launch request that started a session's current generation: the last its record lists. */
const latestRequest = (sid: string) =>
  useStore
    .getState()
    .sessionRecords.find((r) => r.id === sid)
    ?.requestIds?.at(-1)
type Tracked = AutoLaunch & { owned: boolean }
/** The sessions the run tracks, the primary first, then the reviewers beside it. */
function launches(run: AutoRun): Tracked[] {
  if (!run.sessionId) return []
  return [
    {
      sessionId: run.sessionId,
      startedMs: run.sessionStartedMs,
      requestId: run.sessionRequestId,
      lane: run.sessionLane,
      turnSince: run.turnSince,
      observedWorking: run.observedWorking,
      owned: !!run.sessionOwned,
    },
    ...(run.laneSessions ?? []).map((lane) => ({ ...lane, owned: true })),
  ]
}
/** Track `launches`: the first leads as the run's session, the rest are reviewers beside it. */
function track(launches: (AutoLaunch & { owned?: boolean })[]): Partial<AutoRun> {
  const pick = (l: AutoLaunch): AutoLaunch => ({
    sessionId: l.sessionId,
    startedMs: l.startedMs,
    requestId: l.requestId,
    lane: l.lane,
    turnSince: l.turnSince,
    observedWorking: l.observedWorking,
  })
  const [lead, ...lanes] = launches
  return {
    sessionId: lead?.sessionId,
    // Owned only with a generation to check.
    sessionOwned:
      !!lead && lead.owned !== false && (lead.startedMs !== undefined || !!lead.requestId),
    sessionStartedMs: lead?.startedMs,
    sessionRequestId: lead?.requestId,
    sessionLane: lead?.lane,
    turnSince: lead?.turnSince,
    observedWorking: lead?.observedWorking,
    laneSessions: lanes.length ? lanes.map(pick) : undefined,
  }
}
/** The run's launch of `sid` while it still runs that generation, else `sid` adopted as found. */
function launchFor(run: AutoRun, sid: string): Tracked {
  const tracked = observe(run).find((r) => r.sessionId === sid && !r.relaunched)
  return tracked ?? { sessionId: sid, startedMs: startedOf(sid), owned: false }
}
function owns(launch: Tracked, observedStart: number | undefined) {
  if (!launch.owned) return false
  if (launch.startedMs !== undefined) return observedStart === launch.startedMs
  return !!launch.requestId && latestRequest(launch.sessionId) === launch.requestId
}
/**
 * Each session the run tracks as it is now: `failed` when it was forgotten, stopped, relaunched,
 * or exited or went idle before finishing its turn (idle counts once it was seen in a turn, or
 * while `waitingOn` it); `done` once it reported the end of its turn, unless it left background
 * work running, which makes it `waiting`. `lane` comes from the run,
 * else (for runs from before lanes were recorded) from its session record.
 */
function observe(run: AutoRun, waitingOn?: string) {
  const state = useStore.getState()
  return launches(run).map((launch) => {
    const id = launch.sessionId
    const record = state.sessionRecords.find((r) => r.id === id)
    const snapshot = state.sessions[id] ?? record?.snapshot
    const agent = snapshot?.status?.agent
    const since = launch.turnSince ?? run.launchAtMs ?? run.turnSince ?? 0
    const latest = launch.requestId && latestRequest(id)
    const relaunched =
      launch.startedMs !== undefined
        ? snapshot?.startedMs !== undefined && snapshot.startedMs !== launch.startedMs
        : !!latest && latest !== launch.requestId
    const forgotten =
      !snapshot &&
      state.serviceConnected &&
      !record &&
      (run.launchAtMs === undefined || Date.now() - run.launchAtMs > 5000)
    const turnEnded = !!agent?.authoritative && agent.state === 'review' && agent.sinceMs > since
    const waiting =
      turnEnded &&
      waitingOnBackground(snapshot) &&
      !!snapshot?.running &&
      !snapshot.status?.stopped &&
      !relaunched
    const done = turnEnded && !waiting
    const limited = agent?.limitStoppedMs != null && agent.limitStoppedMs >= since
    const idled =
      !!agent &&
      ['idle', 'ended'].includes(agent.state) &&
      (launch.observedWorking || agent.state === 'ended' || id === waitingOn) &&
      agent.sinceMs >= since
    return {
      ...launch,
      lane:
        launch.lane !== undefined
          ? launch.lane
          : record
            ? (record.metadata.lane ?? null)
            : undefined,
      name: run.stage === 'review' ? (record?.metadata.name ?? `Reviewer ${id}`) : 'Agent',
      snapshot,
      agent,
      since,
      forgotten,
      relaunched,
      done,
      waiting,
      limited,
      /** Why the provider refused its model; the next attempt would fail the same way. */
      rejected: relaunched ? undefined : rejectionText(record, snapshot),
      failed:
        forgotten ||
        limited ||
        !!snapshot?.status?.modelRejected ||
        !!snapshot?.status?.stopped ||
        relaunched ||
        (!done && !!snapshot && (!snapshot.running || idled)),
    }
  })
}
/** A tracked agent can keep working while a different reviewer waits for input. */
export function autoHasWorkingSessions(run: AutoRun) {
  return observe(run, run.inputSessionId).some(
    (session) =>
      !session.failed &&
      !session.done &&
      session.snapshot?.running &&
      (session.waiting ||
        session.agent?.state === 'working' ||
        (!session.agent && session.snapshot.status?.active)),
  )
}

type Observed = ReturnType<typeof observe>[number]
/**
 * Whether what a `waiting` agent was asked for exists, which settles it without waiting for its
 * background work: a reviewer's verdict, a new plan or a finished merge. Other stages leave no
 * such result.
 */
function hasResult(run: AutoRun, r: Observed, snapshot: AutoSnapshot) {
  if (run.stage === 'plan') return savedNewPlan(run, snapshot)
  if (run.stage === 'merge') return integrated(snapshot.outcome)
  const findings = run.stage === 'review' ? snapshot.findings : null
  return (
    !!findings &&
    (run.reviewRound === undefined || findings.round === run.reviewRound) &&
    (run.launchAtMs === undefined || findings.startedMs >= run.launchAtMs) &&
    r.lane !== undefined &&
    findings.reviewers.some((f) => f.finished && !!f.verdict && (f.lane ?? null) === r.lane)
  )
}
/** Reviewers are matched to the findings by lane. */
const wroteFindings = (r: Observed, findings: ReviewFindings | null) =>
  r.lane !== undefined &&
  !!findings?.reviewers.some((f) => f.finished && (f.lane ?? null) === r.lane)
function failureReason(run: AutoRun, r: Observed, waitingOn?: string) {
  if (r.rejected) return r.rejected
  if (r.sessionId === run.sessionId)
    return r.forgotten
      ? 'The tracked session was forgotten'
      : r.sessionId === waitingOn
        ? 'Agent stopped while waiting for input'
        : r.snapshot?.status?.stopped || r.relaunched
          ? 'The tracked session was stopped or relaunched by hand'
          : r.agent?.message || 'Agent stopped before finishing its turn'
  const why = r.forgotten
    ? 'session was forgotten'
    : r.sessionId === waitingOn
      ? 'stopped while waiting for input'
      : 'stopped or relaunched before finishing its turn'
  return `${r.name}: ${why}${r.agent?.message ? ': ' + r.agent.message : ''}. Resume to review again`
}
/**
 * Where Auto's review round stands, for the drive and Resume alike. `superseded` when the latest
 * round in the findings isn't the one Auto launched (someone started a newer review); `broken` when
 * a reviewer failed before writing its findings, or a launch Auto doesn't track was never confirmed;
 * `complete` once
 * every reviewer finished its turn or failed after writing; else `running`. Reviewers are matched
 * to the findings by lane.
 */
function roundStatus(
  run: AutoRun,
  reviewers: Observed[],
  findings: ReviewFindings | null,
  waitingOn?: string,
): { status: 'running' | 'complete' | 'broken' | 'superseded'; reason?: string } {
  if (findings && run.reviewRound !== undefined && findings.round !== run.reviewRound)
    return {
      status: 'superseded',
      reason: "A newer review replaced Auto's round; Resume to continue from it",
    }
  const wrote = (r: Observed) => wroteFindings(r, findings)
  const failed = reviewers.find((r) => r.failed && !wrote(r))
  if (failed) return { status: 'broken', reason: failureReason(run, failed, waitingOn) }
  // A launch that may not have started, which Auto doesn't track (one it tracks is judged above).
  const unconfirmed =
    findings?.reviewers.filter(
      (f) => f.error && !f.finished && !reviewers.some((r) => r.lane === (f.lane ?? null)),
    ) ?? []
  if (unconfirmed.length)
    return {
      status: 'broken',
      reason: `${unconfirmed.map((f) => `${f.lane ?? 'Reviewer'} may not have started: ${f.error}`).join('; ')}. Resume to review again`,
    }
  return reviewers.every((r) => r.done || (r.failed && wrote(r)))
    ? { status: 'complete' }
    : { status: 'running' }
}
/** A session's start time, from its record when this window hasn't hydrated it yet. */
function startedOf(sid: string) {
  const s = useStore.getState()
  return (
    s.sessions[sid]?.startedMs ?? s.sessionRecords.find((r) => r.id === sid)?.snapshot?.startedMs
  )
}
function ownsSession(
  run: AutoRun,
  sessionId = run.sessionId,
  observedStart = sessionId ? startedOf(sessionId) : undefined,
) {
  const launch = sessionId ? launches(run).find((l) => l.sessionId === sessionId) : undefined
  return !!launch && owns(launch, observedStart)
}
/**
 * Stop the tracked `sessionIds` whose process generations still belong to this run. Resolves to
 * those known to be no longer running: stopped here, or already gone.
 */
const stopOwned = (run: AutoRun, sessionIds: string[]) =>
  stopLaunches(launches(run).filter((launch) => sessionIds.includes(launch.sessionId)))
async function stopLaunches(stopping: Tracked[]) {
  const gone: string[] = []
  // Ownership through a launch request reads the records: refresh them once, so a hand relaunch
  // is seen.
  if (stopping.some((launch) => launch.owned && launch.startedMs === undefined))
    await reconcileFreshSessions().catch(() => {})
  await Promise.all(
    stopping.map(async (launch) => {
      const id = launch.sessionId
      try {
        const state = useStore.getState()
        let session: Pick<SessionState, 'startedMs' | 'running' | 'status'> | null | undefined =
          state.sessions[id] ?? state.sessionRecords.find((r) => r.id === id)?.snapshot
        if (startedOf(id) === undefined) session = await terminalSnapshot(id, 0)
        // One already being stopped needs no second stop.
        if (!session?.running || session.status?.stopped) gone.push(id)
        else if (owns(launch, session.startedMs)) {
          await terminalStop(id)
          gone.push(id)
        }
      } catch (e) {
        useStore.getState().setMessage(String(e), undefined, undefined, 'error')
      }
    }),
  )
  return gone
}
async function waitForExit(sessionIds: string[]) {
  const deadline = Date.now() + 10000
  for (;;) {
    const snapshots = await Promise.all(sessionIds.map((id) => terminalSnapshot(id, 0)))
    if (!snapshots.some((s) => s?.running)) return
    if (Date.now() >= deadline)
      throw new Error('An Auto agent is still stopping. Try again once it has exited.')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
/** Stop every session the run tracks while its process generation still belongs to the run. */
const trackedForStop = (run: AutoRun) =>
  run.handoffPlanner && !run.sessionId ? [run.handoffPlanner] : launches(run)
const stopTracked = (run: AutoRun) => stopLaunches(trackedForStop(run))
async function cancelPendingBuild(
  projectId: string,
  task: string | null,
  run: AutoRun,
): Promise<Tracked | undefined> {
  if (run.stage !== 'implement' || run.sessionId || run.workers?.length) return undefined
  const requestId = run.buildRequest ?? `build-${run.ownershipId ?? run.runId}`
  const status = await buildControl(projectId, task, { kind: 'cancel', requestId })
  if (status && status.state !== 'failedBeforeDelivery' && !status.launchConfirmed)
    throw new Error(`${BUILD_UNCERTAIN}. Inspect the original Builder before changing stages.`)
  // The cancellation outlasts a Stop that fails later, and would refuse a resumed run's Build.
  const latest = autoRun(projectId, task)
  if (latest?.status === 'paused' && latest.buildRequest === run.buildRequest)
    patch(projectId, task, { buildRequest: crypto.randomUUID() })
  return status?.current && status.running
    ? { sessionId: status.destination, requestId, owned: true }
    : undefined
}
/** The accepted planner as it is now: one restarted since is no longer Auto's to stop. */
function currentPlanner(planner: AutoRun['handoffPlanner']): AutoRun['handoffPlanner'] {
  if (!planner) return undefined
  const { sessions, sessionRecords } = useStore.getState()
  const id = planner.sessionId
  return {
    ...planner,
    generation:
      sessions[id]?.generation ?? sessionRecords.find((r) => r.id === id)?.snapshot?.generation,
    owned: owns(planner, startedOf(id)),
  }
}

export function stopAuto(projectId: string, task: string | null): void
export function stopAuto(
  projectId: string,
  task: string | null,
  expected: AutoRun,
  options?: { replace?: boolean; by?: AutoActor },
): Promise<void>
export function stopAuto(
  projectId: string,
  task: string | null,
  expected?: AutoRun,
  options?: { replace?: boolean; by?: AutoActor },
) {
  if (expected)
    return stopSelectedAuto(projectId, task, expected, !!options?.replace, options?.by ?? 'user')
  checkAutoStop(projectId, task)
  snapshotReadEpoch++
  const run = autoRun(projectId, task)
  patch(
    projectId,
    task,
    {
      runId: crypto.randomUUID(),
      ...(run ? { ownershipId: run.ownershipId ?? run.runId } : {}),
      status: 'stopped',
      reason: 'Stopped by you',
      recovery: run?.recovery ? { ...run.recovery, pending: false } : undefined,
    },
    'Auto stopped',
  )
  if (run) {
    // The stopped run keeps its stories, so the lead's note about how it ended still finds them.
    storiesFollowRun(projectId, task, run.runId, 'Auto stopped')
    void cancelPendingBuild(projectId, task, run).catch((e) =>
      useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
    )
    void stopTracked(run)
    for (const id of [run.scanRound, run.implementationRun ?? run.implementationLaunch].filter(
      (id): id is string => !!id,
    ))
      void controlProviderRun(projectId, id, { kind: 'stop' }).catch((e) =>
        useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
      )
  }
  if (peekController(projectId, task)?.validating)
    void graphValidationCancel(projectId, task).catch((e) =>
      useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
    )
}

/** The confirmed run is no longer the current one; nothing was stopped on its behalf. */
class AutoRunChanged extends Error {}

/**
 * Stop the confirmed run and wait for its agents. A replacement needs them gone, so its stop stays
 * pending on failure. A plain Stop that can't confirm this falls back to stopping at once and
 * leaves any agent still exiting, as Stop always did.
 */
async function stopSelectedAuto(
  projectId: string,
  task: string | null,
  expected: AutoRun,
  replace: boolean,
  by: AutoActor,
) {
  try {
    await stopConfirmedAuto(projectId, task, expected, by)
  } catch (error) {
    const now = autoRun(projectId, task)
    if (
      replace ||
      error instanceof AutoRunChanged ||
      peekController(projectId, task)?.stopping ||
      !now ||
      (now.ownershipId ?? now.runId) !== (expected.ownershipId ?? expected.runId) ||
      !unfinished(now.status)
    )
      throw error
    stopAuto(projectId, task)
    useStore
      .getState()
      .setMessage(
        `Auto stopped, but some of its work may still be exiting. ${workErrorText(error)}`,
        undefined,
        undefined,
        'warning',
      )
  }
}
const workErrorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

function checkAutoStop(projectId: string, task: string | null) {
  if (peekController(projectId, task)?.stopping)
    throw new Error('Auto is still stopping. Try again when its agents have stopped.')
}

interface Redirect {
  stage: RedirectStage
  reason: string
  check?: () => void
}

async function checkRedirect(
  projectId: string,
  task: string | null,
  run: AutoRun,
  stage: RedirectStage,
  settled = false,
) {
  const blocked = redirectBlocker(run, stage)
  if (blocked) throw new Error(blocked)
  if (!useStore.getState().serviceConnected)
    throw new Error('Wait for the session service to reconnect')
  if (!driveable(projectId, task, run))
    throw new Error('Switch to this worktree or enable background work first')
  const build = run.implementationRun ?? run.implementationLaunch
  if (build) {
    const existing = await findProviderRun(projectId, build)
    if (existing ? existing.state !== 'complete' : run.stage === 'implement')
      throw new Error('Every assignment must be integrated before changing stages')
  }
  const snapshot = await autoSnapshot(projectId, task, run, false, true)
  if (snapshot.agents.some((a) => a.state === 'needsInput'))
    throw new Error('Answer the agent first')
  if (
    snapshot.agents.some(
      (a) =>
        (a.state === 'working' || a.backgroundWork) &&
        (settled ||
          !launches(run).some(
            (l) => l.sessionId === a.sessionId && owns(l, startedOf(l.sessionId)),
          )),
    )
  )
    throw new Error('Another agent is active in this worktree')
  if (stage === 'implement' && !snapshot.plan.trim() && !snapshot.proposal)
    throw new Error('Save a plan before starting Build')
  if (
    stage === 'fix' &&
    (!snapshot.reviewRecord ||
      (!hasValidationFailures(run) &&
        (snapshot.freshness !== 'current' || verdictKind(snapshot.findings?.verdict) !== 'issues')))
  )
    throw new Error('Run Review first to collect current findings')
  if (stage === 'mergeGate')
    assertMergeDestination(run.merge.destinationBranch, snapshot.source, snapshot.branches)
}

export async function redirectAuto(
  projectId: string,
  task: string | null,
  expected: AutoRun,
  stage: RedirectStage,
  by: AutoActor = 'user',
  reason = '',
  check?: () => void,
  cited?: string,
) {
  checkAutoStop(projectId, task)
  await checkRedirect(projectId, task, expected, stage)
  check?.()
  const baseText =
    (by === 'lead' ? 'Lead' : 'You') +
    (expected.stage === stage
      ? ' restarted '
      : ' changed Auto from ' + STAGE_LABELS[expected.stage] + ' to ') +
    STAGE_LABELS[stage] +
    (reason ? ' — ' + reason : '')
  const runReason = cited ? `${baseText} — “${cited}”` : baseText
  await stopConfirmedAuto(projectId, task, expected, by, { stage, reason: runReason, check })
  const { logAutoChange } = await import('./simpleActions')
  logAutoChange(
    projectId,
    task,
    stage,
    SET_AUTO_STAGE,
    by === 'lead' ? 'lead' : 'manual',
    baseText,
    cited,
  )
}

/** Stop owned work before releasing the lease or redirecting within it. */
async function stopConfirmedAuto(
  projectId: string,
  task: string | null,
  expected: AutoRun,
  by: AutoActor = 'user',
  redirect?: Redirect,
) {
  const run = autoRun(projectId, task)
  if (!run || !sameAutoRun(expected, run) || run.status === 'done' || run.status === 'stopped')
    throw new AutoRunChanged('The Auto run changed. Open Auto and review its current state.')
  const controller = controllerFor(projectId, task)
  checkAutoStop(projectId, task)
  if (
    redirect &&
    (controller.controls ||
      run.stopPending ||
      run.pauseKind !== expected.pauseKind ||
      run.resumeTrigger !== expected.resumeTrigger ||
      run.waitingFor === 'agentInput' ||
      run.sessionId !== expected.sessionId ||
      run.implementationLaunch !== expected.implementationLaunch ||
      run.implementationRun !== expected.implementationRun ||
      run.scanRound !== expected.scanRound)
  )
    throw new Error('Auto changed or another control is active. Check Auto and retry.')
  snapshotReadEpoch++
  if (controller.phase === 'launching' || controller.starting)
    throw new Error('Auto is still starting an agent. Try Stop again once the launch settles.')
  if (
    (trackedForStop(run).some((launch) => launch.owned) ||
      (run.stage === 'implement' && !run.sessionId && !run.workers?.length) ||
      run.scanRound ||
      run.implementationRun ||
      run.implementationLaunch ||
      controller.validating) &&
    !useStore.getState().serviceConnected
  )
    throw new Error('Wait for the session service to reconnect, then try Stop again.')
  controller.stopping = true
  const runId = crypto.randomUUID()
  // Restored if the stop fails. A scheduled resume is not: it would restart what the user stopped.
  const scheduling = { usageWait: run.usageWait, limitedProviders: run.limitedProviders }
  patch(projectId, task, {
    status: 'paused',
    stopPending: true,
    runId,
    ownershipId: run.ownershipId ?? run.runId,
    reason: redirect ? 'Changing Auto stage…' : 'Stopping Auto…',
    recovery: run.recovery ? { ...run.recovery, pending: false } : undefined,
  })
  // A stop that fails leaves the run resumable under its new id, so its stories move with it.
  storiesFollowRun(projectId, task, run.runId, redirect ? 'Changing Auto stage' : 'Stopping Auto')
  let stoppedOwned = false
  try {
    const current = () => {
      if (autoRun(projectId, task)?.runId !== runId)
        throw new AutoRunChanged('The Auto run changed. Open Auto to check its current state.')
    }
    const waitForStop = async (running: () => boolean | Promise<boolean>, message: string) => {
      const deadline = Date.now() + 10000
      while (await running()) {
        current()
        if (Date.now() >= deadline) throw new Error(message)
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      current()
    }
    const cancelled = await cancelPendingBuild(projectId, task, run)
    if (controller.validating) await graphValidationCancel(projectId, task)
    await waitForStop(
      () => controller.phase !== 'idle' || controller.validating,
      'Auto work is still settling. Try Stop again when it has finished.',
    )
    // Other controls see the new runId and return at their next check. Give them a moment so
    // their provider calls land before the stop; a hung one must not block Stop.
    const settleBy = Date.now() + 2000
    while (controller.controls > 0 && Date.now() < settleBy) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      current()
    }
    // Work that settled meanwhile may have recorded sessions or provider runs; stop both.
    const latest = autoRun(projectId, task) ?? run
    const tracked = [
      ...trackedForStop(run),
      ...trackedForStop(latest),
      ...(cancelled ? [cancelled] : []),
    ].filter((launch, i, all) => all.findIndex((l) => l.sessionId === launch.sessionId) === i)
    if (tracked.some((launch) => launch.owned && launch.startedMs === undefined))
      await reconcileFreshSessions()
    const stopSession = async (launch: Tracked, requestStop = true) => {
      const id = launch.sessionId
      const ownedSession = async () => {
        const session = await terminalSnapshot(id, 0)
        return session?.running && owns(launch, session.startedMs) ? session : undefined
      }
      const session = await ownedSession()
      current()
      if (!session) return
      if (requestStop && !session.status?.stopped) await terminalStop(id)
      await waitForStop(
        async () => !!(await ownedSession()),
        'An Auto agent is still stopping. Try Stop again once it has exited.',
      )
    }
    const providerIds = [
      ...new Set(
        [run, latest].flatMap((r) => [r.scanRound, r.implementationRun ?? r.implementationLaunch]),
      ),
    ].filter((id): id is string => !!id)
    const stopProviders = async () => {
      const runs = await providerRuns(projectId)
      for (const id of providerIds) {
        const existing = await findProviderRun(projectId, id, runs)
        if (!existing || (redirect && existing.state === 'complete')) continue
        current()
        const provider = await controlProviderRun(projectId, id, { kind: 'stop' })
        await reconcileFreshSessions()
        const owned = [provider.coordinator, ...provider.jobs].flatMap((job) =>
          job?.sessionId
            ? [{ sessionId: job.sessionId, requestId: job.requestId, owned: true }]
            : [],
        )
        await Promise.all(owned.map((launch) => stopSession(launch, false)))
      }
    }
    const results = await Promise.allSettled([
      ...tracked.filter((launch) => launch.owned).map((launch) => stopSession(launch)),
      ...(providerIds.length ? [stopProviders()] : []),
    ])
    const errors = results.flatMap((result) =>
      result.status === 'rejected'
        ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
        : [],
    )
    if (errors.length) throw new Error(errors.join('\n'))
    current()
    stoppedOwned = true
    if (redirect) {
      const { stage, reason } = redirect
      await reconcileFreshSessions()
      await checkRedirect(projectId, task, run, stage, true)
      current()
      redirect.check?.()
      controller.gateRequest = undefined
      controller.gatePoll = undefined
      controller.validationWait = undefined
      patch(
        projectId,
        task,
        {
          ...track([]),
          stage,
          reason:
            stage === 'mergeGate'
              ? mergeApprovalPrompt({ ...run, validationChecks: undefined })
              : reason,
          status: stage === 'mergeGate' ? 'waitingOnYou' : 'running',
          reviewRound: undefined,
          reviewedHead: undefined,
          sessionBrief: undefined,
          launchAtMs: undefined,
          planMark: undefined,
          plannerTurn: false,
          buildRequest: crypto.randomUUID(),
          handoffPlanner: undefined,
          implementationLaunch: undefined,
          implementationRun: undefined,
          scanRound: stage === 'scan' || run.stage === 'scan' ? undefined : run.scanRound,
          recovery: undefined,
          restartPending: false,
          ...(hasActionFailures(run) ? { revalidate: true } : {}),
          validationFindings: recordedFailures(run),
          validation: undefined,
          validationChecks: undefined,
          validationOverridden: undefined,
          validationHead: undefined,
          validationMark: undefined,
        },
        reason,
      )
      return
    }
    await autoOwnership(projectId, task, false, run.ownershipId ?? run.runId)
    if (autoRun(projectId, task)?.runId !== runId)
      throw new AutoRunChanged('The Auto run changed. Open Auto to check its current state.')
    patch(
      projectId,
      task,
      { status: 'stopped', reason: by === 'lead' ? STOPPED_BY_LEAD : 'Stopped by you' },
      'Auto stopped',
      false,
    )
  } catch (error) {
    if (autoRun(projectId, task)?.runId === runId)
      patch(projectId, task, {
        ...scheduling,
        ...(redirect && stoppedOwned
          ? {
              status: 'paused',
              pauseKind: 'needsUser',
              reason: `Could not change Auto stage. ${workErrorText(error)}`,
            }
          : {
              reason: `Could not finish stopping Auto. ${error instanceof Error ? error.message : error}`,
            }),
      })
    throw error
  } finally {
    controller.stopping = false
    if (controller.phase === 'idle') release(controller)
  }
}

/** Polling may replace the run object meanwhile; only another run, stage or status is a change. */
function checkSkipTarget(projectId: string, task: string | null, run: AutoRun) {
  const now = autoRun(projectId, task)
  if (now?.runId !== run.runId || now.stage !== run.stage || now.status !== run.status)
    throw new Error('The Auto run changed before it could continue. Open Auto to check its state.')
}

export function skipStage(
  projectId: string,
  task: string | null,
  by: AutoActor = 'user',
  expected = autoRun(projectId, task),
  cited?: string,
) {
  return trackAutoControl(projectId, task, () => {
    if (!expected || expected !== autoRun(projectId, task) || expected.status === 'running')
      throw new Error('Auto changed before the stage could be skipped.')
    return skip(projectId, task, by, cited)
  })
}

async function skip(projectId: string, task: string | null, by: AutoActor, cited?: string) {
  cancelAutoResume(projectId, task)
  const run = autoRun(projectId, task)
  if (!run || run.status === 'running')
    throw new Error('Auto changed before the stage could be skipped.')
  const override = canOverrideValidation(run)
  const actor = by === 'lead' ? 'the lead' : 'you'
  const baseReason = override ? `${overrideMessage(run)} by ${actor}` : `Stage skipped by ${actor}`
  const reason = cited ? `${baseReason} — “${cited}”` : baseReason
  if (run.stage === 'scan') {
    if (!run.scanRound) throw new Error('Start scanning before continuing with findings')
    await controlProviderRun(projectId, run.scanRound, { kind: 'continueScan' })
    checkSkipTarget(projectId, task, run)
    patch(
      projectId,
      task,
      {
        ...track([]),
        stage: 'plan',
        status: 'running',
        reason: 'Continuing with available scan findings',
      },
      reason,
    )
    return
  }
  const buildId = run.implementationRun ?? run.implementationLaunch
  if (run.stage === 'implement' && buildId) {
    const build = await findProviderRun(projectId, buildId)
    checkSkipTarget(projectId, task, run)
    if (!build || build.state !== 'complete')
      throw new Error('Every assignment must be integrated before validation or review')
  }
  let cancelled: Tracked | undefined
  if (run.stage === 'implement' && !run.sessionId && !run.workers?.length) {
    cancelled = await cancelPendingBuild(projectId, task, run)
    checkSkipTarget(projectId, task, run)
  }
  if (cancelled || trackedForStop(run).length) {
    const stopped = await stopTracked(run)
    // The next stage works in the same files, so they must be done writing.
    await waitForExit(cancelled ? [...stopped, cancelled.sessionId] : stopped)
    const current = autoRun(projectId, task)
    // Exiting while waiting for input can pause the same stage under the follower.
    if (
      run.stage === 'validate'
        ? current !== run
        : current?.runId !== run.runId ||
          current.stage !== run.stage ||
          current.branch !== run.branch ||
          (current.status !== 'paused' && current.status !== 'waitingOnYou')
    )
      throw new Error('Auto changed before the stage could be skipped.')
  }
  if (override) {
    const snapshot = await autoSnapshot(projectId, task, run, false, true)
    if (autoRun(projectId, task) !== run)
      throw new Error('Auto changed before the checks could be accepted.')
    if (snapshot.source.head !== run.validationHead || snapshot.workMark !== run.validationMark)
      throw new Error('The worktree changed. Retry validation before accepting missing checks.')
  }
  // Only an explicit budget wait accepts findings. Failed or interrupted fixes return to review.
  const finish = afterReview(run)
  const stage: AutoStage =
    run.stage === 'plan'
      ? 'implement'
      : run.stage === 'implement' ||
          run.stage === 'validate' ||
          (run.stage === 'fix' && run.waitingFor !== 'fixBudget')
        ? 'review'
        : finish
  const runId = crypto.randomUUID()
  // Queued before the patch, so a skip straight to Done completes the stories under the new id.
  storiesFollowRun(projectId, task, run.runId, 'Stage skipped', runId)
  // Skipping review cannot grant automatic merge permission.
  patch(
    projectId,
    task,
    {
      runId,
      ownershipId: run.ownershipId ?? run.runId,
      ...track([]),
      reviewRound: undefined,
      inputSessionId: undefined,
      reviewedHead: stage === finish ? undefined : run.reviewedHead,
      // Skipped validation leaves no failures for review and fix to act on.
      ...(override
        ? { validationOverridden: true }
        : run.stage === 'validate'
          ? {
              validation: undefined,
              validationFindings: undefined,
              validationChecks: undefined,
              validationOverridden: undefined,
            }
          : {}),
      stage,
      status: stage !== finish ? 'running' : finish === 'done' ? 'done' : 'waitingOnYou',
      reason: stage === 'mergeGate' ? mergeApprovalPrompt(run, reason) : reason,
    },
    reason,
  )
}
/** End a run whose branch is integrated, stopping a still running agent it launched and owns. */
function settleIntegrated(projectId: string, task: string | null, run: AutoRun) {
  patch(
    projectId,
    task,
    { stage: 'done', status: 'done', reason: 'Branch is integrated' },
    'Branch is integrated',
  )
  // The panel offers no Stop for a finished run, so its agents would be left running.
  void stopTracked(run)
  reportUnmergedByAuto(projectId, task, run)
}
/** With Auto deciding cleanup, say why a worktree merged without Auto's merge stage stays. */
function reportUnmergedByAuto(projectId: string, task: string | null, run: AutoRun) {
  if (!task || inPlace(run) || !autoWorktreeCleanupEnabled()) return
  const id = run.ownershipId ?? run.runId
  const tree = projectStateOf(projectId)?.tasks.find((t) => t.id === task)
  // A merge still awaiting its cleanup, such as one started by hand, decides this worktree.
  const pending = cleanupJobs().some(
    (j) =>
      j.projectId === projectId &&
      (j.autoOwnershipId === id || (!j.handled && j.request.source === tree?.worktree)),
  )
  if (pending) return
  const branch = tree?.branch ?? task
  void reportWorktreeCleanup(projectId, id, `Kept worktree ${branch}: Auto didn’t run the merge`)
}
export function mergeNow(projectId: string, task: string | null) {
  checkAutoStop(projectId, task)
  const run = autoRun(projectId, task)
  if (run?.stage !== 'mergeGate' || run.status !== 'waitingOnYou') return
  patch(projectId, task, { stage: 'merge', status: 'running', reason: undefined }, 'Merge approved')
}
function briefing(run: AutoRun): AutoBrief {
  return {
    autonomous: run.autonomous === true,
    goal: run.goal,
    ...(run.importedFrom ? { importedFrom: run.importedFrom } : {}),
    fixFloor: run.stage === 'fix' ? effortSettings(run).severityFloor : null,
    effortNote:
      EFFORT[run.effort].note +
      (run.stage === 'fix' && run.validationFindings
        ? `\n\nValidation findings:\n${run.validationFindings}`
        : ''),
    commit: run.stage === 'implement' || run.stage === 'fix' || run.stage === 'merge',
  }
}
/** Only required artifacts count as progress; a new process or review round does not. */
function recoveryMark(run: AutoRun, snapshot: AutoSnapshot) {
  switch (run.stage) {
    case 'plan':
      return snapshot.planMark
    case 'review':
      return fingerprint(
        JSON.stringify([
          snapshot.findings?.text ?? '',
          snapshot.findings?.verdict ?? null,
          snapshot.findings?.reviewedHead ?? null,
        ]),
      )
    case 'validate':
      return fingerprint(JSON.stringify(run.validation?.map((r) => r.results) ?? []))
    default:
      return snapshot.source.head
  }
}

function recoveryFailureReason(error: unknown, summary: string) {
  const failure = error as { uncertain?: boolean } | null | undefined
  const message = error instanceof Error ? error.message : String(error)
  if (failure?.uncertain)
    return `${summary}: The continuation may have been delivered. Inspect the agent before resuming. ${message}`
  return `${summary}: ${message}`
}

/** Serialized by the normal controller, including after restart. No raw terminal writes. */
async function recoverAuto(
  projectId: string,
  task: string | null,
  reason: string,
  target?: AutoStage,
  candidate?: { run: AutoRun; snapshot: AutoSnapshot },
) {
  const run = autoRun(projectId, task)
  if (!run?.autonomous || run.status !== 'running') return false
  const live = () =>
    autoRun(projectId, task) === run &&
    useStore.getState().serviceConnected &&
    driveable(projectId, task)
  const before = useStore.getState()
  await reconcileFreshSessions()
  if (!live()) return true
  const after = useStore.getState()
  const snapshot =
    candidate?.run === run && before === after
      ? candidate.snapshot
      : await autoSnapshot(projectId, task, run)
  if (!live()) return true
  const tracked = observe(run)
  for (const session of tracked) {
    assertSessionAvailable(projectId, task, session.sessionId)
    if (
      !session.owned ||
      session.relaunched ||
      (session.snapshot?.running && !ownsSession(run, session.sessionId))
    ) {
      pauseAuto(projectId, task, 'Recovery blocked: the session belongs to other work', 'needsUser')
      return true
    }
    if (session.agent?.state === 'needsInput' || session.agent?.approvalPending) {
      pauseAuto(
        projectId,
        task,
        `Recovery blocked: permission or user input required${session.agent.message ? ': ' + session.agent.message : ''}`,
        'needsUser',
        // The agent's own question: the lead must leave it to the user before offering a resume.
        { waitingFor: 'agentInput' },
      )
      return true
    }
  }
  // Background work wakes the agent by itself: neither prompt nor relaunch meanwhile. A `target`
  // redoes an earlier stage, whose work no longer counts.
  if (!target && tracked.some((r) => r.waiting && !hasResult(run, r, snapshot))) {
    if (run.reason !== BACKGROUND_WAIT)
      patch(projectId, task, { reason: BACKGROUND_WAIT }, BACKGROUND_WAIT)
    return true
  }
  const competing = snapshot.agents.some((a) => !tracked.some((r) => r.sessionId === a.sessionId))
  if (competing) {
    pauseAuto(
      projectId,
      task,
      'Recovery blocked: another agent is active in this worktree',
      'needsUser',
    )
    return true
  }
  const mark = recoveryMark(run, snapshot)
  const previous = run.recovery?.stage === run.stage ? run.recovery : undefined
  const attempts = previous?.mark === mark ? previous.attempts : 0
  // A persisted relaunch reservation can finish stopping without consuming another attempt.
  const pending = previous?.pending === true
  const prompt =
    !target &&
    tracked.length === 1 &&
    tracked[0].snapshot?.running &&
    tracked[0].agent?.authoritative &&
    !tracked[0].snapshot?.status?.stopped &&
    ['review', 'idle'].includes(tracked[0].agent.state) &&
    tracked[0].snapshot.generation !== undefined
      ? tracked[0]
      : undefined
  const action = prompt
    ? JSON.stringify([
        'prompt',
        prompt.sessionId,
        prompt.snapshot!.generation,
        prompt.agent!.sinceMs,
      ])
    : JSON.stringify(['relaunch', run.stage, run.sessionId, run.sessionStartedMs, run.launchAtMs])
  const duplicate = previous?.action === action
  // Acknowledgements may be lost. Never submit the same conversational prompt twice.
  if (duplicate && !pending && Date.now() - (previous.atMs ?? 0) < 30000) return true
  if (!pending && attempts >= 3) {
    patch(
      projectId,
      task,
      {
        status: 'failed',
        reason: `Recovery budget exhausted after 3 attempts without progress: ${reason}`,
      },
      `Recovery budget exhausted: ${reason}`,
    )
    await stopTracked(run)
    return true
  }
  const continuation = !!prompt && !duplicate && !pending
  const recovery = {
    stage: run.stage,
    mark,
    attempts: pending ? attempts : attempts + 1,
    action,
    atMs: Date.now(),
    pending: !continuation,
    reason,
  }
  patch(
    projectId,
    task,
    { recovery, reason: `Recovering: ${reason}` },
    `Recovery ${recovery.attempts}/3: ${reason}; ${continuation ? 'resolve the question and complete the stage' : 'reconcile and relaunch the stage'}`,
  )
  const reserved = autoRun(projectId, task)
  const active = () =>
    autoRun(projectId, task) === reserved &&
    useStore.getState().serviceConnected &&
    driveable(projectId, task)
  if (!active()) return true
  if (continuation) {
    // terminal_prompt checks process generation, window authority and a hook-confirmed
    // conversational prompt again in the service. It refuses permission dialogs.
    try {
      // A background run's agent is usually on no screen, so nothing here holds its authority.
      // A window someone uses for it keeps it: the refusal pauses the run for them instead.
      await withTerminalAuthority(
        prompt.sessionId,
        () =>
          terminalPrompt(
            prompt.sessionId,
            prompt.snapshot!.generation!,
            `Continue autonomous execution of the goal in your Auto mode briefing.\n` +
              `Resolve your question using the goal and available context, make a reasonable decision, and continue. ` +
              `Complete the ${run.stage} stage and save its required artifacts. ${reason}. ` +
              `Preserve command permissions and report authentication or permission blockers explicitly.`,
          ),
        { take: false },
      )
    } catch (e) {
      if (active())
        pauseAuto(
          projectId,
          task,
          recoveryFailureReason(e, 'Recovery continuation was not confirmed'),
          'needsUser',
        )
    }
    return true
  }
  const gone = await stopTracked(run)
  if (!active()) return true
  if (tracked.some((r) => !gone.includes(r.sessionId))) {
    pauseAuto(
      projectId,
      task,
      'Recovery could not stop its owned session; inspect it before resuming',
      'needsUser',
    )
    return true
  }
  patch(projectId, task, {
    ...track([]),
    reviewRound: undefined,
    sessionBrief: undefined,
    launchAtMs: undefined,
    observedWorking: false,
    stage: target ?? run.stage,
    // Merge retries must keep the commit that authorizes their freshness checks and launch.
    reviewedHead: (target ?? run.stage) === 'merge' ? run.reviewedHead : undefined,
    recovery: { ...recovery, pending: false },
  })
  return true
}

/** Provider retries keep their submitted reports and isolated worker checkouts. */
async function recoverProviderRun(projectId: string, task: string | null, provider: ProviderRun) {
  const run = autoRun(projectId, task)
  if (
    !run?.autonomous ||
    run.status !== 'running' ||
    provider.state === 'stopped' ||
    provider.state === 'complete'
  )
    return false
  const currentJobs = [provider.coordinator, ...provider.jobs].filter((j) => !!j)
  // Native input reports are permission/modal waits, including while other jobs work.
  for (const job of currentJobs) {
    if (!job.sessionId) continue
    const record = useStore.getState().sessionRecords.find((r) => r.id === job.sessionId)
    const session = useStore.getState().sessions[job.sessionId] ?? record?.snapshot
    if (session?.status?.agent?.state === 'needsInput' || session?.status?.agent?.approvalPending) {
      pauseAuto(
        projectId,
        task,
        `Provider job ${job.id} requires permission or user input`,
        'needsUser',
        { waitingFor: 'agentInput' },
      )
      return true
    }
  }
  if (provider.state !== 'paused') {
    if (run.recovery?.pending)
      patch(projectId, task, { recovery: { ...run.recovery, pending: false } })
    return false
  }
  const live = () =>
    autoRun(projectId, task) === run &&
    useStore.getState().serviceConnected &&
    driveable(projectId, task)
  await reconcileFreshSessions()
  const fresh = await findProviderRun(projectId, provider.id)
  if (!live()) return true
  if (!fresh || fresh.state !== 'paused') return false
  // Also checks the Auto run's branch before changing any provider job.
  await autoSnapshot(projectId, task, run)
  if (!live()) return true
  const jobs = [fresh.coordinator, ...fresh.jobs].filter((j) => !!j)
  const retrying = jobs.filter((j) => j.state === 'failed' || (j.state === 'launching' && j.error))
  if (!retrying.length) return false // An explicit provider pause or an authentication blocker.
  for (const job of jobs) {
    if (!job.sessionId) continue
    const record = useStore.getState().sessionRecords.find((r) => r.id === job.sessionId)
    const session = useStore.getState().sessions[job.sessionId] ?? record?.snapshot
    if ((record && record.requestIds?.at(-1) !== job.requestId) || (session?.running && !record)) {
      pauseAuto(
        projectId,
        task,
        `Recovery blocked: provider job ${job.id} belongs to other work`,
        'needsUser',
      )
      return true
    }
    if (session?.status?.agent?.state === 'needsInput' || session?.status?.agent?.approvalPending) {
      pauseAuto(
        projectId,
        task,
        `Provider job ${job.id} requires permission or user input`,
        'needsUser',
        { waitingFor: 'agentInput' },
      )
      return true
    }
  }
  const mark = fingerprint(
    JSON.stringify([
      fresh.sealed,
      jobs.map((j) => [j.id, j.instructions, j.report, j.commit, j.summary, j.integratedHead]),
    ]),
  )
  const previous = run.recovery?.stage === run.stage ? run.recovery : undefined
  const attempts = previous?.mark === mark ? previous.attempts : 0
  const reason = fresh.error ?? 'Provider agents finished without required submissions'
  const prompts = new Map(
    retrying.flatMap((job) => {
      const record = useStore.getState().sessionRecords.find((r) => r.id === job.sessionId)
      const session =
        (job.sessionId && useStore.getState().sessions[job.sessionId]) || record?.snapshot
      return job.sessionId &&
        session?.running &&
        !session.status?.stopped &&
        session.generation !== undefined &&
        session.status?.agent?.authoritative &&
        ['idle', 'review'].includes(session.status.agent.state) &&
        !waitingOnBackground(session)
        ? [
            [
              job.id,
              {
                id: job.sessionId,
                generation: session.generation,
                since: session.status.agent.sinceMs,
              },
            ] as const,
          ]
        : []
    }),
  )
  const action = JSON.stringify(retrying.map((j) => [j.id, j.requestId, prompts.get(j.id)]))
  const duplicate = previous?.action === action
  if (duplicate && !previous?.pending && Date.now() - (previous.atMs ?? 0) < 30000) return true
  if (!previous?.pending && attempts >= 3) {
    patch(
      projectId,
      task,
      {
        status: 'failed',
        reason: `Recovery budget exhausted after 3 attempts without progress: ${reason}`,
      },
      `Recovery budget exhausted: ${reason}`,
    )
    await controlProviderRun(projectId, fresh.id, { kind: 'pause' })
    return true
  }
  const recovery = {
    stage: run.stage,
    mark,
    attempts: previous?.pending ? attempts : attempts + 1,
    action,
    atMs: Date.now(),
    pending: true,
    reason,
  }
  patch(
    projectId,
    task,
    { recovery, reason: `Recovering: ${reason}` },
    `Recovery ${recovery.attempts}/3: continue or retry provider jobs ${retrying.map((j) => j.id).join(', ')}; preserve completed artifacts`,
  )
  const reserved = autoRun(projectId, task)
  for (const job of retrying) {
    if (autoRun(projectId, task) !== reserved || !useStore.getState().serviceConnected) return true
    const prompt = !duplicate && prompts.get(job.id)
    try {
      await controlProviderRun(
        projectId,
        fresh.id,
        prompt
          ? { kind: 'continueJob', job: job.id, requestId: job.requestId }
          : { kind: 'retry', job: job.id },
      )
      if (prompt && autoRun(projectId, task) === reserved)
        await withTerminalAuthority(
          prompt.id,
          () =>
            terminalPrompt(
              prompt.id,
              prompt.generation,
              `Continue autonomous execution of the goal in your briefing. Resolve your question from the goal and available context. ` +
                `Finish provider job ${job.id} and submit its required artifacts using the Patchbay agent commands. ` +
                `Preserve command permissions and report permission or authentication blockers explicitly.`,
            ),
          { take: false },
        )
    } catch (e) {
      if (autoRun(projectId, task) === reserved)
        pauseAuto(
          projectId,
          task,
          recoveryFailureReason(e, `Provider recovery for job ${job.id} needs attention`),
          'needsUser',
        )
      else {
        const status = autoRun(projectId, task)?.status
        if (status === 'paused' || status === 'stopped')
          await controlProviderRun(projectId, fresh.id, {
            kind: status === 'paused' ? 'pause' : 'stop',
          })
      }
      return true
    }
    if (autoRun(projectId, task) !== reserved) {
      const status = autoRun(projectId, task)?.status
      if (status === 'paused' || status === 'stopped')
        await controlProviderRun(projectId, fresh.id, {
          kind: status === 'paused' ? 'pause' : 'stop',
        })
      return true
    }
  }
  if (autoRun(projectId, task) === reserved)
    patch(projectId, task, { recovery: { ...recovery, pending: false } })
  return true
}

// Reserve a shared planner before awaiting its launch; records arrive only afterwards.
const launchingSessions = new Map<string, string>()
function sessionAvailable(
  projectId: string,
  task: string | null,
  sessionId: string,
  planner: boolean,
  turn: ReturnType<typeof plannerOwner>,
) {
  const key = JSON.stringify([projectId, task])
  const reservation = launchingSessions.get(sessionId)
  const p = projectStateOf(projectId)
  return !(
    (reservation && reservation !== key) ||
    (planner && turn && turn.task !== task && turn.run.sessionId === sessionId) ||
    (p &&
      autoRuns(p).some(
        ({ task: other, run: owner }) =>
          other !== task && owner.sessionId === sessionId && unfinished(owner.status),
      ))
  )
}
function assertSessionAvailable(projectId: string, task: string | null, sessionId?: string) {
  if (!sessionId) return
  const record = useStore.getState().sessionRecords.find((r) => r.id === sessionId)
  if (
    !sessionAvailable(
      projectId,
      task,
      sessionId,
      record?.metadata.componentId === PLAN_SCOPE,
      plannerOwner(projectId, task),
    )
  )
    throw new AutoConfigurationError('This planner or agent already belongs to another Auto run')
}
// Ownership lives with the run, so Resume's new runId and app restarts preserve the same turn.
// Reads never reserve a planner; a launch acquires it immediately before its first side effect.
function plannerOwner(projectId: string, scopeTask?: string | null) {
  const state = projectStateOf(projectId)
  return state
    ? autoRuns(state).find(
        ({ task, run }) =>
          (scopeTask === undefined || task === scopeTask) &&
          unfinished(run.status) &&
          (run.stage === 'scan' ||
            run.stage === 'plan' ||
            (run.stage === 'implement' && !run.sessionId)) &&
          (run.plannerTurn ||
            // Older saved runs can prove ownership through a tracked planner or its handoff.
            (run.plannerTurn === undefined &&
              ((run.stage === 'plan' && !!run.sessionId) ||
                (run.stage === 'implement' && run.planMark !== undefined)))),
      )
    : undefined
}
function plannerAvailable(projectId: string, task: string | null) {
  const turn = plannerOwner(projectId, task)
  return !turn || turn.task === task
}
/** Cache only the pinned merge request; outcome checks need no plans, findings or diff. */
async function approvalOutcome(
  projectId: string,
  task: string | null,
  run: AutoRun,
  controller: AutoController,
) {
  const project = projectOf(projectId)
  if (!project) throw new Error('Open the project first')
  const key = JSON.stringify([run.runId, run.merge.destinationBranch])
  if (controller.gateRequest?.key !== key) {
    const worktrees = await gitWorktrees(projectId)
    const { source } = await sourceWorktree(projectId, task, worktrees, run.branch)
    const { destinationBranch } = run.merge
    const request = checkedOutMergeRequest({ source, worktrees }, destinationBranch)
    if (!request) {
      assertMergeDestination(destinationBranch, source, await gitBranches(projectId))
      return mergeBranchOutcome(projectId, source.path, source.branch, destinationBranch)
    }
    controller.gateRequest = { key, request }
  }
  return mergeOutcome(project, controller.gateRequest.request)
}
async function drive(projectId: string, task: string | null) {
  const key = JSON.stringify([projectId, task])
  const controller = controllerFor(projectId, task)
  const initial = autoRun(projectId, task)
  if (!initial || !['running', 'waitingOnYou'].includes(initial.status)) return
  const runId = initial.runId
  const live = () => {
    const r = autoRun(projectId, task)
    return r?.runId === runId && r.status === 'running' ? r : null
  }
  // A tracked agent is followed through an input wait too; Pause or Stop still end this drive.
  const current = () => {
    const r = autoRun(projectId, task)
    return r?.runId === runId && (r.status === 'running' || r.status === 'waitingOnYou') ? r : null
  }
  const pause = (
    reason: string,
    kind: NonNullable<AutoRun['pauseKind']> = 'needsUser',
    waitingFor?: AutoRun['waitingFor'],
  ) => pauseAuto(projectId, task, reason, kind, { waitingFor })
  let reservedSession: string | undefined
  let launching = false
  try {
    let run = autoRun(projectId, task)!
    // The service may reconnect with the same agents still running. Wait without changing run
    // state, then the serviceConnected subscription drives them again after reconciliation.
    if (!useStore.getState().serviceConnected) return
    await autoOwnership(projectId, task, true)
    if (run.stage === 'scan' || (run.stage === 'implement' && run.implementationRun)) {
      if (run.status !== 'running' || !driveable(projectId, task, run)) return
      if (run.stage === 'scan' && !plannerAvailable(projectId, task)) return
      const scanExists =
        run.stage === 'scan' && run.scanRound && (await findProviderRun(projectId, run.scanRound))
      if (!live() || !driveable(projectId, task)) return
      if (run.stage === 'scan' && !scanExists) {
        const scanRound = run.scanRound ?? crypto.randomUUID()
        patch(projectId, task, { plannerTurn: true, scanRound })
        run = autoRun(projectId, task)!
        const project = projectOf(projectId)!
        const state = projectStateOf(projectId)!
        const scope = autoWorkspace(state, task)?.highlighted ?? []
        const presets = (run.scanners ?? []).map((id) => {
          const device = agentDevices(useStore.getState().devices).find((d) => d.id === id)
          if (!device) throw new AutoConfigurationError(`Scanner ${id} is not installed`)
          return device
        })
        await createProviderRun(
          project,
          'scan',
          agentGoal(run),
          scope,
          task,
          presets,
          undefined,
          scanRound,
          ...(run.autonomous ? [briefing(run)] : []),
        )
        if (!live()) {
          const owner = autoRun(projectId, task)
          await controlProviderRun(projectId, scanRound, {
            kind: owner?.runId === runId && owner.status === 'paused' ? 'pause' : 'stop',
          })
          return
        }
      }
      const id = run.stage === 'scan' ? run.scanRound : run.implementationRun
      const runs = await driveProviderRuns(projectId)
      const providerRun = id ? await findProviderRun(projectId, id, runs) : undefined
      if (!live()) return
      if (!providerRun) throw new Error('The provider run is missing')
      const limitedWork = limitedJobs(providerRun)
      if (limitedWork.length) {
        await pauseAtUsageLimit(
          projectId,
          task,
          run,
          limitedWork.map((job) => ({
            provider: sessionAgent(job.sessionId)?.provider,
            job: { run: providerRun, job },
          })),
        )
        return
      }
      // Before any recovery, which would launch the same refused model again.
      const rejected = rejectedJobs(providerRun)
      if (rejected.length) {
        pause(rejected[0].error ?? 'An agent’s model was refused; inspect its terminal')
        await stopJobs(rejected)
        return
      }
      if (run.autonomous && (await recoverProviderRun(projectId, task, providerRun))) return
      if (providerRun.state === 'paused' || providerRun.state === 'stopped') {
        pause(providerRun.error ?? 'Provider run is paused; inspect its results')
        return
      }
      if (providerRun.state === 'complete') {
        if (run.stage === 'scan')
          await controlProviderRun(projectId, providerRun.id, { kind: 'continueScan' })
        else await controlProviderRun(projectId, providerRun.id, { kind: 'stop' })
        if (!live()) return
        patch(
          projectId,
          task,
          { ...track([]), ...nextStep(run), plannerTurn: run.stage === 'scan' },
          run.stage === 'scan'
            ? 'Completed scan reports handed to the planner'
            : 'All Sub-builder assignments integrated',
        )
      }
      return
    }
    // Approval waits still observe Git, including a merge performed outside Auto.
    if (
      run.stage === 'mergeGate' &&
      run.status === 'waitingOnYou' &&
      !run.sessionId &&
      !inPlace(run)
    ) {
      const previous = controller.gatePoll
      if (previous?.runId === runId && Date.now() - previous.atMs < 5000) return
      controller.gatePoll = { runId, atMs: Date.now() }
      let outcome: MergeOutcome
      try {
        outcome = await approvalOutcome(projectId, task, run, controller)
      } catch (e) {
        // Resolve worktrees again after a missing checkout or branch switch, and show the
        // failure beside the wait's own reason while retrying for temporary Git errors.
        controller.gateRequest = undefined
        if (e instanceof AutoConfigurationError) throw e
        const latest = autoRun(projectId, task)
        const gateError = e instanceof Error ? e.message : String(e)
        if (
          latest?.runId === runId &&
          latest.stage === 'mergeGate' &&
          latest.status === 'waitingOnYou' &&
          latest.gateError !== gateError
        )
          patch(
            projectId,
            task,
            { gateError, waitingFor: latest.waitingFor },
            `Couldn't check merge status: ${gateError}`,
          )
        return
      }
      const latest = autoRun(projectId, task)
      if (
        latest?.runId !== runId ||
        latest.stage !== 'mergeGate' ||
        latest.status !== 'waitingOnYou'
      )
        return
      if (integrated(outcome)) settleIntegrated(projectId, task, latest)
      else if (latest.gateError)
        patch(projectId, task, { gateError: undefined, waitingFor: latest.waitingFor })
      return
    }
    if (run.sessionId) {
      if (run.autonomous && observe(run).some((r) => !r.owned || r.relaunched)) {
        pause('Autonomous execution blocked: the session belongs to other work')
        return
      }
      const state = useStore.getState()
      const session =
        state.sessions[run.sessionId] ??
        state.sessionRecords.find((r) => r.id === run.sessionId)?.snapshot
      // The session whose prompt the input wait opened: going idle there means it stopped.
      const waitingOn =
        run.status === 'waitingOnYou' ? (run.inputSessionId ?? run.sessionId) : undefined
      const reviewers = observe(run, waitingOn)
      let failed = reviewers.filter((r) => r.failed)
      const agent = session?.status?.agent
      // A merge agent that ended may have left the merge done: the user may have resolved and
      // committed it before closing the agent. True once this settled the run.
      const mergedByHand = async () => {
        if (run.stage !== 'merge') return false
        const current = run
        let outcome: MergeOutcome
        try {
          outcome = await approvalOutcome(projectId, task, current, controller)
        } catch (e) {
          controller.gateRequest = undefined
          if (autoRun(projectId, task) === current)
            pause(
              `Couldn't check merge status: ${e}`,
              e instanceof BranchMoved || e instanceof AutoConfigurationError
                ? 'needsUser'
                : 'interrupted',
            )
          return true
        }
        if (autoRun(projectId, task) !== current) return true
        if (!integrated(outcome)) return false
        settleIntegrated(projectId, task, current)
        return true
      }
      // A limit pauses only unfinished work: the merge or findings may be done already.
      const limited = reviewers.filter((r) => r.limited)
      if (limited.length) {
        if (await mergedByHand()) return
        const snapshot = ['plan', 'review'].includes(run.stage)
          ? await autoSnapshot(projectId, task, run)
          : null
        if (!current()) return
        const findings = run.stage === 'review' ? (snapshot?.findings ?? null) : null
        const planned = run.stage === 'plan' && !!snapshot && savedNewPlan(run, snapshot)
        const unfinished = planned ? [] : limited.filter((r) => !wroteFindings(r, findings))
        if (unfinished.length) {
          await pauseAtUsageLimit(
            projectId,
            task,
            run,
            unfinished.map((r) => ({
              sessionId: r.sessionId,
              provider: r.agent?.provider,
              launch: r,
            })),
          )
          return
        }
        if (planned) {
          // It saved its plan before the limit, so its stage ended like any finished turn.
          for (const r of limited) Object.assign(r, { done: true, limited: false, failed: false })
          failed = reviewers.filter((r) => r.failed)
          if (run.status === 'waitingOnYou') {
            patch(projectId, task, {
              ...track(launches(run)),
              status: 'running',
              inputSessionId: undefined,
              reason: undefined,
            })
            run = live()!
          }
        }
      }
      const rejected = reviewers.find((r) => r.rejected)
      if (rejected) {
        if (await mergedByHand()) return
        pause(rejected.rejected!)
        // Left at its prompt it would keep its slot, and Resume would wait on it again.
        await stopOwned(
          run,
          reviewers.filter((r) => r.rejected).map((r) => r.sessionId),
        )
        return
      }
      // Outside review, a failed agent pauses at once; a failed reviewer may have written first.
      if (failed.length && run.stage !== 'review') {
        if (await mergedByHand()) return
        if (await recoverAuto(projectId, task, failureReason(run, failed[0], waitingOn))) return
        pause(failureReason(run, failed[0], waitingOn))
        return
      }
      const input = failed.length
        ? undefined
        : reviewers.find((r) => r.agent?.authoritative && r.agent.state === 'needsInput')
      if (input && run.autonomous) {
        pause(
          `Permission or user input required${input.agent?.message ? ': ' + input.agent.message : ''}`,
          'needsUser',
          'agentInput',
        )
        return
      }
      if (input) {
        const reason = `${input.name} needs input${input.agent?.message ? ': ' + input.agent.message : ''}`
        if (
          run.status !== 'waitingOnYou' ||
          run.inputSessionId !== input.sessionId ||
          run.reason !== reason
        )
          patch(
            projectId,
            task,
            {
              // A reviewer asking for input is in a turn: going idle afterwards is a stop.
              ...track(
                launches(run).map((l) =>
                  l.sessionId === input.sessionId ? { ...l, observedWorking: true } : l,
                ),
              ),
              status: 'waitingOnYou',
              waitingFor: 'agentInput',
              inputSessionId: input.sessionId,
              reason,
            },
            reason,
          )
        return
      }
      if (run.status === 'waitingOnYou' && !failed.length) {
        const resumed = reviewers.filter(
          (r) =>
            r.agent?.authoritative &&
            ['working', 'review'].includes(r.agent.state) &&
            r.agent.sinceMs > (run.turnSince ?? 0),
        )
        if (run.waitingFor !== 'agentInput' || !resumed.length) return
        patch(
          projectId,
          task,
          {
            // Only the reviewers that resumed were seen working.
            ...track(
              launches(run).map((l) =>
                resumed.some((r) => r.sessionId === l.sessionId)
                  ? { ...l, observedWorking: true }
                  : l,
              ),
            ),
            turnSince: run.turnSince,
            status: 'running',
            inputSessionId: undefined,
            reason: undefined,
          },
          'Agent resumed work',
        )
        run = live()!
      }
      const completedAt = Math.max(...reviewers.map((r) => r.agent?.sinceMs ?? 0))
      if (failed.length || reviewers.every((r) => r.done || r.waiting)) {
        const turn = JSON.stringify([
          run.runId,
          run.sessionId,
          completedAt,
          reviewers.map((r) => [
            r.sessionId,
            r.startedMs,
            r.snapshot?.generation,
            r.snapshot?.running,
            r.snapshot?.status?.stopped,
            r.agent?.state,
            r.agent?.sinceMs,
            r.agent?.authoritative,
            r.done,
            r.waiting,
            r.failed,
            r.relaunched,
          ]),
        ])
        const previous = controller.completionPoll
        if (previous?.turn === turn && Date.now() - previous.atMs < 5000) return
        controller.completionPoll = { turn, atMs: Date.now() }
        const snapshot = await autoSnapshot(projectId, task, run)
        if (!current()) return
        for (const r of reviewers)
          if (r.waiting && hasResult(run, r, snapshot))
            Object.assign(r, { done: true, waiting: false })
        if (run.stage !== 'review' && reviewers.some((r) => r.waiting)) {
          if (run.reason !== BACKGROUND_WAIT)
            patch(projectId, task, { reason: BACKGROUND_WAIT }, BACKGROUND_WAIT)
          return
        }
        // The same judgement as Resume's: a newer or broken round pauses.
        const round =
          run.stage === 'review'
            ? roundStatus(run, reviewers, snapshot.findings, waitingOn)
            : undefined
        if (round?.status === 'broken' || round?.status === 'superseded') {
          if (
            round.status === 'broken' &&
            (await recoverAuto(projectId, task, round.reason!, undefined, { run, snapshot }))
          )
            return
          pause(round.reason!)
          return
        }
        if (round?.status === 'running') {
          // Reviewers that stopped after writing their findings are done: stop tracking them.
          await stopOwned(
            run,
            failed.map((r) => r.sessionId),
          )
          const latest = current()
          if (!latest) return
          // An input wait on a reviewer still tracked stays open; one on a finished reviewer ends.
          const waiting = reviewers.some((r) => !r.failed && r.sessionId === latest.inputSessionId)
          patch(projectId, task, {
            ...track(reviewers.filter((r) => !r.failed)),
            ...(waiting
              ? { waitingFor: latest.waitingFor, inputSessionId: latest.inputSessionId }
              : {
                  status: 'running' as const,
                  reason: reviewers.some((r) => r.waiting) ? BACKGROUND_WAIT : undefined,
                }),
          })
          return
        }
        const tracking = new Set(reviewers.map((r) => r.sessionId))
        const otherAgents = snapshot.agents.filter((a) => !tracking.has(a.sessionId))
        const other = otherAgents.find(
          (a) => ['working', 'needsInput'].includes(a.state) && a.stage === run.stage,
        )
        const following = otherAgents.some((a) => ['working', 'needsInput'].includes(a.state))
        if (run.autonomous && following) {
          pause('Autonomous execution blocked: another agent is active in this worktree')
          return
        }
        if (other) {
          controller.completionPoll = undefined
          const reason = 'Waiting for another agent in this worktree to finish'
          if (run.reason !== reason) patch(projectId, task, { reason }, reason)
          return
        }
        // Never advance on a previous attempt's saved findings.
        if (
          !following &&
          run.stage === 'review' &&
          (!snapshot.findings?.reviewedHead ||
            (run.launchAtMs !== undefined && snapshot.findings.startedMs < run.launchAtMs))
        ) {
          if (Date.now() - completedAt > 30000) {
            const reason = noVerdictPause(snapshot.findings)
            if (await recoverAuto(projectId, task, reason, undefined, { run, snapshot })) return
            pause(reason)
          }
          return
        }
        // A plan saved before this planner launched is no answer to its goal.
        if (
          !following &&
          run.stage === 'plan' &&
          ((!snapshot.plan.trim() && !snapshot.proposal) ||
            (run.planMark !== undefined && snapshot.planMark === run.planMark))
        ) {
          if (
            await recoverAuto(
              projectId,
              task,
              'Planner finished without saving a new plan',
              undefined,
              { run, snapshot },
            )
          )
            return
          pause('Planner finished without saving a new plan')
          return
        }
        if (!following && run.stage === 'implement' && !snapshot.hasChanges && run.autonomous) {
          await recoverAuto(projectId, task, 'Implementation finished without changes', undefined, {
            run,
            snapshot,
          })
          return
        }
        const decision = following
          ? inferStage({ ...snapshot, agents: otherAgents }, run)
          : nextStep(run, snapshot.findings, snapshot.outcome)
        if (!following && run.stage === 'review' && snapshot.freshness !== 'current') {
          if (
            await recoverAuto(projectId, task, 'The branch changed during review', 'review', {
              run,
              snapshot,
            })
          )
            return
          pause('The branch changed during review; close the reviewers and Resume to review again')
          return
        }
        if (
          !following &&
          decision.stage === run.stage &&
          ['paused', 'waitingOnYou'].includes(decision.status) &&
          (await recoverAuto(projectId, task, decision.reason, undefined, { run, snapshot }))
        )
          return
        assertSessionAvailable(projectId, task, decision.sessionId)
        const low = snapshot.findings?.verdict
          ? Object.values(snapshot.findings.verdict.counts).reduce((a, b) => a + b, 0) -
            blockingCount(snapshot.findings, effortSettings(run).severityFloor)
          : 0
        // An agent whose stage didn't finish (a merge that stopped on conflicts or failing checks,
        // an unreadable verdict) stays for the user to answer; one that finished is done.
        const finished = decision.stage !== run.stage
        // The handoff checks the accepted revision and stops the exact planner generation.
        if (finished && !(run.stage === 'plan' && decision.stage === 'implement')) {
          if (run.stage === 'plan' && session?.running && !ownsSession(run))
            await terminalStop(run.sessionId!)
          await stopTracked(run)
        }
        if (!current()) return
        patch(
          projectId,
          task,
          {
            ...decision,
            ...(run.stage === 'plan' && decision.stage === 'implement'
              ? { handoffPlanner: { ...launches(run)[0], generation: session?.generation } }
              : {}),
            // A kept agent stays tracked, so Stop still ends it.
            ...(finished
              ? {
                  ...track(decision.sessionId ? [launchFor(run, decision.sessionId)] : []),
                  reviewRound: undefined,
                  inputSessionId: undefined,
                }
              : {}),
            launchAtMs: undefined,
            // Only the validation a finished fix leads to settles these failures; a skipped or
            // interrupted fix keeps them for review to act on.
            ...(run.stage === 'fix' && decision.stage === 'validate'
              ? {
                  validation: undefined,
                  validationFindings: undefined,
                  validationChecks: undefined,
                  validationOverridden: undefined,
                  // Only re-run the project's own actions when they failed previously.
                  ...(hasActionFailures(run) ? { revalidate: true } : {}),
                }
              : {}),
            reason:
              run.stage === 'merge' && decision.status === 'waitingOnYou'
                ? `${decision.reason}${agent?.message ? ': ' + agent.message : ''}`
                : decision.reason,
            turnSince: decision.sessionId
              ? decision.turnSince
              : decision.waitingFor === 'agentInput'
                ? agent?.sinceMs
                : decision.turnSince,
            observedWorking: decision.observedWorking ?? false,
            reviewedHead: run.stage === 'review' ? mergeableHead(snapshot, run) : run.reviewedHead,
          },
          `${decision.reason}${low ? `; ${low} finding(s) below the severity floor remain` : ''}`,
        )
        return
      }
      controller.completionPoll = undefined
      const working = reviewers.filter((r) => r.agent?.state === 'working' && r.agent.authoritative)
      if (working.some((r) => !r.observedWorking || r.agent!.sinceMs > r.since))
        patch(
          projectId,
          task,
          track(
            reviewers.map((r) => {
              const turn = working.find((w) => w.sessionId === r.sessionId)?.agent?.sinceMs
              return turn === undefined
                ? r
                : { ...r, turnSince: Math.max(r.since, turn), observedWorking: true }
            }),
          ),
        )
      // The agent woke up.
      if (run.reason === BACKGROUND_WAIT && !reviewers.some((r) => r.waiting))
        patch(projectId, task, { reason: undefined })
      if (run.stage === 'review') {
        const reason = 'Waiting for reviewers to finish'
        if (run.reason !== reason) patch(projectId, task, { reason }, reason)
      }
      return
    }
    controller.completionPoll = undefined
    if (run.status !== 'running') return
    if (!driveable(projectId, task)) {
      pause(
        `Switch to ${projectStateOf(projectId)?.tasks.find((t) => t.id === task)?.title ?? 'the project folder'} to continue`,
        'inactive',
      )
      return
    }
    if (
      (run.stage === 'plan' || (run.stage === 'implement' && run.planMark !== undefined)) &&
      !plannerAvailable(projectId, task)
    ) {
      const reason = 'Waiting for the planner'
      if (run.reason !== reason) patch(projectId, task, { reason }, reason)
      return
    }
    const snapshot = await autoSnapshot(projectId, task, run)
    if (!live() || !useStore.getState().serviceConnected) return
    if (!driveable(projectId, task)) {
      pause('Switch back to this worktree to continue', 'inactive')
      return
    }
    const project = projectOf(projectId)!
    if (!live()) return
    run = live()!
    if ((run.stage === 'mergeGate' || run.stage === 'merge') && integrated(snapshot.outcome)) {
      settleIntegrated(projectId, task, run)
      return
    }
    if (
      (run.stage === 'mergeGate' || run.stage === 'merge') &&
      run.reviewedHead &&
      (run.reviewedHead !== snapshot.source.head || snapshot.freshness !== 'current')
    ) {
      if (
        await recoverAuto(
          projectId,
          task,
          'The branch changed since review',
          validates(run) ? 'validate' : 'review',
        )
      )
        return
      pause('The branch changed since review; Resume to review again')
      return
    }
    if (
      (run.stage === 'mergeGate' || run.stage === 'merge') &&
      run.reviewedHead &&
      mergeableHead(snapshot, run) !== run.reviewedHead
    ) {
      if (
        await recoverAuto(
          projectId,
          task,
          'The review no longer permits automatic merging',
          needsValidation(snapshot, run) ? 'validate' : 'review',
        )
      )
        return
      pause('The review no longer permits automatic merging; Resume to review again')
      return
    }
    if (run.stage === 'merge')
      assertMergeDestination(run.merge.destinationBranch, snapshot.source, snapshot.branches)
    if (
      (run.stage === 'mergeGate' || run.stage === 'merge') &&
      automaticMerge(run) &&
      needsValidation(snapshot, run)
    ) {
      patch(
        projectId,
        task,
        { stage: 'validate', reviewedHead: undefined },
        'Validate before automatic merge',
      )
      return
    }
    if (run.stage === 'fix' && run.round >= effortSettings(run).maxRounds) {
      const reason = `Fix budget exhausted (${run.round} rounds); review or validation still needs attention`
      patch(
        projectId,
        task,
        { status: run.autonomous ? 'failed' : 'waitingOnYou', waitingFor: 'fixBudget', reason },
        reason,
      )
      return
    }
    if (run.stage === 'mergeGate') {
      patch(projectId, task, nextStep(run), nextStep(run).reason)
      return
    }
    if (run.stage === 'done') {
      patch(projectId, task, { status: 'done' }, 'Finished')
      return
    }
    if (run.stage === 'validate') {
      // A retry can be interrupted before extension checks start.
      if (run.validationChecks || run.validationOverridden)
        patch(projectId, task, {
          validationChecks: undefined,
          validationOverridden: undefined,
        })
      // Another action clears up by itself: wait for it rather than pausing for a Resume, but one
      // that never clears, such as a hung environment start, pauses for the user in the end.
      const waited = () => {
        const wait = controller.validationWait
        const since = wait?.runId === run.runId ? wait.sinceMs : Date.now()
        controller.validationWait = { runId: run.runId, sinceMs: since }
        return Date.now() - since >= VALIDATION_WAIT_MS
      }
      if (workspace(projectId, task)?.graphActionBusy) {
        if (waited()) {
          controller.validationWait = undefined
          pause("Validation couldn't run: another graph action hasn't finished", 'interrupted')
          return
        }
        const reason = 'Waiting for another graph action to finish'
        if (run.reason !== reason) patch(projectId, task, { reason }, reason)
        return
      }
      // Keep same-revision action results when a light retry runs only extension checks.
      const reports: ActionReport[] =
        !runsActions(run) &&
        run.validationHead === snapshot.source.head &&
        run.validationMark === snapshot.workMark
          ? (run.validation ?? [])
          : []
      let checks: CheckOutcome[] = []
      controller.validating = true
      try {
        try {
          if (runsActions(run) && snapshot.changedComponents.length) {
            const request = {
              kind: 'validateChanged' as const,
              componentIds: snapshot.changedComponents,
            }
            reports.push(await graphActionIn(projectId, task, project, request))
          }
        } catch (e) {
          // Another worktree's action or a stopping environment clears up by itself: the next poll
          // retries. Anything else pauses for a Resume.
          if (live()) {
            if (actionBusyElsewhere(e) && !waited()) {
              const reason = 'Waiting for another worktree’s validation or environment to finish'
              if (autoRun(projectId, task)?.reason !== reason)
                patch(projectId, task, { reason }, reason)
            } else {
              // One that never clears, such as a hung environment start, needs the user.
              controller.validationWait = undefined
              pause(`Validation couldn't run: ${e}`, 'interrupted')
            }
          }
          return
        }
        controller.validationWait = undefined
        if (!live()) return
        checks = run.reviewChecks?.length
          ? await runReviewChecks({
              checks: run.reviewChecks,
              projectId,
              taskId: task,
              componentIds: snapshot.changedComponents,
              severityFloor: effortSettings(run).severityFloor,
            })
          : []
      } finally {
        controller.validating = false
      }
      if (!live()) return
      const records = useStore.getState().sessionRecords
      // An extension wrote these findings, so the fix agent reads them as data.
      const failures = [
        validationFailures(reports, (id) => records.find((r) => r.id === id)?.metadata.name ?? id),
        ...checks
          .filter((c) => c.status === 'failed')
          .map((c) => untrusted(`extension:${c.extensionId}`, `${c.title ?? c.id}\n${c.text}`)),
      ]
        .filter(Boolean)
        .join('\n\n')
      const validation = {
        validation: reports,
        validationHead: snapshot.source.head,
        validationMark: snapshot.workMark,
        validationFindings: failures || undefined,
        validationChecks: checks.map(({ id, status, title, detail }) => ({
          id,
          status,
          title,
          detail,
        })),
        validationOverridden: undefined,
        revalidate: undefined,
      }
      const missing = checks.filter((c) => c.status === 'notRun').map((c) => c.id)
      const incomplete = missing.length
        ? `Validation incomplete: ${missing.join(', ')} did not run`
        : ''
      if (incomplete && !failures && automaticMerge(run) && !inPlace(run)) {
        patch(projectId, task, validation)
        const reload = checks.some((check) => check.reloadRequired)
          ? ' Reload extensions before retrying.'
          : ''
        pause(`${incomplete}.${reload} Choose Retry validation or Continue without these checks.`)
        return
      }
      const attention = failures
        ? 'Validation needs attention; passing results to review and fix'
        : ''
      patch(
        projectId,
        task,
        { ...nextStep(run), ...validation },
        [attention, incomplete].filter(Boolean).join('. ') || 'Validation passed',
      )
      return
    }
    if (
      run.stage === 'implement' &&
      !snapshot.plan.trim() &&
      !snapshot.proposal &&
      run.autonomous
    ) {
      await recoverAuto(projectId, task, 'The required plan is missing', 'plan')
      return
    }
    if (!agentStage(run.stage)) throw new Error(`Unsupported Auto stage ${run.stage}`)
    const presets = agentDevices(useStore.getState().devices)
    const fixing =
      run.stage === 'fix' && snapshot.reviewRecord
        ? autoFix(run, snapshot.reviewRecord, snapshot.findings, presets)
        : undefined
    const own = fixing?.deviceId ?? agentFor(run, run.stage)
    const deviceId = run.backup?.agents[own]?.device ?? own
    const device = standIn(run, presets, own)
    if (!device) throw new AutoConfigurationError('The selected agent preset is unavailable')
    const reviewers =
      run.stage === 'review'
        ? reviewAgents(run)
            .map((id) => {
              const reviewer = standIn(run, presets, id)
              if (!reviewer)
                throw new AutoConfigurationError('The selected agent preset is unavailable')
              return reviewer
            })
            // One agent standing in for two reviews once: each reviewer's lane is its preset.
            .filter((d, i, all) => all.findIndex((other) => other.id === d.id) === i)
        : [device]
    // Usage is read beside the hook checks; refreshUsage never rejects.
    const switches = savedBackups().mode === 'auto'
    const reading = useStore.getState().usageSettings.gateAuto || switches ? refreshUsage() : null
    const providers = await Promise.all(reviewers.map((d) => checkAutoHooks(d.id)))
    const usageProviders = providers.map((provider, i) =>
      provider?.startsWith('claude:')
        ? commandProfile(reviewers[i].command)?.openRouter
          ? null
          : 'claude'
        : usageProvider(provider),
    )
    if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
    if (reading && switches) {
      await reading
      if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
      if (await backupBeforeLaunch(projectId, task, run, reviewers)) return
      if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
    }
    if (reading && useStore.getState().usageSettings.gateAuto) {
      const usage = await reading
      if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
      for (const provider of usageProviders) {
        const blocked = usageBlock(usage, provider, useStore.getState().usageSettings, Date.now())
        if (blocked) {
          const warnings = usageWarnings(
            usage,
            useStore.getState().usageSettings,
            Date.now(),
          ).filter((w) => w.level === 'limit' && usageProviders.includes(w.provider))
          const usageWait = {
            providers: [...new Set(warnings.map((w) => w.provider))],
            atMs: Math.max(...warnings.map((w) => w.window.resetsAtMs)),
            windows: warnings.map(({ provider, key }) => ({ provider, key })),
          }
          pause(blocked, 'usage')
          patch(projectId, task, {
            usageWait,
            resumeTrigger: run.resumeOnUsageReset
              ? { kind: 'usage', atMs: usageWait.atMs }
              : undefined,
          })
          return
        }
      }
    }
    // Another worktree may have acquired the shared planner while this snapshot was pending.
    if ((run.stage === 'plan' || run.stage === 'implement') && !plannerAvailable(projectId, task))
      return
    // Guard against a manually launched competing agent.
    const competing = snapshot.agents.find((a) => a.state === 'working' || a.state === 'needsInput')
    if (competing) {
      pause('Another agent is active in this worktree')
      return
    }
    // A fixed review/merge slot may still contain a manual agent, even after its turn.
    const occupied = snapshot.agents.find(
      (a) =>
        (run.stage === 'review' && a.stage === 'review') ||
        (run.stage === 'merge' && a.stage === 'merge'),
    )
    if (occupied) {
      pause('Close the current agent before starting another in this slot')
      return
    }
    if (run.stage === 'merge' && run.reviewedHead) {
      const currentSnapshot = await autoSnapshot(projectId, task, run, false, true)
      if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
      if (mergeableHead(currentSnapshot, run) !== run.reviewedHead) {
        if (
          await recoverAuto(
            projectId,
            task,
            'Merge inputs changed after review',
            needsValidation(currentSnapshot, run) ? 'validate' : 'review',
          )
        )
          return
        pause('Merge inputs changed after review; Resume to review again')
        return
      }
    }
    const since = Date.now()
    let sid: string
    let lanes: string[] = []
    // What the review stage launched, beyond session ids: one entry per session.
    let review: Pick<AutoLaunch, 'requestId' | 'lane'>[] = []
    let reviewRound: string | undefined
    let reviewErrors: string[] = []
    // What the chat records about this launch once Auto owns it (`recordStageLaunch`).
    let launchRequest: string | undefined
    let launchedMerge: MergeRequest | undefined
    const brief = briefing(run)
    const { backupModel, continuation } = device
    const takeover =
      backupModel || continuation
        ? {
            takeover: {
              ...(backupModel ? { backupModel } : {}),
              ...(continuation ? { continuation } : {}),
            },
          }
        : {}
    patch(
      projectId,
      task,
      {
        turnSince: since,
        launchAtMs: since,
        observedWorking: false,
      },
      `Starting ${STAGE_LABELS[run.stage]}${run.stage === 'fix' ? ` round ${run.round + 1}` : ''}`,
    )
    if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
    controller.phase = 'launching'
    const presentation =
      run.autonomous ||
      run.background ||
      continuingRun(projectId, run.runId) ||
      projectStateOf(projectId)?.chatMode
        ? 'stay'
        : 'follow'
    switch (run.stage) {
      case 'plan':
        sid = plannerSessionId(deviceId, projectId, task)
        assertSessionAvailable(projectId, task, sid)
        launchingSessions.set(sid, key)
        reservedSession = sid
        if (useStore.getState().sessions[sid]?.running) {
          pause('Close the current planner before starting another in this slot')
          return
        }
        if (!live() || !driveable(projectId, task)) return
        patch(projectId, task, { plannerTurn: true, planMark: snapshot.planMark })
        launching = true
        launchRequest = await startTerminal(PLAN_SCOPE, deviceId, task, projectId, {
          kickoff: { kind: 'plan' },
          auto: brief,
          ...takeover,
          scanRound: run.scanRound,
        })
        break
      case 'implement':
        // The planner whose plan is accepted is the plan stage's; the implement agent may differ.
        patch(projectId, task, { plannerTurn: true })
        launching = true
        {
          const providerRunId = run.workers?.length
            ? (run.implementationLaunch ?? crypto.randomUUID())
            : undefined
          if (providerRunId) patch(projectId, task, { implementationLaunch: providerRunId })
          const started = await implementPlannerPlan(
            agentFor(run, 'plan'),
            brief,
            deviceId,
            presentation,
            {
              projectId,
              task,
              autoRunId: runId,
              ...takeover,
              ...(providerRunId ? { providerRunId } : {}),
            },
            ...(run.workers ? [run.workers] : []),
          )
          sid = started.sessionId
          launchRequest = started.requestId
          if (started.implementationRun) {
            const owner = autoRun(projectId, task)
            if (owner?.runId !== runId || owner.status === 'stopped' || owner.status === 'done')
              await controlProviderRun(projectId, started.implementationRun, { kind: 'stop' })
            else {
              patch(projectId, task, { implementationRun: started.implementationRun })
              if (owner.status === 'paused')
                await controlProviderRun(projectId, started.implementationRun, { kind: 'pause' })
            }
          }
        }
        break
      case 'review': {
        launching = true
        const started = await startReviewAgents(
          project,
          { worktree: snapshot.source.path, branch: snapshot.source.branch!, base: snapshot.base },
          reviewers,
          brief,
        )
        ;[sid, ...lanes] = started.started.map((r) => r.sessionId)
        review = started.started
        reviewRound = started.round
        reviewErrors = started.errors
        break
      }
      case 'fix':
        if (!fixing)
          throw new AutoConfigurationError('Open findings and start a review before fixing')
        launching = true
        {
          const started = await fixReviewFindings(fixing.owner, brief, deviceId, presentation, {
            projectId,
            task,
            continueReview: run.continueReview ?? true,
            ...takeover,
          })
          sid = started.sessionId
          launchRequest = started.requestId
        }
        // A refused launch rejects; one that returned may be running even if confirming it fails,
        // so it uses up its round now.
        if (sid && autoRun(projectId, task)?.runId === runId)
          patch(projectId, task, { round: run.round + 1 })
        break
      case 'merge': {
        const [worktrees] = await Promise.all([
          gitWorktrees(projectId),
          refreshTasks(projectId, { quiet: true, requireSuccess: true }),
        ])
        if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
        const destination = worktrees.find((w) => w.branch === run.merge.destinationBranch)
        const checkOwner = (worktree: Pick<Worktree, 'path'> & Partial<Pick<Worktree, 'main'>>) => {
          try {
            refuseWhileAutoRuns(projectId, taskOfWorktree(worktree, projectId))
          } catch (e) {
            throw new AutoConfigurationError(String(e instanceof Error ? e.message : e))
          }
        }
        if (destination) checkOwner(destination)
        // Resolution may create a checkout and finish after Pause or Stop.
        const request = await resolveAutoMergeRequest(
          project,
          snapshot.source,
          run,
          continuation ? destination : undefined,
        )
        if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
        checkOwner(
          worktrees.find((w) => w.path === request.destination) ?? { path: request.destination },
        )
        launching = true
        const started = await startMerge({
          project,
          device,
          request,
          auto: {
            brief,
            cleanup: run.merge.cleanup,
            ownershipId: run.ownershipId ?? run.runId,
          },
        })
        // A pinned request skips the checks that could stop short of launching.
        if (started.kind !== 'started') throw new Error('The merge agent did not start')
        sid = started.sessionId
        launchRequest = started.requestId
        launchedMerge = started.request
        break
      }
      default:
        throw new Error(`Unsupported Auto stage ${run.stage}`)
    }
    if (!sid) throw new Error('Agent launch returned no session')
    if (run.stage !== 'review') await reconcileFreshSessions()
    if (
      run.stage !== 'review' &&
      !useStore.getState().sessions[sid] &&
      !useStore.getState().sessionRecords.some((r) => r.id === sid)
    )
      throw new Error('Agent launch was not confirmed; Resume to try again')
    const generations = await Promise.all(
      [sid, ...lanes].map(async (id) => ({
        sessionId: id,
        startedMs: startedOf(id) ?? (await terminalSnapshot(id, 0).catch(() => null))?.startedMs,
      })),
    )
    const latest = autoRun(projectId, task)
    if (latest?.runId !== runId || latest.status === 'stopped' || latest.status === 'done') {
      await Promise.all([sid, ...lanes].map((id) => terminalStop(id)))
      return
    }
    patch(projectId, task, {
      // Owned with its start time, else its launch request, so a later session under this id
      // never is. The round and lanes tell Auto's reviewers' findings from anyone else's.
      ...track(generations.map((g, i) => ({ ...g, ...review[i], owned: true }))),
      reviewRound,
      recovery: latest.recovery ? { ...latest.recovery, pending: false } : undefined,
      sessionBrief: {
        sessionId: sid,
        auto: brief,
        kickoff: run.stage === 'plan' ? { kind: 'plan' } : undefined,
      },
      turnSince: since,
      ...(reviewErrors.length && latest.status !== 'paused'
        ? {
            status: 'paused',
            reason: `Some reviewers didn't start: ${reviewErrors.join('; ')}`,
          }
        : {}),
    })
    // The chat and the regular views show Auto's stages like any other launch. Recording never
    // fails the run, and Auto keeps its agents.
    void recordStageLaunch({
      projectId,
      task,
      origin: 'auto',
      action: AUTO_LAUNCHES[run.stage as keyof typeof AUTO_LAUNCHES],
      launched: [sid, ...lanes].map((id, i) => ({
        sessionId: id,
        requestId: run.stage === 'review' ? review[i]?.requestId : launchRequest,
      })),
      ...(launchedMerge ? { request: launchedMerge } : {}),
      ...(reviewRound ? { round: reviewRound } : {}),
      // The id the run keeps through resumes, so its launches stay traceable to its request.
      autoRunId: run.ownershipId ?? run.runId,
    }).catch(() => {})
  } catch (e) {
    const latest = autoRun(projectId, task)
    if (
      latest?.runId === runId &&
      (latest.status === 'running' ||
        (latest.status === 'waitingOnYou' && latest.stage === 'mergeGate'))
    ) {
      // Checking the run's branch out again and resuming continues it.
      if (
        e instanceof BranchMoved ||
        e instanceof AutoConfigurationError ||
        e instanceof AutoHooksRequired ||
        e instanceof ProviderSetupRequired
      )
        pause(e.message)
      // A session someone else started in the slot, perhaps one whose launch reply was lost.
      else if (String(e).includes(TERMINAL_RUNNING)) {
        if (latest.stage === 'plan' && !initial.plannerTurn && !initial.sessionId)
          patch(projectId, task, { plannerTurn: false, planMark: undefined })
        pause('Close the current agent in this slot, then Resume')
      } else if (String(e).includes(WORKTREE_BUSY)) {
        // A merge agent holds the worktree; the refusal names it.
        const reason = String(e)
        pause(`${reason.slice(reason.indexOf(WORKTREE_BUSY))}, then Resume`)
      } else if (String(e).includes(LEGACY_WORKTREE_BUSY)) {
        // The previous build's service refuses beside a merge agent without naming it.
        const reason = String(e)
        pause(`${reason.slice(reason.indexOf(LEGACY_WORKTREE_BUSY))}, then Resume`)
      } else if (String(e).includes('The source changed since review')) {
        if (
          await recoverAuto(
            projectId,
            task,
            'The source changed since review',
            validates(latest) ? 'validate' : 'review',
          )
        )
          return
        pause('The source changed since review; Resume to review again')
      } else if (
        latest.stage === 'implement' &&
        [
          BUILD_UNCERTAIN,
          BUILDER_ACCEPTED,
          BUILDER_WORKING,
          FIXER_WORKING,
          PLANNER_WAIT,
          PLANNER_QUESTION,
        ].some((message) => String(e).includes(message))
      ) {
        pause(String(e), 'needsUser')
      } else if (
        latest.stage === 'fix' &&
        [BUILDER_WORKING, FIXER_WORKING, REVIEWER_WORKING].some((message) =>
          String(e).includes(message),
        )
      ) {
        pause(String(e), 'needsUser')
      } else if (launching)
        patch(projectId, task, { status: 'failed', reason: String(e) }, String(e))
      else pause(String(e), 'interrupted')
    }
  } finally {
    if (reservedSession && launchingSessions.get(reservedSession) === key)
      launchingSessions.delete(reservedSession)
  }
}

/** Remove only the OS request. The user can separately cancel the resume. */
export function cancelUsageWake(projectId: string, task: string | null, wakeId: string) {
  const run = autoRun(projectId, task)
  if (
    typeof run?.usageChoice === 'object' &&
    run.usageChoice.wakeId === wakeId &&
    run.resumeTrigger?.kind === 'usage'
  )
    patch(
      projectId,
      task,
      { usageChoice: 'resume' },
      'Computer wake cancelled. Resume remains scheduled.',
    )
}

function applyWakePreference(projectId: string, task: string | null, run: AutoRun) {
  if (run.status !== 'paused' || run.pauseKind !== 'usage' || run.stopPending) return
  const preference = wakePreference()
  if (preference === 'never' && typeof run.usageChoice === 'object') {
    cancelUsageWake(projectId, task, run.usageChoice.wakeId)
  } else if (
    preference === 'always' &&
    !run.usageChoice &&
    run.usageWait &&
    run.usageWait.atMs > Date.now()
  ) {
    patch(
      projectId,
      task,
      {
        usageChoice: wakeChoice(),
        resumeTrigger: { kind: 'usage', atMs: run.usageWait.atMs },
      },
      'Requested wake and resume at usage reset from Auto settings',
    )
  }
}

export function chooseUsageResume(
  projectId: string,
  task: string | null,
  expected: AutoRun,
  choice: 'wake' | 'resume' | 'stay',
) {
  const run = autoRun(projectId, task)
  if (
    !run ||
    !sameAutoRun(expected, run) ||
    !offersUsageWake(run) ||
    !run.usageWait ||
    run.usageWait.atMs !== expected.usageWait?.atMs
  )
    return false
  patch(
    projectId,
    task,
    {
      usageChoice: choice === 'wake' ? wakeChoice() : choice,
      resumeTrigger: choice === 'stay' ? undefined : { kind: 'usage', atMs: run.usageWait.atMs },
    },
    choice === 'stay'
      ? 'Staying paused after usage limit'
      : choice === 'wake'
        ? 'Requested wake and resume at usage reset'
        : 'Resume at usage reset without waking',
  )
  return true
}

export function logUsageWake(
  projectId: string,
  task: string | null,
  expected: AutoRun,
  message: string,
) {
  if (autoRun(projectId, task) === expected) patch(projectId, task, {}, message)
}

export function cancelAutoResume(projectId: string, task: string | null) {
  const run = autoRun(projectId, task)
  if (
    run?.resumeTrigger ||
    (run?.status === 'paused' &&
      run.pauseKind === 'usage' &&
      !run.usageWait &&
      !run.stopPending &&
      !run.usageChoice)
  )
    patch(
      projectId,
      task,
      {
        resumeTrigger: undefined,
        usageChoice: run.pauseKind === 'usage' ? 'stay' : undefined,
      },
      run.resumeTrigger ? 'Scheduled resume cancelled' : 'Staying paused after usage limit',
    )
}
export function scheduleAutoResume(projectId: string, task: string | null, atMs: number) {
  checkAutoStop(projectId, task)
  const run = autoRun(projectId, task)
  if (run?.stopPending) throw new Error('Finish stopping Auto before scheduling a resume')
  if (run?.status !== 'paused' || run.pauseKind === 'needsUser')
    throw new Error('Resolve the issue or pause the run before scheduling')
  if (
    !Number.isSafeInteger(atMs) ||
    !Number.isFinite(new Date(atMs).getTime()) ||
    atMs <= Date.now()
  )
    throw new Error('Choose a future date and time')
  patch(
    projectId,
    task,
    {
      pauseKind: 'scheduled',
      usageChoice: undefined,
      resumeTrigger: { kind: 'time', atMs },
    },
    `Resume scheduled for ${new Date(atMs).toLocaleString()}`,
  )
}
export function setAutoUsageResume(projectId: string, task: string | null, enabled: boolean) {
  const run = autoRun(projectId, task)
  if (!run) return
  const keepCurrent = run.pauseKind === 'usage' && run.usageChoice !== undefined
  patch(
    projectId,
    task,
    {
      resumeOnUsageReset: enabled,
      resumeTrigger:
        run.resumeTrigger?.kind === 'time' || keepCurrent
          ? run.resumeTrigger
          : enabled && run.status === 'paused' && run.pauseKind === 'usage' && run.usageWait
            ? { kind: 'usage', atMs: run.usageWait.atMs }
            : undefined,
    },
    enabled ? 'Usage reset resume enabled' : 'Usage reset resume disabled',
  )
}
/** A usage wait ends before its reset time once a newer reading is back under the limit. */
function usageResetEarly(run: AutoRun) {
  const windows = run.usageWait?.windows
  return (
    run.resumeTrigger?.kind === 'usage' &&
    !!windows &&
    run.pausedMs !== undefined &&
    usageClearedSince(
      useUsage.getState().usage,
      windows,
      run.pausedMs,
      useStore.getState().usageSettings,
      Date.now(),
    )
  )
}
async function driveScheduledResume(projectId: string, task: string | null) {
  const run = autoRun(projectId, task)
  const trigger = run?.resumeTrigger
  if (
    !run ||
    !trigger ||
    run.status !== 'paused' ||
    !['usage', 'scheduled'].includes(run.pauseKind ?? '') ||
    (trigger.atMs > Date.now() && !usageResetEarly(run)) ||
    !useStore.getState().serviceConnected ||
    !driveable(projectId, task, run)
  )
    return
  const live = () => autoRun(projectId, task) === run
  try {
    if (trigger.kind === 'usage') {
      const usage = await refreshUsage({
        force: !!run.usageWait?.providers.includes('antigravity'),
      })
      if (!live()) return
      const settings = useStore.getState().usageSettings
      const now = Date.now()
      const blocked = settings.gateAuto
        ? usageWarnings(usage, settings, now).filter(
            (w) => w.level === 'limit' && run.usageWait?.providers.includes(w.provider),
          )
        : (run.usageWait?.providers ?? []).flatMap((provider) =>
            exhaustedWindows(usage, provider, now),
          )
      if (blocked.length) {
        patch(projectId, task, {
          usageWait: run.usageWait
            ? {
                ...run.usageWait,
                atMs: Math.max(...blocked.map((w) => w.window.resetsAtMs)),
                windows: blocked.map(({ provider, key }) => ({ provider, key })),
              }
            : undefined,
          resumeTrigger: {
            kind: 'usage',
            atMs: Math.max(...blocked.map((w) => w.window.resetsAtMs)),
          },
        })
        return
      }
    }
    if (!live() || !useStore.getState().serviceConnected || !driveable(projectId, task)) return
    if (run.usageWait?.keep && (await continueKept(projectId, task, run))) return
    await resumeAuto(projectId, task, true)
  } catch (e) {
    if (live())
      patch(
        projectId,
        task,
        {
          status: 'paused',
          pauseKind: 'needsUser',
          reason: String(e),
        },
        `Scheduled resume needs attention: ${String(e)}`,
      )
  }
}
/** Paused only because its worktree wasn't shown: it goes on once the user switches back. */
const resumesWhenShown = (run: AutoRun | null | undefined) =>
  run?.status === 'paused' && run.pauseKind === 'inactive' && !run.stopPending
async function resumeWhenShown(projectId: string, task: string | null) {
  const run = autoRun(projectId, task)
  if (
    !resumesWhenShown(run) ||
    !useStore.getState().serviceConnected ||
    !driveable(projectId, task, run)
  )
    return
  try {
    await resumeAuto(projectId, task, true)
  } catch (e) {
    if (autoRun(projectId, task)?.runId === run!.runId)
      pauseAuto(projectId, task, `Couldn't continue: ${String(e)}`, 'needsUser')
  }
}
async function resumeAfterRestart(projectId: string, task: string | null) {
  const run = autoRun(projectId, task)
  if (
    !run?.autonomous ||
    !run.restartPending ||
    run.resumeTrigger ||
    run.status !== 'paused' ||
    run.pauseKind !== 'restored' ||
    !useStore.getState().serviceConnected ||
    !driveable(projectId, task)
  )
    return
  let expected = run
  try {
    await reconcileFreshSessions()
    if (autoRun(projectId, task) !== run || !useStore.getState().serviceConnected) return
    // Do not adopt a session relaunched by hand during the outage.
    if (observe(run).some((r) => !r.owned || r.relaunched)) {
      pauseAuto(
        projectId,
        task,
        'Restart blocked: the tracked session belongs to other work',
        'needsUser',
      )
      return
    }
    patch(
      projectId,
      task,
      { restartPending: false },
      'Continuing autonomous execution after restart',
    )
    expected = autoRun(projectId, task)!
    await resumeAuto(projectId, task, true)
    if (autoRun(projectId, task) === expected && !useStore.getState().serviceConnected)
      patch(projectId, task, { restartPending: true })
  } catch (e) {
    if (autoRun(projectId, task) === expected) {
      if (!useStore.getState().serviceConnected) {
        patch(projectId, task, { restartPending: true })
        return
      }
      if (
        String(e).includes('Retry failed assignments') &&
        (run.stage === 'scan' || run.implementationRun)
      )
        patch(projectId, task, {
          status: 'running',
          reason: 'Reconciling interrupted provider jobs',
        })
      else pauseAuto(projectId, task, `Restart needs attention: ${String(e)}`, 'needsUser')
    }
  }
}

/** Each workspace window owns a single driver; the timer also polls findings every five seconds. */
export function followAuto() {
  let queued = false
  let disposed = false
  let pollAll = false
  const dirty = new Set<string>()
  const schedule = (projectId: string, task: string | null) => {
    if (disposed || transferring.has(projectId)) return
    const controller = controllerFor(projectId, task)
    controller.wake = () => schedule(projectId, task)
    if (controller.phase !== 'idle' || controller.starting || controller.stopping) {
      controller.pending = true
      return
    }
    controller.pending = false
    controller.phase = 'driving'
    const current = autoRun(projectId, task)
    void (
      current?.resumeTrigger
        ? driveScheduledResume(projectId, task)
        : current?.restartPending
          ? resumeAfterRestart(projectId, task)
          : resumesWhenShown(current)
            ? resumeWhenShown(projectId, task)
            : drive(projectId, task)
    ).finally(() => release(controller))
  }
  const tick = (keys?: string[]) => {
    if (disposed) return
    if (keys) keys.forEach((key) => dirty.add(key))
    else pollAll = true
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (disposed || useStore.getState().restoring) return
      const all = pollAll
      const changed = new Set(dirty)
      pollAll = false
      dirty.clear()
      const state = useStore.getState()
      for (const id of state.projectOrder) {
        const p = projectStateOf(id)
        if (!p) continue
        for (const { task, run } of autoRuns(p)) {
          if (!all && !changed.has(JSON.stringify([id, task]))) continue
          applyWakePreference(id, task, run)
          if (autoRun(id, task) !== run) continue
          if (
            run.resumeTrigger ||
            run.restartPending ||
            (resumesWhenShown(run) && driveable(id, task, run)) ||
            run.status === 'running' ||
            (run.status === 'waitingOnYou' &&
              (run.waitingFor === 'agentInput' || run.stage === 'mergeGate'))
          )
            schedule(id, task)
        }
      }
    })
  }
  // Output buffers change on every terminal line; only run and session lifecycle changes
  // need an immediate drive. The timer still polls Git and saved plans.
  const lifecycle = (
    session:
      Pick<SessionState, 'running' | 'startedMs' | 'status' | 'generation'> | null | undefined,
  ) => [
    session?.running,
    session?.startedMs,
    session?.generation,
    session?.status?.active,
    session?.status?.stopped,
    session?.status?.agent?.state,
    session?.status?.agent?.sinceMs,
    session?.status?.agent?.authoritative,
    session?.status?.agent?.approvalPending,
    session?.status?.agent?.message,
  ]
  const watch = (state: ReturnType<typeof useStore.getState>) => {
    const watched = new Map<string, unknown[]>()
    for (const id of state.projectOrder) {
      const p = projectStateOf(id, state)
      if (!p) continue
      for (const { task, run } of autoRuns(p)) {
        if (!run) continue
        const tracked = new Set(launches(run).map((launch) => launch.sessionId))
        const records = state.sessionRecords.filter(
          (record) =>
            tracked.has(record.id) ||
            (record.metadata.projectId === id &&
              ((record.metadata.task ?? null) === task ||
                record.metadata.componentId === PLAN_SCOPE ||
                (!record.metadata.task &&
                  [REVIEW_SCOPE, MERGE_SCOPE].includes(record.metadata.componentId)))),
        )
        const relevant = new Set([...tracked, ...records.map((record) => record.id)])
        watched.set(JSON.stringify([id, task]), [
          state.restoring,
          wakePreference(state.workspaceSettings),
          state.serviceConnected,
          state.project?.id,
          p.activeTask,
          run,
          ...records.flatMap((record) => [
            record.id,
            record.metadata.projectId,
            record.metadata.task,
            record.metadata.componentId,
            record.metadata.kind,
            record.metadata.extensionId,
            record.metadata.commandId,
            record.metadata.lane,
            record.metadata.name,
            record.spec.cwd,
            record.spec.merge_source,
            ...lifecycle(record.snapshot),
          ]),
          ...[...relevant].flatMap((sid) => [sid, ...lifecycle(state.sessions[sid])]),
        ])
      }
    }
    return watched
  }
  // Most store updates (including output counters) leave these references untouched.
  // Select them first, before building lifecycle arrays across every session and record.
  const inputs = (state: ReturnType<typeof useStore.getState>) => [
    state.restoring,
    wakePreference(state.workspaceSettings),
    state.serviceConnected,
    state.project,
    state.projectOrder,
    state.projects,
    state.activeTask,
    state.auto,
    state.taskWorkspaces,
    state.sessions,
    state.sessionRecords,
  ]
  let watched = watch(useStore.getState())
  const unsubscribe = useStore.subscribe((state, previous) => {
    if (shallow(inputs(state), inputs(previous))) return
    const next = watch(state)
    const changed = [...next]
      .filter(([key, value]) => !shallow(value, watched.get(key)))
      .map(([key]) => key)
    watched = next
    if (changed.length) tick(changed)
  })
  const stopReadings = useUsage.subscribe(
    (s) => s.usage,
    (usage) => {
      const state = useStore.getState()
      if (state.restoring) return
      for (const id of state.projectOrder) {
        const project = projectStateOf(id, state)
        if (!project) continue
        for (const { task, run } of autoRuns(project)) {
          if (
            run.status !== 'paused' ||
            run.pauseKind !== 'usage' ||
            run.stopPending ||
            autoRun(id, task) !== run
          )
            continue
          updateUsageDeadline(id, task, run, usage)
          const latest = autoRun(id, task)
          if (latest && usageResetEarly(latest)) tick([JSON.stringify([id, task])])
        }
      }
    },
  )
  const poll = () => tick()
  globalThis.window?.addEventListener('focus', poll)
  const interval = setInterval(poll, 5000)
  tick()
  return () => {
    disposed = true
    for (const [key, controller] of controllers) {
      controller.wake = undefined
      controller.pending = false
      if (controller.phase === 'idle' && !controller.starting) controllers.delete(key)
    }
    unsubscribe()
    stopReadings()
    clearInterval(interval)
    globalThis.window?.removeEventListener('focus', poll)
  }
}
