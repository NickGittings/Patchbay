import { SEVERITIES, type AutoRun, type AutoStage, type Severity } from '../types'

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
export interface CheckFindings {
  extensionId: string
  extensionName: string
  title: string
  text: string
}
export interface CheckRequest {
  projectId: string
  taskId: string | null
  componentIds: string[]
  severityFloor: string
}

// A bus between Auto and the extension host, so neither imports the other.
const listeners = new Set<(change: AutoChange) => void>()
let checkRunner: ((request: CheckRequest) => Promise<CheckFindings[]>) | null = null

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
/** Every registered review check's findings; none when no extension host runs. */
export function runReviewChecks(request: CheckRequest): Promise<CheckFindings[]> {
  return checkRunner ? checkRunner(request) : Promise.resolve([])
}

/** A review check's answer, up to this many findings. */
const MAX_CHECK_FINDINGS = 50
/** Findings at or above `floor`, as plain text; a malformed answer is reported as such. */
export function checkFindingsText(raw: unknown, floor: string) {
  if (!Array.isArray(raw)) return 'The check returned something other than a list of findings.'
  const rank = (severity: unknown) => SEVERITIES.indexOf(severity as Severity)
  const limit = rank(floor) < 0 ? SEVERITIES.length - 1 : rank(floor)
  return raw
    .slice(0, MAX_CHECK_FINDINGS)
    .filter(
      (f): f is { severity: Severity; title: string; detail?: unknown; file?: unknown } =>
        !!f &&
        typeof f === 'object' &&
        rank((f as { severity?: unknown }).severity) >= 0 &&
        rank((f as { severity?: unknown }).severity) <= limit &&
        typeof (f as { title?: unknown }).title === 'string',
    )
    .map((f) => {
      const where = typeof f.file === 'string' ? ` (${f.file.slice(0, 300)})` : ''
      const detail = typeof f.detail === 'string' ? `\n  ${f.detail.slice(0, 2000)}` : ''
      return `- [${f.severity}] ${f.title.slice(0, 300)}${where}${detail}`
    })
    .join('\n')
}
