import { useCallback, useMemo, useState } from 'react'
import { useStore } from '../store'
import type { SessionState } from '../types'
import { controlTeam, RESTART_NOTICE, useChatTeams, type ChatTeam } from './chatTeams'
import { abandonedJobs, failedJob, teamJobs, workerSession, workerStatus } from './chatProgress'
import type { ProviderJob } from './orchestration'
import { simpleKey, useSimpleUi } from './simpleUi'

/** A job's current result: a retry or a new failure is a new result, so it shows again. */
const dismissalKey = (job: ProviderJob) => JSON.stringify([job.requestId, job.state, job.error])

/** The parts of each session that decide who is listed and what state their work is in. */
const workKey = (sessions: Record<string, SessionState>) =>
  Object.entries(sessions)
    .map(([id, s]) => [id, s.running, s.generation, s.startedMs, s.status?.agent?.state].join(':'))
    .join('|')

/**
 * The session map, replaced only when `workKey` changes. Agent lists and counts stay mounted
 * through Chat, and terminal output and activity updates must not rebuild them.
 */
export function useWorkSessions() {
  const key = useStore((s) => workKey(s.sessions))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is what invalidates this read.
  return useMemo(() => useStore.getState().sessions, [key])
}

/**
 * The team's undismissed assignments. Failed ones given up on (discarded, closed or ended by
 * Stop work) appear only in `allJobs`.
 */
export function useTeamWork(team: ChatTeam | undefined) {
  const runs = useChatTeams((s) => (team ? s.runs[team.projectId] : undefined))
  const records = useStore((s) => s.sessionRecords)
  const sessions = useWorkSessions()
  const key = simpleKey(team?.projectId, team?.task ?? null)
  const dismissedKeys = useSimpleUi((s) => s.worktrees[key]?.dismissedAssignments)
  const teamId = team?.id
  const allJobs = useMemo(() => (teamId ? teamJobs(runs ?? [], teamId) : []), [runs, teamId])
  const abandoned = useMemo(
    () => (teamId ? abandonedJobs(runs ?? [], teamId) : new Set<ProviderJob>()),
    [runs, teamId],
  )
  const current = allJobs.filter((job) => !abandoned.has(job))
  const isDismissed = (job: ProviderJob) => !!dismissedKeys?.includes(dismissalKey(job))
  const jobs = current.filter((job) => !isDismissed(job))
  const restartNotice = team?.error === RESTART_NOTICE
  const issues = {
    teamError: !!team?.error && !restartNotice,
    // Integrations held for the user; Chat's conflicts already repeat theirs as the team's error.
    integrations: jobs.filter(
      (job) => job.state === 'integrating' && !!job.error && job.error !== team?.error,
    ),
    // A failed request's result goes to the lead, which reports it; only an unconfirmed one needs
    // the user to check what happened.
    requests: (team?.requests ?? []).filter((r) => r.state === 'uncertain'),
    messages: (team?.messages ?? []).filter((m) => m.state === 'uncertain'),
  }
  // Reads the store at click time, so quick successive dismissals never overwrite each other,
  // and keeps only keys for current results, so the persisted list cannot grow without bound.
  const dismissAssignment = useCallback(
    (job: ProviderJob) => {
      const ui = useSimpleUi.getState()
      const live = new Set(allJobs.map(dismissalKey))
      const id = dismissalKey(job)
      const kept = (ui.worktrees[key]?.dismissedAssignments ?? []).filter(
        (k) => live.has(k) && k !== id,
      )
      ui.patch(key, { dismissedAssignments: [...kept, id] })
    },
    [allJobs, key],
  )
  return {
    sessions,
    allJobs,
    jobs,
    failures: jobs.filter(failedJob),
    asking: jobs.filter(
      (job) =>
        workerStatus(
          job,
          sessions,
          team ? (workerSession(job, records, team.projectId)?.id ?? job.sessionId) : job.sessionId,
        ) === 'awaiting input',
    ),
    restartNotice,
    issues,
    dismissAssignment,
  }
}
export type TeamWork = ReturnType<typeof useTeamWork>

/** How many items need the user, and what they are in words. */
export function teamFlags(work: TeamWork, team: ChatTeam | undefined) {
  const { teamError, integrations, requests, messages } = work.issues
  const coordination =
    Number(teamError) +
    Number(!!team?.reset?.error) +
    integrations.length +
    requests.length +
    messages.length
  return {
    flagged: work.failures.length + work.asking.length + coordination,
    details: [
      work.failures.length && `${work.failures.length} failed`,
      work.asking.length && `${work.asking.length} awaiting input`,
      coordination && `${coordination} coordination ${coordination === 1 ? 'issue' : 'issues'}`,
    ].filter((detail): detail is string => !!detail),
  }
}

export function useTeamAction(team: ChatTeam | undefined, scope?: string) {
  const errorScope = `${team?.id ?? ''}:${scope ?? ''}`
  const [errorState, setErrorState] = useState<{ scope: string; text: string }>({
    scope: '',
    text: '',
  })
  const [busy, setBusy] = useState(false)
  const error = errorState.scope === errorScope ? errorState.text : ''
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setErrorState({ scope: errorScope, text: '' })
    try {
      await action()
    } catch (e) {
      setErrorState({ scope: errorScope, text: String(e) })
    } finally {
      setBusy(false)
    }
  }
  const act = (control: Parameters<typeof controlTeam>[1]) =>
    team ? run(() => controlTeam(team, control)) : Promise.resolve()
  return { act, run, busy, error }
}
