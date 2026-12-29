import { projectStateOf, useStore, workspaceOf } from '../store'
import { MAP_SCOPE, type SessionRecord } from '../types'
import { autoRuns } from './autoState'
import { unfinished } from './autoSettings'
import { LEAD_HOME_TASK } from './chatHome'
import { teamFor, useChatTeams } from './chatTeams'
import { autoSessions, autoJobSessions, leadStageSessions } from './leadStageRun'

/** The Chat lead, or the project folder's Chat agent while no team coordinates it. */
function isChatLead(
  projectId: string,
  state: Parameters<typeof workspaceOf>[0],
  sid: string,
  task: string | null,
) {
  const home = teamFor(projectId, LEAD_HOME_TASK)
  // A stopped per-worktree team is retired: Chat never resumes its lead.
  const own = teamFor(projectId, task)
  const teams = [home, own?.state === 'stopped' ? undefined : own]
  // A queued replacement is already the lead to be: core needs its record to finish the switch.
  if (teams.some((team) => team?.lead.sessionId === sid || team?.reset?.nextSession === sid))
    return true
  return !home && workspaceOf(state, LEAD_HOME_TASK).simple?.selectedAgent === sid
}

type Candidate = {
  id: string
  metadata: Pick<SessionRecord['metadata'], 'projectId' | 'componentId' | 'task' | 'kind'>
}

export type SessionProtection = {
  kind: 'detection' | 'lead' | 'auto' | 'stage' | 'provider' | 'unknown' | 'loading'
  reason: string
}

export const isUnknownProtection = (protection: { kind: string }) =>
  protection.kind === 'unknown' || protection.kind === 'loading'

type StoreSlice = NonNullable<Parameters<typeof projectStateOf>[1]>

export function isAutoOwned(
  { id, metadata }: Pick<Candidate, 'id' | 'metadata'>,
  storeState: StoreSlice = useStore.getState(),
) {
  const { projectId } = metadata
  const state = projectStateOf(projectId, storeState)
  if (!state) return false
  const jobs = useChatTeams.getState().runs[projectId] ?? []
  return autoRuns(state).some(
    ({ run }) =>
      unfinished(run.status) &&
      (autoSessions(run).includes(id) ||
        autoJobSessions(run, jobs).includes(id) ||
        run.sessionBrief?.sessionId === id ||
        run.handoffPlanner?.sessionId === id),
  )
}

export function sessionProtection(
  { id, metadata }: Candidate,
  storeState: StoreSlice = useStore.getState(),
): SessionProtection | null {
  const { projectId, componentId, kind, task } = metadata
  if (componentId === MAP_SCOPE)
    return { kind: 'detection', reason: 'Detection belongs to the whole project' }
  const state = projectStateOf(projectId, storeState)
  const { teams, runs } = useChatTeams.getState()
  const jobs = runs[projectId]
  if (state && isChatLead(projectId, state, id, task ?? null))
    return { kind: 'lead', reason: 'Chat resumes this conversation' }
  if (state && isAutoOwned({ id, metadata }, storeState))
    return { kind: 'auto', reason: 'Auto is still using it' }
  if (teams[projectId]?.some((t) => leadStageSessions(t).includes(id)))
    return { kind: 'stage', reason: 'The Chat lead is waiting for it' }
  if (
    jobs?.some(
      (r) =>
        (r.state === 'running' || r.state === 'paused') &&
        [r.coordinator, ...r.jobs].some((j) => j?.sessionId === id),
    )
  )
    return { kind: 'provider', reason: "Its run isn't finished" }
  if (kind === 'agent') {
    if (
      !state ||
      storeState.remoteProjects.includes(projectId) ||
      storeState.drivenElsewhere[projectId]
    )
      return {
        kind: 'unknown',
        reason: 'Patchbay can’t check whether it is still needed. Open its project here.',
      }
    if (!teams[projectId] || !jobs)
      return { kind: 'loading', reason: 'Still checking whether it is needed' }
  }
  return null
}
