import { useStore } from '../store'
import type { AutoRun, SessionState } from '../types'
import { autoRun, pauseAuto, PAUSED_BY_LEAD, resumeAuto, stopAuto } from './auto'
import { canContinueAuto, STATUS_LABELS } from './autoSettings'
import { sameAutoRun } from './autoState'
import {
  controlTeam,
  readChatTeams,
  teamFor,
  UNSETTLED_REQUESTS,
  useChatTeams,
  type ChatTeam,
} from './chatTeams'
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

export function workSelection(command: WorkCommand, team?: ChatTeam, auto?: AutoRun | null) {
  return {
    team:
      team &&
      (command === 'pause'
        ? team.state === 'running'
        : command === 'continue'
          ? ['paused', 'stopped'].includes(team.state)
          : ['running', 'paused'].includes(team.state))
        ? team
        : undefined,
    auto:
      auto &&
      (command === 'pause'
        ? ['running', 'waitingOnYou'].includes(auto.status)
        : command === 'continue'
          ? canContinueAuto(auto)
          : !['done', 'stopped'].includes(auto.status))
        ? auto
        : undefined,
  }
}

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
    .find((j) => j.state === 'failed')
  if (failed)
    return new WorkBlocker(`Retry ${failed.terminal.name} before continuing Chat coordination.`, {
      kind: 'failedWorker',
      assignment: failed.id,
      name: failed.terminal.name,
      target: { projectId: team.projectId, task: team.task },
    })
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

type Selection = ReturnType<typeof workSelection>
export type WorkOutcome = { target: string; result: string | Error }

const SUCCESS = { pause: 'paused', continue: 'continued', stop: 'stopped' }

/** Run only the captured targets. Every target reports independently, including a stale one. */
export async function applyWorkSelection(
  command: WorkCommand,
  selected: Selection,
  operations: { team: (team: ChatTeam) => Promise<void>; auto: (auto: AutoRun) => Promise<void> },
): Promise<WorkOutcome[]> {
  const outcomes: WorkOutcome[] = []
  const apply = async (target: string, action: () => Promise<void>) => {
    try {
      await action()
      outcomes.push({ target, result: SUCCESS[command] })
    } catch (error) {
      outcomes.push({ target, result: workError(error) })
    }
  }
  // For Pause and Stop, settle Auto first. A subsequent Chat continuation can then take ownership.
  // For Continue, attempt Chat before Auto reacquires the worktree.
  const auto = selected.auto && (() => apply('Auto', () => operations.auto(selected.auto!)))
  if (command !== 'continue' && auto) await auto()
  if (selected.team) await apply('Chat coordination', () => operations.team(selected.team!))
  if (command === 'continue' && auto) await auto()
  return outcomes
}

export async function controlWork(
  command: WorkCommand,
  target: WorkTarget,
  tree: string | undefined,
  selection: Selection,
) {
  const { projectId, task } = target
  const checkWorktree = () => {
    const current = useStore.getState()
    if (
      !tree ||
      current.project?.id !== projectId ||
      current.activeTask !== task ||
      worktreeIdentity(target) !== tree
    )
      throw new Error('The worktree changed. Open the intended worktree and try again.')
    return current
  }
  return applyWorkSelection(command, selection, {
    team: async (expected) => {
      checkWorktree()
      const changed = () =>
        new WorkBlocker('Chat coordination changed. Refresh lead state and try again.', {
          kind: 'refreshLead',
          projectId,
        })
      const live = (await readChatTeams(projectId)).find((team) => team.task === task)
      checkWorktree()
      if (!live || !sameTeam(expected, live) || !sameTeam(expected, teamFor(projectId, task)))
        throw changed()
      if (command === 'continue') await continueTeam(live)
      else await controlTeam(live, { kind: command })
    },
    auto: async (expected) => {
      checkWorktree()
      const current = autoRun(projectId, task)
      const open = { kind: 'auto' as const, target }
      if (!sameAutoRun(expected, current))
        throw new WorkBlocker('The Auto run changed. Review its current state.', open)
      try {
        if (command === 'stop') await stopAuto(projectId, task, expected)
        else if (command === 'pause')
          await pauseAuto(projectId, task, undefined, undefined, { reportFailure: true })
        else {
          await resumeAuto(projectId, task)
          const next = autoRun(projectId, task)
          if (!next || !['running', 'waitingOnYou', 'done'].includes(next.status))
            throw Error(next?.reason ?? 'Auto has not resumed. Check the run and try again.')
        }
      } catch (error) {
        throw new WorkBlocker(workError(error).message, open)
      }
      void recordAutoControl(projectId, task, AUTO_CONTROLS[command], expected, 'chat')
    },
  })
}

/** The selection a team-only command controls: the power toggle never touches Auto. */
export const teamSelection = (command: WorkCommand, team: ChatTeam) => ({
  ...workSelection(command, team),
  auto: undefined,
})
export type TeamSelection = ReturnType<typeof teamSelection>

/**
 * The agent team's power toggle: on while the team runs (a click pauses), off while it is paused
 * or stopped (a click continues or starts it). Undefined when no click applies, such as a
 * complete team. It controls the team only (`teamSelection`); Auto has its own toggle.
 */
export function coordinationToggle(team: ChatTeam | undefined, restartNotice: boolean) {
  if (team?.state === 'running')
    return { on: true, command: 'pause' as const, label: 'Agent team on. Click to pause it.' }
  if (team?.state === 'paused')
    return {
      on: false,
      command: 'continue' as const,
      label: restartNotice
        ? 'Agent team paused after restart. Click to continue.'
        : 'Agent team paused. Click to continue.',
    }
  if (team?.state === 'stopped')
    return { on: false, command: 'continue' as const, label: 'Agent team stopped. Click to start.' }
  return undefined
}

/** The selection an Auto-only command controls: Auto's toggle never touches the team. */
export const autoSelection = (command: WorkCommand, auto: AutoRun | null | undefined) => ({
  team: undefined,
  auto: workSelection(command, undefined, auto).auto,
})

/**
 * The focused worktree's Auto toggle: on while its run works or waits on the user (a click
 * pauses), off while paused or failed (a click continues it, the one rule `canContinueAuto`), and
 * off with no run to control (no run, or one done or stopped), when a click hands off to Auto.
 */
export function autoToggle(auto: AutoRun | null | undefined): {
  on: boolean
  text: string
  label: string
  command: 'pause' | 'continue' | 'handoff'
} {
  if (!auto || auto.status === 'done' || auto.status === 'stopped')
    return {
      on: false,
      text: 'Auto off',
      label: 'Auto is off. Click to hand off to Auto.',
      command: 'handoff',
    }
  if (workSelection('pause', undefined, auto).auto)
    return {
      on: true,
      text: auto.status === 'waitingOnYou' ? 'Auto waiting' : 'Auto on',
      label:
        auto.status === 'waitingOnYou'
          ? 'Auto is waiting on you. Click to pause it.'
          : 'Auto is running. Click to pause it.',
      command: 'pause',
    }
  // Paused, or failed for the user to retry: `canContinueAuto` admits both.
  return auto.status === 'failed'
    ? {
        on: false,
        text: 'Auto failed',
        label: 'Auto failed. Click to continue it.',
        command: 'continue',
      }
    : {
        on: false,
        text: 'Auto paused',
        label: 'Auto is paused. Click to continue.',
        command: 'continue',
      }
}

/**
 * Continue a paused or stopped team as Continue work does: its checks first, and a refusal names
 * what holds the worktree.
 */
async function continueTeam(live: ChatTeam) {
  const { projectId, task } = live
  const blocker = teamResumeBlocker(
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
      .filter((r) => STAGE_ACTIONS.includes(r.action) && UNSETTLED_REQUESTS.includes(r.state))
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
  return `No Chat coordination or Auto run ${activity[command]} in ${worktreeLabel(target)}.`
}

const LEAD_DONE = { pause: 'paused', continue: 'resumed', stop: 'stopped' }
const AUTO_CONTROLS: Record<WorkCommand, AutoControl> = {
  pause: 'pauseAuto',
  continue: 'resumeAuto',
  stop: 'stopAuto',
}

/**
 * The lead's pauseAuto, resumeAuto and stopAuto: the same guarded calls as the user's Pause,
 * Continue and Stop work (a status check first, Stop waiting for the run's agents), credited to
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
      : !!workSelection(command, undefined, run).auto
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
