import { create } from 'zustand'
import { useStore } from '../store'
import type { SessionState } from '../types'
import { LEAD_HOME_TASK, RESTART_NOTICE, useChatTeams, type ChatTeam } from './chatTeams'
import { activeJob } from './chatProgress'
import { continueTeam, teamAutoResumeBlocker } from './chatWork'
import { leadStageSessions } from './leadStageRun'
import { sendTeamNotification } from './notifications'
import type { ProviderRun } from './orchestration'
import { workError } from './workBlocker'

export interface TeamRestartNotice {
  teamId: string
  kind: 'resumed' | 'refused'
  activeCount: number
  reason?: string
  dismissed?: boolean
}

export const useTeamAutoResume = create<{
  notices: Record<string, TeamRestartNotice>
  setNotice: (projectId: string, notice: TeamRestartNotice) => void
  dismiss: (projectId: string) => void
  clear: (projectId: string) => void
}>((set) => ({
  notices: {},
  setNotice: (projectId, notice) =>
    set((s) => ({ notices: { ...s.notices, [projectId]: notice } })),
  dismiss: (projectId) =>
    set((s) => {
      const current = s.notices[projectId]
      if (!current || current.dismissed) return s
      return { notices: { ...s.notices, [projectId]: { ...current, dismissed: true } } }
    }),
  clear: (projectId) =>
    set((s) => {
      if (!(projectId in s.notices)) return s
      const notices = { ...s.notices }
      delete notices[projectId]
      return { notices }
    }),
}))

export function resumedSummary(activeCount: number) {
  return activeCount > 0
    ? `Agent team resumed after restart · ${activeCount} ${activeCount === 1 ? 'agent' : 'agents'} working`
    : 'Agent team resumed after restart'
}

export function countWorkingAgents(
  team: ChatTeam,
  runs: readonly ProviderRun[],
  sessions: Record<string, SessionState>,
) {
  const countedSessions = new Set<string>()
  let count = 0
  for (const run of runs) {
    if (run.chatTeam !== team.id || run.state === 'complete' || run.state === 'stopped') continue
    for (const job of run.jobs) {
      if (activeJob(job)) {
        count++
        if (job.sessionId) countedSessions.add(job.sessionId)
      }
    }
  }
  for (const sid of [team.lead.sessionId, ...leadStageSessions(team)]) {
    if (!countedSessions.has(sid) && sessions[sid]?.running) {
      countedSessions.add(sid)
      count++
    }
  }
  return count
}

const attempted = new Map<string, string>()
const inFlight = new Set<string>()

const episodeKey = (team: ChatTeam) =>
  `${team.lead.sessionId}:${team.lead.generation}:${team.error ?? ''}`

/** Test helper: clears in-memory once-per-restart guards and notices. */
export function resetAutoResumeState() {
  attempted.clear()
  inFlight.clear()
  useTeamAutoResume.setState({ notices: {} })
}

/**
 * When a project's team loads paused with `RESTART_NOTICE`, try continuing it once after checking
 * `teamAutoResumeBlocker`. On success, surface a visible notice and notification; on refusal, keep
 * the paused state and expose the blocker reason so the user can continue or stop.
 */
export async function attemptTeamAutoResume(
  team: ChatTeam,
): Promise<'resumed' | 'refused' | 'skipped'> {
  if (team.state !== 'paused' || team.error !== RESTART_NOTICE) return 'skipped'
  const key = episodeKey(team)
  if (attempted.get(team.id) === key || inFlight.has(team.id)) return 'skipped'
  attempted.set(team.id, key)
  inFlight.add(team.id)
  try {
    const resumed = await continueTeam(team, teamAutoResumeBlocker)
    const runs = useChatTeams.getState().runs[team.projectId] ?? []
    const sessions = useStore.getState().sessions
    const activeCount = countWorkingAgents(resumed, runs, sessions)
    useTeamAutoResume.getState().setNotice(team.projectId, {
      teamId: team.id,
      kind: 'resumed',
      activeCount,
    })
    const summary = resumedSummary(activeCount)
    useStore.getState().setMessage(summary, undefined, undefined, 'info', 'Agent team resumed')
    void sendTeamNotification('Agent team resumed', summary)
    return 'resumed'
  } catch (error) {
    useTeamAutoResume.getState().setNotice(team.projectId, {
      teamId: team.id,
      kind: 'refused',
      activeCount: 0,
      reason: workError(error).message,
    })
    return 'refused'
  } finally {
    inFlight.delete(team.id)
  }
}

const failedJobIds = (team: ChatTeam, runs: readonly ProviderRun[]) =>
  runs
    .filter((r) => r.chatTeam === team.id && r.state === 'paused')
    .flatMap((r) => r.jobs)
    .filter((j) => j.state === 'failed' && !j.discarded)
    .map((j) => j.id)
    .join('\0')

/**
 * Watch loaded project teams across both Chat and Full Navigation so interrupted teams auto-resume
 * visibly even when Chat is closed.
 */
export function watchTeamAutoResume() {
  const lastFailed = new Map<string, string>()
  const check = (teamsChanged: boolean, runsChanged: boolean) => {
    const { teams, runs } = useChatTeams.getState()
    const { notices, setNotice, clear } = useTeamAutoResume.getState()
    for (const [projectId, list] of Object.entries(teams)) {
      const home = list.find((t) => t.task === LEAD_HOME_TASK)
      if (!home) continue
      if (home.state === 'paused' && home.error === RESTART_NOTICE) {
        const projectRuns = runs[projectId] ?? []
        const nextFailed = failedJobIds(home, projectRuns)
        const previousFailed = lastFailed.get(home.id)
        lastFailed.set(home.id, nextFailed)
        if (runsChanged && previousFailed !== undefined && previousFailed !== nextFailed) {
          const notice = notices[projectId]
          if (notice && notice.teamId === home.id && notice.kind === 'refused') {
            const blocker = teamAutoResumeBlocker(
              home,
              projectRuns,
              useStore.getState().sessions[home.lead.sessionId],
            )
            const reason = blocker?.message
            if (notice.reason !== reason) {
              setNotice(projectId, {
                teamId: notice.teamId,
                kind: notice.kind,
                activeCount: notice.activeCount,
                ...(notice.dismissed ? { dismissed: true } : {}),
                ...(reason ? { reason } : {}),
              })
            }
          }
        }
        if (teamsChanged) void attemptTeamAutoResume(home)
      } else {
        attempted.delete(home.id)
        lastFailed.delete(home.id)
        const notice = notices[projectId]
        if (notice && notice.teamId === home.id && notice.kind === 'refused') {
          clear(projectId)
        }
      }
    }
  }
  check(true, false)
  return useChatTeams.subscribe((state, prev) => {
    const teamsChanged = state.teams !== prev.teams
    const runsChanged = state.runs !== prev.runs
    if (teamsChanged || runsChanged) check(teamsChanged, runsChanged)
  })
}
