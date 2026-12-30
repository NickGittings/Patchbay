import {
  SET_AUTO_STAGE,
  SKIP_AUTO_STAGE,
  RETRY_AUTO,
  SCHEDULE_AUTO_RESUME,
  CANCEL_AUTO_RESUME,
  SET_AUTO_USAGE_RESUME,
} from '../types'
import { AUTO_CONTROL } from './simple'
import { projectStateOf, workspaceOf } from '../store'
import type { ChatTeam } from './chatTeams'
import { leadAutoControl } from './chatWork'
import {
  controlPendingStart,
  pendingStartCommand,
  pendingStartInTask,
  pendingStartRequest,
  savedAutoRun,
  savedFollow,
} from './leadAuto'
import { autonomousRedirect, controlOptions } from './leadAutoCatalog'
import {
  canOverrideValidation,
  finished,
  overrideMessage,
  REDIRECT_STAGES,
  STAGE_LABELS,
} from './autoSettings'
import {
  autoRun,
  redirectAuto,
  resumeAuto,
  resumeAutoWithAgent,
  scheduleAutoResume,
  cancelAutoResume,
  setAutoUsageResume,
  skipStage,
  autoStopping,
} from './auto'
import { logAutoChange } from './simpleActions'
import { verifyLeadConsent } from './leadConsent'

type Request = NonNullable<ChatTeam['requests']>[number]

export function requireInstruction(
  team: ChatTeam,
  instruction: unknown,
  actionLabel = 'A stage change',
) {
  return verifyLeadConsent(team, instruction, actionLabel)
}

export async function applyLeadControl(team: ChatTeam, task: string | null, request: Request) {
  const { action, settings } = request
  const { projectId } = team
  const state = projectStateOf(projectId)
  const run = state && workspaceOf(state, task).auto
  const command = pendingStartCommand(action, settings)
  if (settings.request != null) {
    const start = team.requests?.find((r) => r.id === settings.request && r.action === 'startAuto')
    const owner = savedFollow(start?.follow)?.ownershipId ?? savedAutoRun(start?.result)?.runId
    if (!owner) {
      const pending =
        command && typeof settings.request === 'string'
          ? pendingStartRequest(team, settings.request)
          : null
      if (pending && command) return controlPendingStart(team, pending, command)
    }
    if (!owner || !run || (owner !== run.ownershipId && owner !== run.runId))
      throw new Error('The original Auto run was replaced or is unavailable. Inspect agent team.')
  }
  if (settings.runId !== undefined && settings.runId !== run?.runId)
    throw new Error('Auto changed. Check the current runId.')
  if (command) {
    if (settings.request == null && settings.runId == null && (!run || finished(run.status))) {
      const pending = pendingStartInTask(team, task)
      if (pending) return controlPendingStart(team, pending, command)
    }
    return leadAutoControl(projectId, task, command)
  }
  if (!run || settings.runId !== run.runId || run.stopPending || autoStopping(projectId, task))
    throw new Error('Check the current Auto run and wait for any Stop to finish.')
  const options = controlOptions(run)
  const unavailable = () =>
    new Error(
      action +
        ' is unavailable while Auto is ' +
        run.status +
        ' at ' +
        STAGE_LABELS[run.stage] +
        '. ' +
        (run.reason ?? ''),
    )
  let text: string
  let cited: string | undefined
  switch (action) {
    case SET_AUTO_STAGE: {
      const stage = REDIRECT_STAGES.find((s) => s === settings.stage)
      if (!stage) throw new Error('Choose a supported Auto stage')
      let consent: ReturnType<typeof verifyLeadConsent> | undefined
      const check = () => {
        if (settings.autonomous === true) {
          if (!autonomousRedirect(run))
            throw new Error('Autonomous stage changes are disabled for this run.')
        } else consent = requireInstruction(team, settings.instruction, 'Changing an Auto stage')
      }
      check()
      await redirectAuto(
        projectId,
        task,
        run,
        stage,
        'lead',
        typeof settings.reason === 'string' ? settings.reason.slice(0, 300) : '',
        check,
        consent?.cited,
      )
      return 'Auto moved to ' + STAGE_LABELS[stage] + '.'
    }
    case SKIP_AUTO_STAGE:
      cited = requireInstruction(team, settings.instruction, 'Skipping an Auto stage').cited
      if (!options.skipAutoStage) throw unavailable()
      await skipStage(projectId, task, 'lead', run, cited)
      text = canOverrideValidation(run)
        ? overrideMessage(run)
        : 'Skipped ' + STAGE_LABELS[run.stage]
      break
    case RETRY_AUTO:
      if (!options.retryAuto) throw unavailable()
      await resumeAuto(projectId, task)
      text = 'Retried Auto'
      break
    case 'resumeAuto':
      if (!options.changeAgent || typeof settings.device !== 'string') throw unavailable()
      await resumeAutoWithAgent(projectId, task, settings.device)
      text = 'Resumed Auto with ' + settings.device
      break
    case SCHEDULE_AUTO_RESUME:
      if (!options.scheduleAutoResume || typeof settings.atMs !== 'number') throw unavailable()
      scheduleAutoResume(projectId, task, settings.atMs)
      text =
        'Scheduled Auto for ' +
        new Date(settings.atMs).toLocaleString(undefined, { timeZoneName: 'short' }) +
        '. Keep Patchbay open and this worktree active or enabled for background work.'
      break
    case CANCEL_AUTO_RESUME:
      if (!options.cancelAutoResume) throw unavailable()
      cancelAutoResume(projectId, task)
      text = 'Canceled the scheduled resume'
      break
    case SET_AUTO_USAGE_RESUME:
      if (!options.setAutoUsageResume || typeof settings.enabled !== 'boolean') throw unavailable()
      setAutoUsageResume(projectId, task, settings.enabled)
      text = (settings.enabled ? 'Enabled' : 'Disabled') + ' resume on usage reset'
      break
    default:
      throw new Error('Unknown Auto control')
  }
  const next = autoRun(projectId, task)
  if (!next || (next.ownershipId ?? next.runId) !== (run.ownershipId ?? run.runId))
    throw new Error('Auto was replaced. Check the current run.')
  if (action === SKIP_AUTO_STAGE && next.stage === run.stage)
    throw new Error('Auto changed before the stage could be skipped.')
  if (
    ['resumeAuto', RETRY_AUTO, SKIP_AUTO_STAGE].includes(action) &&
    !['running', 'waitingOnYou', 'done'].includes(next.status)
  )
    throw new Error(next.reason ?? 'Auto has not continued.')
  logAutoChange(projectId, task, next.stage, AUTO_CONTROL, 'lead', 'Lead · ' + text, cited)
  return text
}
