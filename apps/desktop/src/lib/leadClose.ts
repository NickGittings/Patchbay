import { taskRuns } from './chatTeams'
import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import type { SessionRecord } from '../types'
import { recordWorktree } from './attention'
import { chatIdentity } from './chatIdentity'
import { requestTeam, useChatTeams, type ChatTeam } from './chatTeams'
import { gitWorktrees } from './ipc'
import { autoJobSessions, autoSessions, LEAD_STAGE_ACTIONS, savedStage } from './leadStageRun'
import { settleLeadStage } from './leadStages'
import type { ProviderRun } from './orchestration'
import { agentTurnEnded } from './review'
import { sessionLive } from './sessionList'
import { launchOrigin, workflowLog, AUTO_CONTROL, type SimpleState } from './simple'
import { logSimple } from './simpleActions'
import { verifyLeadConsent } from './leadConsent'
import { stopAndWait } from './stopAndWait'
import { stageWhere, worktreeChip } from './worktreeLabel'

type Workflow = NonNullable<ChatTeam['requests']>[number]

const NOTICE_REASON_LIMIT = 160
/** Keeps the saved results well inside core's message limit; the request has the full reason. */
const RESULT_REASON_LIMIT = 2000

const shorten = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text

/** The running stage request whose agent is `sessionId`. */
const runningStage = (team: ChatTeam, sessionId: string) =>
  team.requests?.find(
    (r) =>
      LEAD_STAGE_ACTIONS.includes(r.action) &&
      r.state === 'running' &&
      savedStage(r.result)?.sessionId === sessionId,
  )

/**
 * Whether the lead launched the run `record` is in now. A newer launch request or generation means
 * the user started it again, so it is theirs. Sessions the lead only adopted don't count, unlike in
 * `leadLaunches`. `simples` are every worktree's chats: a merge is logged under its source but runs
 * in its destination.
 */
export function leadStarted(
  team: ChatTeam,
  record: SessionRecord,
  runs: readonly ProviderRun[],
  simples: readonly (SimpleState | null | undefined)[],
) {
  const newest = record.requestIds?.at(-1)
  const launched = (agent: { sessionId?: string | null; requestId: string }) =>
    agent.sessionId === record.id && agent.requestId === newest
  const generation =
    useStore.getState().sessions[record.id]?.generation ?? record.snapshot?.generation
  return (
    runs.some((run) => run.chatTeam === team.id && run.jobs.some(launched)) ||
    !!runningStage(team, record.id) ||
    (team.requests ?? []).some((r) => r.councilRun?.members.some(launched)) ||
    (generation !== undefined &&
      simples.some((simple) =>
        workflowLog(simple).some(
          (entry) =>
            entry.kind === 'action' &&
            launchOrigin(entry) === 'lead' &&
            entry.sessionId === record.id &&
            entry.generation === generation,
        ),
      ))
  )
}

/**
 * The lead's `closeAgent`: stop one agent it started (or one the user asked it to close), settle
 * the stage it ran and tell the user. Only the process stops; its session, worktree, commits and
 * uncommitted changes stay. Resolves with what happened for the lead; rejects with why nothing was
 * closed.
 */
export async function closeLeadAgent(team: ChatTeam, request: Workflow) {
  const { projectId } = team
  const { session: sid, instruction } = request.settings
  // Sentences add their own full stop.
  const given = String(request.settings.reason ?? '')
    .trim()
    .replace(/[.\s]+$/, '')
  const reason = shorten(given || 'no reason given', RESULT_REASON_LIMIT)
  const state = projectStateOf(projectId)
  if (!state) throw new Error('Project is unavailable')
  const store = useStore.getState()
  const record = store.sessionRecords.find(
    (r) => r.id === sid && r.metadata.projectId === projectId,
  )
  if (!record) throw new Error(`Unknown session ${String(sid)}. Run agent team for the sessions.`)
  if (record.metadata.kind !== 'agent') throw new Error('That session is not an agent')
  if (record.id === team.lead.sessionId) throw new Error("The lead can't close itself")
  const workspaces = [
    ...new Set([state.activeTask ?? '', ...Object.keys(state.taskWorkspaces)]),
  ].map((task) => workspaceOf(state, task || null))
  const { teams, runs } = useChatTeams.getState()
  const projectRuns = runs[projectId] ?? []
  if (
    workspaces.some(
      (w) =>
        autoSessions(w.auto).includes(record.id) ||
        autoJobSessions(w.auto, projectRuns).includes(record.id),
    )
  )
    throw new Error(
      'This agent belongs to an unfinished Auto run. Use pauseAuto or stopAuto for that run instead.',
    )
  let cited: string | undefined
  if (
    !leadStarted(
      team,
      record,
      projectRuns,
      workspaces.map((w) => w.simple),
    )
  ) {
    cited = verifyLeadConsent(team, instruction, 'Closing a user-started agent').cited
  }

  const worktrees = await gitWorktrees(projectId).catch(() => [])
  const task = recordWorktree(record, state.tasks, worktrees)
  const projectBranch = worktrees.find((w) => w.current)?.branch
  const agent = chatIdentity(record, teams[projectId], taskRuns(projectId)).title
  const where =
    stageWhere({ projectId, task }) ||
    ` in the project folder${projectBranch ? ` (branch ${projectBranch})` : ''}`
  const live = store.sessions[record.id]
  if (!(live?.running ?? sessionLive(record)))
    return `${agent}${where} had already ended. Nothing was closed.`

  const stage = runningStage(team, record.id)
  const ended =
    !!stage && agentTurnEnded(live ?? record.snapshot, savedStage(stage.result)?.startedMs)
  // Another pass or Stop work may settle the stage first, which keeps that outcome. A settle that
  // couldn't be saved is left to the next pass, which sees the exit.
  const settle = async (closed?: string) => {
    if (stage)
      await settleLeadStage(requestTeam(team, stage, { started: true }), stage, closed).catch(
        () => {},
      )
  }
  // Finished work keeps its real result.
  if (ended) await settle()
  await stopAndWait(record.id, `${agent}${where} is still stopping. Try closing it again.`)
  if (!ended) await settle(reason)

  const place = worktreeChip(state.tasks, task, projectBranch, worktrees).label
  const project =
    useStore.getState().project?.id === projectId
      ? ''
      : `${projectOf(projectId)?.name ?? record.metadata.projectName}: `
  useStore
    .getState()
    .setMessage(
      `${project}Lead closed ${agent} in ${place}: ${shorten(reason, NOTICE_REASON_LIMIT)}`,
      undefined,
      undefined,
      'info',
      'Agent closed',
      'teamUpdates',
    )
  if (cited) {
    logSimple(projectId, null, {
      kind: 'action',
      action: AUTO_CONTROL,
      stage: 'build',
      origin: 'lead',
      text: `Lead closed ${agent} in ${place}: ${shorten(reason, NOTICE_REASON_LIMIT)}`,
      cited,
    })
  }
  return `Closed ${agent}${where}: ${reason}. Its worktree, commits and uncommitted changes were kept. Tell the user.`
}
