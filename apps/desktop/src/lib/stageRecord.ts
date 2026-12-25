import { useStore } from '../store'
import { PROJECT_DRAFT, plannerChatTask, plannerSessionId, type MergeRequest } from '../types'
import { noteLead, projectTeam } from './chatTeams'
import { stageWhere } from './worktreeLabel'
import type { AutoRun } from '../types'
import { simpleStageOf, type SimpleOrigin, type SimpleStage } from './simple'
import { logLaunch, logSimple } from './simpleActions'
import { retireStageAgents } from './stageRetire'

export type StageAction = 'plan' | 'implement' | 'fix' | 'review' | 'merge'
export interface LaunchedAgent {
  sessionId: string
  requestId?: string
}

const STAGES: Record<StageAction, SimpleStage> = {
  plan: 'plan',
  implement: 'build',
  fix: 'build',
  review: 'review',
  merge: 'merge',
}
/** Launching one of these confirms the earlier stage's agents are done. */
const RETIRING = new Set<StageAction>(['fix', 'review', 'merge'])
const WHAT: Record<StageAction, string> = {
  plan: 'planning',
  implement: 'a build of the saved plan',
  fix: 'fixes for the review findings',
  review: 'a review',
  merge: 'a merge',
}
const WHERE: Record<SimpleOrigin, string> = {
  chat: 'in Chat mode',
  manual: 'outside Chat',
  lead: '',
  auto: '',
}

export interface StageLaunch {
  projectId: string
  /** The worktree the stage works in, whose chat records it. */
  task: string | null
  origin: SimpleOrigin
  action: StageAction
  launched: readonly LaunchedAgent[]
  /** A merge's resolved request, which tells its outcome and retry branch. */
  request?: MergeRequest
  /** What the lead asked a planner for. */
  goal?: string
  /** The components the lead named for a planner. */
  components?: string[]
  /** The branch a review compares with. */
  base?: string
  /** The review round its reviewers share. */
  round?: string
  /** What the lead hears it as, e.g. `a review of feature`; the lead's own launches tell it. */
  what?: string
  autoRunId?: string
  /** Where the lead hears it came from, when the origin's usual wording would mislead. */
  from?: string
  /** What the chat shows beside the launch, such as a story's title. */
  text?: string
  /** When the launch happened, if known better than its run's start. */
  atMs?: number
  /** Agents another chat claims, which retiring never stops. */
  foreign?: ReadonlySet<string>
}

/**
 * Record a started stage the same way whichever flow started it: in its worktree's chat log,
 * tagged with where it came from. Chat and Review/Plan launches then retire the earlier stage's
 * finished agents and tell the worktree's lead. The lead's own launches keep their agents for it
 * to investigate and are announced by its workflow, and Auto owns its agents. Review and merge
 * agents also become the Review view's current agent.
 */
export async function recordStageLaunch(launch: StageLaunch) {
  const { projectId, task, origin, action, launched, request, autoRunId } = launch
  if (!launched.length) return
  await Promise.all(
    launched.map((agent) =>
      logLaunch(
        projectId,
        task,
        {
          kind: 'action',
          action,
          stage: STAGES[action],
          sessionId: agent.sessionId,
          origin,
          ...(autoRunId ? { autoRunId } : {}),
          ...(request ? { request } : {}),
          ...(launch.base ? { base: launch.base } : {}),
          ...(launch.goal ? { goal: launch.goal } : {}),
          ...(launch.components?.length ? { components: launch.components } : {}),
          ...(launch.round ? { round: launch.round } : {}),
          ...(launch.text ? { text: launch.text } : {}),
          ...(launch.atMs !== undefined ? { atMs: launch.atMs } : {}),
        },
        agent.requestId,
        // A merge's entry stays at its click; other stages sit at their run's start.
        action === 'merge' ? undefined : { atRunStart: true },
      ),
    ),
  )
  if (action === 'review' || action === 'merge')
    showReviewAgent(projectId, task, launched[0].sessionId)
  if (origin !== 'chat' && origin !== 'manual') return
  const ids = launched.map((a) => a.sessionId)
  if (RETIRING.has(action)) await retireStageAgents(projectId, task, ids, launch.foreign)
  // The project's one lead hears about work in every worktree, and where it runs.
  await noteLead(
    projectTeam(projectId),
    `${launch.what ?? WHAT[action]}${stageWhere({ projectId, task })}`,
    ids,
    launched[0].requestId,
    launch.from ?? WHERE[origin],
  )
}

export type AutoControl = 'autopilot' | 'pauseAuto' | 'resumeAuto' | 'stopAuto'
const AUTO_CONTROLS = new Set<string>(['autopilot', 'pauseAuto', 'resumeAuto', 'stopAuto'])
export const isAutoControl = (action: string): action is AutoControl => AUTO_CONTROLS.has(action)

/**
 * Record an Auto start, pause, resume or stop in its worktree's chat log, whichever route sent it
 * (the Auto panel or dialog, Chat's ••• menu, the lead), so the timeline doesn't depend on where
 * it was pressed. An Auto run the user started also reaches the project's lead, like a stage the
 * user launched; the lead's own runs are announced by its workflow. The log names the run's agent
 * for the conversation but never claims it. Recording never fails the control.
 */
export async function recordAutoControl(
  projectId: string,
  task: string | null,
  action: AutoControl,
  run: AutoRun | null | undefined,
  origin: SimpleOrigin,
) {
  logSimple(projectId, task, {
    kind: 'action',
    action,
    stage: action === 'autopilot' ? 'plan' : simpleStageOf(run?.stage),
    ...(action !== 'autopilot' && run?.sessionId ? { sessionId: run.sessionId } : {}),
  })
  if (action !== 'autopilot' || (origin !== 'chat' && origin !== 'manual')) return
  await noteLead(
    projectTeam(projectId),
    `an Auto run${stageWhere({ projectId, task })}`,
    [],
    undefined,
    WHERE[origin],
  )
}

/**
 * The Review view follows the newest review or merge agent of the worktree it shows, without
 * opening its dock. Launches in background worktrees leave its selection alone.
 */
function showReviewAgent(projectId: string, task: string | null, sid: string) {
  const current = useStore.getState()
  if (current.project?.id !== projectId || current.activeTask !== task) return
  useStore.setState((s) => ({
    reviewAgents: {
      ...s.reviewAgents,
      [projectId]: { sid, hidden: s.reviewAgents[projectId]?.hidden ?? true },
    },
  }))
}

/**
 * Record a planner started outside Chat's composer (the Plan view, a terminal's Start, scan
 * findings, a story's Plan), so its worktree's chat, strip and lead see planning begin like any
 * other stage. A project draft has no worktree chat. Recording never fails the start.
 */
export function recordPlannerStart(
  projectId: string | undefined,
  task: string | null | undefined,
  terminalId: string,
  requestId?: string,
  details: Pick<StageLaunch, 'text' | 'atMs'> & { origin?: 'chat' | 'manual' } = {},
) {
  const state = useStore.getState()
  const project = projectId ?? state.project?.id
  const raw = task === undefined ? state.activeTask : task
  if (!project || raw === PROJECT_DRAFT) return
  // A main-worktree planner's session task names the project folder's chat.
  const worktree = plannerChatTask(raw)
  return recordStageLaunch({
    projectId: project,
    task: worktree,
    // Where the user clicked, which callers capture before the launch's awaits.
    origin: details.origin ?? (state.chatMode ? 'chat' : 'manual'),
    action: 'plan',
    launched: [{ sessionId: plannerSessionId(terminalId, project, worktree), requestId }],
    from: 'by starting a planner',
    text: details.text,
    atMs: details.atMs,
  }).catch(() => {})
}

export { refuseWhileAutoRuns } from './workBlocker'
