import type { ActionReport, AutoRun, AutoStage, EffortSettings, MergeOutcome } from '../types'
import { SEVERITIES } from '../types'

/** Auto's reason at the merge gate; a restart keeps it on the pause it restores the run to. */
export const MERGE_APPROVAL_REASON = 'Ready to merge — approval required'

/** A run that still tracks its work: it can be resumed, and it briefs its agent. */
export const unfinished = (status: AutoRun['status'] | undefined) =>
  status === 'running' || status === 'waitingOnYou' || status === 'paused'
/** A run that ended and stays so, restored or not. */
export const finished = (status: AutoRun['status'] | undefined) =>
  status === 'done' || status === 'stopped' || status === 'failed'
/**
 * A run that Continue Auto moves on: paused, or waiting on the user for something other than an
 * agent's own question. The merge gate is checked before this wherever it applies.
 */
export const continuable = (run: Pick<AutoRun, 'status' | 'waitingFor'>) =>
  run.status === 'paused' || (run.status === 'waitingOnYou' && run.waitingFor !== 'agentInput')
/**
 * Whether Continue moves the run on, the one rule for the Auto panel's Resume,
 * the stage strip's Continue Auto and the lead's resumeAuto: `continuable`, or a failed run the user
 * retries after fixing its cause. A lead retry uses retryAuto explicitly. Only the user can
 * resume a run whose Stop hasn't finished.
 */
export const canContinueAuto = (
  run: Pick<AutoRun, 'status' | 'waitingFor' | 'stopPending' | 'stage'>,
  by: 'user' | 'lead' = 'user',
) =>
  by === 'lead'
    ? continuable(run) &&
      !run.stopPending &&
      run.stage !== 'mergeGate' &&
      run.waitingFor !== 'agentInput'
    : continuable(run) || run.status === 'failed'
/** The source branch's work is in its destination. */
export const integrated = (outcome: MergeOutcome | undefined) =>
  outcome === 'merged' || outcome === 'alreadyIntegrated'

export const STATUS_LABELS: Record<AutoRun['status'], string> = {
  running: 'Running',
  paused: 'Paused',
  waitingOnYou: 'Waiting on you',
  stopped: 'Stopped',
  done: 'Done',
  failed: 'Failed',
}

export const EFFORT: Record<AutoRun['effort'], EffortSettings & { note: string }> = {
  light: {
    maxRounds: 1,
    severityFloor: 'high',
    validate: false,
    note: 'Make minimal, targeted changes.',
  },
  standard: {
    maxRounds: 3,
    severityFloor: 'medium',
    validate: true,
    note: 'Fix properly; add tests where cheap.',
  },
  thorough: {
    maxRounds: 5,
    severityFloor: 'low',
    validate: true,
    note: 'Fix root causes and add tests.',
  },
}

export function effortSettings(run: Pick<AutoRun, 'effort' | 'overrides'>): EffortSettings {
  return { ...(EFFORT[run.effort] ?? EFFORT.standard), ...run.overrides }
}
export const defaultAutoEffort = (simple: boolean) => (simple ? 'light' : 'standard')

/** Simple mode exposes only the fix budget. */
export function autoOverrides(simple: boolean, overrides: AutoRun['overrides']) {
  if (!simple || !overrides) return overrides
  return overrides.maxRounds === undefined ? {} : { maxRounds: overrides.maxRounds }
}

export const STAGE_LABELS: Record<AutoStage, string> = {
  scan: 'Scan',
  plan: 'Plan',
  implement: 'Build',
  validate: 'Validate',
  review: 'Review',
  fix: 'Fix',
  mergeGate: 'Merge approval',
  merge: 'Merge',
  done: 'Done',
}
export const LEAD_REDIRECT = 'allowLeadAutoRedirect'
export const REDIRECT_STAGES = [
  'scan',
  'plan',
  'implement',
  'validate',
  'review',
  'fix',
  'mergeGate',
] as const
export type RedirectStage = (typeof REDIRECT_STAGES)[number]
export function redirectBlocker(run: AutoRun, stage: RedirectStage) {
  if (!REDIRECT_STAGES.includes(stage)) return 'Unknown Auto destination'
  if (finished(run.status)) return 'Resume or start a run first'
  if (run.stopPending) return 'Finish stopping Auto first'
  if (run.stage === 'merge') return 'A merge cannot be interrupted'
  if (run.waitingFor === 'agentInput' || run.inputSessionId) return 'Answer the agent first'
  if (stage === 'scan' && !run.scanners?.length) return 'No scanners configured'
  if (stage === 'plan' && !run.goal?.trim()) return 'Describe the goal first'
  if (stage === 'fix' && run.round >= effortSettings(run).maxRounds) return 'Fix budget exhausted'
  if (stage === 'mergeGate' && run.baseCommit) return 'Runs in place have no merge'
  if (stage === 'mergeGate' && hasValidationFailures(run))
    return 'Resolve validation failures first'
}

export const STAGES: AutoStage[] = [
  'scan',
  'plan',
  'implement',
  'validate',
  'review',
  'fix',
  'mergeGate',
  'merge',
  'done',
]
/** The most fix rounds Advanced allows. */
export const MAX_ROUNDS = 100

/** Whether `overrides` holds only valid Advanced settings (any may be absent). */
export function validOverrides(overrides: Partial<EffortSettings>) {
  return (
    (overrides.maxRounds === undefined ||
      (Number.isInteger(overrides.maxRounds) &&
        overrides.maxRounds >= 0 &&
        overrides.maxRounds <= MAX_ROUNDS)) &&
    (overrides.severityFloor === undefined || SEVERITIES.includes(overrides.severityFloor)) &&
    (overrides.validate === undefined || typeof overrides.validate === 'boolean')
  )
}

/** A validation task that passed, mirroring the outcomes `ActionReport::failed` accepts. */
export const taskPassed = (result: ActionReport['results'][number]) =>
  ['passed', 'started', 'reused'].includes(result.outcome)

export const hasActionFailures = (run: AutoRun) =>
  !!run.validation?.some((report) => report.results.some((result) => !taskPassed(result)))

export const hasValidationFailures = (run: AutoRun) =>
  !!run.validationFindings ||
  hasActionFailures(run) ||
  !!run.validationChecks?.some((check) => check.status === 'failed')

export function incompleteChecks(run: AutoRun) {
  return (run.reviewChecks ?? []).filter((id) => {
    const result = run.validationChecks?.find((check) => check.id === id)
    return !result || result.status === 'notRun'
  })
}

export function mergeApprovalPrompt(run: AutoRun, prompt = MERGE_APPROVAL_REASON) {
  const missing = incompleteChecks(run)
  if (!missing.length) return prompt
  const unrecorded = missing.filter((id) => !run.validationChecks?.some((check) => check.id === id))
  const skipped = missing.filter((id) => !unrecorded.includes(id))
  const details = [
    skipped.length ? `${skipped.join(', ')} did not run.` : '',
    unrecorded.length ? `No recorded result for ${unrecorded.join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return `${prompt}${/[.!?…]$/.test(prompt) ? '' : '.'} Validation incomplete: ${details}`
}

export function overrideMessage(run: AutoRun) {
  return `Continued without ${incompleteChecks(run).join(', ')}`
}

export function canOverrideValidation(run: AutoRun) {
  return (
    run.status === 'paused' &&
    run.pauseKind === 'needsUser' &&
    run.stage === 'validate' &&
    !!run.validationChecks?.length &&
    !hasValidationFailures(run) &&
    !run.validationOverridden &&
    incompleteChecks(run).length > 0
  )
}
