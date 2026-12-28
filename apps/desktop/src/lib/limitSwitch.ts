import {
  chooseLimitResume,
  clearLimitResume,
  cancelLimitWake,
  usageResumeOf,
  usageResumes,
  scheduled,
  wakeChoice,
  isQuitting,
  type UsageOffer,
} from './usageResume'
import { ownProjectId } from './mainWindow'

import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import {
  WORKER_SCOPE,
  COORDINATOR_SCOPE,
  SCAN_SCOPE,
  PLAN_SCOPE,
  plannerSessionId,
  type Continuation,
  type DeviceManifest,
  type MergeRequest,
  type SessionRecord,
  type SessionState,
} from '../types'
import {
  spentWindows,
  backupContext,
  backupPresets,
  decideBackup,
  firstUsable,
  loadBackupModels,
  matchedPreset,
  nearResetMs,
  presetResetMs,
  recordPreset,
  savedBackups,
  switchText,
  takingOver,
} from './agentBackups'
import { checkHooks, hooksUsable } from './agentHooks'
import { jobRole, jobTerminal, recordedModel, type ModelRole } from './agentModels'
import { profileHookProvider } from './agentProfiles'
import { autoJobSessions, autoSessions, LEAD_STAGE_ACTIONS, savedStage } from './leadStageRun'
import { wakePreference, autoRuns } from './autoState'
import { notifyUsage, recordSwitch } from './backupNotice'
import { limitStopped } from './chat'
import { changeChatAgent } from './chatAgent'
import {
  continueChat,
  leadDeliveryPending,
  controlTeam,
  projectTeam,
  readChatTeams,
  requestWorktree,
  RESTART_NOTICE,
  retryOnAgent,
  useChatTeams,
  type ChatTeam,
} from './chatTeams'
import { teamAutoResumeBlocker } from './chatWork'
import {
  sessionResume,
  agentProvider,
  gitWorktrees,
  mergeOutcome,
  planRead,
  reviewRead,
  terminalPrompt,
} from './ipc'
import { planningAgent, taskOfWorktree } from './launchStage'
import {
  CONTINUE_PROMPT,
  limitClosed,
  limitKey,
  limitPending,
  setLimitsFollowed,
  useLimits,
} from './limitState'
import {
  controlProviderRun,
  hasFailedJob,
  findProviderRun,
  type ProviderJob,
  type ProviderRun,
} from './orchestration'
import { agentDevices, agentTerminal } from './plan'
import { implementPlannerPlan } from './planHandoff'
import { requireDeviceAuth } from './providerAuth'
import { startMerge, startReviewAgents } from './reviewAgents'
import { reviewRecordForFix } from './reviewGate'
import { fixReviewFindings } from './reviewHandoff'
import { reconcileFreshSessions, startTerminal } from './sessions'
import { launchOrigin, workflowLog, type SimpleEntry, type SimpleStage } from './simple'
import { waitForPrompt, normalizeLines, withTerminalAuthority } from './simpleComposer'
import { recordStageLaunch, refuseWhileAutoRuns, type StageAction } from './stageRecord'
import { stopAndWait } from './stopAndWait'
import { useUsage, usageClearedSince, refreshUsage } from './usage'

type ActionEntry = Extract<SimpleEntry, { kind: 'action' }>
const STAGE_ROLES: Record<StageAction, { role: ModelRole; label: string; stage: SimpleStage }> = {
  plan: { role: 'plan', label: 'Plan', stage: 'plan' },
  implement: { role: 'implement', label: 'Build', stage: 'build' },
  fix: { role: 'fix', label: 'Fix', stage: 'build' },
  review: { role: 'review', label: 'Review', stage: 'review' },
  merge: { role: 'merge', label: 'Merge', stage: 'merge' },
}

const JOB_LABELS: Record<ReturnType<typeof jobRole>, string> = {
  scan: 'Scan',
  implement: 'Build',
  task: 'Task',
  worker: 'Sub-builder',
}

/** Work an agent left unfinished at its usage limit, which a backup can take over. */
export interface LimitedWork {
  key: string
  sid: string
  projectId: string
  task: string | null
  label: string
  role: ModelRole
  stage: SimpleStage
  record: SessionRecord
  session: SessionState
  preset: DeviceManifest
  model?: string
  /** Presets already used for this work, or busy beside it. */
  exclude: string[]
  /** How the stage began, for a stage agent. */
  entry?: ActionEntry
  /** The provider run's job, for a Builder with sub-builders, a scanner or a lead's worker. */
  job?: { run: ProviderRun; job: ProviderJob }
}

/**
 * Presets a replacement's work already used, so none is tried twice: by launch request, since a
 * planner's or reviewer's session id is reused by later work, or by job.
 */
const tried = new Map<string, string[]>()
const launchOf = (record: SessionRecord) => record.requestIds?.at(-1) ?? record.id
/** The same for a project's lead, whose replacement launches on its own. Forgotten in time. */
const leadTried = new Map<string, { ids: string[]; atMs: number }>()
const LEAD_TRIED_MS = 60 * 60_000

/** The stage launches of the worktree's log whose agent is `sid`'s run; the newest one. */
function stageEntry(log: SimpleEntry[], sid: string, generation: number | undefined) {
  return log.findLast(
    (e): e is ActionEntry =>
      e.kind === 'action' &&
      e.action in STAGE_ROLES &&
      e.sessionId === sid &&
      (e.generation === undefined || e.generation === generation),
  )
}

/** Whether another stage, or another review round, has started in the worktree since `entry`. */
const superseded = (log: SimpleEntry[], entry: ActionEntry) =>
  log.some(
    (e) =>
      e.kind === 'action' &&
      e.action in STAGE_ROLES &&
      e.sessionId !== entry.sessionId &&
      e.atMs > entry.atMs &&
      // Reviewers of one round start together, and a replacement keeps its lane's session.
      // One recorded without a round can't be told to belong with another.
      !(e.action === 'review' && entry.action === 'review' && !!e.round && e.round === entry.round),
  )

/**
 * The lead's review or council that `record`'s launch is a member of. While a backup is to take
 * its lane, and if that fails to start, the member still names the stopped launch.
 */
function councilMember(projectId: string, record: SessionRecord) {
  const team = projectTeam(projectId)
  const launch = record.requestIds?.at(-1)
  for (const request of team?.requests ?? []) {
    const run = request.councilRun
    const member = run?.members.find(
      (m) => m.sessionId === record.id && (m.replacing ?? m.requestId) === launch,
    )
    if (team && run && member) return { team, request, run, member }
  }
  return undefined
}

/**
 * How a council member's review began. The timeline shows a council by its request, not by its
 * members, so its own run says what each was asked.
 */
function councilEntry(found: ReturnType<typeof councilMember>, record: SessionRecord) {
  if (found?.request.action !== 'startCouncilReview') return undefined
  const { team, request, run: councilRun, member } = found
  const entry: ActionEntry = {
    id: member.requestId,
    kind: 'action',
    action: 'review',
    stage: 'review',
    sessionId: record.id,
    atMs: member.startedMs ?? 0,
    origin: 'lead',
    base: councilRun.base,
    round: councilRun.round,
  }
  return { task: requestWorktree(team, request), entry }
}

/**
 * The work stopped at a usage limit that no Auto run owns. Auto handles its own, and an agent the
 * user added by hand has no stage in the log: Patchbay can't say what it was asked for. A job the
 * user stopped or discarded counts only with `dismissed`, for a retry they ask for.
 */
export function limitedWork(
  projectId: string,
  { dismissed = false, others }: { dismissed?: boolean; others?: LimitedAgent[] } = {},
): LimitedWork[] {
  const state = projectStateOf(projectId)
  if (!state) return []
  const { sessions, sessionRecords } = useStore.getState()
  const { done, reserved } = useLimits.getState()
  const runs = useChatTeams.getState().runs[projectId] ?? []
  const owned = new Set(
    autoRuns(state).flatMap(({ run }) => [...autoSessions(run), ...autoJobSessions(run, runs)]),
  )
  const jobs = new Map(
    runs
      .filter((run) => run.state !== 'complete')
      .flatMap((run) =>
        [run.coordinator, ...run.jobs].flatMap((job) =>
          job?.sessionId &&
          job.state === 'failed' &&
          // Stopping its last open job stops a team's round, which a retry of that job reopens.
          (run.state !== 'stopped' || (dismissed && !!run.chatTeam && job.stopped)) &&
          (dismissed || (!job.stopped && !job.discarded))
            ? [[job.sessionId, { run, job }] as const]
            : [],
        ),
      ),
  )
  const worktrees = [
    { task: state.activeTask, simple: state.simple },
    ...Object.entries(state.taskWorkspaces)
      .filter(([task]) => (task || null) !== state.activeTask)
      .map(([task, workspace]) => ({ task: task || null, simple: workspace.simple })),
  ].map(({ task, simple }) => ({ task, log: workflowLog(simple) }))
  return sessionRecords.flatMap((record): LimitedWork[] => {
    const session = sessions[record.id]
    if (
      record.metadata.projectId !== projectId ||
      !session ||
      !limitStopped(session) ||
      done[limitKey(record.id, session)] ||
      owned.has(record.id) ||
      session.status?.agent?.approvalPending ||
      session.status?.agent?.backgroundWork
    )
      return []
    const preset = recordPreset(record)
    const base = {
      key: limitKey(record.id, session),
      sid: record.id,
      projectId,
      record,
      session,
      preset,
      model: recordedModel(record.metadata),
    }
    const work = jobs.get(record.id)
    const used = tried.get(work?.job.id ?? launchOf(record)) ?? []
    if (work) {
      const { run, job } = work
      const role = jobRole(run, job)
      return [
        {
          ...base,
          task: run.task ?? null,
          label: JOB_LABELS[role],
          role,
          stage: run.kind === 'scan' ? 'plan' : 'build',
          exclude: used,
          job: work,
        },
      ]
    }
    const member = councilMember(projectId, record)
    // Cancelling a review also answers its members' stops.
    if (member?.run.cancelled) return []
    const council = councilEntry(member, record)
    // Members still waiting to start have no session to be found by.
    const unlaunched = (member?.run.members ?? []).flatMap((m) =>
      m !== member?.member && (m.state === 'queued' || m.state === 'launching')
        ? [m.preset.device ?? m.preset.id]
        : [],
    )
    let hasStage = false
    for (const { task, log } of worktrees) {
      const entry =
        stageEntry(log, record.id, session.generation) ??
        (council?.task === task ? council.entry : undefined)
      if (entry) hasStage = true
      if (!entry || superseded(log, entry) || launchOrigin(entry) === 'auto') continue
      const { label, role, stage } = STAGE_ROLES[entry.action as StageAction]
      // Reviewers together are different agents on purpose.
      const beside =
        entry.action === 'review'
          ? sessionRecords
              .filter(
                (r) =>
                  r.id !== record.id &&
                  r.spec.cwd === record.spec.cwd &&
                  r.metadata.componentId === record.metadata.componentId,
              )
              .flatMap((r) => [
                ...(sessions[r.id]?.running ? [recordPreset(r).id] : []),
                ...(reserved[r.id] ? [reserved[r.id]] : []),
              ])
          : []
      return [
        { ...base, task, label, role, stage, exclude: [...used, ...beside, ...unlaunched], entry },
      ]
    }
    if (
      others &&
      !hasStage &&
      !member &&
      record.metadata.kind === 'agent' &&
      ![WORKER_SCOPE, COORDINATOR_SCOPE, SCAN_SCOPE].includes(record.metadata.componentId) &&
      !runs.some((r) => [...r.jobs, r.coordinator].some((j) => j?.sessionId === record.id))
    ) {
      const team = projectTeam(projectId)
      const lead = team?.lead.sessionId === record.id
      if (!lead || !team.reset)
        others.push({
          ...base,
          kind: lead ? 'lead' : 'agent',
          task: lead ? team.task : (record.metadata.task ?? null),
        })
    }
    return []
  })
}

type LimitedAgent = Pick<
  LimitedWork,
  'key' | 'sid' | 'session' | 'record' | 'preset' | 'projectId' | 'task'
> &
  ({ kind: 'work'; work: LimitedWork } | { kind: 'lead' | 'agent' })
export function limitedAgents(projectId: string) {
  const agents: LimitedAgent[] = []
  for (const work of limitedWork(projectId, { others: agents }))
    agents.push({ ...work, kind: 'work', work })
  return agents.filter((a) => !limitClosed(a.session) || scheduled(a.key))
}
const DAY = 24 * 60 * 60_000
function resetOffer(a: LimitedAgent, now: number, extend = false): UsageOffer | undefined {
  const context = backupContext(now)
  const atMs = presetResetMs(a.preset, context)
  const stoppedMs = a.session.status?.agent?.limitStoppedMs
  if (!atMs || atMs <= now || !stoppedMs) return
  const spent = spentWindows(a.preset, context)
  if (
    !extend &&
    !spent.some(
      (w) => stoppedMs >= w.window.resetsAtMs - (w.key === 'weekly' ? 7 * DAY : 5 * 3600000),
    )
  )
    return
  const windows = spent
    .filter((w, i) => spent.findIndex((other) => other.key === w.key) === i)
    .map(({ key, provider }) => ({ key, provider }))
  return {
    key: a.key,
    projectId: a.projectId,
    sid: a.sid,
    stoppedMs,
    atMs,
    providers: [...new Set(windows.map((w) => w.provider))],
    windows,
    owner:
      a.kind === 'lead' ? 'Chat lead' : a.kind === 'work' ? a.work.label : a.record.metadata.name,
  }
}
export function limitOffer(a: LimitedAgent, now = Date.now()) {
  const { busy, waits } = useLimits.getState()
  if (
    busy[a.key] ||
    usageResumeOf(a.key) ||
    (a.kind !== 'agent' && limitPending(a.sid, a.session) && !waits[a.key])
  )
    return
  return resetOffer(a, now)
}

/** The backups on offer for `work`, best first, each with the model it would run. */
export const backupsFor = (work: LimitedWork, now = Date.now()) =>
  backupPresets(
    { role: work.role, stopped: work.preset, model: work.model, exclude: work.exclude },
    backupContext(now),
  )

/** Automatic starts need sign-in and status hooks, or the next limit would go unseen. */
async function checkUnattended(
  preset: DeviceManifest,
  { projectId, task }: Pick<LimitedWork, 'projectId' | 'task'>,
) {
  await requireDeviceAuth(preset, projectId, task, undefined, false)
  const provider = profileHookProvider(preset.command) ?? (await agentProvider(preset))
  if (!provider || !hooksUsable(await checkHooks(provider)))
    throw new Error(`Set up status integration for ${preset.name}`)
}

/**
 * The first of `presets` an automatic switch of `work` can start. It is reserved before its checks,
 * so reviewers that stop together never settle on the same one.
 */
async function reserveUsable(work: LimitedWork, presets: readonly DeviceManifest[]) {
  const preset = await firstUsable(presets, async (p) => {
    const now = limitedWork(work.projectId).find((w) => w.key === work.key)
    if (now?.exclude.includes(p.id)) throw new Error(`${p.name} is already used beside it`)
    reserve(work.sid, p.id)
    await checkUnattended(p, work)
  })
  if (!preset) reserve(work.sid, undefined)
  return preset
}

/** What the lead asked for, when it started `sid`'s stage. */
const leadRequest = (projectId: string, sid: string) =>
  projectTeam(projectId)?.requests?.find(
    (r) => LEAD_STAGE_ACTIONS.includes(r.action) && savedStage(r.result)?.sessionId === sid,
  )

/**
 * Start `device` on what `work` left unfinished. Its agent is stopped first, so two never share
 * the worktree; the worktree keeps every change whether or not the launch succeeds.
 */
export async function continueStage(
  work: LimitedWork,
  device: DeviceManifest,
  {
    automatic = false,
    resumed = false,
    wanted,
  }: { automatic?: boolean; resumed?: boolean; wanted?: () => boolean } = {},
): Promise<boolean> {
  const { busy, done } = useLimits.getState()
  if ((!resumed && busy[work.key]) || done[work.key]) return false
  if (!resumed) setBusy(work.key, true)
  reserve(work.sid, device.id)
  try {
    const switched = await switchWork(work, device, automatic, resumed, wanted)
    if (!switched) return false
    fail(work.key, undefined)
    finish(work.key)
    clearLimitResume(work.key)
    return true
  } catch (error) {
    if (wanted && !wanted()) return false
    fail(work.key, error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    reserve(work.sid, undefined)
    if (!resumed) setBusy(work.key, false)
  }
}

/**
 * Retry a team's failed job on `device`. One stopped at its usage limit is handed over like any
 * limited work, so its replacement knows whose changes it continues; another starts afresh.
 */
export async function retryJobOnAgent(team: ChatTeam, job: string, device: DeviceManifest) {
  const limited = () =>
    limitedWork(team.projectId, { dismissed: true }).find((w) => w.job?.job.id === job)
  if (limited()) await loadBackupModels([device])
  const work = limited()
  if (!work) return retryOnAgent(team, job, agentTerminal(device))
  await continueStage(
    work,
    matchedPreset({ ...work, stopped: work.preset }, device, backupContext()),
  )
}

async function switchWork(
  work: LimitedWork,
  device: DeviceManifest,
  automatic: boolean,
  resumed: boolean,
  wanted?: () => boolean,
): Promise<boolean> {
  const { projectId, task, record, entry } = work
  /** `ours`: Patchbay stopped the agent for this switch, so that isn't the user's answer. */
  const current = (ours = false) => {
    const session = useStore.getState().sessions[work.sid]
    if (session && limitKey(work.sid, session) !== work.key)
      throw new Error(`${work.preset.name} is working again, so nothing was switched.`)
    if (!automatic) return
    if (savedBackups().mode !== 'auto')
      throw new Error('Automatic switching was turned off, so no backup was started.')
    if (!ours && session && limitClosed(session))
      throw new Error(`${work.preset.name} was stopped, so nothing was switched.`)
  }
  await requireDeviceAuth(device, projectId, task, undefined, !automatic && !resumed)
  if (wanted && !wanted()) return false
  current()
  const continuation: Continuation = {
    agent: work.preset.name,
    stage: work.label,
    ...(record.snapshot?.startedMs !== undefined ? { sinceMs: record.snapshot.startedMs } : {}),
  }
  const preset = takingOver(device, continuation)
  const text = resumed
    ? work.label + ' continued on ' + device.name + ' after its usage reset'
    : switchText(work.label, work.preset.name, device.name)
  const mark = work.job?.job.id ?? launchOf(record)
  const used = [...new Set([...(tried.get(mark) ?? []), work.preset.id])]
  if (work.job) {
    const { run, job } = work.job
    await stopAndWait(work.sid, `${work.preset.name} is still stopping. Try again.`)
    if (wanted && !wanted()) return false
    current(true)
    const team = run.chatTeam && projectTeam(projectId)
    if (run.chatTeam && !team) throw new Error('The lead’s team is no longer available.')
    if (team) await retryOnAgent(team, job.id, agentTerminal(preset), !automatic && !resumed)
    else {
      await controlProviderRun(projectId, run.id, {
        kind: 'retry',
        job: job.id,
        terminal: jobTerminal(run, job, agentTerminal(preset)),
      })
      const latest = await findProviderRun(projectId, run.id)
      // Core keeps the run paused, and refuses to resume it, until every failed job is retried.
      if (latest?.state === 'paused' && !hasFailedJob(latest))
        await controlProviderRun(projectId, run.id, { kind: 'resume' })
    }
    tried.set(job.id, used)
    recordSwitch(projectId, task, work.stage, text, automatic || resumed)
    return true
  }
  if (!entry) throw new Error('This agent’s stage is no longer known.')
  refuseWhileAutoRuns(projectId, task)
  // Taken before the replacement starts, so a turn it ends at once still counts as its own.
  let startedMs = Date.now()
  const launched = await relaunch(work, entry, preset, (ours) => {
    current(ours)
    refuseWhileAutoRuns(projectId, task)
    // The merge agent works in the destination, which Auto may own too.
    if (entry.request)
      refuseWhileAutoRuns(projectId, taskOfWorktree({ path: entry.request.destination }, projectId))
    if (ours) startedMs = Date.now()
  })
  // Nothing needed starting: the stage was already done, so the stop is answered.
  if (!launched) return true
  if (launched.requestId) tried.set(launched.requestId, used)
  recordSwitch(projectId, task, work.stage, text, automatic)
  // Once its request has settled the lead hears of the stage as the user's, not its workflow's.
  const following = leadRequest(projectId, work.sid)?.state === 'running'
  const origin = launchOrigin(entry) === 'lead' && !following ? 'manual' : launchOrigin(entry)
  await recordStageLaunch({
    projectId,
    task,
    origin,
    action: entry.action as StageAction,
    launched: [launched],
    ...(entry.request ? { request: entry.request } : {}),
    ...(entry.base ? { base: entry.base } : {}),
    ...(launched.goal ? { goal: launched.goal } : {}),
    ...(entry.components ? { components: entry.components } : {}),
    ...(launched.round ? { round: launched.round } : {}),
  }).catch(() => {})
  await followLeadStage(projectId, work.sid, launched, startedMs, text)
  return true
}

/** A lead's running stage goes on under its new agent, so the lead still hears how it ends. */
async function followLeadStage(
  projectId: string,
  previous: string,
  launched: { sessionId: string; requestId?: string },
  startedMs: number,
  text: string,
) {
  const team = projectTeam(projectId)
  const request = leadRequest(projectId, previous)
  const run = savedStage(request?.result)
  if (!team || !request || !run || request.state !== 'running') return
  await controlTeam(team, {
    kind: 'requestState',
    id: request.id,
    state: 'running',
    result: JSON.stringify({ ...run, sessionId: launched.sessionId, startedMs }),
  })
  await controlTeam(team, {
    kind: 'note',
    id: launched.requestId ?? crypto.randomUUID(),
    text: `${text}. Workflow ${request.id} continues with the new agent.`,
    sessions: [launched.sessionId],
  }).catch(() => {})
}

/**
 * Everything the user asked the planner `work` stopped, from Chat's log. Its status report holds
 * only the latest prompt, cut short, which is no request to plan from. Undefined when Chat didn't
 * see all of it: the latest prompt, a reply before the first, or an earlier run that this one may
 * have resumed.
 */
function plannerPrompts(work: LimitedWork, log: SimpleEntry[]) {
  const { sid, session } = work
  if (session.generation === undefined) return undefined
  const own = log.filter((e) => e.sessionId === sid)
  const run = own.filter((e) => e.generation === session.generation)
  const prompts = run.flatMap((e) => (e.kind === 'prompt' ? [e] : []))
  const latest = session.status?.agent?.prompt?.trim()
  if (
    !prompts.length ||
    !latest ||
    !prompts.every((e) => e.text?.trim()) ||
    !normalizeLines(prompts.at(-1)!.text).startsWith(normalizeLines(latest)) ||
    run.some((e) => e.kind === 'reply' && e.atMs < prompts[0].atMs) ||
    own.some((e) => e.generation !== undefined && e.generation < session.generation!)
  )
    return undefined
  return prompts.map((e) => e.text.trim()).join('\n\n')
}

/** How Patchbay's own first prompt to a planner begins (`context.rs`): its briefing says the rest. */
const PLAN_KICKOFF = /^Plan the (story|goal|request) in the .+ section of your briefing\./

/**
 * What a replacement for the planner `work` stopped is asked: how it was started (`goal`, or a
 * story) and what Chat sent it since, or for one started by hand its whole conversation. Undefined
 * when its latest prompt was typed in its terminal, or Chat otherwise didn't see all of it.
 */
function plannerRequest(
  work: LimitedWork,
  entry: ActionEntry,
  log: SimpleEntry[],
  story: boolean,
): string | undefined {
  if (!entry.goal && !story) return plannerPrompts(work, log)
  const { sid, session } = work
  const later = log.flatMap((e) =>
    e.kind === 'prompt' && e.sessionId === sid && e.generation === session.generation
      ? [normalizeLines(e.text)]
      : [],
  )
  const latest = normalizeLines(session.status?.agent?.prompt ?? '')
  if (latest && !PLAN_KICKOFF.test(latest) && !later.at(-1)?.startsWith(latest)) return undefined
  return [entry.goal ?? '', ...later].filter(Boolean).join('\n\n')
}

/** Stop the limited agent, then start its stage again as that stage always starts. */
async function relaunch(
  work: LimitedWork,
  entry: ActionEntry,
  preset: DeviceManifest,
  /** Throws once the switch is no longer wanted; `ours` after the old agent was stopped for it. */
  check: (ours: boolean) => void,
): Promise<{ sessionId: string; requestId?: string; round?: string; goal?: string } | undefined> {
  const { projectId, task, record, sid } = work
  const project = projectOf(projectId)
  if (!project) throw new Error('Open the project first')
  const { backupModel, continuation } = preset
  const takeover = { ...(backupModel ? { backupModel } : {}), continuation }
  const lead = launchOrigin(entry) === 'lead' ? projectTeam(projectId)?.id : undefined
  const target = { projectId, task, takeover, ...(lead ? { chatTeam: lead } : {}) }
  const stop = async () => {
    check(false)
    await stopAndWait(sid, `${work.preset.name} is still stopping. Try again.`)
    check(true)
  }
  switch (entry.action) {
    case 'plan': {
      const next = plannerSessionId(preset.id, projectId, task)
      if (useStore.getState().sessions[next]?.running)
        throw new Error(`${preset.name} already has a planner open here. Continue in its terminal.`)
      const state = projectStateOf(projectId)
      const workspace = state && workspaceOf(state, task)
      const story =
        workspace && workspace.planStoryTerminal === record.metadata.terminalId
          ? workspace.planStory
          : undefined
      const log = workflowLog(workspace?.simple)
      const asked = plannerRequest(work, entry, log, !!story)
      if (asked === undefined || (!story && !asked))
        throw new Error(
          'Patchbay doesn’t have everything this planner was asked. If its saved plan covers it, go on to Build; otherwise start planning again with another agent.',
        )
      // It saved its plan before the limit, and was asked for nothing since: planning is done.
      const askedMs = Math.max(
        entry.atMs,
        ...log.flatMap((e) => (e.kind === 'prompt' && e.sessionId === sid ? [e.atMs] : [])),
      )
      const saved = await planRead(projectId, task ?? undefined).catch(() => null)
      if (saved?.text.trim() && (saved.savedMs ?? 0) >= askedMs) return undefined
      await stop()
      const requestId = await startTerminal(PLAN_SCOPE, preset.id, task, projectId, {
        ...(story
          ? {
              kickoff: { kind: 'planStory' as const },
              story,
              ...(asked ? { planRequest: asked } : {}),
            }
          : { kickoff: { kind: 'planRequest' as const }, planRequest: asked }),
        ...(entry.components ? { components: entry.components } : {}),
        takeover,
      })
      if (!requestId) throw new Error(`${preset.name} did not start.`)
      // Kept with the new launch, so a backup that also runs out can be replaced.
      return { sessionId: next, requestId, ...(asked ? { goal: asked } : {}) }
    }
    case 'implement': {
      const planner = planningAgent(projectId, task)
      if (!planner) throw new Error('Choose an agent for the plan role first')
      await stop()
      return implementPlannerPlan(planner, undefined, preset.id, 'stay', target)
    }
    case 'fix': {
      const source = (await gitWorktrees(projectId)).find((w) => w.path === record.spec.cwd)
      const reviewer = reviewRecordForFix(useStore.getState().sessionRecords, projectId, source)
      if (!reviewer) throw new Error('Review this worktree before fixing its findings')
      await stop()
      return fixReviewFindings(reviewer, undefined, preset.id, 'stay', target)
    }
    case 'review': {
      const branch = record.metadata.branch
      if (!branch) throw new Error('The reviewed branch is unknown. Start the review again.')
      const findings = await reviewRead(projectId, branch)
      if (entry.round && findings?.round && findings.round !== entry.round)
        throw new Error('A newer review of this branch replaced this one.')
      const base = entry.base ?? findings?.base
      if (!base) throw new Error('The review base is unknown. Start the review again.')
      const lane = record.metadata.lane ?? undefined
      const member = findings?.reviewers.find((r) => (r.lane ?? undefined) === lane)
      // It wrote its findings before the limit, so its part of the round is done.
      if (member?.finished) return undefined
      await stop()
      const { started, round } = await startReviewAgents(
        project,
        { worktree: record.spec.cwd, branch, base },
        [preset],
        undefined,
        member && findings ? { round: findings.round, lane } : undefined,
      )
      return { ...started[0], round }
    }
    case 'merge': {
      const request: MergeRequest | undefined = entry.request
      if (!request) throw new Error('Start the merge again from Review.')
      const outcome = await mergeOutcome(project, request)
      if (outcome === 'merged' || outcome === 'alreadyIntegrated') return undefined
      await stop()
      const started = await startMerge({
        project,
        device: preset,
        request,
        // The lead's merges keep their own cleanup setting.
        lead: launchOrigin(entry) === 'lead',
        beforeLaunch: () => check(true),
      })
      if (started.kind !== 'started') throw new Error('The merge did not start')
      return started
    }
    default:
      return undefined
  }
}

function setBusy(key: string, on: boolean) {
  useLimits.setState(({ busy }) => {
    const { [key]: _, ...rest } = busy
    return { busy: on ? { ...rest, [key]: true } : rest }
  })
}
/** This stop is answered; its session may still report it until its next turn, or for good. */
const finish = (key: string) =>
  useLimits.setState(({ done }) => ({ done: { ...done, [key]: true } }))
function fail(key: string, reason: string | undefined) {
  useLimits.setState(({ failed }) => {
    const { [key]: _, ...rest } = failed
    return { failed: reason ? { ...rest, [key]: reason } : rest }
  })
}
function reserve(sid: string, preset: string | undefined) {
  useLimits.setState(({ reserved }) => {
    const { [sid]: _, ...rest } = reserved
    return { reserved: preset ? { ...rest, [sid]: preset } : rest }
  })
}
/** The session each wait continues, by its limit key. */
const waiting = new Map<string, string>()
/** Keep `sid` waiting for its reset at `atMs`. */
function waitFor(key: string, sid: string, atMs: number) {
  waiting.set(key, sid)
  wait(key, atMs)
}
function wait(key: string, atMs: number | undefined) {
  if (atMs === undefined) waiting.delete(key)
  useLimits.setState(({ waits }) => {
    const { [key]: _, ...rest } = waits
    return { waits: atMs === undefined ? rest : { ...rest, [key]: atMs } }
  })
}

/** Whether automatic mode still has `work`'s stop to answer, after waiting on something else. */
const stillAutomatic = (work: LimitedWork) =>
  savedBackups().mode === 'auto' &&
  limitedWork(work.projectId).some(
    (w) => w.key === work.key && !limitClosed(w.session) && limitPending(w.sid, w.session),
  )

/** Whether `sid` still has a turn to continue after its reset: one that exited can't be prompted. */
const canWait = (sid: string) => !!useStore.getState().sessions[sid]?.running

const NO_BACKUP = 'No backup agent has usage left.'
/** Automatic mode's answer to one stop. Whatever it can't do is left for the user, with why. */
async function handle(work: LimitedWork) {
  setBusy(work.key, true)
  let preset: DeviceManifest | undefined
  try {
    await Promise.all([
      refreshUsage({ force: work.record.metadata.adapter === 'antigravity' }),
      loadBackupModels(agentDevices(useStore.getState().devices)),
    ])
    if (!stillAutomatic(work)) return
    const decision = decideBackup(
      { role: work.role, stopped: work.preset, model: work.model, exclude: work.exclude },
      backupContext(),
      // A failed job has no turn to continue, so only stage agents wait.
      !work.job && canWait(work.sid),
    )
    if (decision.kind === 'wait') return waitFor(work.key, work.sid, decision.atMs)
    preset = await reserveUsable(work, decision.kind === 'switch' ? decision.presets : [])
    if (!stillAutomatic(work)) {
      reserve(work.sid, undefined)
      return
    }
    if (!preset) {
      fail(work.key, NO_BACKUP)
      notifyUsage(`${work.label}: ${work.preset.name} is at its usage limit. ${NO_BACKUP}`)
    }
  } catch (error) {
    fail(work.key, String(error))
  } finally {
    setBusy(work.key, false)
  }
  if (preset)
    await continueStage(work, preset, { automatic: true }).catch((error) =>
      notifyUsage(`${work.label} could not switch agents: ${String(error)}`),
    )
}

const CLOSED = 'It was stopped while waiting for its reset.'
const RESUME_MS = 30_000
const restartPaused = (team: ChatTeam | undefined) =>
  team?.state === 'paused' && team.error === RESTART_NOTICE

const runsWithoutJob = (runs: ProviderRun[], target: NonNullable<LimitedWork['job']>) =>
  runs.map((r) =>
    r.id === target.run.id
      ? {
          ...r,
          jobs: r.jobs.map((j) => (j.id === target.job.id ? { ...j, discarded: true } : j)),
        }
      : r,
  )

const isTeamAgent = (agent: LimitedAgent, team: ChatTeam) =>
  agent.kind === 'lead' || (agent.kind === 'work' && agent.work.job?.run.chatTeam === team.id)

function jobResumingAfterRestart(job: ProviderRun['jobs'][number], targetJobId: string) {
  if (job.id === targetJobId) return true
  const sid = job.sessionId
  if (!sid) return false
  const session = useStore.getState().sessions[sid]
  if (!session) return false
  const key = limitKey(sid, session)
  return scheduled(key) || !!useLimits.getState().done[key]
}

const runsIgnoringScheduledJobs = (runs: ProviderRun[], teamId: string, targetJobId: string) =>
  runs.map((r) =>
    r.chatTeam === teamId && r.state === 'paused'
      ? {
          ...r,
          jobs: r.jobs.map((j) =>
            j.state === 'failed' && !j.discarded && jobResumingAfterRestart(j, targetJobId)
              ? { ...j, discarded: true }
              : j,
          ),
        }
      : r,
  )

/** Whether a team paused by a restart may let a scheduled job resume unblock and continue it. */
function canResumeJobAfterRestart(agent: LimitedAgent, team: ChatTeam) {
  if (
    !restartPaused(team) ||
    agent.kind !== 'work' ||
    !agent.work.job ||
    agent.work.job.run.chatTeam !== team.id
  )
    return false
  const runs = useChatTeams.getState().runs[agent.projectId] ?? []
  const session = useStore.getState().sessions[team.lead.sessionId]
  return !teamAutoResumeBlocker(
    team,
    runsIgnoringScheduledJobs(runs, team.id, agent.work.job.job.id),
    session,
  )
}

const teamBlocksResume = (agent: LimitedAgent, team: ChatTeam | undefined) =>
  !!team &&
  isTeamAgent(agent, team) &&
  team.state !== 'running' &&
  !canResumeJobAfterRestart(agent, team)

/**
 * Prompt an agent on once the reset it waited for has come. The stop stays busy until the agent's
 * next turn clears its mark, so nobody following the agent takes the old stop for a new failure.
 */
async function finishWait(
  sid: string,
  key: string,
  wanted: () => boolean,
  agent?: LimitedAgent,
  alive: () => boolean = () => true,
) {
  const failed = (reason: string) => {
    fail(key, reason)
    if (agent) {
      clearLimitResume(key)
      notifyUsage(agent.preset.name + ': ' + reason)
    }
  }

  setBusy(key, true)
  let extendedMs: number | undefined
  let switched = false
  try {
    const record = useStore.getState().sessionRecords.find((r) => r.id === sid)
    await refreshUsage({ force: record?.metadata.adapter === 'antigravity' })
    // Automatic mode may have been turned off, or the user may have answered, meanwhile.
    if (!wanted()) return
    const session = useStore.getState().sessions[sid]
    if (!session || limitKey(sid, session) !== key) return
    if (
      agent &&
      ((agent.session.running && limitClosed(session)) ||
        !limitedAgents(agent.projectId).some((a) => a.key === key && a.kind === agent.kind))
    )
      return
    let target = sid
    let generation = session.generation
    const restarted = !!(agent && !session.running)
    if (agent) {
      const { projectId, task } = agent
      const team = projectTeam(projectId)
      if (teamBlocksResume(agent, team)) return
      const next = resetOffer(agent, Date.now(), true)
      if (next) {
        chooseLimitResume(next, usageResumeOf(key)!.choice)
        return
      }
      refuseWhileAutoRuns(projectId, task)
      if (agent.kind === 'work' && agent.work.job) {
        const job = agent.work.job
        switched = await continueStage(agent.work, agent.preset, { resumed: true, wanted })
        if (!switched || !alive()) return
        const latest = projectTeam(projectId)
        if (
          team &&
          job.run.chatTeam === team.id &&
          restartPaused(team) &&
          latest?.id === team.id &&
          latest.state === 'paused'
        ) {
          // Refresh runs so concurrent or sequential job retries see the latest core state.
          await readChatTeams(projectId).catch(() => {})
          if (!alive()) return
          const refreshed = projectTeam(projectId)
          if (
            refreshed?.id === team.id &&
            restartPaused(refreshed) &&
            !teamAutoResumeBlocker(
              refreshed,
              runsWithoutJob(useChatTeams.getState().runs[projectId] ?? [], job),
              useStore.getState().sessions[refreshed.lead.sessionId],
            )
          )
            await controlTeam(refreshed, { kind: 'resume' })
        }
        return
      }
      if (
        agent.kind === 'lead' &&
        (!team ||
          team.lead.sessionId !== sid ||
          team.reset ||
          leadDeliveryPending(projectId, task, sid, generation ?? 0))
      )
        return
      if (!session.running) {
        if (agent.kind === 'lead' && team) {
          const result = await continueChat(team, { interactive: false })
          target = result.session.id
          generation = result.generation
        } else {
          await sessionResume(sid, crypto.randomUUID(), false, false)
          await reconcileFreshSessions()
          generation = useStore.getState().sessions[sid]?.generation
        }
        if (generation === undefined) throw new Error('No restored session')
        const context = { projectId, task, recipient: target, generation }
        const current = () => useStore.getState().sessions[target]
        await waitForPrompt(context, {
          current: () => (current()?.generation === generation ? context : undefined),
          session: current,
        })
        if (!wanted() || teamBlocksResume(agent, projectTeam(projectId))) return
        refuseWhileAutoRuns(projectId, task)
      }
    } else {
      if (limitClosed(session)) return fail(key, CLOSED)
      // It exited by itself: judged again as a new stop, which a backup can take over.
      if (!session.running) return
      if (session.generation === undefined)
        return fail(key, 'Could not continue after the reset. Continue in its terminal.')
      const preset = record && recordPreset(record)
      const context = backupContext()
      if (preset && presetResetMs(preset, context) !== undefined) {
        // The provider moved its reset. One no longer near is judged again as a new stop.
        extendedMs = nearResetMs(preset, context)
        return
      }
    }
    const before = useStore.getState().sessions[target]
    const targetKey = restarted && before ? limitKey(target, before) : key
    const beforeSince = before?.status?.agent?.sinceMs ?? 0
    const hadLimit = before?.status?.agent?.limitStoppedMs != null
    if (generation === undefined) throw new Error('Missing session generation')
    await withTerminalAuthority(
      target,
      () => terminalPrompt(target, generation!, CONTINUE_PROMPT),
      { take: false },
    )
    wait(key, undefined)
    if (agent?.kind === 'work') {
      const team = projectTeam(agent.projectId)
      if (team)
        await controlTeam(team, {
          kind: 'note',
          id: crypto.randomUUID(),
          text: agent.work.label + ' continued after its usage reset.',
          sessions: [sid],
        }).catch(() => {})
    }
    const deadline = Date.now() + RESUME_MS
    for (;;) {
      const now = useStore.getState().sessions[target]
      if (!now || (restarted ? now.generation !== generation : limitKey(target, now) !== key)) {
        if (agent) clearLimitResume(key)
        return
      }
      if (!now.running) return failed(CLOSED)
      if (restarted) {
        const agentStatus = now.status?.agent
        const started =
          limitKey(target, now) !== targetKey ||
          (!hadLimit &&
            !!agentStatus &&
            (agentStatus.state !== 'idle' || (agentStatus.sinceMs ?? 0) > beforeSince))
        if (started) {
          if (agent) clearLimitResume(key)
          return
        }
      }
      if (Date.now() >= deadline)
        return failed('It did not start again after its reset. Continue in its terminal.')
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  } catch (error) {
    if (!(switched ? alive() : wanted())) return
    failed(`Could not continue after the reset: ${String(error)}`)
  } finally {
    if (extendedMs === undefined) wait(key, undefined)
    else waitFor(key, sid, extendedMs)
    setBusy(key, false)
  }
}

/** The lead at its limit, in automatic mode: a new lead takes the coordination handoff. */
async function handleLead(projectId: string, session: SessionState) {
  const team = projectTeam(projectId)
  if (!team) return
  const record = useStore.getState().sessionRecords.find((r) => r.id === team.lead.sessionId)
  if (!record || team.reset) return
  const key = limitKey(record.id, session)
  // The user may answer it, or turn automatic mode off, during each wait below.
  const pending = () => {
    const latest = projectTeam(projectId)
    const now = useStore.getState().sessions[record.id]
    return (
      savedBackups().mode === 'auto' &&
      latest?.id === team.id &&
      latest.lead.sessionId === record.id &&
      !latest.reset &&
      !!now &&
      limitKey(record.id, now) === key &&
      !limitClosed(now) &&
      limitPending(record.id, now)
    )
  }
  setBusy(key, true)
  try {
    await Promise.all([
      refreshUsage({ force: record.metadata.adapter === 'antigravity' }),
      loadBackupModels(agentDevices(useStore.getState().devices)),
    ])
    if (!pending()) return
    const stopped = recordPreset(record)
    const past = leadTried.get(projectId)
    const earlier = past && Date.now() - past.atMs < LEAD_TRIED_MS ? past.ids : []
    const decision = decideBackup(
      {
        role: 'chat',
        stopped,
        model: recordedModel(record.metadata),
        exclude: earlier,
      },
      backupContext(),
      canWait(record.id),
    )
    if (decision.kind === 'wait') return waitFor(key, record.id, decision.atMs)
    const preset =
      decision.kind === 'switch'
        ? await firstUsable(decision.presets, (p) =>
            checkUnattended(p, { projectId, task: team.task }),
          )
        : undefined
    if (!pending()) return
    if (!preset) return fail(key, NO_BACKUP)
    await changeChatAgent(projectId, team.task, preset.id, preset.backupModel)
    finish(key)
    leadTried.set(projectId, { ids: [...earlier, stopped.id], atMs: Date.now() })
    notifyUsage(
      `${switchText('Chat lead', stopped.name, preset.name)}. Send your last message again.`,
    )
  } catch (error) {
    fail(key, String(error))
  } finally {
    setBusy(key, false)
  }
}

const TICK_MS = 15_000
/** The main window answers each new stop once, in automatic mode, and ends waits at their reset. */
export function followLimits() {
  let disposed = false
  const since = Date.now()
  setLimitsFollowed(since)
  const seenRunning = new Set<string>()
  const attempted = new Set<string>()
  const driveResumes = (now: number) => {
    const state = useStore.getState()
    const preference = wakePreference()
    const offers: UsageOffer[] = []
    const saved = usageResumes()
    const own = ownProjectId()
    for (const [key, r] of Object.entries(saved)) {
      // Its own window schedules and clears it; this one may not list its sessions.
      if (own ? r.projectId !== own : state.remoteProjects?.includes(r.projectId)) continue
      if (preference === 'never' && typeof r.choice === 'object') cancelLimitWake(r.choice.wakeId)
      if (useLimits.getState().busy[key]) continue
      const session = state.sessions[r.sid]
      if (
        r.atMs < now - 7 * DAY ||
        useLimits.getState().done[key] ||
        !state.sessionRecords.some((record) => record.id === r.sid) ||
        (session &&
          (limitKey(r.sid, session) !== key || (limitClosed(session) && seenRunning.has(key))))
      ) {
        clearLimitResume(key)
        continue
      }
    }
    // A user closure may have just removed the permission to reopen an exited agent.
    for (const agent of state.projectOrder.flatMap((id) => limitedAgents(id))) {
      const { key, sid, session } = agent
      if (session.running) seenRunning.add(key)
      if (useLimits.getState().busy[key]) continue
      const r = usageResumeOf(key)
      if (r) {
        if (useLimits.getState().waits[key]) wait(key, undefined)
        // Until the first team poll a restored lead would look like a standalone terminal.
        if (
          r.choice === 'stay' ||
          !useChatTeams.getState().teams[agent.projectId] ||
          state.drivenElsewhere[agent.projectId]
        )
          continue
        const team = projectTeam(agent.projectId)
        if (teamBlocksResume(agent, team)) continue
        if (
          agent.kind === 'lead' &&
          (!team || leadDeliveryPending(agent.projectId, agent.task, sid, session.generation ?? 0))
        )
          continue
        if (
          now >= r.atMs ||
          usageClearedSince(
            useUsage.getState().usage,
            r.windows,
            r.stoppedMs,
            state.usageSettings,
            now,
          )
        ) {
          attempted.add(key)
          const alive = () => {
            const current = useStore.getState()
            return (
              !disposed &&
              current.serviceConnected &&
              current.serviceRetirement === 'idle' &&
              !isQuitting()
            )
          }
          void finishWait(sid, key, () => alive() && scheduled(key), agent, alive)
        }
      } else {
        const offer = limitOffer(agent, now)
        if (!offer) continue
        if (preference === 'ask') offers.push(offer)
        if (preference === 'always' && offer.stoppedMs >= since && !attempted.has(key))
          chooseLimitResume(offer, wakeChoice())
      }
    }
    if (JSON.stringify(offers) !== JSON.stringify(useStore.getState().usageOffers))
      useStore.setState({ usageOffers: offers })
  }
  // Saving a choice updates the workspace synchronously. Finish this pass before checking again.
  let checking = false
  const check = () => {
    if (checking) {
      queueMicrotask(check)
      return
    }
    checking = true
    try {
      checkLimits()
    } finally {
      checking = false
    }
  }
  const checkLimits = () => {
    const state = useStore.getState()
    // Service retirement stops sessions just like quit. The next connection can restore them.
    if (state.serviceRetirement !== 'idle') seenRunning.clear()
    if (
      disposed ||
      isQuitting() ||
      (state.serviceRetirement && state.serviceRetirement !== 'idle') ||
      state.restoring ||
      !state.serviceConnected
    )
      return
    const now = Date.now()
    driveResumes(now)
    for (const handover of handovers.values())
      if (!leadReviewer(handover.projectId, handover.sid))
        handover.failed('Its review ended before a backup started.')
    const { busy, waits } = useLimits.getState()
    const automatic = savedBackups().mode === 'auto'
    for (const [key, atMs] of Object.entries(waits)) {
      const sid = waiting.get(key)
      const session = sid && state.sessions[sid]
      if (!sid || !session || limitKey(sid, session) !== key) {
        // The user prompted or closed it meanwhile.
        wait(key, undefined)
      } else if (!automatic && !busy[key]) {
        // Waiting is automatic mode's; without it the user decides what happens at the reset.
        wait(key, undefined)
      } else if (!session.running && !busy[key]) {
        // Closing it cancels the wait: the work is the user's to hand over, or to leave. One that
        // exited by itself is judged again below, now that it can't be prompted.
        wait(key, undefined)
        if (limitClosed(session) && !useLimits.getState().done[key]) fail(key, CLOSED)
      } else if (atMs <= now && !busy[key]) {
        void finishWait(sid, key, () => savedBackups().mode === 'auto' && !usageResumeOf(key))
      }
    }
    if (!automatic) return
    const fresh = (sid: string, session: SessionState) =>
      limitPending(sid, session) &&
      !useLimits.getState().busy[limitKey(sid, session)] &&
      !useLimits.getState().waits[limitKey(sid, session)]
    for (const projectId of state.projectOrder) {
      const lead = projectTeam(projectId)?.lead.sessionId
      const session = lead ? state.sessions[lead] : undefined
      if (lead && session && limitStopped(session) && fresh(lead, session))
        void handleLead(projectId, session)
      for (const work of limitedWork(projectId))
        // The lead's reviews replace their own members (`council.ts`).
        if (fresh(work.sid, work.session) && !leadReviewer(projectId, work.sid)) void handle(work)
    }
  }
  const stop = useStore.subscribe((s, previous) => {
    if (
      s.sessions !== previous.sessions ||
      s.serviceConnected !== previous.serviceConnected ||
      s.serviceRetirement !== previous.serviceRetirement ||
      s.projectOrder !== previous.projectOrder ||
      s.usageSettings !== previous.usageSettings ||
      s.auto !== previous.auto ||
      s.simple !== previous.simple ||
      s.taskWorkspaces !== previous.taskWorkspaces ||
      s.restoring !== previous.restoring ||
      s.sessionRecords !== previous.sessionRecords ||
      s.workspaceSettings !== previous.workspaceSettings
    )
      check()
  })
  const stopTeams = useChatTeams.subscribe(check)
  const stopUsage = useUsage.subscribe((s, p) => {
    if (s.usage !== p.usage) check()
  })
  const stopLimits = useLimits.subscribe((s, p) => {
    if (
      s.waits !== p.waits ||
      s.failed !== p.failed ||
      Object.keys(p.busy).some((key) => !s.busy[key] && !scheduled(key))
    )
      queueMicrotask(check)
  })
  check()
  const timer = setInterval(check, TICK_MS)
  return () => {
    disposed = true
    stop()
    stopTeams()
    stopUsage()
    stopLimits()
    clearInterval(timer)
    setLimitsFollowed(undefined)
  }
}

/** Whether a running review of the lead's has `sid` as a member. */
export const leadReviewer = (projectId: string, sid: string) =>
  !!projectTeam(projectId)?.requests?.some(
    (r) => r.state === 'running' && r.councilRun?.members.some((m) => m.sessionId === sid),
  )

/** A review member's chosen backup, until the review starts it or gives up. */
interface Handover {
  projectId: string
  sid: string
  preset: DeviceManifest
  /** It runs, launched as `requestId`. */
  launched: (requestId: string) => void
  /** It never started, so the stop is the user's to answer. */
  failed: (reason: string) => void
}
const handovers = new Map<string, Handover>()

/**
 * Whether automatic mode will still answer the stop of `sid`'s stage. `limitPending` knows only the
 * stop: one whose stage was superseded is never switched, so nobody should wait for it.
 */
export function switchPending(projectId: string, sid: string, session: SessionState) {
  if (scheduled(limitKey(sid, session))) return true
  if (!limitPending(sid, session)) return false
  const { busy, waits } = useLimits.getState()
  const key = limitKey(sid, session)
  const agent = session.status?.agent
  return !!(
    busy[key] ||
    waits[key] ||
    // `limitedWork` leaves these out only until they settle.
    agent?.approvalPending ||
    agent?.backgroundWork ||
    limitedWork(projectId).some((w) => w.key === key)
  )
}

/**
 * Who replaces a member of the lead's review that ran out, in automatic mode. `pending` while it
 * waits for its reset; undefined leaves the member failed, and the user the notice.
 */
export async function reviewerBackup(projectId: string, sid: string) {
  const work = limitedWork(projectId).find((w) => w.sid === sid)
  if (work && scheduled(work.key)) return 'pending' as const
  if (!work || !limitPending(sid, work.session)) return undefined
  const { busy, waits } = useLimits.getState()
  if (busy[work.key] || waits[work.key]) return 'pending' as const
  let preset: DeviceManifest | undefined
  setBusy(work.key, true)
  try {
    await Promise.all([
      refreshUsage({ force: work.record.metadata.adapter === 'antigravity' }),
      loadBackupModels(agentDevices(useStore.getState().devices)),
    ])
    // Judged again by the next round: it may be working again, or be the user's to answer.
    if (!stillAutomatic(work)) return 'pending' as const
    const decision = decideBackup(
      { role: 'review', stopped: work.preset, model: work.model, exclude: work.exclude },
      backupContext(),
      canWait(sid),
    )
    if (decision.kind === 'wait') {
      waitFor(work.key, sid, decision.atMs)
      return 'pending' as const
    }
    preset = decision.kind === 'switch' ? await reserveUsable(work, decision.presets) : undefined
    if (!stillAutomatic(work)) {
      reserve(sid, undefined)
      return 'pending' as const
    }
  } finally {
    setBusy(work.key, false)
  }
  if (!preset) {
    fail(work.key, NO_BACKUP)
    return undefined
  }
  const { name } = preset
  // The stop stays busy until the review settles it, so nothing else starts a second replacement.
  setBusy(work.key, true)
  const settle = () => {
    handovers.delete(work.key)
    reserve(sid, undefined)
    setBusy(work.key, false)
  }
  const handover: Handover = {
    projectId,
    sid,
    preset,
    launched: (requestId) => {
      settle()
      fail(work.key, undefined)
      finish(work.key)
      const used = tried.get(launchOf(work.record)) ?? []
      tried.set(requestId, [...new Set([...used, work.preset.id])])
      const text = switchText(work.label, work.preset.name, name)
      recordSwitch(projectId, work.task, work.stage, text, true)
    },
    failed: (reason) => {
      settle()
      fail(work.key, reason)
    },
  }
  handovers.set(work.key, handover)
  return handover
}
