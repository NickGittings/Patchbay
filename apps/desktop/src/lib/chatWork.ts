import { useStore } from '../store'
import type { SessionState } from '../types'
import { autoRun, pauseAuto, PAUSED_BY_LEAD, resumeAuto, stopAuto } from './auto'
import { canContinueAuto, STATUS_LABELS } from './autoSettings'
import {
  controlTeam,
  PENDING_REQUESTS,
  readChatTeams,
  teamFor,
  UNSETTLED_REQUESTS,
  useChatTeams,
  type ChatTeam,
} from './chatTeams'
import { needsConfirmation } from './leadConfirm'
import { LEAD_STAGE_ACTIONS } from './leadStageRun'
import type { ProviderRun } from './orchestration'
import { recordAutoControl, type AutoControl } from './stageRecord'
import {
  autoBlocker,
  WorkBlocker,
  workError,
  worktreeLabel,
  worktreeIdentity,
  type WorkTarget,
} from './workBlocker'

export type WorkCommand = 'pause' | 'continue' | 'stop'

export function teamResumeBlocker(team: ChatTeam, runs: ProviderRun[], session?: SessionState) {
  const refresh = { kind: 'refreshLead' as const, projectId: team.projectId }
  if (session?.generation !== undefined && session.generation !== team.lead.generation)
    return new WorkBlocker(
      'The lead’s session changed. Refresh lead state before continuing.',
      refresh,
    )
  if (team.reset?.phase === 'launching')
    return new WorkBlocker(
      'The lead replacement is still starting. Refresh lead state once it settles.',
      refresh,
    )
  const failed = runs
    .filter((r) => r.chatTeam === team.id && r.state === 'paused')
    .flatMap((r) => r.jobs)
    .find((j) => j.state === 'failed' && !j.discarded)
  if (failed)
    return new WorkBlocker(
      `Helper job ${failed.id} (${failed.terminal.name}) failed. Retry or discard it before continuing Chat coordination.`,
      {
        kind: 'failedWorker',
        assignment: failed.id,
        name: failed.terminal.name,
        target: { projectId: team.projectId, task: team.task },
      },
    )
}

/**
 * Additional safety checks before auto-resuming a team paused after restart: uncertain deliveries
 * or requests and failed lead replacements need the user to inspect them before resuming.
 */
export function teamAutoResumeBlocker(team: ChatTeam, runs: ProviderRun[], session?: SessionState) {
  const base = teamResumeBlocker(team, runs, session)
  if (base) return base
  const refresh = { kind: 'refreshLead' as const, projectId: team.projectId }
  if (team.reset?.phase === 'failed')
    return new WorkBlocker(
      team.reset.error ||
        'The lead replacement was interrupted. Inspect the team before continuing.',
      refresh,
    )
  if ((team.messages ?? []).some((m) => m.state === 'uncertain'))
    return new WorkBlocker(
      'A message delivery could not be confirmed after restart. Inspect the terminal before continuing.',
      refresh,
    )
  if ((team.requests ?? []).some((r) => r.state === 'uncertain'))
    return new WorkBlocker(
      'A lead request could not be confirmed after restart. Check active agents before continuing.',
      refresh,
    )
}

export function sameTeam(expected: ChatTeam, current?: ChatTeam) {
  return (
    current?.id === expected.id &&
    current.state === expected.state &&
    current.target === expected.target &&
    current.lead.sessionId === expected.lead.sessionId &&
    current.lead.generation === expected.lead.generation &&
    current.reset?.id === expected.reset?.id &&
    current.reset?.phase === expected.reset?.phase
  )
}

export type WorkOutcome = { target: string; result: string | Error }

const SUCCESS = { pause: 'paused', continue: 'continued', stop: 'stopped' }

/** Pause, continue or stop the captured team. The outcome says what happened, or why nothing did. */
export async function controlWork(
  command: WorkCommand,
  target: WorkTarget,
  tree: string | undefined,
  expected: ChatTeam,
): Promise<WorkOutcome> {
  const { projectId, task } = target
  // The team belongs to the conversation, not the focus: moving the focus to another worktree
  // mid-command is fine, but the project or the target worktree itself changing is not.
  const checkWorktree = () => {
    const current = useStore.getState()
    if (!tree || current.project?.id !== projectId || worktreeIdentity(target) !== tree)
      throw new Error('The worktree changed. Check it and try again.')
  }
  const apply = async () => {
    checkWorktree()
    const live = (await readChatTeams(projectId)).find((team) => team.task === task)
    checkWorktree()
    if (!live || !sameTeam(expected, live) || !sameTeam(expected, teamFor(projectId, task)))
      throw new WorkBlocker('Chat coordination changed. Refresh lead state and try again.', {
        kind: 'refreshLead',
        projectId,
      })
    if (command === 'continue') await continueTeam(live)
    else await controlTeam(live, { kind: command })
  }
  try {
    await apply()
    return { target: 'Chat coordination', result: SUCCESS[command] }
  } catch (error) {
    return { target: 'Chat coordination', result: workError(error) }
  }
}

/**
 * Continue a paused or stopped team as Continue work does: its checks first, and a refusal names
 * what holds the worktree.
 */
export async function continueTeam(
  live: ChatTeam,
  blockerCheck: typeof teamResumeBlocker = teamResumeBlocker,
) {
  const { projectId, task } = live
  const blocker = blockerCheck(
    live,
    useChatTeams.getState().runs[projectId] ?? [],
    useStore.getState().sessions[live.lead.sessionId],
  )
  if (blocker) throw blocker
  try {
    return await controlTeam(live, { kind: 'resume' })
  } catch (error) {
    const held = autoBlocker(projectId, task)
    if (held) throw new WorkBlocker(`${workError(error).message}\n${held.message}`, held.recovery)
    throw new WorkBlocker(
      `${workError(error).message} Refresh lead state and retry Continue work.`,
      {
        kind: 'refreshLead',
        projectId,
      },
    )
  }
}

/** Lead requests left over when work paused or stopped, waiting for the user. */
export const heldRequests = (team?: ChatTeam) =>
  (team?.requests ?? []).filter((request) => request.state === 'held')

/** Mirrors core `WorkflowAction::is_stage`: one at a time in each worktree. */
const STAGE_ACTIONS: readonly string[] = [
  ...LEAD_STAGE_ACTIONS,
  'startReview',
  'startCouncilReview',
]
const STAGE_BLOCKED = 'another stage is under way in its worktree. Resume it once that finishes.'

/**
 * Which of the chosen held requests can queue now. Mirrors core `ReleaseHeld`: one stage at a time
 * in each worktree, counting stages already under way and those released before it.
 */
export function releasableHeld(team: ChatTeam, ids: string[]) {
  const where = (settings: Record<string, unknown>) =>
    typeof settings.worktree === 'string' ? settings.worktree : team.task
  const busy = new Set(
    (team.requests ?? [])
      .filter(
        (r) =>
          STAGE_ACTIONS.includes(r.action) &&
          UNSETTLED_REQUESTS.includes(r.state) &&
          !(needsConfirmation(r) && PENDING_REQUESTS.includes(r.state)),
      )
      .map((r) => where(r.settings)),
  )
  const ready: string[] = []
  const blocked: string[] = []
  for (const request of heldRequests(team).filter((r) => ids.includes(r.id))) {
    if (!STAGE_ACTIONS.includes(request.action)) ready.push(request.id)
    else if (busy.has(where(request.settings))) blocked.push(request.id)
    else {
      busy.add(where(request.settings))
      ready.push(request.id)
    }
  }
  return { ready, blocked }
}

/**
 * Run held requests the user chose. Those that can't queue yet (another stage in their worktree)
 * stay held, and nothing continues when none can. Work continues first if it isn't running (the
 * same checks as Continue work), then the requests queue again.
 */
export async function resumeHeld(team: ChatTeam, ids: string[]) {
  let live = (await readChatTeams(team.projectId)).find((t) => t.id === team.id)
  if (!live) throw new Error('Chat coordination changed. Refresh lead state and try again.')
  const { ready, blocked } = releasableHeld(live, ids)
  if (!ready.length) {
    if (blocked.length) throw new Error(`Not resumed: ${STAGE_BLOCKED}`)
    throw new Error('That leftover work is no longer held.')
  }
  const continuing = live.state !== 'running'
  if (continuing) {
    if (!sameTeam(team, live))
      throw new WorkBlocker('Chat coordination changed. Refresh lead state and try again.', {
        kind: 'refreshLead',
        projectId: team.projectId,
      })
    live = await continueTeam(live)
  }
  try {
    await controlTeam(live, { kind: 'releaseHeld', ids: ready })
  } catch (error) {
    const held = `the leftover work stays held: ${workError(error).message}`
    throw new Error(continuing ? `Work continued, but ${held}` : `Not resumed: ${held}`)
  }
  if (blocked.length)
    throw new Error(
      `${blocked.length === 1 ? 'One request stays' : `${blocked.length} requests stay`} held: ${STAGE_BLOCKED}`,
    )
}

/** Drop held requests the user doesn't want; the lead hears with its next message. */
export const discardHeld = (team: ChatTeam, ids: string[]) =>
  controlTeam(team, { kind: 'discardHeld', ids })

export function unavailableWork(command: WorkCommand, target: WorkTarget) {
  const activity = { pause: 'is running', continue: 'can continue', stop: 'can be stopped' }
  return `No Chat coordination ${activity[command]} in ${worktreeLabel(target)}.`
}

const LEAD_DONE = { pause: 'paused', continue: 'resumed', stop: 'stopped' }
const AUTO_CONTROLS: Record<WorkCommand, AutoControl> = {
  pause: 'pauseAuto',
  continue: 'resumeAuto',
  stop: 'stopAuto',
}

/**
 * The lead's pauseAuto, resumeAuto and stopAuto: the same guarded calls as the Auto panel's Pause,
 * Resume and Stop (a status check first, Stop waiting for the run's agents), credited to
 * the lead, and never a resume while a Stop is still pending. Resolves with what happened for the
 * lead; rejects with why nothing changed.
 */
export async function leadAutoControl(
  projectId: string,
  task: string | null,
  command: WorkCommand,
) {
  const where = worktreeLabel({ projectId, task })
  const run = autoRun(projectId, task)
  if (!run) throw new Error(`No Auto run in ${where}.`)
  const allowed =
    command === 'continue'
      ? canContinueAuto(run, 'lead')
      : command === 'pause'
        ? ['running', 'waitingOnYou'].includes(run.status)
        : !['done', 'stopped'].includes(run.status)
  if (!allowed)
    throw new Error(
      `Auto in ${where} is ${STATUS_LABELS[run.status].toLowerCase()}${
        run.stopPending ? ' and still stopping' : ''
      }, so it can't be ${LEAD_DONE[command]}.`,
    )
  if (command === 'stop') await stopAuto(projectId, task, run, { by: 'lead' })
  else if (command === 'pause')
    await pauseAuto(projectId, task, PAUSED_BY_LEAD, 'lead', { reportFailure: true })
  else {
    await resumeAuto(projectId, task)
    const next = autoRun(projectId, task)
    if (!next || !['running', 'waitingOnYou', 'done'].includes(next.status))
      throw new Error(next?.reason ?? `Auto in ${where} has not resumed.`)
  }
  void recordAutoControl(projectId, task, AUTO_CONTROLS[command], run, 'lead')
  return `Auto in ${where} ${LEAD_DONE[command]}.`
}
