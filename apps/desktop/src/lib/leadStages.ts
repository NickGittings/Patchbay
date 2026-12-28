import { confirmationKey, needsConfirmation, useLeadConfirm } from './leadConfirm'
import { flushFixSelection, selectionSummary } from './fixSelection'
import { projectOf, projectStateOf, useStore } from '../store'
import { PLAN_SCOPE, plannerSessionId, type MergeRequest } from '../types'
import { assigned, roleDevice } from './agentRoles'
import { rejectionText } from './agentModels'
import { controlTeam, readChatTeams, type ChatTeam } from './chatTeams'
import { verifyLeadConsent } from './leadConsent'
import { resolveStageAgent } from './leadStageAgents'
import { chooseFix, continueReview } from './fixOwner'
import { plannerDevice } from './plan'
import { AUTO_CONTROL } from './simple'
import { logSimple } from './simpleActions'
import {
  gitBranches,
  gitWorktrees,
  mergeOutcome,
  mergeSourceChanges,
  planRead,
  reviewFixSelectionRead,
  reviewRead,
  terminalSnapshot,
  terminalStop,
} from './ipc'
import { savedStage, type StageRun } from './leadStageRun'
import { stageWhere } from './worktreeLabel'
import { implementPlannerPlan, type HandoffTarget } from './planHandoff'
import { agentTurnEnded, waitingOnBackground } from './review'
import { fixReviewFindings } from './reviewHandoff'
import {
  defaultMergeDestination,
  mergeDestinationRunning,
  reviewWorktreeBusy,
  startMerge,
} from './reviewAgents'
import { startTerminal } from './sessions'
import { planningAgent, requireMergeReadiness, taskOfWorktree } from './launchStage'
import { MergeNotReady, fixRefusal, reviewRecordForFix } from './reviewGate'
import {
  recordStageLaunch,
  refuseWhileAutoRuns,
  type LaunchedAgent,
  type StageAction,
} from './stageRecord'

type Workflow = NonNullable<ChatTeam['requests']>[number]
interface LaunchedStage {
  sessionId: string
  requestId?: string
  merge?: StageRun['merge']
  agentLabel?: string
  cited?: string
}

// The lead's requests run in the background, so each stage names the team's worktree rather than
// the one on screen, and launches under the team that owns it.
const target = (team: ChatTeam): HandoffTarget => ({
  projectId: team.projectId,
  task: team.task,
  chatTeam: team.id,
})
const STAGE_NAMES: Record<string, string> = {
  startPlan: 'Plan',
  startBuild: 'Build',
  startFix: 'Fix',
  startMerge: 'Merge',
}
const stageName = (request: Workflow) => STAGE_NAMES[request.action]
const strings = (value: unknown) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? (value as string[])
    : undefined

// The lead's workflow tells it about its own stages, and it keeps earlier agents to investigate.
const recordLead = (
  team: ChatTeam,
  action: StageAction,
  launched: LaunchedAgent,
  request?: MergeRequest,
  asked: { goal?: string; components?: string[] } = {},
) =>
  recordStageLaunch({
    projectId: team.projectId,
    task: team.task,
    origin: 'lead',
    action,
    launched: [launched],
    ...(request ? { request } : {}),
    ...asked,
  })

async function startLeadPlan(team: ChatTeam, request: Workflow): Promise<LaunchedStage> {
  const { goal, story: storyId } = request.settings
  const stories = typeof storyId === 'string' ? await import('./stories') : undefined
  const story =
    stories && typeof storyId === 'string'
      ? await stories.findStory(team.projectId, storyId)
      : undefined
  if (!story && (typeof goal !== 'string' || !goal.trim())) throw new Error('Say what to plan')
  const { sessions } = useStore.getState()
  const resolved = resolveStageAgent('plan', request.settings)
  const device = resolved.device
  const sessionId = plannerSessionId(device.id, team.projectId, team.task)
  // Starting over would replace a conversation someone may still be using.
  if (sessions[sessionId]?.running)
    throw new Error('A planner is already running in this worktree. Ask the user how to proceed.')
  const components = leadComponents(team, request.settings.components)
  // The story's own components unless the lead named some.
  const scope =
    components ??
    (stories && story
      ? stories.storyComponents(projectStateOf(team.projectId)?.stories ?? [], story)
      : undefined)
  const requestId =
    stories && story
      ? // The same briefing and status as the board's Plan, in the team's worktree.
        await stories.launchStoryPlanner(
          team.projectId,
          team.task,
          device.id,
          story,
          scope,
          typeof goal === 'string' ? goal : undefined,
          resolved.modelOverride,
        )
      : await startTerminal(PLAN_SCOPE, device.id, team.task, team.projectId, {
          kickoff: { kind: 'planRequest' },
          planRequest: goal as string,
          components: scope,
          ...(resolved.modelOverride ? { modelOverride: resolved.modelOverride } : {}),
        })
  const launched = { sessionId, requestId }
  await recordLead(team, 'plan', launched, undefined, {
    ...(typeof goal === 'string' && goal.trim() ? { goal } : {}),
    ...(scope?.length ? { components: scope } : {}),
  })
  return { ...launched, agentLabel: resolved.label }
}

/**
 * The map components a lead named for its planner, without ones no longer on the map. None left
 * (or none named) keeps the worktree's highlighted components, or the story's.
 */
function leadComponents(team: ChatTeam, named: unknown): string[] | undefined {
  const project = projectOf(team.projectId)
  const ids = (strings(named) ?? []).filter((id) => project?.components.some((c) => c.id === id))
  return ids.length ? ids : undefined
}

async function startLeadBuild(team: ChatTeam, request: Workflow): Promise<LaunchedStage> {
  const planner = planningAgent(team.projectId, team.task)
  if (!planner) throw new Error('Choose an agent for the plan role first')
  const { devices, agentRoles } = useStore.getState()
  const resolved = resolveStageAgent(
    'implement',
    request.settings,
    roleDevice(devices, agentRoles, 'implement', plannerDevice(devices, planner)),
  )
  const launched = await implementPlannerPlan(
    planner,
    undefined,
    undefined,
    'stay',
    target(team),
    undefined,
    resolved.overridden ? resolved.device : undefined,
  )
  await recordLead(team, 'implement', launched)
  return { ...launched, agentLabel: resolved.label }
}

function parseFindingNumbers(value: unknown, label: string, max: number): number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of finding numbers`)
  const out: number[] = []
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isInteger(entry) || entry < 1 || entry > max)
      throw new Error(`Invalid finding number ${String(entry)} in ${label} (expected 1–${max})`)
    if (!out.includes(entry)) out.push(entry)
  }
  return out
}

function parseFindingNotes(value: unknown, max: number): Record<number, string> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('notes must map finding numbers to text')
  const out: Record<number, string> = {}
  for (const [k, v] of Object.entries(value)) {
    const index = Number(k)
    if (!Number.isInteger(index) || index < 1 || index > max || typeof v !== 'string')
      throw new Error(`Invalid note entry for finding ${k} (expected 1–${max})`)
    out[index] = v
  }
  return out
}

async function startLeadFix(team: ChatTeam, request: Workflow): Promise<LaunchedStage> {
  const { sessionRecords, sessions, devices, agentRoles, workspaceSettings } = useStore.getState()
  if (reviewWorktreeBusy(sessionRecords, sessions, team.target))
    throw new Error('Wait for the current review to finish before fixing its findings')
  const source = (await gitWorktrees(team.projectId)).find((w) => w.path === team.target)
  const reviewer = reviewRecordForFix(sessionRecords, team.projectId, source)
  if (!reviewer) throw new Error('Review this worktree before fixing its findings')
  const loaded = source?.branch ? await reviewRead(team.projectId, source.branch) : null
  const total = loaded?.items?.length ?? 0
  const include = parseFindingNumbers(request.settings.findings, 'findings', total)
  const skip = parseFindingNumbers(request.settings.skip, 'skip', total)
  const notes = parseFindingNotes(request.settings.notes, total)
  if (source?.branch && loaded?.reviewedHead)
    await flushFixSelection(team.projectId, source.branch, loaded.reviewedHead, loaded.round)
  const existing =
    source?.branch && loaded?.reviewedHead
      ? await reviewFixSelectionRead(
          team.projectId,
          source.branch,
          loaded.reviewedHead,
          loaded.round,
        )
      : null
  let selection = existing
  if (include !== undefined || skip !== undefined || notes !== undefined) {
    if (!source?.branch || !loaded?.reviewedHead)
      throw new Error('Cannot update finding selection until the review has a reviewed commit')
    const choiceMap = new Map((existing?.findings ?? []).map((c) => [c.index, { ...c }]))
    if (include !== undefined) {
      const keep = new Set(include)
      for (let i = 1; i <= total; i++) {
        const prev = choiceMap.get(i) ?? { index: i, skip: false, note: '' }
        choiceMap.set(i, { ...prev, skip: !keep.has(i) })
      }
    }
    if (skip !== undefined) {
      for (const i of skip) {
        const prev = choiceMap.get(i) ?? { index: i, skip: false, note: '' }
        choiceMap.set(i, { ...prev, skip: true })
      }
    }
    if (notes !== undefined) {
      for (const [k, text] of Object.entries(notes)) {
        const i = Number(k)
        const prev = choiceMap.get(i) ?? { index: i, skip: false, note: '' }
        choiceMap.set(i, { ...prev, note: text })
      }
    }
    selection = {
      commit: loaded.reviewedHead,
      round: loaded.round,
      findings: [...choiceMap.values()],
      comments: existing?.comments ?? [],
    }
  }
  const { comments: commentCount, allSkippedNoComments: allSkipped } = selectionSummary(
    loaded,
    selection,
  )
  const baseRefused = loaded && fixRefusal(loaded)
  const refused = allSkipped
    ? 'All findings are skipped and there are no diff comments to fix'
    : commentCount > 0 && loaded?.reviewedHead
      ? undefined
      : baseRefused
  if (refused) throw new Error(`${refused}. Tell the user.`)
  const defaultFixDevice = chooseFix({
    anchor: reviewer,
    records: sessionRecords,
    findings: loaded,
    devices,
    continues: continueReview(workspaceSettings),
    chosen: assigned(devices, agentRoles, 'fix')[0],
  }).device
  const resolved = resolveStageAgent('fix', request.settings, defaultFixDevice)
  const launched = await fixReviewFindings(
    reviewer,
    undefined,
    undefined,
    'stay',
    target(team),
    selection && selection !== existing ? { previous: existing, next: selection } : undefined,
    resolved.overridden ? resolved.device : undefined,
  )
  await recordLead(team, 'fix', launched)
  return { ...launched, agentLabel: resolved.label }
}

export async function leadMergeBranches(team: ChatTeam, request: Workflow) {
  const [worktrees, branches] = await Promise.all([
    gitWorktrees(team.projectId),
    gitBranches(team.projectId),
  ])
  const source = worktrees.find((w) => w.path === team.target)
  if (!source?.branch) throw new Error('This worktree has no branch to merge')
  const named = request.settings.destination
  const destination =
    typeof named === 'string' && named.trim()
      ? named.trim()
      : defaultMergeDestination(source, worktrees, branches)
  if (!destination) throw new Error('Ask the user which branch to merge into')
  return { source, destination, worktrees }
}

export function mergeConsentLabel(request: Workflow): string {
  const mergeAnyway = request.settings.mergeAnyway === true
  const commitPaths = strings(request.settings.commitSource)
  const commitsSource = !!commitPaths?.length
  return mergeAnyway && commitsSource
    ? 'Merging without a clean review and committing uncommitted changes'
    : mergeAnyway
      ? 'Merging without a clean review'
      : commitsSource
        ? 'Committing uncommitted changes before merge'
        : 'Merging'
}

const MAX_COMMIT_SOURCE_JSON_BYTES = 16 * 1024
const CHANGES_PREVIEW_LIMIT = 20
const CHANGES_PREVIEW_BYTES = 2 * 1024
const utf8Encoder = new TextEncoder()
const utf8Bytes = (text: string) => utf8Encoder.encode(text).length

function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text
  const marker = '… (truncated)'
  const budget = Math.max(0, maxBytes - utf8Bytes(marker))
  let used = 0
  let end = 0
  for (const ch of text) {
    const size = utf8Bytes(ch)
    if (used + size > budget) break
    used += size
    end += ch.length
  }
  return text.slice(0, end) + marker
}

function formatSourceChangesError(prefix: string, changes: readonly string[]): string {
  const json = JSON.stringify(changes)
  if (utf8Bytes(json) <= MAX_COMMIT_SOURCE_JSON_BYTES) {
    return `${prefix} Retry with "instruction" quoting their message and exactly these as commitSource:\n${json}`
  }
  const lines: string[] = []
  let bytes = 0
  for (const entry of changes.slice(0, CHANGES_PREVIEW_LIMIT)) {
    const line = truncateUtf8(entry, CHANGES_PREVIEW_BYTES)
    const size = utf8Bytes(line) + (lines.length ? 1 : 0)
    if (lines.length && bytes + size > CHANGES_PREVIEW_BYTES) break
    lines.push(line)
    bytes += size
  }
  const remaining = changes.length - lines.length
  const suffix = remaining > 0 ? `\n… and ${remaining} more` : ''
  return `${prefix} There are ${changes.length} uncommitted changes, too many to list in a single confirmation. Tell the user to inspect git status and commit or stash them first (do not retry with a truncated commitSource):\n${lines.join('\n')}${suffix}`
}

function sameChanges(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((entry, i) => entry === b[i])
}

/**
 * Run every read-only merge check before asking for confirmation (or launching), collecting all
 * blockers together so the user doesn't approve a merge that fails on a check that was already red.
 */
export async function preflightLeadMerge(team: ChatTeam, request: Workflow) {
  const project = projectOf(team.projectId)
  if (!project) throw new Error('Project is unavailable')
  const { source, destination, worktrees } = await leadMergeBranches(team, request)
  const blockers: string[] = []
  if (source.branch === destination) blockers.push('Choose a different destination branch.')
  const target = worktrees.find((w) => w.branch === destination)
  const autoBlock = (task: string | null | undefined) => {
    try {
      refuseWhileAutoRuns(team.projectId, task)
    } catch (error) {
      blockers.push(String(error instanceof Error ? error.message : error))
    }
  }
  autoBlock(team.task)
  const targetTask = target ? taskOfWorktree(target, team.projectId) : undefined
  if (target && targetTask !== team.task) autoBlock(targetTask)
  const { sessionRecords, sessions } = useStore.getState()
  if (target && mergeDestinationRunning(sessionRecords, sessions, target.path))
    blockers.push(
      'A merge agent is already running in this destination. Ask the user how to proceed.',
    )
  const mergeAnyway = request.settings.mergeAnyway === true
  const commitPaths = strings(request.settings.commitSource)
  const commitsSource = !!commitPaths?.length
  let resolved: ReturnType<typeof resolveStageAgent> | undefined
  try {
    resolved = resolveStageAgent('merge', request.settings)
  } catch (error) {
    blockers.push(String(error instanceof Error ? error.message : error))
  }
  let expectedSourceHead: string | undefined
  if (source.branch !== destination) {
    try {
      expectedSourceHead = await requireMergeReadiness(
        team.projectId,
        source,
        destination,
        mergeAnyway,
      )
    } catch (error) {
      if (!(error instanceof MergeNotReady)) throw error
      blockers.push(
        `${error.message} Tell the user. Retry with "mergeAnyway": true and "instruction" quoting their message only if they ask to merge regardless.`,
      )
    }
  }
  const changes = await mergeSourceChanges(project, source.path, source.branch!)
  if (!commitsSource && changes.length) {
    blockers.push(
      formatSourceChangesError(
        `${source.branch} has uncommitted changes. Patchbay asks for confirmation before committing.`,
        changes,
      ),
    )
  } else if (commitsSource && !changes.length) {
    blockers.push(`${source.branch} no longer has uncommitted changes. Retry without commitSource.`)
  } else if (commitsSource && !sameChanges(commitPaths, changes)) {
    blockers.push(
      formatSourceChangesError(`The uncommitted changes in ${source.branch} changed.`, changes),
    )
  }
  if (blockers.length) throw new Error(blockers.join('\n'))
  return {
    project,
    source,
    destination,
    target,
    resolved: resolved!,
    expectedSourceHead,
    commitPaths,
  }
}

async function startLeadMerge(team: ChatTeam, request: Workflow): Promise<LaunchedStage> {
  const consentLabel = mergeConsentLabel(request)
  const confirmChoice = needsConfirmation(request)
    ? useLeadConfirm.getState().entries[confirmationKey(team, request)]
    : undefined
  const cited = confirmChoice
    ? confirmChoice.cited
    : verifyLeadConsent(team, request.settings.instruction, consentLabel).cited
  const { project, source, destination, target, resolved, expectedSourceHead, commitPaths } =
    await preflightLeadMerge(team, request)
  if (needsConfirmation(request)) {
    if (
      !confirmChoice?.confirmed ||
      confirmChoice.source !== source.branch ||
      confirmChoice.destination !== destination
    )
      throw new Error('The user must confirm this merge in Chat.')
  }
  const started = await startMerge({
    lead: true,
    project,
    source,
    destinationBranch: destination,
    expectedSourceHead,
    beforeResolve: () => {
      refuseWhileAutoRuns(team.projectId, team.task)
      if (target) refuseWhileAutoRuns(team.projectId, taskOfWorktree(target, team.projectId))
    },
    beforeLaunch: (request) => {
      refuseWhileAutoRuns(team.projectId, team.task)
      const checkout = target?.path === request.destination ? target : { path: request.destination }
      refuseWhileAutoRuns(team.projectId, taskOfWorktree(checkout, team.projectId))
    },
    device: resolved.device,
    commitSource: commitPaths ?? 'report',
  })
  if (started.kind === 'uncommitted')
    throw new Error(
      formatSourceChangesError(
        `${source.branch} has uncommitted changes. Patchbay asks for confirmation before committing.`,
        started.changes,
      ),
    )
  if (started.kind !== 'started') throw new Error('The merge did not start')
  logSimple(team.projectId, null, {
    kind: 'action',
    action: AUTO_CONTROL,
    stage: 'merge',
    origin: 'lead',
    text: `${consentLabel} (${source.branch} → ${destination})`,
    cited,
  })
  const { request: merge, sessionId: sid, requestId } = started
  await recordLead(team, 'merge', { sessionId: sid, requestId }, merge)
  return {
    sessionId: sid,
    requestId,
    merge,
    agentLabel: resolved.label,
    ...(cited ? { cited } : {}),
  }
}

function launchStage(team: ChatTeam, request: Workflow) {
  if (request.action === 'startPlan') return startLeadPlan(team, request)
  if (request.action === 'startMerge') return startLeadMerge(team, request)
  return request.action === 'startBuild'
    ? startLeadBuild(team, request)
    : startLeadFix(team, request)
}

/** Launch a claimed stage. It stays active until `settleLeadStage` sees its agent finish. */
export async function startLeadStage(team: ChatTeam, request: Workflow) {
  // Auto's agents own the worktree while its run goes on, for the lead as for the user. Planning
  // touches no code, so it may go ahead, as it does from Chat and the Plan view.
  if (request.action !== 'startPlan') refuseWhileAutoRuns(team.projectId, team.task)
  const startedMs = Date.now()
  const launched = await launchStage(team, request)
  const using = launched.agentLabel ? ` (${launched.agentLabel})` : ''
  const citedNote = launched.cited ? ` — user: “${launched.cited}”` : ''
  // The workflow result wakes the lead, so the agent's own finish stays passive.
  await controlTeam(team, {
    kind: 'note',
    id: launched.requestId ?? crypto.randomUUID(),
    text: `${stageName(request)} agent${using} for workflow ${request.id} started${citedNote}. Its result arrives with that workflow.`,
    sessions: [launched.sessionId],
  }).catch(() => {})
  const run: StageRun = {
    sessionId: launched.sessionId,
    startedMs,
    ...(launched.merge ? { merge: launched.merge } : {}),
    ...(launched.agentLabel ? { agentLabel: launched.agentLabel } : {}),
  }
  await controlTeam(team, {
    kind: 'requestState',
    id: request.id,
    state: 'running',
    result: JSON.stringify(run),
  }).catch(async (error) => {
    // A merge that finished the task while launching completes its request first.
    if (!String(error).includes('Request already claimed or finished')) throw error
    // Stop work during the launch failed the request: the agent it started stops too. Only a
    // request seen completed keeps its agent, so a failed read still stops it.
    const fresh = (await readChatTeams(team.projectId).catch(() => []))
      .find((t) => t.id === team.id)
      ?.requests?.find((r) => r.id === request.id)
    if (fresh?.state !== 'completed') await terminalStop(launched.sessionId)
  })
}

const LIMITED =
  'stopped at its usage limit before finishing. Its changes are kept in the worktree. Patchbay shows the user the limit and any backup agent they can continue with: tell them, and don’t start a replacement unless they ask.'
type Finish = (state: 'completed' | 'failed', result: string, passive?: boolean) => Promise<unknown>

/**
 * Where the lead reads a worktree's plan. Its `PATCHBAY_PLAN_FILE` names the project folder's
 * plan; each worktree's plan sits beside it, named after its task id.
 */
export function leadPlanFile(task: string | null) {
  return task
    ? `${task}.md beside the file named by PATCHBAY_PLAN_FILE`
    : 'the file named by PATCHBAY_PLAN_FILE'
}

/** `pending`: the agent still has background work, so only a saved plan settles the stage. */
async function settlePlan(
  team: ChatTeam,
  run: StageRun,
  finish: Finish,
  closed?: string,
  pending = false,
) {
  const plan = await planRead(team.projectId, team.task ?? undefined).catch(() => null)
  if (plan?.text.trim() && (plan.savedMs ?? 0) >= run.startedMs)
    return finish(
      'completed',
      `Plan saved. Read it from ${leadPlanFile(team.task)} and summarize it for the user. Do not build it unless asked.`,
    )
  if (pending) return
  return finish(
    'failed',
    closed
      ? `Plan agent closed by the lead before saving a plan: ${closed}.`
      : 'Plan agent stopped without saving a plan. It may be waiting on a question in its terminal.',
  )
}

/** `pending`: the agent still has background work, so only a finished merge settles the stage. */
async function settleMerge(
  team: ChatTeam,
  run: StageRun,
  finish: Finish,
  closed?: string,
  pending = false,
) {
  const why = closed ? ` The lead closed its agent: ${closed}.` : ''
  const project = projectOf(team.projectId)
  if (!project || !run.merge)
    return pending
      ? undefined
      : finish('failed', `Merge agent stopped, but its merge can no longer be checked.${why}`)
  const outcome = await mergeOutcome(project, run.merge).catch(() => null)
  const into = run.merge.destinationBranch
  // A lead turn would count as new work after the merge, so the lead hears of it with its next
  // message; the stage strip shows it meanwhile.
  if (outcome === 'merged' || outcome === 'alreadyIntegrated')
    return finish('completed', `${run.merge.sourceBranch} is merged into ${into}.`, true)
  if (pending) return
  return finish(
    'failed',
    outcome
      ? `Merge into ${into} did not complete (${outcome}).${why} Tell the user.`
      : `Merge agent stopped, but the merge into ${into} could not be confirmed.${why} Tell the user.`,
  )
}

/**
 * Report a running stage once its agent ended a turn, exited or no longer exists. A turn that left
 * background work running settles only a plan or merge whose result exists. `closed` is why
 * the lead closed its agent, which has stopped even if the store doesn't show it yet. That outcome
 * is passive, because the close's own result wakes the lead.
 */
export async function settleLeadStage(team: ChatTeam, request: Workflow, closed?: string) {
  const run = savedStage(request.result)
  const name = stageName(request)
  const using = run?.agentLabel ? ` (${run.agentLabel})` : ''
  const where = stageWhere(team)
  const finish: Finish = (state, result, passive) =>
    controlTeam(team, {
      kind: 'requestState',
      id: request.id,
      state,
      result: where
        ? `${name}${using}${where}: ${result}`
        : `${using ? `${name}${using}: ` : ''}${result}`,
      ...(passive || closed ? { passive: true } : {}),
    })
  if (!run) return finish('failed', `${name} agent can no longer be tracked. Inspect the worktree.`)
  const { sessions, sessionRecords } = useStore.getState()
  const live =
    sessions[run.sessionId] ?? sessionRecords.find((r) => r.id === run.sessionId)?.snapshot
  // A refused turn ends idle rather than for review, and nothing it was asked for happened.
  const rejected = rejectionText(
    sessionRecords.find((r) => r.id === run.sessionId),
    live,
  )
  if (rejected && !closed) return finish('failed', `${rejected} Tell the user.`)
  // A limit ends the turn idle too. The plan or merge may be done already; otherwise automatic
  // mode may still move the stage to a backup, which points this request at its agent.
  const limitedMs = live?.status?.agent?.limitStoppedMs
  if (!closed && live && limitedMs != null && limitedMs >= run.startedMs) {
    let settled = false
    const done: Finish = (...outcome) => {
      settled = true
      return finish(...outcome)
    }
    if (request.action === 'startPlan') await settlePlan(team, run, done, undefined, true)
    if (request.action === 'startMerge') await settleMerge(team, run, done, undefined, true)
    if (settled) return
    const { switchPending } = await import('./limitSwitch')
    if (switchPending(team.projectId, run.sessionId, live)) return
    return finish('failed', `${name} agent ${LIMITED}`)
  }
  const ended = agentTurnEnded(live, run.startedMs)
  if (!closed && !ended && live?.running !== false) {
    if (waitingOnBackground(live)) {
      if (request.action === 'startPlan') return settlePlan(team, run, finish, undefined, true)
      if (request.action === 'startMerge') return settleMerge(team, run, finish, undefined, true)
      return
    }
    if (!live && !(await terminalSnapshot(run.sessionId, 0).catch(() => true)))
      return finish('failed', `${name} agent's session no longer exists. Inspect the worktree.`)
    return
  }
  if (request.action === 'startPlan') return settlePlan(team, run, finish, closed)
  if (request.action === 'startMerge') return settleMerge(team, run, finish, closed)
  if (closed)
    return finish(
      'failed',
      `agent closed by the lead: ${closed}. Its changes are kept in the worktree.`,
    )
  const inspect = 'Inspect its results and validation before treating the work as complete.'
  return finish(
    'completed',
    ended ? `${name} agent reached a ready prompt. ${inspect}` : `${name} agent exited. ${inspect}`,
  )
}
