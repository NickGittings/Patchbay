import {
  gitBranches,
  gitWorktrees,
  reviewFixSelectionRead,
  reviewRead,
  reviewAgentStart,
  terminalSnapshot,
  terminalStop,
} from './ipc'
import { shortSha } from './commitId'
import { agentTurnEnded, reviewerBusy, waitingOnBackground } from './review'
import { useStore, projectOf, projectStateOf } from '../store'
import {
  controlTeam,
  readChatTeams,
  requireTeamPreset,
  useChatTeams,
  type ChatTeam,
} from './chatTeams'
import { roleDevices } from './agentRoles'
import { limitStopped } from './chat'
import { agentTerminal } from './plan'
import { rejectionText, withModel } from './agentModels'
import { resolveStageReviewers } from './leadStageAgents'
import { requireProviderAuth } from './providerAuth'
import { recordStageLaunch, refuseWhileAutoRuns } from './stageRecord'
import type { TerminalSpec, Worktree, ReviewFindings } from '../types'

export interface CouncilSettings {
  enabled: boolean
  members: string[]
  concurrency: number
}
export function councilSettings(value: unknown, reviewers: string[] = []): CouncilSettings {
  const v = (value ?? {}) as Partial<CouncilSettings>
  return {
    enabled: v.enabled === true,
    members: [
      ...new Set(
        Array.isArray(v.members)
          ? v.members.filter((id): id is string => typeof id === 'string')
          : reviewers,
      ),
    ],
    concurrency:
      Number.isInteger(v.concurrency) && v.concurrency! >= 1 && v.concurrency! <= 8
        ? v.concurrency!
        : 2,
  }
}
export interface CouncilRun {
  round: string
  branch: string
  base: string
  /** Human-readable list of reviewers/models used for this round. */
  reviewersLabel?: string
  /** The user cancelled it, so its stopped reviewers are not offered a backup. */
  cancelled?: boolean
  members: {
    preset: TerminalSpec
    requestId: string
    /**
     * The launch that stopped at its limit, until the backup taking its lane runs: `sessionId`
     * is still that launch's session.
     */
    replacing?: string
    sessionId?: string
    /** When its launch began, so only turns of this launch count as its finish. */
    startedMs?: number
    state: 'queued' | 'launching' | 'running' | 'done' | 'failed'
    error?: string
  }[]
}
/** Whether the request behind review round `round` may still launch or wait on its reviewers. */
export const reviewRoundOpen = (teams: readonly ChatTeam[], round: string) =>
  teams.some((team) =>
    team.requests?.some(
      (r) => !['completed', 'failed'].includes(r.state) && savedCouncil(r)?.round === round,
    ),
  )
const active = new Set<string>()
type Handover = Exclude<
  Awaited<ReturnType<typeof import('./limitSwitch').reviewerBackup>>,
  'pending' | undefined
>
/** Backups taking over from a member at its limit, by the launch request each was queued under. */
const handovers = new Map<string, Handover>()
/** Report how each backup's launch ended: only one that runs has switched the reviewer. */
function settleHandovers(run: CouncilRun) {
  for (const { requestId, state, error } of run.members) {
    const handover = handovers.get(requestId)
    if (!handover || state === 'queued' || state === 'launching') continue
    handovers.delete(requestId)
    if (state === 'failed') handover.failed(error ?? 'The backup did not start')
    else handover.launched(requestId)
  }
}
const driving = new Map<string, Promise<void>>()
type Workflow = NonNullable<ChatTeam['requests']>[number]
export function showReviewInSettings(request: Workflow) {
  if (request.state === 'failed') return request.action === 'startCouncilReview'
  return (
    (leadReview(request) || request.action === 'startCouncilReview') &&
    ['queued', 'starting', 'running', 'waiting'].includes(request.state)
  )
}
type Member = CouncilRun['members'][number]
/** Whether the member has a session to stop, including one a queued backup is to replace. */
const holdsSession = (member: Member): member is Member & { sessionId: string } =>
  !!member.sessionId && (member.state === 'running' || member.state === 'queued')
/** A lead's `startReview`: the regular review, using role presets and the worktree’s review base. */
const leadReview = (request: Workflow) => request.action === 'startReview'
/** Like `startReviewAgents`, a lone reviewer has no lane and several get one each. */
const laneOf = (run: CouncilRun, member: Member) =>
  run.members.length > 1 ? member.preset.id : null
async function leadReviewBase(
  team: ChatTeam,
  request: Workflow,
  source: Worktree,
  worktrees: Worktree[],
) {
  const branches = await gitBranches(team.projectId)
  const asked = request.settings.base
  let base = typeof asked === 'string' ? asked : ''
  if (!base) {
    const { defaultMergeDestination, reviewBase } = await import('./reviewGate')
    const saved = await reviewRead(team.projectId, source.branch!)
    // Against the branch the lead's startMerge goes into by default, as Chat's Review again does.
    base = reviewBase(source, projectStateOf(team.projectId)?.tasks ?? [], worktrees, branches, {
      destination: defaultMergeDestination(source, worktrees, branches),
      saved: saved?.base,
    })
  }
  if (!base || !branches.includes(base)) throw new Error('Choose an existing review base branch')
  return base
}
function leadReviewers(): TerminalSpec[] {
  const { devices, agentRoles } = useStore.getState()
  return roleDevices(devices, agentRoles, 'review').filter(Boolean).map(agentTerminal)
}
/** Why the provider refused the member's model, once it did. */
function memberRejection(member: Member) {
  const state = useStore.getState()
  const record = state.sessionRecords.find((r) => r.id === member.sessionId)
  return rejectionText(record, state.sessions[member.sessionId!] ?? record?.snapshot)
}
/** Show a lead's reviewer like a launched stage; only its workflow result wakes the lead. */
async function recordLeadReviewer(
  team: ChatTeam,
  request: Workflow,
  run: CouncilRun,
  member: Member,
) {
  if (!leadReview(request) || !member.sessionId) return
  const launched = { sessionId: member.sessionId, requestId: member.requestId }
  await recordStageLaunch({
    projectId: team.projectId,
    task: team.task,
    origin: 'lead',
    action: 'review',
    launched: [launched],
    base: run.base,
    round: run.round,
  }).catch(() => {})
  await controlTeam(team, {
    kind: 'note',
    id: member.requestId,
    text: `Reviewer for workflow ${request.id} started. Its result arrives with that workflow.`,
    sessions: [member.sessionId],
  }).catch(() => {})
}
export function savedCouncil(request: Workflow): CouncilRun | null {
  try {
    if (request.councilRun) return structuredClone(request.councilRun)
    return request.result ? (JSON.parse(request.result) as CouncilRun) : null
  } catch {
    return null
  }
}
async function save(team: ChatTeam, request: Workflow, run: CouncilRun) {
  try {
    await controlTeam(team, {
      kind: 'requestState',
      id: request.id,
      state: 'running',
      result: JSON.stringify(run),
    })
  } catch (error) {
    // Stop work failed the request while a reviewer launched: that reviewer stops too. Only a
    // request seen running or completed keeps its reviewers, so a failed read still stops them.
    const fresh = (await readChatTeams(team.projectId).catch(() => []))
      .find((t) => t.id === team.id)
      ?.requests?.find((r) => r.id === request.id)
    if (fresh?.state !== 'running' && fresh?.state !== 'completed')
      for (const member of run.members)
        if (holdsSession(member)) {
          await terminalStop(member.sessionId).catch(() => {})
          const handover = handovers.get(member.requestId)
          handovers.delete(member.requestId)
          handover?.failed('Its review ended before the backup started.')
        }
    throw error
  }
}
export async function cancelCouncil(team: ChatTeam, request: Workflow) {
  await driving.get(request.id)
  const fresh =
    useChatTeams
      .getState()
      .teams[team.projectId]?.find((t) => t.id === team.id)
      ?.requests?.find((r) => r.id === request.id) ?? request
  if (['completed', 'failed'].includes(fresh.state)) return
  const run = savedCouncil(fresh)
  const noun = leadReview(fresh) ? 'Review' : 'Council'
  for (const member of run?.members ?? []) {
    if (holdsSession(member)) await terminalStop(member.sessionId)
  }
  if (run) {
    run.cancelled = true
    for (const member of run.members) {
      if (member.state !== 'done' && member.state !== 'failed') {
        member.state = 'failed'
        member.error = `${noun} cancelled; findings may be partial`
      }
    }
    settleHandovers(run)
    await save(team, request, run)
  }
  await controlTeam(team, {
    kind: 'requestState',
    id: request.id,
    state: 'failed',
    result: `${noun} cancelled. Results are incomplete; do not treat them as clean.`,
  })
  active.delete(request.id)
}

/** Advance saved members without reissuing an uncertain launch after app restart. */
export async function driveCouncil(team: ChatTeam, request: Workflow) {
  if (driving.has(request.id)) return
  const promise = advanceCouncil(team, request)
  driving.set(request.id, promise)
  try {
    await promise
  } finally {
    driving.delete(request.id)
  }
}
/**
 * What the result quotes of `run`'s round. Core keeps showing an earlier round's text until a
 * reviewer of the latest one writes, so that text is quoted only once one did.
 */
function roundExcerpt(
  current: ReviewFindings | null,
  round: string,
  head: string | undefined,
  selection?: import('../types').FixSelection | null,
) {
  if (current && current.round !== round) return 'Saved findings belong to another review round.'
  if (!current || (current.reviewers.length && current.reviewers.every((r) => !r.finished)))
    return 'This review wrote no findings.'
  const moved =
    current.reviewedHead && head && current.reviewedHead !== head
      ? `Reviewed commit ${shortSha(current.reviewedHead)}; the branch head is now ${shortSha(head)}.\n`
      : ''
  const skipped = new Set((selection?.findings ?? []).filter((f) => f.skip).map((f) => f.index))
  const items = current.items ?? []
  const numbered = items.length
    ? `Numbered findings (matching Review):\n${items
        .map((item) => {
          const who = item.reviewer ? ` (${item.reviewer})` : ''
          const skip = skipped.has(item.index) ? ' [skipped]' : ''
          return `#${item.index} [${item.severity}]${who} ${item.title}${skip}`
        })
        .join('\n')
        .slice(0, 8000)}\n\n`
    : ''
  const comments = selection?.comments.length
    ? `Saved diff line comments: ${selection.comments.length}\n`
    : ''
  const cut =
    current.text.length > 10000 ? '\n[Findings excerpt; open Review for the full reports.]' : ''
  return moved + numbered + comments + current.text.slice(0, 10000) + cut
}

async function advanceCouncil(team: ChatTeam, request: Workflow) {
  const { listenForTerminals, reconcileFreshSessions } = await import('./sessions')
  let run = savedCouncil(request)
  if (!run) {
    // A new review round waits for Auto, whose reviewers it would replace.
    refuseWhileAutoRuns(team.projectId, team.task)
    const project = projectOf(team.projectId)
    if (!project) throw new Error('Project is unavailable')
    const worktrees = await gitWorktrees(team.projectId)
    const source = worktrees.find((w) => w.path === team.target)
    if (!source?.branch)
      throw new Error(`${leadReview(request) ? 'Review' : 'Council'} requires a checked-out branch`)
    const base = leadReview(request)
      ? await leadReviewBase(team, request, source, worktrees)
      : request.settings.base
    if (typeof base !== 'string' || !base || base === source.branch)
      throw new Error('Choose a different review base branch')
    const { reviewWorktreeBusy } = await import('./reviewAgents')
    const store = useStore.getState()
    if (reviewWorktreeBusy(store.sessionRecords, store.sessions, team.target))
      throw new Error('Another review is still active in this worktree')
    const snapshot = request.council
    const hasOverride =
      request.settings.reviewers !== undefined && request.settings.reviewers !== null
    if (!leadReview(request) && !snapshot?.[0].enabled)
      throw new Error('Council is disabled or has fewer than two reviewers')
    if (!leadReview(request) && !hasOverride && snapshot![1].length < 2)
      throw new Error('Council is disabled or has fewer than two reviewers')
    let reviewers: TerminalSpec[]
    let reviewersLabel: string
    if (leadReview(request)) {
      if (hasOverride) {
        const resolved = resolveStageReviewers(request.settings)
        reviewers = resolved.devices.map(agentTerminal)
        reviewersLabel = resolved.label
      } else {
        reviewers = leadReviewers()
        reviewersLabel = reviewers
          .map((preset) => {
            const withDefault = withModel(preset, 'review')
            return withDefault.model
              ? `${withDefault.name} (${withDefault.model})`
              : withDefault.name
          })
          .join(', ')
      }
    } else if (hasOverride) {
      const resolved = resolveStageReviewers(request.settings)
      if (resolved.devices.length < 2)
        throw new Error('Council review requires at least two reviewers')
      reviewers = resolved.devices.map(agentTerminal)
      reviewersLabel = resolved.label
    } else {
      reviewers = snapshot![1]
      reviewersLabel = reviewers
        .map((preset) => {
          const withDefault = withModel(preset, 'review')
          return withDefault.model ? `${withDefault.name} (${withDefault.model})` : withDefault.name
        })
        .join(', ')
    }
    if (!reviewers.length) throw new Error('Choose an agent for the review role first')
    run = {
      round: crypto.randomUUID(),
      branch: source.branch,
      base,
      ...(reviewersLabel ? { reviewersLabel } : {}),
      members: reviewers.map((preset) => ({
        preset: preset.modelOverride ? preset : withModel(preset, 'review'),
        requestId: crypto.randomUUID(),
        state: 'queued',
      })),
    }
    active.add(request.id)
    await save(team, request, run)
  }
  const project = projectOf(team.projectId)
  if (!project) return
  const noun = leadReview(request) ? 'review' : 'council'
  // Sessions first: findings read afterwards include whatever a finished turn wrote.
  const state = useStore.getState()
  const findings = await reviewRead(team.projectId, run.branch)
  for (const member of run.members) {
    if (member.state === 'launching') {
      const recovered = state.sessionRecords.find((r) => r.requestIds?.includes(member.requestId))
      if (recovered) {
        member.sessionId = recovered.id
        member.state = 'running'
        delete member.replacing
        await recordLeadReviewer(team, request, run, member)
      } else {
        member.state = 'failed'
        member.error = `Launch interrupted; request a new ${noun} to retry. No automatic relaunch.`
      }
    }
    if (member.state === 'queued' && !active.has(request.id)) {
      member.state = 'failed'
      member.error = `Not launched before restart; request a new ${noun} to retry.`
    }
    if (member.state !== 'running') continue
    const record = state.sessionRecords.find((r) => r.id === member.sessionId)
    const session = state.sessions[member.sessionId!]
    const lane =
      findings?.round === run.round
        ? findings.reviewers.find((r) => (r.lane ?? null) === laneOf(run, member))
        : undefined
    // A written verdict settles the member even while background work goes on.
    if (
      lane?.finished &&
      ((lane.verdict && waitingOnBackground(session ?? record?.snapshot)) ||
        !reviewerBusy(session, session?.running ?? record?.snapshot?.running ?? true))
    ) {
      member.state = lane.verdict ? 'done' : 'failed'
      if (!lane.verdict) member.error = 'Review returned no complete verdict'
      // Its review is over: background work left running would keep it counted as writing.
      else if (waitingOnBackground(session ?? record?.snapshot))
        await terminalStop(member.sessionId!).catch(() => {})
    } else if (memberRejection(member)) {
      member.state = 'failed'
      member.error = memberRejection(member)
    } else if (limitStopped(session)) {
      const { reviewerBackup } = await import('./limitSwitch')
      const backup = await reviewerBackup(team.projectId, member.sessionId!)
      if (backup === 'pending') continue
      if (backup) {
        // Its lane keeps the id, so the round still expects the same reviewers.
        member.preset = {
          ...withModel(agentTerminal(backup.preset), 'review'),
          id: member.preset.id,
        }
        member.replacing = member.requestId
        member.requestId = crypto.randomUUID()
        member.state = 'queued'
        active.add(request.id)
        handovers.set(member.requestId, backup)
      } else {
        member.state = 'failed'
        member.error = 'Stopped at its usage limit before finishing'
      }
    } else if (session?.running === false || lane?.error) {
      member.state = 'failed'
      member.error = lane?.error ?? 'Reviewer exited without complete findings'
    } else if (agentTurnEnded(session ?? record?.snapshot, member.startedMs)) {
      member.state = 'failed'
      member.error = 'Reviewer stopped without complete findings for this review'
    } else if (
      !session &&
      !record &&
      !(await terminalSnapshot(member.sessionId!, 0).catch(() => true))
    ) {
      member.state = 'failed'
      member.error = 'Reviewer session no longer exists'
    }
  }
  // Once a member launched, the latest round is this one's until someone starts another review.
  // A queued member launched after that would make this older round the latest again, over the
  // newer review, so the members still queued stay unlaunched.
  // A member resumed after its tree changed writes a round of its own, which isn't newer work.
  const launched = new Set(run.members.filter((m) => m.sessionId).map((m) => laneOf(run, m)))
  const ownRound =
    !!findings?.reviewers.length &&
    findings.reviewers.every((r) => r.lane !== null && launched.has(r.lane))
  const superseded =
    launched.size > 0 && !!findings?.round && findings.round !== run.round && !ownRound
  if (superseded)
    for (const member of run.members)
      if (member.state === 'queued') {
        member.state = 'failed'
        member.error = `A newer review of this branch started; request a new ${noun} to include this reviewer.`
      }
  let capacity =
    (leadReview(request) ? run.members.length : (request.council?.[0].concurrency ?? 2)) -
    run.members.filter((m) => m.state === 'running' || m.state === 'launching').length
  for (const member of run.members) {
    if (member.state !== 'queued' || team.state !== 'running' || team.recovery || capacity-- <= 0)
      continue
    // A removed worktree (`requestTeam` without a target) has nothing left to review.
    if (!team.target) {
      member.state = 'failed'
      member.error = 'Its worktree is no longer open'
      await save(team, request, run)
      continue
    }
    member.state = 'launching'
    member.startedMs = Date.now()
    await save(team, request, run)
    try {
      // The regular review presets need provider sign-in. Status hooks are optional.
      if (leadReview(request))
        await requireProviderAuth({ terminal: member.preset, project, task: team.task })
      else await requireTeamPreset(member.preset, project, team.task)
      const { adoptLaunchedGenerations, retireReviewSlots } = await import('./simpleReview')
      const lane = laneOf(run, member)
      await retireReviewSlots(team.projectId, team.target, [lane])
      await listenForTerminals()
      const before = useStore.getState()
      member.sessionId = await reviewAgentStart(
        project,
        {
          worktree: team.target,
          focus: typeof request.settings.focus === 'string' ? request.settings.focus : undefined,
          branch: run.branch,
          base: run.base,
          ...(lane ? { lane, lanes: run.members.map((m) => laneOf(run, m)!) } : {}),
          round: run.round,
        },
        member.preset,
        member.requestId,
      )
      member.state = 'running'
      delete member.replacing
      // The reviewer is running now, so a failed refresh must not report it as failed.
      await reconcileFreshSessions().catch(() => {})
      // As for the user's reviews: a reused slot's settled generation must not read as finished.
      await adoptLaunchedGenerations([member.sessionId], before.sessions, before.sessionRecords)
      await recordLeadReviewer(team, request, run, member)
    } catch (error) {
      // A lost reply can hide a successful launch. Reconcile before declaring failure.
      await reconcileFreshSessions().catch(() => {})
      const recovered = useStore
        .getState()
        .sessionRecords.find((r) => r.requestIds?.includes(member.requestId))
      if (recovered) {
        member.sessionId = recovered.id
        member.state = 'running'
        delete member.replacing
        await recordLeadReviewer(team, request, run, member)
      } else {
        member.state = 'failed'
        member.error = String(error)
      }
    }
    // A failed save may stop the backup again, so only a saved launch counts as a switch.
    await save(team, request, run)
    settleHandovers(run)
  }
  if (run.members.every((m) => m.state === 'done' || m.state === 'failed')) {
    await save(team, request, run)
    settleHandovers(run)
    const current = await reviewRead(team.projectId, run.branch)
    const selection = current?.reviewedHead
      ? await reviewFixSelectionRead(
          team.projectId,
          run.branch,
          current.reviewedHead,
          current.round,
        ).catch(() => null)
      : null
    const source = (await gitWorktrees(team.projectId)).find((w) => w.path === team.target)
    const complete =
      run.members.every((m) => m.state === 'done') &&
      current?.round === run.round &&
      !!current.verdict &&
      current.reviewedHead === source?.head &&
      source?.branch === run.branch &&
      !current.editedSinceStart &&
      !current.uncovered &&
      !current.truncated
    const summary = run.members
      .map((m) => `${m.preset.name}: ${m.state}${m.error ? ' — ' + m.error : ''}`)
      .join('\n')
    const using = run.reviewersLabel ? ` (${run.reviewersLabel})` : ''
    const heading = leadReview(request)
      ? `Review ${run.round} of ${run.branch} against ${run.base}${using}. ${complete ? 'All reviewers completed.' : 'INCOMPLETE OR STALE: do not report a clean verdict.'}\n${summary}\nChat and Review show the findings, where the user can fix them or merge.`
      : `Council ${run.round} against ${run.base}${using}. ${complete ? 'All members completed.' : 'INCOMPLETE OR STALE: do not report a clean council verdict.'}\n${summary}\nConsolidate duplicate findings with attribution and explain disagreements.`
    const text = `${heading}\n${roundExcerpt(current, run.round, source?.head, selection)}`
    await controlTeam(team, {
      kind: 'requestState',
      id: request.id,
      state: complete ? 'completed' : 'failed',
      result: text,
    })
    active.delete(request.id)
  } else {
    await save(team, request, run)
    settleHandovers(run)
  }
}
