import type {
  ActionReport,
  AutoRun,
  AutoStage,
  EffortSettings,
  MergeOutcome,
  Severity,
} from '../types'
import { SEVERITIES } from '../types'

/** Local user consent, separate from portable Auto defaults. */
export const CHAT_AUTO_MERGE = 'chatAutoMerge'
export const chatAutoMergeEnabled = (settings: Record<string, unknown>) =>
  settings[CHAT_AUTO_MERGE] === true

/** Whether a run may merge automatically without asking. Imported tracker stories never do. */
export const automaticMerge = (run: Pick<AutoRun, 'merge' | 'importedFrom'>) =>
  run.merge.mode === 'auto' && !run.importedFrom

export const AUTO_DEFAULTS = 'autoDefaults'
export const AUTO_EFFORTS = ['light', 'standard', 'thorough'] as const
export const EFFORT_LABELS: Record<AutoRun['effort'], string> = {
  light: 'Light',
  standard: 'Standard',
  thorough: 'Thorough',
}

export interface AutoDefaults {
  effort?: AutoRun['effort']
  maxRounds?: number
  severityFloor?: Severity
  validate?: boolean
}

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

/** Validate app-wide Auto defaults from workspace settings, ignoring invalid fields. */
export function readAutoDefaults(workspaceSettings: Record<string, unknown>): AutoDefaults {
  const raw = workspaceSettings[AUTO_DEFAULTS]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const rec = raw as Record<string, unknown>
  const out: AutoDefaults = {}
  if (typeof rec.effort === 'string' && rec.effort in EFFORT) {
    out.effort = rec.effort as AutoRun['effort']
  }
  if (
    typeof rec.maxRounds === 'number' &&
    Number.isInteger(rec.maxRounds) &&
    rec.maxRounds >= 0 &&
    rec.maxRounds <= MAX_ROUNDS
  ) {
    out.maxRounds = rec.maxRounds
  }
  if (typeof rec.severityFloor === 'string' && SEVERITIES.includes(rec.severityFloor as Severity)) {
    out.severityFloor = rec.severityFloor as Severity
  }
  if (typeof rec.validate === 'boolean') {
    out.validate = rec.validate
  }
  return out
}

export function normalizeAutoDefaults(defaults: AutoDefaults): AutoDefaults {
  const out: AutoDefaults = {}
  if (defaults.effort && defaults.effort in EFFORT) out.effort = defaults.effort
  if (
    defaults.maxRounds !== undefined &&
    Number.isInteger(defaults.maxRounds) &&
    defaults.maxRounds >= 0 &&
    defaults.maxRounds <= MAX_ROUNDS
  ) {
    out.maxRounds = defaults.maxRounds
  }
  if (defaults.severityFloor && SEVERITIES.includes(defaults.severityFloor)) {
    out.severityFloor = defaults.severityFloor
  }
  if (defaults.validate !== undefined) out.validate = defaults.validate
  return out
}

export function hasAutoDefaults(defaults: AutoDefaults): boolean {
  return (
    defaults.effort !== undefined ||
    defaults.maxRounds !== undefined ||
    defaults.severityFloor !== undefined ||
    defaults.validate !== undefined
  )
}

export function sameAutoDefaults(a: AutoDefaults, b: AutoDefaults): boolean {
  return (
    a.effort === b.effort &&
    a.maxRounds === b.maxRounds &&
    a.severityFloor === b.severityFloor &&
    a.validate === b.validate
  )
}

/** Resolve the effective effort and overrides for a new Auto run in `simple` or full mode. */
export function resolveAutoDefaults(workspaceSettings: Record<string, unknown>, simple: boolean) {
  const defaults = readAutoDefaults(workspaceSettings)
  const effort: AutoRun['effort'] = defaults.effort ?? defaultAutoEffort(simple)
  const overrides: Partial<EffortSettings> = {
    ...(defaults.maxRounds !== undefined ? { maxRounds: defaults.maxRounds } : {}),
    ...(defaults.severityFloor !== undefined ? { severityFloor: defaults.severityFloor } : {}),
    ...(defaults.validate !== undefined ? { validate: defaults.validate } : {}),
  }
  return {
    defaults,
    effort,
    overrides,
    effective: { ...EFFORT[effort], ...overrides },
  }
}

/** Preserve local severity floor and validation strictness when importing `autoDefaults`
 * while automatic Chat merges are enabled, across both Chat and Full view baselines. */
export function mergeImportedAutoDefaults(localRaw: unknown, importedRaw: unknown): AutoDefaults {
  const local = readAutoDefaults({ [AUTO_DEFAULTS]: localRaw })
  const imported = readAutoDefaults({ [AUTO_DEFAULTS]: importedRaw })
  const out: AutoDefaults = { ...imported }
  for (const simple of [false, true]) {
    const localEffective = resolveAutoDefaults({ [AUTO_DEFAULTS]: local }, simple).effective
    const nextEffective = resolveAutoDefaults({ [AUTO_DEFAULTS]: out }, simple).effective
    if (
      SEVERITIES.indexOf(nextEffective.severityFloor) <
      SEVERITIES.indexOf(localEffective.severityFloor)
    ) {
      out.severityFloor = localEffective.severityFloor
    }
    if (localEffective.validate && !nextEffective.validate) {
      out.validate = true
    }
  }
  return out
}

/** Merge-gate fields kept stricter than the incoming `autoDefaults` on import. */
export function keptMergeGateFields(
  localRaw: unknown,
  importedRaw: unknown,
): ('severityFloor' | 'validate')[] {
  const incoming = readAutoDefaults({ [AUTO_DEFAULTS]: importedRaw })
  const applied = mergeImportedAutoDefaults(localRaw, importedRaw)
  const kept: ('severityFloor' | 'validate')[] = []
  if (applied.severityFloor !== incoming.severityFloor) kept.push('severityFloor')
  if (applied.validate !== incoming.validate) kept.push('validate')
  return kept
}

export function formatEffectiveDefaults(effort: AutoRun['effort'], effective: EffortSettings) {
  const rounds = `${effective.maxRounds} fix ${effective.maxRounds === 1 ? 'round' : 'rounds'}`
  return `${EFFORT_LABELS[effort]} · ${rounds} · ${effective.severityFloor} · Validation ${effective.validate ? 'on' : 'off'}`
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

/** A pause Auto resumes without the user: a usage reset, a schedule or an autonomous restart. */
export const resumesByItself = (run: AutoRun) =>
  !!run.resumeTrigger || (run.pauseKind === 'restored' && !!run.autonomous && !!run.restartPending)
