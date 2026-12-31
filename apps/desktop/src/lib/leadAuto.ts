import { verifyLeadConsent } from './leadConsent'
import { AUTO_CONTROL } from './simple'
import { logSimple } from './simpleActions'
import { projectStateOf, useStore, workspaceOf } from '../store'
import {
  AUTO_AGENT_ROLES,
  SEVERITIES,
  type AgentRole,
  type AutoRun,
  type EffortSettings,
  type MergeCleanup,
} from '../types'
import { assigned, autoRoleAgents } from './agentRoles'
import { agentDevices } from './plan'
import {
  resumesByItself,
  EFFORT,
  REDIRECT_STAGES,
  MAX_ROUNDS,
  MERGE_APPROVAL_REASON,
  mergeApprovalPrompt,
  autoOverrides,
  finished,
  chatAutoMergeEnabled,
  resolveAutoDefaults,
  unfinished,
  validOverrides,
} from './autoSettings'
import {
  PATCHBAY_SENDER,
  boundRequestResult,
  controlTeam,
  noteMessageId,
  readChatTeams,
  requestFailure,
  requestTeam,
  type ChatTeam,
} from './chatTeams'
import { fnv1a } from './hash'
import { autoWorktreeCleanupEnabled } from './worktreeCleanup'
import { FOLLOWED, requestStories, savedAutoRun, type LeadAutoRun } from './leadStageRun'
import { gitBranches, gitWorktrees } from './ipc'

type Workflow = NonNullable<ChatTeam['requests']>[number]

export { savedAutoRun, type LeadAutoRun }

/** `newWorktree: true` or `{ branch?, base? }`; anything else asks for no new worktree. */
export function newWorktreeSettings(value: unknown): { branch?: string; base?: string } | null {
  if (value === true) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { branch, base } = value as Record<string, unknown>
  return {
    ...(typeof branch === 'string' && branch.trim() ? { branch: branch.trim() } : {}),
    ...(typeof base === 'string' && base.trim() ? { base: base.trim() } : {}),
  }
}

/** `wanted`, or the first `wanted-N` no existing branch uses. */
export function freeBranch(wanted: string, branches: readonly string[]) {
  const taken = new Set(branches)
  if (!taken.has(wanted)) return wanted
  for (let i = 2; ; i++) if (!taken.has(`${wanted}-${i}`)) return `${wanted}-${i}`
}

/**
 * Ends a result whose run goes on after it settles: `followLeadAuto` reports how it ends, or that
 * it paused again after a resume.
 */
export { FOLLOWED }

/** The run a settled `startAuto` started, saved on the request as `follow`, even once it ended. */
export interface LeadAutoFollow {
  task: string | null
  /** Kept through every resume, so it names the run whatever runId it has now. */
  ownershipId: string
  /** The run the settled result reported. */
  runId: string
  story?: string
  stories?: string[]
  branch?: string
}

export function savedFollow(value: unknown): LeadAutoFollow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { task, ownershipId, runId, story, stories, branch } = value as Record<string, unknown>
  if (typeof task !== 'string' && task !== null) return null
  if (typeof ownershipId !== 'string' || !ownershipId) return null
  if (typeof runId !== 'string' || !runId) return null
  return {
    task,
    ownershipId,
    runId,
    ...(typeof story === 'string' ? { story } : {}),
    ...(Array.isArray(stories) ? { stories: stories.filter(nonEmptyPreset) } : {}),
    ...(typeof branch === 'string' ? { branch } : {}),
  }
}

/** The id a run keeps through resumes, skips and stops, which a request saves to follow it. */
const lineage = (run: AutoRun | null | undefined) => run?.ownershipId ?? run?.runId

function storyRunLabel(run: Pick<LeadAutoRun, 'story' | 'stories'>) {
  return run.stories?.length
    ? `Stories ${run.stories.join(', ')}`
    : run.story
      ? `Story ${run.story}`
      : 'The Auto run'
}

/**
 * What settles a lead's Auto request, or null while the run still works or waits on something
 * that resumes by itself.
 */
export function autoOutcome(
  run: AutoRun | null | undefined,
  saved: LeadAutoRun,
  request: string,
): { state: 'completed' | 'failed' | 'needsUser'; text: string } | null {
  const label = storyRunLabel(saved)
  const where = saved.branch ? ` (worktree branch ${saved.branch})` : ''
  // A run that waits on the user is followed after it settles (`followLeadAuto`).
  const followed = ` ${FOLLOWED}`
  const reason = (fallback: string) => run?.reason?.trim() || fallback
  // Resume, skip and stop give the run new ids; its first one stays its `ownershipId`.
  if (!run || (run.runId !== saved.runId && run.ownershipId !== saved.runId))
    return {
      state: 'failed',
      text: `${label}${where}: its Auto run was replaced or removed. Inspect the worktree.`,
    }
  if (run.status === 'done') return { state: 'completed', text: `${label}${where} is done.` }
  if (run.status === 'stopped')
    return {
      state: 'failed',
      text: `${label}${where} was stopped: ${reason('no reason recorded')}.`,
    }
  if (run.status === 'failed')
    return { state: 'failed', text: `${label}${where} failed: ${reason('no reason recorded')}.` }
  // A restart restores the merge gate as a pause that keeps its reason: still the user's merge.
  if (
    run.stage === 'mergeGate' &&
    (run.status === 'waitingOnYou' ||
      (run.status === 'paused' &&
        run.pauseKind === 'needsUser' &&
        !run.stopPending &&
        (run.reason === MERGE_APPROVAL_REASON || run.reason === mergeApprovalPrompt(run))))
  )
    return {
      state: 'completed',
      text: mergeApprovalPrompt(
        run,
        `${label}${where} is waiting for the user's merge approval. Don't merge it: the user approves merges.`,
      ),
    }
  // The user asked it to stop; a resume would restart what they meant to end.
  if (run.status === 'paused' && run.stopPending)
    return {
      state: 'needsUser',
      text: `${label}${where} did not finish stopping: ${reason('its agents are still stopping')}. Tell the user; don't resume it.${followed}`,
    }
  if (run.status === 'paused' && run.pauseKind === 'lead')
    return {
      state: 'needsUser',
      text: `${label}${where} is paused, as you paused it. Use resumeAuto with {"request": "${request}"} once the user wants it to go on.${followed}`,
    }
  if (run.status === 'paused' && (run.pauseKind === 'user' || !run.pauseKind))
    return {
      state: 'needsUser',
      text: `${label}${where} was paused by the user. Use resumeAuto with {"request": "${request}"} only if they ask.${followed}`,
    }
  // An agent's own question is the user's to answer. A run waiting on it goes on by itself once
  // they do; a run recovery paused on it stays paused until it is resumed.
  if (run.waitingFor === 'agentInput' && run.status === 'waitingOnYou')
    return {
      state: 'needsUser',
      text: `${label}${where} needs the user: ${reason('it is waiting for input')}. Its run continues once they act; don't retry it or answer for them.${followed}`,
    }
  if (run.waitingFor === 'agentInput' && run.status === 'paused')
    return {
      state: 'needsUser',
      text: `${label}${where} is paused until the user answers its agent: ${reason('it is waiting for input')}. Don't answer for them. Once they have, ask whether to resume it; only after they agree, use resumeAuto with {"request": "${request}"}.${followed}`,
    }
  // Every other pause that won't resume by itself (interrupted, inactive, a blocked restart, a
  // usage wait without resume, a spent fix budget) is what Continue Auto moves on: the lead may
  // do that for the user, once they agree.
  if (run.status === 'waitingOnYou' || (run.status === 'paused' && !resumesByItself(run)))
    return {
      state: 'needsUser',
      text: `${label}${where} is paused: ${reason('it is waiting for the user')}. Tell the user why and ask whether to resume it. Only after they agree, use resumeAuto with {"request": "${request}"}; never resume it without asking.${followed}`,
    }
  return null
}

/** The worktree a `startAuto` request runs in, for pauseAuto, resumeAuto and stopAuto. */
export function leadAutoTask(team: ChatTeam, id: string): string | null {
  const started = team.requests?.find((r) => r.id === id && r.action === 'startAuto')
  if (!started) throw new Error(`Unknown startAuto request ${id}`)
  const fresh = newWorktreeSettings(started.settings.newWorktree)
  const follow = savedFollow(started.follow)
  if (follow) return follow.task
  const saved = savedAutoRun(started.result)
  if (saved && (saved.task || !fresh)) return saved.task
  if (!fresh) return requestTeam(team, started, { started: true }).task
  // A settled request's result is its outcome text; its story still names the worktree.
  const story = projectStateOf(team.projectId)?.stories.find(
    (s) => requestStories(started.settings).includes(s.id) && s.task,
  )
  if (!story?.task) throw new Error(`Workflow ${id}'s story is no longer linked to its worktree`)
  return story.task
}

export interface PendingAutoStart {
  request: Workflow
  task: string | null
  saved: LeadAutoRun | null
}

const PENDING_START_STATES = new Set<Workflow['state']>([
  'queued',
  'waiting',
  'starting',
  'running',
])

function pendingTaskOf(team: ChatTeam, request: Workflow): string | null | undefined {
  const saved = savedAutoRun(request.result)
  if (saved) return saved.task
  if (newWorktreeSettings(request.settings.newWorktree)) return undefined
  return typeof request.settings.worktree === 'string' ? request.settings.worktree : team.task
}

/** A `startAuto` request that is still waiting to start (no `runId` or `follow` yet). */
export function pendingStartRequest(team: ChatTeam, id: string): PendingAutoStart | null {
  const start = team.requests?.find((r) => r.id === id && r.action === 'startAuto')
  if (!start || !PENDING_START_STATES.has(start.state) || savedFollow(start.follow)) return null
  const saved = savedAutoRun(start.result)
  if (start.state === 'running') {
    return saved && !saved.runId ? { request: start, task: saved.task, saved } : null
  }
  const task =
    saved?.task ??
    (newWorktreeSettings(start.settings.newWorktree)
      ? null
      : typeof start.settings.worktree === 'string'
        ? start.settings.worktree
        : team.task)
  return { request: start, task, saved }
}

/** A lead launch reserves its selection while the new worktree is being created. */
export function assertNoPendingStories(
  team: ChatTeam,
  items: Pick<import('../types').Story, 'id' | 'title'>[],
  ownRequest?: string,
) {
  for (const other of team.requests ?? []) {
    if (
      other.id === ownRequest ||
      other.action !== 'startAuto' ||
      (ownRequest && other.state === 'queued') ||
      !pendingStartRequest(team, other.id)
    )
      continue
    const ids = requestStories(other.settings)
    const busy = items.find((item) => ids.includes(item.id))
    if (busy) throw new Error(`Story “${busy.title}” already has a pending Auto start`)
  }
}

/** Check every team in `projectId` for pending lead Auto starts touching `items`. */
export async function assertNoPendingInProject(
  projectId: string,
  items: Pick<import('../types').Story, 'id' | 'title'>[],
  ownRequest?: string,
  fallbackTeam?: ChatTeam,
) {
  const teams = await readChatTeams(projectId)
  const all =
    fallbackTeam && !teams.some((t) => t.id === fallbackTeam.id) ? [...teams, fallbackTeam] : teams
  for (const team of all) assertNoPendingStories(team, items, ownRequest)
}

/** The sole `startAuto` request still waiting to start in `task`, if there is one. */
export function pendingStartInTask(team: ChatTeam, task: string | null): PendingAutoStart | null {
  const matches = (team.requests ?? []).filter((r) => {
    if (r.action !== 'startAuto' || !PENDING_START_STATES.has(r.state) || savedFollow(r.follow))
      return false
    const saved = savedAutoRun(r.result)
    if (r.state === 'running') return !!saved && !saved.runId && saved.task === task
    return pendingTaskOf(team, r) === task
  })
  if (matches.length !== 1) return null
  const request = matches[0]
  return { request, task, saved: savedAutoRun(request.result) }
}

/** The command a lead control issues on a pending `startAuto` request, if any. */
export function pendingStartCommand(
  action: string,
  settings: { device?: unknown },
): 'pause' | 'continue' | 'stop' | null {
  return action === 'pauseAuto'
    ? 'pause'
    : action === 'stopAuto'
      ? 'stop'
      : action === 'resumeAuto' && settings.device == null
        ? 'continue'
        : null
}

/** Outcome copy when a lead or user stops a `startAuto` request before or while it starts. */
function autoStoppedText(
  run: Pick<LeadAutoRun, 'story' | 'branch'>,
  createsWorktree: boolean,
  by: 'user' | 'lead',
  started: boolean,
) {
  const who = by === 'lead' ? 'the lead' : 'the user with Stop work'
  const when = started ? 'while' : 'before'
  const where = run.branch ? ` in worktree branch ${run.branch}` : ''
  const ended = started ? '; that run is stopped' : ''
  return createsWorktree
    ? `Stopped by ${who} ${when} story ${run.story}'s Auto run started${ended}. The story is in the backlog again: don't start it again unless the user asks.`
    : `Stopped by ${who} ${when} ${run.story ? `story ${run.story}'s ` : 'the '}Auto run started${where}${ended}.`
}

/** Pause, resume, or stop a `startAuto` request whose run has not settled yet. */
export async function controlPendingStart(
  team: ChatTeam,
  pending: PendingAutoStart,
  command: 'pause' | 'continue' | 'stop',
) {
  const { request } = pending
  const key = launchKey(team, request)
  return withRequestLock(key, async () => {
    const freshTeam = (await readChatTeams(team.projectId)).find((t) => t.id === team.id)
    const freshRequest = freshTeam?.requests?.find((r) => r.id === request.id)
    if (!freshRequest || freshRequest.action !== 'startAuto')
      throw new Error(`Unknown startAuto request ${request.id}`)
    if (!PENDING_START_STATES.has(freshRequest.state) || savedFollow(freshRequest.follow))
      throw new Error('This Auto start is no longer waiting to start. Inspect agent team.')
    const saved = savedAutoRun(freshRequest.result)
    if (freshRequest.state !== 'running') {
      const fresh = !!newWorktreeSettings(freshRequest.settings.newWorktree)
      const ids = requestStories(freshRequest.settings)
      const story = saved?.story ?? ids[0]
      const branch = saved?.branch
      if (command === 'stop') {
        await controlTeam(team, {
          kind: 'requestState',
          id: freshRequest.id,
          state: 'failed',
          result: autoStoppedText({ story, branch }, fresh, 'lead', false),
        })
        return 'Auto start canceled before it began.'
      }
      if (command === 'continue') throw new Error('Auto start is not paused.')
      if (saved?.pendingControl === 'pause') return 'Auto start is already paused.'
      const next: LeadAutoRun = saved
        ? { ...saved, pendingControl: 'pause' }
        : fresh
          ? { task: null, ...(story ? { story } : {}), pendingControl: 'pause' }
          : {
              task: pending.task,
              ...(story ? { story } : {}),
              starting: true,
              plannedRunId: crypto.randomUUID(),
              pendingControl: 'pause',
            }
      if (freshRequest.settings.stories) next.stories = ids
      await save(team, freshRequest, next)
      return 'Auto start paused before it began; resume it to continue.'
    }
    if (!saved) throw new Error('The Auto run can no longer be tracked. Inspect the worktree.')
    // `launch` finished and saved `runId` while this control waited: act on the live run
    // instead of overwriting `runId` with a stale pending payload.
    if (saved.runId) {
      const state = projectStateOf(team.projectId)
      const current = state && workspaceOf(state, saved.task).auto
      if (!current || lineage(current) !== saved.runId)
        throw new Error('The original Auto run was replaced or is unavailable. Inspect agent team.')
      const { leadAutoControl } = await import('./chatWork')
      return leadAutoControl(team.projectId, saved.task, command)
    }
    if (command === 'stop') {
      if (saved.pendingControl === 'stop') return 'This Auto start is already being stopped.'
      await save(team, freshRequest, { ...saved, pendingControl: 'stop' })
      return launching.has(key)
        ? 'Auto start canceled; the run will stop if setup finishes.'
        : 'Auto start canceled before it began.'
    }
    if (saved.pendingControl === 'stop')
      throw new Error(
        `This Auto start is already being stopped, so it can't be ${command === 'pause' ? 'paused' : 'resumed'}.`,
      )
    if (command === 'pause') {
      if (saved.pendingControl === 'pause') return 'Auto start is already paused.'
      await save(team, freshRequest, { ...saved, pendingControl: 'pause' })
      return 'Auto start paused before it began; resume it to continue.'
    }
    if (saved.pendingControl !== 'pause')
      throw new Error('Auto is still starting and is not paused.')
    const { pendingControl: _pendingControl, ...rest } = saved
    await save(team, freshRequest, rest)
    return 'Auto start resumed; it will begin once ready.'
  })
}

const ASK_MERGE = { mode: 'ask', destinationBranch: '' } as const

const nonEmptyPreset = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

function parsePresetList(
  name: string,
  value: unknown,
  { allowEmpty }: { allowEmpty: boolean },
): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`${name} must be a list of agent preset ids`)
  const ids: string[] = []
  for (const item of value) {
    if (!nonEmptyPreset(item)) throw new Error(`${name} entries must be non-empty preset ids`)
    if (!ids.includes(item)) ids.push(item)
  }
  if (!allowEmpty && !ids.length) throw new Error(`${name} must include at least one preset id`)
  return ids
}

function parseExplicitAgents(value: unknown): Partial<Record<AgentRole, string>> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('agents must be an object mapping roles to preset ids')
  const known = new Set<string>(AUTO_AGENT_ROLES)
  const out: Partial<Record<AgentRole, string>> = {}
  for (const [role, preset] of Object.entries(value as Record<string, unknown>)) {
    if (preset === undefined) continue
    if (!known.has(role))
      throw new Error(
        `Unknown agent role "${role}" (expected one of: ${AUTO_AGENT_ROLES.join(', ')})`,
      )
    if (!nonEmptyPreset(preset)) throw new Error(`agents.${role} must be a non-empty preset id`)
    out[role as AgentRole] = preset
  }
  return Object.keys(out).length ? out : undefined
}

const OVERRIDE_KEYS = ['maxRounds', 'severityFloor', 'validate'] as const
const OVERRIDES_HELP = `overrides takes maxRounds (0–${MAX_ROUNDS}), severityFloor (${SEVERITIES.join('|')}) and validate (true|false)`

/** The Advanced effort settings the lead named, checked as the Auto dialog's are. */
function parseOverrides(value: unknown): Partial<EffortSettings> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(OVERRIDES_HELP)
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).find(
    (key) => record[key] !== undefined && !(OVERRIDE_KEYS as readonly string[]).includes(key),
  )
  if (unknown) throw new Error(`Unknown override "${unknown}": ${OVERRIDES_HELP}`)
  const entries = Object.entries(record).filter(([, v]) => v !== undefined && v !== null)
  const overrides = Object.fromEntries(entries) as Partial<EffortSettings>
  if (!validOverrides(overrides)) throw new Error(`Invalid overrides: ${OVERRIDES_HELP}`)
  return overrides
}

const CLEANUPS: readonly MergeCleanup[] = ['ask', 'keep', 'delete']
const MERGE_KEYS = ['mode', 'destinationBranch', 'cleanup'] as const
const MERGE_HELP = `merge takes mode (ask), destinationBranch and cleanup (${CLEANUPS.join('|')})`

/** The merge fields the lead named: optional `mode: 'ask'`, `destinationBranch`, and `cleanup`. */
function parseMerge(value: unknown): Partial<AutoRun['merge']> | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value))
    throw new Error('merge must be an object: {mode: ask, destinationBranch?, cleanup?}')
  const record = value as Record<string, unknown>
  const unknown = Object.keys(record).find(
    (key) => record[key] !== undefined && !(MERGE_KEYS as readonly string[]).includes(key),
  )
  if (unknown) throw new Error(`Unknown merge setting "${unknown}": ${MERGE_HELP}`)
  const { mode, destinationBranch, cleanup } = record
  if (mode !== undefined && mode !== 'ask')
    throw new Error('Lead-started Auto requires merge approval')
  const out: Partial<AutoRun['merge']> = {}
  if (mode === 'ask') out.mode = 'ask'
  if (destinationBranch !== undefined) {
    if (typeof destinationBranch !== 'string' || !destinationBranch.trim())
      throw new Error('merge.destinationBranch must be a non-empty branch name')
    out.destinationBranch = destinationBranch.trim()
  }
  if (cleanup !== undefined) {
    if (!CLEANUPS.includes(cleanup as MergeCleanup))
      throw new Error(`merge.cleanup must be one of: ${CLEANUPS.join(', ')}`)
    out.cleanup = cleanup as MergeCleanup
  }
  return out
}

/**
 * Verify the lead's explicit merge settings against Git before creating a worktree or starting
 * Auto: reject unknown branches before worktree creation, and reject explicit merge settings when
 * a project-folder run will run in place with no merge.
 */
async function validateLeadMerge(
  team: ChatTeam,
  state: NonNullable<ReturnType<typeof projectStateOf>>,
  fresh: ReturnType<typeof newWorktreeSettings>,
  settings: import('./auto').AutoSettings,
  explicitMerge: Partial<AutoRun['merge']> | undefined,
) {
  if (!explicitMerge) return
  const branches = await gitBranches(team.projectId)
  const destination = settings.merge.destinationBranch
  if (destination && !branches.includes(destination))
    throw new Error(`Unknown merge destination branch "${destination}"`)
  if (fresh) return
  const worktrees = await gitWorktrees(team.projectId)
  const sourceTask = team.task ? state.tasks.find((t) => t.id === team.task) : undefined
  const source = team.task
    ? worktrees.find((w) => w.path === sourceTask?.worktree)
    : worktrees.find((w) => w.current)
  if (destination && source?.branch === destination)
    throw new Error(`merge.destinationBranch cannot be the current branch "${destination}"`)
  if (!team.task && source) {
    const { DEFAULT_BRANCHES, defaultMergeDestination, reviewBase } = await import('./reviewGate')
    const resolvedDestination = destination || defaultMergeDestination(source, worktrees, branches)
    const branchBase = reviewBase(source, state.tasks, worktrees, branches, {
      destination: resolvedDestination,
    })
    const runsInPlace =
      !branchBase && (branches.length <= 1 || DEFAULT_BRANCHES.includes(source.branch ?? ''))
    if (runsInPlace)
      throw new Error(
        'Auto runs in place in the project folder, with no merge; omit merge or run in a worktree',
      )
  }
}

/** The request's Auto settings, its story and whether it creates a worktree. */
export async function prepare(team: ChatTeam, request: Workflow, options?: { cited?: string }) {
  const state = projectStateOf(team.projectId)
  if (!state) throw new Error('Project is unavailable')
  // `worktree` chose where the run works (`requestTeam`); it is no Auto setting.
  const {
    story: singular,
    stories: plural,
    newWorktree,
    worktree: _worktree,
    device: requestedDevice,
    agents: requestedAgents,
    reviewers: requestedReviewers,
    scanners: requestedScanners,
    workers: requestedWorkers,
    overrides: requestedOverrides,
    merge: requestedMerge,
    instruction,
    ...requested
  } = request.settings
  if (requested.stage !== undefined && !REDIRECT_STAGES.some((s) => s === requested.stage))
    throw new Error('Choose a valid Auto stage. Only the user can approve a merge.')
  if (
    requested.effort !== undefined &&
    (typeof requested.effort !== 'string' || !Object.hasOwn(EFFORT, requested.effort))
  )
    throw new Error('Choose a valid Auto effort')
  if (requested.goal !== undefined && typeof requested.goal !== 'string')
    throw new Error('Auto goal must be text')
  for (const key of Object.keys(requested))
    if (
      !['stage', 'goal', 'effort', 'autonomous', 'background', 'resumeOnUsageReset'].includes(key)
    )
      throw new Error('Unsupported Auto setting: ' + key)
  for (const key of ['autonomous', 'background', 'resumeOnUsageReset']) {
    if (requested[key] !== undefined && typeof requested[key] !== 'boolean')
      throw new Error(key + ' must be a boolean')
  }
  const ids = requestStories(request.settings)
  if (
    plural !== undefined &&
    (singular !== undefined ||
      !Array.isArray(plural) ||
      !ids.length ||
      ids.length !== plural.length ||
      new Set(ids).size !== ids.length ||
      !ids.every(nonEmptyPreset))
  )
    throw new Error('Choose distinct stories')
  const storyId = ids[0]
  const fresh = newWorktreeSettings(newWorktree)
  if (fresh && typeof storyId !== 'string') throw new Error('newWorktree needs a story')
  // Loaded only for a story, the board's code and its imports aren't needed otherwise.
  const stories = typeof storyId === 'string' ? await import('./stories') : undefined
  const foundStory =
    stories && typeof storyId === 'string'
      ? await stories.findStoryWithBoard(team.projectId, storyId)
      : undefined
  const story = foundStory?.story
  const selection = foundStory
    ? stories!.autoSelection(foundStory.board, ids, team.projectId)
    : undefined
  const previous = workspaceOf(state, team.task).auto
  const { devices, agentRoles } = useStore.getState()
  if (requestedDevice !== undefined && !nonEmptyPreset(requestedDevice))
    throw new Error('device must be a non-empty agent preset id')
  const explicitDevice = requestedDevice
  const explicitAgents = parseExplicitAgents(requestedAgents)
  const requestedReviewerIds = parsePresetList('reviewers', requestedReviewers, {
    allowEmpty: false,
  })
  const requestedScannerIds = parsePresetList('scanners', requestedScanners, { allowEmpty: true })
  const requestedWorkerIds = parsePresetList('workers', requestedWorkers, { allowEmpty: true })
  const explicitOverrides = parseOverrides(requestedOverrides)
  const explicitMerge = parseMerge(requestedMerge)
  const installedIds = new Set(agentDevices(devices).map((d) => d.id))
  const namedPresets = [
    ...new Set([
      ...(explicitDevice ? [explicitDevice] : []),
      ...Object.values(explicitAgents ?? {}),
      ...(requestedReviewerIds ?? []),
      ...(requestedScannerIds ?? []),
      ...(requestedWorkerIds ?? []),
    ]),
  ]
  const unavailable = namedPresets.filter((id) => !installedIds.has(id))
  if (unavailable.length)
    throw new Error(
      `Agent preset${unavailable.length > 1 ? 's' : ''} ${unavailable.map((id) => `"${id}"`).join(', ')} ${unavailable.length > 1 ? 'are' : 'is'} unavailable`,
    )
  // An explicit `device` fills unnamed single-agent stages without overriding configured reviewers,
  // scanners or sub-builders; it fills `review` only when the review role has no installed preset.
  const deviceRoles: AgentRole[] = [
    'plan',
    'implement',
    'fix',
    'merge',
    ...(assigned(devices, agentRoles, 'review').length ? [] : (['review'] as const)),
  ]
  const pickedAgents = explicitDevice
    ? {
        ...(Object.fromEntries(deviceRoles.map((role) => [role, explicitDevice])) as Partial<
          Record<AgentRole, string>
        >),
        ...explicitAgents,
      }
    : explicitAgents
  const resolved = autoRoleAgents(devices, agentRoles, {
    agents: pickedAgents,
    reviewers: requestedReviewerIds,
    scanners: requestedScannerIds,
    workers: requestedWorkerIds,
    fallback: team.lead.preset.id,
  })
  const inherited: AutoRun['merge'] = fresh ? ASK_MERGE : (previous?.merge ?? ASK_MERGE)
  // Never inherit `delete` silently: a new run deletes only when asked with consent.
  const safeInherited: AutoRun['merge'] =
    inherited.cleanup === 'delete' ? { ...inherited, cleanup: 'ask' } : inherited
  // With Auto deciding cleanup, only a choice the lead names or a Keep picked then overrides it.
  const decides = autoWorktreeCleanupEnabled()
  const { cleanup: _cleanup, ...undecided } = safeInherited
  const keptByChoice = safeInherited.cleanup === 'keep' && safeInherited.keepChosen
  const baseMerge = decides && !keptByChoice ? undecided : safeInherited
  const workspace = useStore.getState().workspaceSettings
  // A tracker's text (on the story or any descendant, or carried over from a previous run on
  // the same worktree) never runs unattended or merges automatically.
  const importedFrom =
    selection?.imported?.extension ?? (!fresh ? previous?.importedFrom : undefined)
  const automatic =
    !importedFrom && chatAutoMergeEnabled(workspace) && explicitMerge?.mode !== 'ask'
  const appDefaults = resolveAutoDefaults(workspace, state.chatMode)
  const prevDefaults = new Set(previous?.defaultOverrides ?? [])
  // A fresh story worktree never inherits the lead worktree's overrides; on the same worktree,
  // strip keys copied from older app-wide defaults so changing or clearing defaults takes effect.
  const rawPrevOverrides = fresh ? undefined : autoOverrides(state.chatMode, previous?.overrides)
  const prevOverrides = rawPrevOverrides
    ? (Object.fromEntries(
        Object.entries(rawPrevOverrides).filter(
          ([k]) => !prevDefaults.has(k as keyof EffortSettings),
        ),
      ) as Partial<EffortSettings>)
    : undefined
  const hasPrevOverrides = !!prevOverrides && Object.keys(prevOverrides).length > 0
  const hasAppOverrides = Object.keys(appDefaults.overrides).length > 0
  let mergedOverrides =
    explicitOverrides || hasPrevOverrides || hasAppOverrides
      ? {
          ...prevOverrides,
          ...appDefaults.overrides,
          ...explicitOverrides,
        }
      : undefined
  const defaultOverrides = (Object.keys(appDefaults.overrides) as (keyof EffortSettings)[]).filter(
    (k) =>
      !(
        automatic &&
        (k === 'severityFloor' || (k === 'validate' && appDefaults.effective.validate))
      ) && explicitOverrides?.[k] === undefined,
  )
  if (automatic) {
    // Later entries are stricter. A lead-selected effort or override cannot weaken the user's floor
    // or turn off validation enabled by the user's defaults.
    const floor = appDefaults.effective.severityFloor
    const selected = explicitOverrides?.severityFloor ?? prevOverrides?.severityFloor
    const useFloor = !selected || SEVERITIES.indexOf(selected) < SEVERITIES.indexOf(floor)
    mergedOverrides = { ...mergedOverrides, severityFloor: useFloor ? floor : selected }
    if (useFloor) defaultOverrides.push('severityFloor')
    if (appDefaults.effective.validate) {
      const selectedValidate = explicitOverrides?.validate ?? prevOverrides?.validate
      mergedOverrides = { ...mergedOverrides, validate: true }
      if (selectedValidate !== true) defaultOverrides.push('validate')
    }
  }
  const view = useStore.getState()
  const offScreen = view.project?.id !== team.projectId || view.activeTask !== team.task
  const settings = {
    goal: team.checkpoint.goal,
    effort: appDefaults.effort,
    // Never inherit permission from another run.
    merge: {
      ...baseMerge,
      ...explicitMerge,
      mode: automatic ? 'auto' : 'ask',
      ...(decides && explicitMerge?.cleanup === 'keep' && { keepChosen: true }),
    },
    overrides: mergedOverrides,
    ...(defaultOverrides.length ? { defaultOverrides } : {}),
    autonomous: previous?.autonomous,
    background: previous?.background,
    resumeOnUsageReset: previous?.resumeOnUsageReset,
    // A new worktree's run works unattended, beside whatever the user has on screen.
    ...(fresh ? { autonomous: true, resumeOnUsageReset: true } : {}),
    ...requested,
    ...(fresh || (offScreen && requested.background === undefined) ? { background: true } : {}),
    ...(!previous &&
    (offScreen || requested.background === true) &&
    requested.resumeOnUsageReset === undefined
      ? { resumeOnUsageReset: true }
      : {}),
    // A story's own text is the goal, as in the Auto panel, even beside a requested goal.
    ...(story
      ? {
          goal: selection!.goal + (plural && requested.goal ? '\n\n' + requested.goal : ''),
          storyId: story.id,
          storyIds: ids,
          storyGoal: selection!.goal,
        }
      : {}),
    // A tracker's text (on the story or any descendant, or from the previous run) never runs unattended.
    ...(importedFrom ? { importedFrom, autonomous: false, resumeOnUsageReset: false } : {}),
    device: resolved.device,
    agents: resolved.agents,
    ...(pickedAgents?.fix ? { fixChosen: true } : {}),
    reviewers: resolved.reviewers.length > 1 ? resolved.reviewers : undefined,
    scanners: resolved.scanners,
    workers: resolved.workers,
  } as import('./auto').AutoSettings
  const consent =
    settings.merge.cleanup === 'delete'
      ? options?.cited !== undefined
        ? { cited: options.cited }
        : verifyLeadConsent(team, instruction, 'Deleting the worktree after Auto merges')
      : undefined
  return { state, fresh, story, stories, selection, settings, explicitMerge, consent }
}

// Branches chosen for worktrees still being created, so concurrent starts never pick the same one.
const reserved = new Map<string, Set<string>>()
async function reserveBranch(projectId: string, wanted: string) {
  const branches = await gitBranches(projectId)
  const taken = reserved.get(projectId) ?? new Set<string>()
  reserved.set(projectId, taken)
  const branch = freeBranch(wanted, [...branches, ...taken])
  taken.add(branch)
  return branch
}
const releaseBranch = (projectId: string, branch: string | undefined) =>
  branch && reserved.get(projectId)?.delete(branch)

const requestLocks = new Map<string, Promise<unknown>>()
/** Serialize read-modify-write updates to a `startAuto` request's JSON payload. */
async function withRequestLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = requestLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(
    () => gate,
    () => gate,
  )
  requestLocks.set(key, tail)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (requestLocks.get(key) === tail) requestLocks.delete(key)
  }
}

const save = (team: ChatTeam, request: Workflow, run: LeadAutoRun) =>
  controlTeam(team, {
    kind: 'requestState',
    id: request.id,
    state: 'running',
    result: JSON.stringify(run),
  })

/** Team state and any pending pause/stop on `request`, or undefined if unreadable. */
async function readLaunchState(team: ChatTeam, request: Workflow) {
  const teams = await readChatTeams(team.projectId).catch(() => undefined)
  const fresh = teams?.find((t) => t.id === team.id)
  if (!fresh) return undefined
  const freshRequest = fresh.requests?.find((r) => r.id === request.id)
  const saved = savedAutoRun(freshRequest?.result)
  return {
    state: fresh.state,
    requestState: freshRequest?.state,
    saved,
    pendingControl: saved?.pendingControl,
  }
}

/**
 * A save refused while Auto started: Stop work may have failed the request, and then the run it
 * started stops too. Only a request seen running or completed keeps its run, so a failed read
 * still stops it.
 */
async function stopRefusedRun(team: ChatTeam, request: Workflow, task: string | null) {
  const fresh = (await readChatTeams(team.projectId).catch(() => []))
    .find((t) => t.id === team.id)
    ?.requests?.find((r) => r.id === request.id)
  if (fresh?.state === 'running' || fresh?.state === 'completed') return
  try {
    ;(await import('./auto')).stopAuto(team.projectId, task)
  } catch {
    // Already stopped, or another actor holds it: nothing of this request's runs on.
  }
}

function logDelete(team: ChatTeam, cited: string) {
  logSimple(team.projectId, null, {
    kind: 'action',
    action: AUTO_CONTROL,
    stage: 'merge',
    origin: 'lead',
    text: 'Auto will delete the worktree after merging',
    cited,
  })
}

/**
 * Start the lead's Auto request, optionally in a new worktree for its story. It stays running
 * until `settleLeadAuto` sees the run finish, reach the merge gate or need the user, and that
 * result wakes the lead.
 */
export async function startLeadAuto(team: ChatTeam, request: Workflow) {
  const prepared = await prepare(team, request)
  const { state, fresh, story, stories, settings, explicitMerge, consent } = prepared
  if (prepared.selection) {
    await assertNoPendingInProject(team.projectId, prepared.selection.items, request.id, team)
    stories!.assertAvailable(team.projectId, prepared.selection.items, fresh ? null : team.task)
  }
  const group = request.settings.stories ? { stories: settings.storyIds } : {}
  await validateLeadMerge(team, state, fresh, settings, explicitMerge)
  if (!fresh || !story || !stories) {
    // A run in another worktree is named by its branch, so the lead can tell the user where.
    const branch = team.task ? state.tasks.find((t) => t.id === team.task)?.branch : undefined
    const run: LeadAutoRun = {
      task: team.task,
      ...(story ? { story: story.id, ...group } : {}),
      ...(branch ? { branch } : {}),
      ...(consent ? { cited: consent.cited } : {}),
      starting: true,
      plannedRunId: crypto.randomUUID(),
    }
    // Saved before Auto starts, so a restart retries or adopts only this run.
    await withRequestLock(launchKey(team, request), () => save(team, request, run))
    launch(team, request, run, prepared)
    return
  }
  const { branchFor } = await import('./tasks')
  const branch = await reserveBranch(
    team.projectId,
    fresh.branch ?? (branchFor(story.title) || `story-${story.id}`),
  )
  const run: LeadAutoRun = {
    task: null,
    story: story.id,
    ...group,
    previousStories: prepared.selection?.items.map(({ id, task, taskHead, autoRunId }) => ({
      id,
      task,
      taskHead,
      autoRunId,
    })),
    branch,
    ...(consent ? { cited: consent.cited } : {}),
    plannedRunId: crypto.randomUUID(),
  }
  try {
    // Saved before anything is created, so a restart finds this branch's worktree or makes it.
    await withRequestLock(launchKey(team, request), () => save(team, request, run))
  } catch (error) {
    releaseBranch(team.projectId, branch)
    throw error
  }
  launch(team, request, run)
}

/** Where a story worktree starts: as asked, else where its Auto run will merge. */
async function storyBase(
  projectId: string,
  request: Workflow,
  merge: { destinationBranch: string },
) {
  const asked = newWorktreeSettings(request.settings.newWorktree)?.base
  if (asked || merge.destinationBranch) return asked || merge.destinationBranch
  const [worktrees, branches] = await Promise.all([gitWorktrees(projectId), gitBranches(projectId)])
  const { defaultMergeDestination } = await import('./reviewAgents')
  // An explicit base also makes git create the branch, never check out a remote one of that name.
  return defaultMergeDestination(undefined, worktrees, branches) || undefined
}

/** The worktree a restart left behind for this branch, or a new one. */
async function storyWorktree(team: ChatTeam, request: Workflow, run: LeadAutoRun) {
  const existing = projectStateOf(team.projectId)?.tasks.find((t) => t.branch === run.branch)
  if (existing) return existing.id
  const { settings, story, selection, stories } = await prepare(team, request, {
    cited: run.cited,
  })
  await assertNoPendingInProject(team.projectId, selection!.items, request.id, team)
  stories!.assertAvailable(team.projectId, selection!.items, null)
  const { createBackgroundTask } = await import('./tasks')
  try {
    const created = await createBackgroundTask(team.projectId, {
      title: story!.title,
      branch: run.branch!,
      base: await storyBase(team.projectId, request, settings.merge),
      components: selection!.components,
    })
    return created.id
  } finally {
    releaseBranch(team.projectId, run.branch)
  }
}

/**
 * Where a standalone worktree starts unless asked: local main/master, never whatever branch the
 * project folder has open, so unrelated work doesn't come along. Always explicit, so git creates
 * the branch instead of checking out a remote one of the same name.
 */
async function standaloneBase(projectId: string) {
  const [branches, { DEFAULT_BRANCHES }] = await Promise.all([
    gitBranches(projectId),
    import('./reviewGate'),
  ])
  return DEFAULT_BRANCHES.find((branch) => branches.includes(branch)) ?? 'HEAD'
}

export async function createLeadWorktree(team: ChatTeam, settings: Workflow['settings']) {
  const { title, branch, base, components = [] } = settings
  const branchName = branch == null ? undefined : nonEmptyPreset(branch) ? branch.trim() : null
  const baseName = base == null ? undefined : nonEmptyPreset(base) ? base.trim() : null
  if (!nonEmptyPreset(title) || branchName === null || baseName === null)
    throw new Error('Provide a title and valid optional branch and base')
  const state = projectStateOf(team.projectId)
  if (
    !state ||
    !Array.isArray(components) ||
    components.some((id) => !state.nodes.some((n) => n.id === id))
  )
    throw new Error('Unknown worktree components')
  const { branchFor, createBackgroundTask } = await import('./tasks')
  // A branch the user named may be a remote one to check out, which an added base would prevent.
  const start = baseName ?? (branchName ? undefined : await standaloneBase(team.projectId))
  const chosen = await reserveBranch(team.projectId, branchName ?? (branchFor(title) || 'work'))
  try {
    const task = await createBackgroundTask(team.projectId, {
      title: title.trim(),
      branch: chosen,
      base: start,
      components: [...new Set<string>(components)],
    })
    return JSON.stringify({
      id: task.id,
      branch: task.branch ?? chosen,
      path: task.worktree,
      ...(start ? { base: start } : {}),
    })
  } finally {
    releaseBranch(team.projectId, chosen)
  }
}

/**
 * Stop the Auto run that `launch` or `settleLeadAuto` matched when a pending stop applies.
 * Only calls the guarded 3-arg `stopAuto` when the run is unfinished, skips finished runs so their
 * real outcome is preserved, and reports whether the run actually stopped.
 */
async function stopMatchedAuto(
  team: ChatTeam,
  run: Pick<LeadAutoRun, 'task' | 'story' | 'branch'>,
  current: AutoRun | undefined,
  expectedRunId: string | undefined,
  createsWorktree: boolean,
  by: 'user' | 'lead',
): Promise<{ outcome: 'stopped' | 'finished' | 'unstopped'; text: string }> {
  const owns = !!current?.runId && (!expectedRunId || lineage(current) === expectedRunId)
  if (!owns || !current) {
    return { outcome: 'stopped', text: autoStoppedText(run, createsWorktree, by, false) }
  }
  if (unfinished(current.status)) {
    try {
      await (await import('./auto')).stopAuto(team.projectId, run.task, current, { by })
      return { outcome: 'stopped', text: autoStoppedText(run, createsWorktree, by, true) }
    } catch {
      const refreshed = projectStateOf(team.projectId)
      const after = refreshed ? workspaceOf(refreshed, run.task).auto : undefined
      if (after && lineage(after) === lineage(current) && after.status === 'stopped') {
        return { outcome: 'stopped', text: autoStoppedText(run, createsWorktree, by, true) }
      }
      if (after && lineage(after) === lineage(current) && finished(after.status)) {
        return { outcome: 'finished', text: autoStoppedText(run, createsWorktree, by, false) }
      }
      const who = by === 'lead' ? 'the lead' : 'the user with Stop work'
      const where = run.branch ? ` in worktree branch ${run.branch}` : ''
      return {
        outcome: 'unstopped',
        text: `Stopped by ${who} while ${run.story ? `story ${run.story}'s ` : 'the '}Auto run started${where}, but that run could not be stopped. Inspect agent team.`,
      }
    }
  }
  if (current.status === 'stopped') {
    return { outcome: 'stopped', text: autoStoppedText(run, createsWorktree, by, true) }
  }
  // Already done or failed before the pending stop ran: preserve that outcome.
  return { outcome: 'finished', text: autoStoppedText(run, createsWorktree, by, false) }
}

const launching = new Set<string>()
const launchKey = (team: ChatTeam, request: Workflow) =>
  `${team.projectId}\n${team.id}\n${request.id}`

/**
 * Start Auto detached from the provider-run tick, creating a story's worktree first when asked.
 * Waiting for worktree setup must not hold up the tick that drives every project.
 */
function launch(
  team: ChatTeam,
  request: Workflow,
  saved: LeadAutoRun,
  initial?: Awaited<ReturnType<typeof prepare>>,
) {
  const key = launchKey(team, request)
  if (launching.has(key)) return
  launching.add(key)
  void (async () => {
    let run = saved
    const createsWorktree = !!newWorktreeSettings(request.settings.newWorktree) && !!run.story
    const where = run.branch ? ` in worktree branch ${run.branch}` : ''
    const settle = async (result: string, state: 'failed' | 'waiting' = 'failed') => {
      if (createsWorktree && state === 'failed') {
        const stories = await import('./stories')
        if (run.task && run.plannedRunId && run.previousStories)
          await stories
            .restoreStories(team.projectId, run.task, run.plannedRunId, run.previousStories)
            .catch(() => {})
      }
      const after =
        createsWorktree && state === 'failed' && run.task
          ? ' The worktree stays for the user to inspect or delete.'
          : ''
      await controlTeam(team, {
        kind: 'requestState',
        id: request.id,
        state,
        result: boundRequestResult(`${result}${after}`),
      }).catch(() => {})
    }
    const stoppedText = (by: 'user' | 'lead', started: boolean) =>
      autoStoppedText(run, createsWorktree, by, started)
    const grouped = (run.stories?.length ?? 0) > 1
    const storyIds = run.stories?.length ? run.stories : run.story ? [run.story] : []
    const storyTarget = grouped ? `stories ${storyIds.join(', ')}` : `story ${storyIds[0]}`
    const fail = (what: string, error: unknown) => {
      const message = requestFailure(error, false).result
      const restored = grouped
        ? "The stories are back in their previous state: don't start them again in this backlog run unless the user asks."
        : "The story is back in its previous state: don't start it again in this backlog run unless the user asks."
      return settle(
        createsWorktree
          ? `${
              run.task
                ? `Worktree branch ${run.branch} was created for ${storyTarget}, but ${what}`
                : grouped
                  ? `Worktree for ${storyTarget} could not be created`
                  : `Story ${storyIds[0]}'s worktree could not be created`
            }: ${message}. ${restored}`
          : `${what}${where}: ${message}.`,
      )
    }
    /**
     * Paused work waits to start until work continues; stopped work never starts it. Whether to
     * go on, read again before each step that creates something.
     */
    const proceed = () =>
      withRequestLock(key, async () => {
        const latest = await readLaunchState(team, request)
        if (!latest) return false
        if (latest.state === 'stopped' || latest.pendingControl === 'stop') {
          await settle(stoppedText(latest.pendingControl === 'stop' ? 'lead' : 'user', false))
          return false
        }
        if (latest.pendingControl === 'pause') return false
        return latest.state === 'running'
      })
    try {
      if (createsWorktree) {
        const stories = await import('./stories')
        if (!run.plannedRunId) {
          const savedId = await withRequestLock(key, async () => {
            const latest = await readLaunchState(team, request)
            if (!latest || latest.pendingControl || latest.state !== 'running') return false
            run = { ...run, plannedRunId: crypto.randomUUID() }
            await save(team, request, run)
            return true
          }).catch(() => false)
          if (!savedId) return
        }
        const reserveStories = async () => {
          if (run.story && run.task && run.plannedRunId)
            await stories.claimStories(
              team.projectId,
              run.task,
              run.plannedRunId,
              run.stories ?? [run.story],
              undefined,
              undefined,
              undefined,
              request.id,
            )
        }
        if (!run.task) {
          if (!(await proceed())) return releaseBranch(team.projectId, run.branch)
          try {
            run = { ...run, task: await storyWorktree(team, request, run) }
          } catch (error) {
            return await fail('', error)
          }
          const next = await withRequestLock(key, async () => {
            const latest = await readLaunchState(team, request)
            if (!latest) return 'defer' as const
            if (latest.state === 'stopped' || latest.pendingControl === 'stop') {
              const byLead = latest.pendingControl === 'stop'
              await save(team, request, byLead ? { ...run, pendingControl: 'stop' } : run).catch(
                () => {},
              )
              await settle(stoppedText(byLead ? 'lead' : 'user', false))
              return 'stop' as const
            }
            if (latest.pendingControl === 'pause') {
              try {
                await save(team, request, { ...run, pendingControl: 'pause' })
              } catch (error) {
                useStore
                  .getState()
                  .setMessage(
                    `Worktree branch ${run.branch} was created for ${storyTarget}, but its paused request could not be saved: ${String(error)}`,
                    undefined,
                    undefined,
                    'warning',
                  )
              }
              try {
                await reserveStories()
              } catch (error) {
                await fail('the stories could not be linked', error)
                return 'stop' as const
              }
              return 'pause' as const
            }
            try {
              await save(team, request, run)
            } catch (error) {
              await fail('its request could not be saved', error)
              return 'stop' as const
            }
            return 'go' as const
          })
          if (next !== 'go') return
        }
        try {
          // Linked at once, so `agent stories` no longer offers it as next while Auto starts.
          await reserveStories()
        } catch (error) {
          return await fail(
            grouped
              ? 'the stories could not be linked to it'
              : 'the story could not be linked to it',
            error,
          )
        }
      }
      if (!run.plannedRunId) {
        const assigned = await withRequestLock(key, async () => {
          const latest = await readLaunchState(team, request)
          if (!latest) return false
          if (latest.state === 'stopped' || latest.pendingControl === 'stop') {
            await settle(stoppedText(latest.pendingControl === 'stop' ? 'lead' : 'user', false))
            return false
          }
          if (latest.pendingControl === 'pause' || latest.state !== 'running') return false
          run = { ...run, plannedRunId: crypto.randomUUID() }
          try {
            await save(team, request, run)
          } catch {
            return false
          }
          return true
        })
        if (!assigned) return
      } else if (!(await proceed())) {
        return
      }
      try {
        const { settings, consent } =
          !createsWorktree && initial ? initial : await prepare(team, request, { cited: run.cited })
        const { startAuto } = await import('./auto')
        await startAuto(team.projectId, run.task, {
          ...settings,
          runId: run.plannedRunId,
          leadRequestId: request.id,
        })
        if (consent) logDelete(team, consent.cited)
      } catch (error) {
        if (!createsWorktree) {
          const failure = requestFailure(error, true)
          if (failure.state === 'waiting') {
            await withRequestLock(key, async () => {
              const latest = await readLaunchState(team, request)
              if (!latest) return
              if (latest.state === 'stopped' || latest.pendingControl === 'stop')
                return await settle(
                  stoppedText(latest.pendingControl === 'stop' ? 'lead' : 'user', false),
                )
              if (latest.pendingControl === 'pause') return
              return await settle(failure.result, 'waiting')
            })
            return
          }
          return await settle(`Auto did not start${where}: ${failure.result}.`)
        }
        return await fail('Auto did not start', error)
      }
      // Stop or pause while Auto started: honor it against the run that just began, holding the
      // lock across read + control + save so a concurrent controlPendingStart cannot be lost.
      const outcome = await withRequestLock(key, async () => {
        const after = await readLaunchState(team, request)
        if (!after) return 'defer' as const
        const state = projectStateOf(team.projectId)
        const current = state ? workspaceOf(state, run.task).auto : undefined
        const runId = current && lineage(current)
        const ownsCurrent = !!runId && (!run.plannedRunId || runId === run.plannedRunId)
        if (after.state === 'stopped' || after.pendingControl === 'stop') {
          const by = after.pendingControl === 'stop' ? 'lead' : 'user'
          const stop = await stopMatchedAuto(
            team,
            run,
            ownsCurrent ? current : undefined,
            run.plannedRunId,
            createsWorktree,
            by,
          )
          if (stop.outcome !== 'finished') {
            await settle(stop.text)
            return 'stopped' as const
          }
        }
        if (after.state !== 'stopped' && after.pendingControl === 'pause') {
          if (ownsCurrent) {
            try {
              const auto = await import('./auto')
              await auto.pauseAuto(team.projectId, run.task, auto.PAUSED_BY_LEAD, 'lead', {
                reportFailure: true,
              })
            } catch {
              const refreshed = projectStateOf(team.projectId)
              const status = refreshed ? workspaceOf(refreshed, run.task).auto?.status : undefined
              if (!status || !['paused', 'stopped', 'done', 'failed'].includes(status))
                return 'defer' as const
            }
          }
        }
        // A missed save leaves the runId out, and `settleLeadAuto` adopts only `plannedRunId`.
        if (ownsCurrent && runId) {
          const {
            previousStories: _previousStories,
            starting: _starting,
            plannedRunId: _plannedRunId,
            previousRunId: _previousRunId,
            pendingControl: _pendingControl,
            ...started
          } = run
          await save(team, request, { ...started, runId }).catch(() =>
            stopRefusedRun(team, request, run.task),
          )
        }
        return 'started' as const
      })
      if (outcome !== 'started') return
    } finally {
      // Only now, so no settle starts Auto again while this one still saves its run.
      launching.delete(key)
    }
  })()
}

/** Report a running Auto request once its run settles; a closed project waits for reopening. */
export async function settleLeadAuto(team: ChatTeam, request: Workflow) {
  const saved = savedAutoRun(request.result)
  const finish = (state: 'completed' | 'failed' | 'needsUser', result: string) =>
    controlTeam(team, { kind: 'requestState', id: request.id, state, result })
  if (!saved)
    return finish('failed', 'The Auto run can no longer be tracked. Inspect the worktree.')
  const state = projectStateOf(team.projectId)
  if (!state) return
  if (!saved.runId) {
    const key = launchKey(team, request)
    if (launching.has(key)) return
    const fresh = !!newWorktreeSettings(request.settings.newWorktree)
    const restart = await withRequestLock(key, async () => {
      if (launching.has(key)) return false
      const latest = await readLaunchState(team, request)
      if (!latest || (latest.requestState && latest.requestState !== 'running')) return false
      const currentSaved = latest.saved ?? saved
      if (currentSaved.runId) return false
      const stopped = async (text: string) => {
        if (fresh && currentSaved.task && currentSaved.story) {
          const stories = await import('./stories')
          if (currentSaved.plannedRunId && currentSaved.previousStories)
            await stories
              .restoreStories(
                team.projectId,
                currentSaved.task,
                currentSaved.plannedRunId,
                currentSaved.previousStories,
              )
              .catch(() => {})
        }
        const after =
          fresh && currentSaved.task ? ' The worktree stays for the user to inspect or delete.' : ''
        await finish('failed', `${text}${after}`)
      }
      // Paused work launches nothing; stopped work cancels an unstarted request.
      const launches = latest.state === 'running'
      const stopBy: 'user' | 'lead' | null =
        currentSaved.pendingControl === 'stop' ? 'lead' : latest.state === 'stopped' ? 'user' : null
      // A restart interrupted creating the worktree: find or create it, then start Auto.
      if (fresh && !currentSaved.task) {
        if (stopBy) {
          await stopped(autoStoppedText(currentSaved, fresh, stopBy, false))
          return false
        }
        if (currentSaved.pendingControl === 'pause') return false
        if (!currentSaved.branch) return launches
        if (launches) launch(team, request, currentSaved)
        return false
      }
      const latestState = projectStateOf(team.projectId)
      if (!latestState) return false
      const current = workspaceOf(latestState, currentSaved.task).auto
      // Auto started but its run was not saved: adopt only this request's pre-allocated run id
      // (or a legacy dedicated new-worktree run without previousRunId), never a user's run.
      const matchesRequest =
        !!current?.runId &&
        (currentSaved.plannedRunId
          ? lineage(current) === currentSaved.plannedRunId
          : fresh && !currentSaved.previousRunId)
      if (matchesRequest) {
        if (stopBy) {
          const stop = await stopMatchedAuto(
            team,
            currentSaved,
            current,
            currentSaved.plannedRunId,
            fresh,
            stopBy,
          )
          if (stop.outcome !== 'finished') {
            await stopped(stop.text)
            return false
          }
        }
        if (!stopBy && currentSaved.pendingControl === 'pause') {
          try {
            const auto = await import('./auto')
            await auto.pauseAuto(team.projectId, currentSaved.task, auto.PAUSED_BY_LEAD, 'lead', {
              reportFailure: true,
            })
          } catch {
            const refreshed = projectStateOf(team.projectId)
            const status = refreshed
              ? workspaceOf(refreshed, currentSaved.task).auto?.status
              : undefined
            if (!status || !['paused', 'stopped', 'done', 'failed'].includes(status)) return false
          }
        }
        const {
          previousStories: _previousStories,
          starting: _starting,
          plannedRunId: _plannedRunId,
          previousRunId: _previousRunId,
          pendingControl: _pendingControl,
          ...started
        } = currentSaved
        await save(team, request, { ...started, runId: lineage(current) })
        return false
      }
      if (stopBy) {
        await stopped(autoStoppedText(currentSaved, fresh, stopBy, false))
        return false
      }
      if (currentSaved.pendingControl === 'pause') return false
      // A restart interrupted the start before Auto began: start it again.
      if (fresh || currentSaved.starting) {
        if (launches) launch(team, request, currentSaved)
        return false
      }
      await finish('failed', 'The Auto run can no longer be tracked. Inspect the worktree.')
      return false
    })
    if (restart) {
      try {
        await startLeadAuto(team, request)
      } catch (error) {
        await finish('failed', requestFailure(error, false).result).catch(() => {})
      }
    }
    return
  }
  const run = workspaceOf(state, saved.task).auto
  if (await stopping(team, saved.task, run)) return
  const outcome = autoOutcome(run, saved, request.id)
  if (!outcome) return
  // Keep a durable target even when the terminal result replaces the request's JSON.
  // A failed run can be retried, and a merge wait can be redirected back to review. A done or
  // stopped run keeps it too: it says whose the run's reviewers were (`leadLaunches`).
  if (!run || (lineage(run) !== saved.runId && run.runId !== saved.runId))
    return finish(outcome.state, outcome.text)
  const follow: LeadAutoFollow = {
    task: saved.task,
    ownershipId: lineage(run)!,
    runId: run.runId,
    ...(saved.story ? { story: saved.story } : {}),
    ...(saved.stories ? { stories: saved.stories } : {}),
    ...(saved.branch ? { branch: saved.branch } : {}),
  }
  await controlTeam(team, {
    kind: 'requestState',
    id: request.id,
    state: outcome.state,
    result: outcome.text,
    follow,
  })
}

/** A confirmed Stop first parks its run as paused: only how the stop ends is an outcome. */
async function stopping(team: ChatTeam, task: string | null, run: AutoRun | null | undefined) {
  return !!run?.stopPending && (await import('./auto')).autoStopping(team.projectId, task)
}

/**
 * A request settled because its run needed or was paused by the user, and that run went on: tell
 * the lead with its next delivery whenever the run reaches an outcome other than the ones it heard
 * (it ends, is replaced, or a resume of it pauses for the user again), so its summary stays
 * current. The notes are passive: the lead asks the user about a new pause once something next
 * wakes it.
 */
export async function followLeadAuto(team: ChatTeam, request: Workflow) {
  const follow = savedFollow(request.follow)
  if (follow) return followRun(team, request, follow)
  if (!request.result?.endsWith(FOLLOWED)) return
  // Requests settled before follow records were saved are followed through their story, to its
  // end, with the one note those builds sent.
  if (!requestStories(request.settings).length) return
  if (legacyNoted(team, request)) return
  const state = projectStateOf(team.projectId)
  const story = state?.stories.find(
    (s) => requestStories(request.settings).includes(s.id) && s.autoRunId,
  )
  if (!state || !story?.autoRunId) return
  const run = workspaceOf(state, story.task).auto
  // Resumes and replacements relink the story to each new run id; older builds saved the lineage.
  if (!run || (run.runId !== story.autoRunId && lineage(run) !== story.autoRunId)) return
  if (await stopping(team, story.task, run)) return
  // A worktree the request created is named by its branch, as in the request's result.
  const branch = newWorktreeSettings(request.settings.newWorktree)
    ? state.tasks.find((t) => t.id === story.task)?.branch
    : undefined
  const outcome = autoOutcome(
    run,
    { task: story.task, runId: run.runId, story: story.id, ...(branch ? { branch } : {}) },
    request.id,
  )
  if (!outcome || outcome.text.endsWith(FOLLOWED)) return
  await noteOutcome(team, request, story.autoRunId, outcome.text)
}

/**
 * Follow the run by its ownership, which every new runId keeps. A replaced or removed run is
 * noted once. A request addressed to the old run cannot control its replacement.
 */
async function followRun(team: ChatTeam, request: Workflow, follow: LeadAutoFollow) {
  const state = projectStateOf(team.projectId)
  if (!state) return
  const run = workspaceOf(state, follow.task).auto
  const { ownershipId: _ownership, ...saved } = follow
  if (!run || lineage(run) !== follow.ownershipId) {
    // Only while the lead thinks it waits on the user: a run that ended may be cleaned up.
    if (!lastHeard(team, request)?.endsWith(FOLLOWED)) return
    const gone = autoOutcome(undefined, saved, request.id)
    if (gone) await noteOutcome(team, request, follow.ownershipId, gone.text)
    return
  }
  if (await stopping(team, follow.task, run)) return
  const outcome = autoOutcome(run, { ...saved, runId: run.runId }, request.id)
  if (!outcome) return
  // The settle already reported this outcome under this runId.
  if (run.runId === follow.runId && outcome.text === request.result) return
  await noteOutcome(team, request, run.runId, outcome.text)
}

/** Starts the id of every follow note (`noteOutcome`). */
export const FOLLOW_NOTE_PREFIX = 'auto-'
const hex = (text: string) => fnv1a(text).toString(16).padStart(8, '0')
const followIntro = (request: string) => `Update on workflow ${request}: `
/** Starts the ids of a request's follow notes. */
const followIds = (request: string) =>
  `${FOLLOW_NOTE_PREFIX}${hex(`a\n${request}`)}${hex(`b\n${request}`)}-`

/**
 * Whether a request followed through its story already sent its one note: the `auto-<request>` id
 * older builds wrote, or a hashed id this build writes (`noteOutcome`).
 */
function legacyNoted(team: ChatTeam, request: Workflow) {
  const legacy = noteMessageId(`${FOLLOW_NOTE_PREFIX}${request.id}`)
  const prefix = noteMessageId(followIds(request.id))
  return team.messages.some(
    (m) => m.sender === PATCHBAY_SENDER && (m.id === legacy || m.id.startsWith(prefix)),
  )
}

/** The outcome the lead last heard about a followed request: its latest note, else its result. */
function lastHeard(team: ChatTeam, request: Workflow) {
  const prefix = noteMessageId(followIds(request.id))
  const note = team.messages.findLast(
    (m) => m.id.startsWith(prefix) && m.sender === PATCHBAY_SENDER,
  )
  return note ? note.text.slice(followIntro(request.id).length) : request.result
}

/**
 * Note `outcome`, reached under `runId`, once per request: its id names the request and what it
 * reports (`auto-<request>-<report>`), short whatever the request id's length (core allows 80),
 * and core keeps one message per id, so refreshes that overlap never note the same outcome twice.
 * An outcome noted before under the same runId (one pause, another, then the first again) is not
 * noted again.
 */
async function noteOutcome(team: ChatTeam, request: Workflow, runId: string, outcome: string) {
  const text = followIntro(request.id) + outcome
  const id = `${followIds(request.id)}${hex(`a\n${runId}\n${text}`)}${hex(`b\n${runId}\n${text}`)}`
  if (team.messages.some((m) => m.id === noteMessageId(id) && m.sender === PATCHBAY_SENDER)) return
  await controlTeam(team, { kind: 'note', id, text, sessions: [] })
}
