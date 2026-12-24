import {
  SEVERITIES,
  type AutoRun,
  type AutoStage,
  type ReviewCheckResult,
  type Severity,
} from '../types'

/** What an extension with `auto:read` hears when an Auto run moves (`auto.onDidChange`). */
export interface AutoChange {
  projectId: string
  taskId: string | null
  runId: string
  storyId: string | null
  stage: AutoStage
  status: AutoRun['status']
  previousStage: AutoStage | null
  previousStatus: AutoRun['status'] | null
}

/** One extension review check's findings at or above the run's severity floor. */
export interface CheckOutcome extends ReviewCheckResult {
  reloadRequired?: boolean
  extensionId: string
  extensionName: string
  text: string
}
export interface CheckRequest {
  checks: string[]
  projectId: string
  taskId: string | null
  componentIds: string[]
  severityFloor: string
}

// A bus between Auto and the extension host, so neither imports the other.
const listeners = new Set<(change: AutoChange) => void>()
let checkRunner: ((request: CheckRequest) => Promise<CheckOutcome[]>) | null = null

export function onAutoChange(fn: (change: AutoChange) => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function emitAutoChange(change: AutoChange) {
  for (const fn of listeners) {
    try {
      fn(change)
    } catch {
      /* a listener never stops Auto */
    }
  }
}
export function setCheckRunner(runner: typeof checkRunner) {
  checkRunner = runner
}
export function notRun(id: string, detail: string): CheckOutcome {
  const extensionId = id.split(':')[0]
  return {
    id,
    extensionId,
    extensionName: extensionId,
    status: 'notRun',
    text: '',
    detail: detail.slice(0, 300),
  }
}

/**
 * Startup loads the registry concurrently with restored runs. Each refresh or
 * host shutdown replaces the readiness promise and can interrupt pending checks.
 */
export async function runAcrossReloads(
  request: CheckRequest,
  ready: () => Promise<void>,
  run: (request: CheckRequest) => Promise<CheckOutcome[]>,
) {
  let pending = request.checks
  const results: CheckOutcome[] = []
  while (pending.length) {
    const generation = ready()
    // Failed refreshes leave the previous registry available.
    await generation.catch(() => undefined)
    if (generation !== ready()) continue
    const attempt = await run({ ...request, checks: pending })
    pending = []
    for (const result of attempt) {
      if (generation !== ready() && result.status === 'notRun') pending.push(result.id)
      else results.push(result)
    }
  }
  return results
}

/** Reconcile against the recorded list even if the host is absent or returns partial results. */
export async function runReviewChecks(request: CheckRequest): Promise<CheckOutcome[]> {
  const { checks } = request
  if (!checkRunner) return checks.map((id) => notRun(id, 'Extension host unavailable'))
  try {
    const outcomes = await checkRunner(request)
    const results = new Map(outcomes.map((result) => [result.id, result]))
    return checks.map((id) => results.get(id) ?? notRun(id, 'No result returned'))
  } catch (e) {
    const detail = e instanceof Error || typeof e === 'string' ? String(e) : 'Extension host failed'
    return checks.map((id) => notRun(id, detail))
  }
}

const MAX_CHECK_FINDINGS = 50
export function checkOutcome(
  raw: unknown,
  floor: string,
): Pick<CheckOutcome, 'status' | 'text' | 'detail'> {
  if (!Array.isArray(raw))
    return { status: 'notRun', text: '', detail: 'Expected a list of findings' }
  const rank = (severity: unknown) => SEVERITIES.indexOf(severity as Severity)
  const limit = rank(floor) < 0 ? SEVERITIES.length - 1 : rank(floor)
  const lines: string[] = []
  let malformed = false
  for (const f of raw) {
    if (!f || typeof f !== 'object' || rank(f.severity) < 0 || typeof f.title !== 'string') {
      malformed = true
      continue
    }
    if (rank(f.severity) > limit) continue
    const where = typeof f.file === 'string' ? ` (${f.file.slice(0, 300)})` : ''
    const detail = typeof f.detail === 'string' ? `\n  ${f.detail.slice(0, 2000)}` : ''
    lines.push(`- [${f.severity}] ${f.title.slice(0, 300)}${where}${detail}`)
    if (lines.length === MAX_CHECK_FINDINGS) break
  }
  if (lines.length) return { status: 'failed', text: lines.join('\n') }
  if (malformed) return { status: 'notRun', text: '', detail: 'Malformed finding' }
  return { status: 'passed', text: '' }
}
