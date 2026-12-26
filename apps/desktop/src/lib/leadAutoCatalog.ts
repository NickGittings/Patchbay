import { projectStateOf, useStore } from '../store'
import { autoRuns } from './autoState'
import {
  effortSettings,
  incompleteChecks,
  LEAD_REDIRECT,
  REDIRECT_STAGES,
  redirectBlocker,
  canContinueAuto,
  resumesByItself,
  unfinished,
} from './autoSettings'
import { autoSessions, autoJobSessions } from './leadStageRun'
import type { ProviderRun } from './orchestration'
import type { AutoRun } from '../types'
import { reviewRead } from './ipc'

export function autonomousRedirect(run: AutoRun) {
  return (
    useStore.getState().workspaceSettings[LEAD_REDIRECT] === true &&
    !!run.autonomous &&
    !run.importedFrom &&
    (run.status === 'running' || (run.status === 'paused' && run.pauseKind === 'interrupted')) &&
    !run.resumeTrigger
  )
}

export function controlOptions(run: AutoRun) {
  const canMove =
    !run.stopPending &&
    run.waitingFor !== 'agentInput' &&
    !run.inputSessionId &&
    run.stage !== 'merge'
  return {
    pauseAuto: ['running', 'waitingOnYou'].includes(run.status),
    stopAuto: unfinished(run.status) || run.status === 'failed',
    resumeAuto: canContinueAuto(run, 'lead') && canMove,
    retryAuto: run.status === 'failed' && canMove,
    skipAutoStage:
      canMove && ['paused', 'waitingOnYou'].includes(run.status) && run.stage !== 'mergeGate',
    scheduleAutoResume: canMove && run.status === 'paused' && run.pauseKind !== 'needsUser',
    cancelAutoResume: !!run.resumeTrigger && !run.stopPending,
    setAutoUsageResume: unfinished(run.status) && canMove,
    changeAgent: canMove && run.status === 'paused' && run.pauseKind === 'usage',
  }
}

// Team reconciliation polls more often than the findings panel. Share reads for an unchanged run.
const reviews = new WeakMap<
  AutoRun,
  { at: number; value: Promise<Awaited<ReturnType<typeof reviewRead>> | undefined> }
>()
function latestReview(projectId: string, run: AutoRun) {
  if (!run.branch || run.status === 'done' || run.status === 'stopped') return null
  const prior = reviews.get(run)
  if (prior && Date.now() - prior.at < 5000) return prior.value
  const value = reviewRead(projectId, run.branch).catch(() => undefined)
  reviews.set(run, { at: Date.now(), value })
  return value
}

export async function leadAutoCatalog(
  projectId: string,
  task: string | null,
  providers: ProviderRun[],
) {
  const state = projectStateOf(projectId)
  const runs = state ? autoRuns(state).filter((r) => task === null || r.task === task) : []
  const allowAutonomous = useStore.getState().workspaceSettings[LEAD_REDIRECT] === true
  if (!runs.length && !allowAutonomous) return null
  return {
    allowAutonomous,
    runs: await Promise.all(
      runs.map(async ({ task, run }) => {
        const maxRounds = effortSettings(run).maxRounds
        const findings = await latestReview(projectId, run)
        return {
          worktree: task,
          runId: run.runId,
          ownershipId: run.ownershipId ?? run.runId,
          branch: run.branch,
          status: run.status,
          needsUser:
            run.status === 'waitingOnYou' || (run.status === 'paused' && !resumesByItself(run)),
          stage: run.stage,
          goal: run.goal,
          reason: run.reason,
          waitingFor: run.waitingFor,
          gateError: run.gateError,
          pauseKind: run.pauseKind,
          stopPending: !!run.stopPending,
          autonomous: !!run.autonomous,
          canRedirectAutonomously: autonomousRedirect(run),
          sessions: [...new Set([...autoSessions(run), ...autoJobSessions(run, providers)])],
          agents: run.agents,
          device: run.device,
          limitedProviders: run.limitedProviders ?? run.usageWait?.providers,
          round: run.round,
          maxRounds,
          remaining: Math.max(0, maxRounds - (run.round ?? 0)),
          validationChecks: run.validationChecks?.map(({ id, status }) => ({ id, status })),
          incompleteChecks: incompleteChecks(run),
          validationOverridden: !!run.validationOverridden,
          validationFailures: run.validationFindings?.slice(0, 1500),
          review: findings
            ? {
                verdict: findings.verdict,
                base: findings.base,
                head: findings.reviewedHead,
                edited: findings.editedSinceStart,
                truncated: findings.truncated,
                summary: findings.text.slice(0, 1200),
              }
            : findings === null
              ? null
              : 'unavailable',
          resumeTrigger: run.resumeTrigger,
          resumeOnUsageReset: !!run.resumeOnUsageReset,
          controls: controlOptions(run),
          destinations: Object.fromEntries(
            REDIRECT_STAGES.map((s) => [s, redirectBlocker(run, s) ?? 'available']),
          ),
        }
      }),
    ),
  }
}
export type AutoCatalog = Awaited<ReturnType<typeof leadAutoCatalog>>

// Rust serializes object fields in a different order.
export function catalogKey(value: unknown) {
  return JSON.stringify(value ?? null, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  )
}
