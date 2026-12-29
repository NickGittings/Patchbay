import { ownProjectId } from './mainWindow'
import { forgetCoordination } from './chatRevisions'
import { inputFailure } from './terminals'
import { preparingBuilds, BUILD_UNCERTAIN } from './buildTransition'
import { buildControl } from './ipc'
import { teamFor, resetLead, useChatTeams } from './chatTeams'
import { readOnlyLeadEnabled } from './leadReadOnly'
import { beginAgentChat, claimAgentChat, endAgentChat } from './agentChats'
import { leadTileClosed, withClosedLead } from './simple'
import { sessionLive } from './sessionList'
import { isAutoOwned, isUnknownProtection, sessionProtection } from './sessionProtection'
import { launchedRun, logLaunch } from './simpleActions'
import { requireProviderAuth } from './providerAuth'
import { waitForSetup } from './worktreeSetup'
import { hydrateReplies, persistChangedReplies, persistReplies } from './simpleReplies'
import { addProgress, hydrateActivity, hydrateProgress } from './activity'
import { stopAndWait } from './stopAndWait'
import { sessionFromSnapshot } from './sessionState'
import { listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import { releaseMapEdit, sessionForget, sessionsList, terminalCloseGuard } from './ipc'
import { launchFailureText, warnReservedFolder } from './reservedWorktree'
import { executeExtensionCommand } from '../extensions/host'
import { extensionTerminalRun } from './ipc'
import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'

import { showsSession } from './windows'
import {
  MAP_AGENT_TERMINAL,
  MAP_SCOPE,
  STACK_AGENT_TERMINAL,
  PLAN_SCOPE,
  showsInBuild,
  isReservedScope,
  TASK_ROOT_SCOPE,
  type Project,
  type AutoBrief,
  type Kickoff,
  type RuntimeTerminal,
  type SessionRecord,
  type SessionState,
  sessionMetadata,
  sessionId,
  type TerminalEvent,
  type TerminalSnapshot,
  type TerminalSpec,
  type ServiceIssue,
  type StartupFailure,
} from '../types'
import {
  mapAgentStart,
  stackAgentStart,
  onTerminalEvent,
  onInputFailure,
  taskRootStart,
  planStart,
  terminalSnapshot,
  terminalStart,
  terminalStop,
  serviceRetire,
} from './ipc'
import { peersFor, planTerminals } from './plan'
import { roleTerminal } from './agentRoles'
import { rejectionText, withModel } from './agentModels'
import { savePlanDraft } from './planDrafts'
import { autoRuns } from './autoState'
import { unfinished } from './autoSettings'
import { requestGitRefresh } from './git'
import {
  disposeAll,
  disposeTerminal,
  hasTerminal,
  hasTerminalHost,
  markOutputGeneration,
  replayOutput,
  requestRedraw,
  restoreModes,
  restoreOutput,
  writeNote,
  writeOutput,
  terminalIds,
} from './terminals'

/**
 * How far this window's xterm has got through a session's current run. `complete`
 * means it holds the run from its first byte, so a snapshot only needs to fill the tail.
 */
interface Cursor {
  generation: number
  end: number
  complete: boolean
}

const lastSeq = new Map<string, Cursor>()
const SERVICE_EVENT = 'patchbay://service'
const SERVICE_RETIREMENT_EVENT = 'patchbay://service-retirement'

const serviceStatus = () =>
  invoke<{
    connected: boolean
    instanceId: string
    retirement?: ServiceRetirement
    /** A previous build kept running work through an update. */
    outdated?: boolean
    issue?: ServiceIssue | null
    startup?: StartupFailure | null
  }>('service_status')

/** Window event fired after the service connection comes back. */
export const RECONNECTED_EVENT = 'patchbay:reconnected'

/** The process generation whose output this window currently displays. */
export const sessionGeneration = (sid: string) => lastSeq.get(sid)?.generation
const pending = new Map<string, TerminalEvent[]>()
type HydratedRun = Pick<TerminalSnapshot, 'generation' | 'running' | 'end'>
interface Hydration {
  terminal: boolean
  request: Promise<HydratedRun | null>
}
const hydration = new Map<string, Hydration>()
const deferredForgets = new Set<string>()
/** Known sessions the last reconcile found unlisted, forgotten if the next one agrees. */
let unlisted = new Set<string>()
// Snapshot coverage is separate from live replies: seeing sequence N doesn't mean we saw 1…N.
const replySnapshots = new Map<string, { generation: number; sequence: number }>()
const fetchingReplies = new Map<string, symbol>()
// What each reconcile last persisted per session (`persistChangedReplies`' key), so unchanged replies aren't
// logged again on every pass.
const persistedReplies = new Map<string, string>()
export function launchingProject(id: string) {
  return [...starting.keys(), ...restarting.keys()].some(
    (sid) => sessionMetadata.get(sid)?.projectId === id,
  )
}
const starting = new Map<string, Promise<string | undefined>>()
const restarting = new Map<string, Promise<string | undefined>>()
// Keep successful shared-agent launches until their request can be matched to a run.
const pendingChatLaunches = new Map<
  string,
  { projectId: string; task: string | null; requestId: string }
>()

function claimPendingChat(
  sid: string,
  requestId: string | undefined,
  run: Pick<TerminalSnapshot, 'generation' | 'startedMs'> | null | undefined,
) {
  const launch = pendingChatLaunches.get(sid)
  if (!launch || launch.requestId !== requestId || !run) return
  claimAgentChat(launch.projectId, launch.task, sid, run.generation, run.startedMs)
  pendingChatLaunches.delete(sid)
  endAgentChat(sid)
}

const closing = new Set<string>()
const terminalKey = (projectId: string, componentId: string, terminalId: string) =>
  JSON.stringify([projectId, componentId, terminalId])
/** Sessions being closed on their own, leaving the terminal's copies in other worktrees alone. */
const closingSessions = new Set<string>()
const isClosing = (launch: Launch) =>
  closingSessions.has(launch.sid) ||
  closing.has(terminalKey(launch.projectId, launch.componentId, launch.terminalId))
let listening: Promise<void> | undefined
/** Events at or below this generation belong to a project that has since been closed. */
let floor = 0
/** Bumped by `resetSessions` so in-flight hydrations don't write into the new project. */
let epoch = 0

/** Forget local state when the last pane releases this session. */
export function forgetSession(sid: string) {
  if (hasTerminalHost(sid)) {
    deferredForgets.add(sid)
    return
  }
  deferredForgets.delete(sid)
  lastSeq.delete(sid)
  hydration.delete(sid)
  pending.delete(sid)
  replySnapshots.delete(sid)
  persistedReplies.delete(sid)
  fetchingReplies.delete(sid)
  mapPresets.delete(sid)
  fixSessions.delete(sid)
  disposeTerminal(sid)
}

/** Dispose a hostless xterm, e.g. after a Sessions preview, keeping state; the next pane replays. */
export function releaseTerminal(sid: string) {
  if (!hasTerminal(sid) || hasTerminalHost(sid)) return
  const cursor = lastSeq.get(sid)
  if (cursor) cursor.complete = false
  // The next pane's attach creates an empty xterm before it hydrates; make that request replay.
  const hydrated = hydration.get(sid)
  if (hydrated) hydrated.terminal = false
  disposeTerminal(sid)
}

/** Called after a pane unmounts, including previews whose service record was already forgotten. */
export function finishForgettingSession(sid: string) {
  if (deferredForgets.has(sid)) forgetSession(sid)
}

/** Closing a project releases its local terminals while its service sessions stay available. */
function forgetProjectSessions(projectId: string) {
  const sids = new Set<string>()
  for (const [sid, metadata] of sessionMetadata) if (metadata.projectId === projectId) sids.add(sid)
  for (const { id, metadata } of useStore.getState().sessionRecords)
    if (metadata.projectId === projectId) sids.add(id)
  for (const sid of sids) forgetSession(sid)
}

/** Forget the service record and release the local terminal. */
export async function forgetSessionRecord(sid: string) {
  await sessionForget(sid)
  forgetSession(sid)
}

/**
 * Forget every session and dispose their xterms, e.g. after opening a project.
 * `generationFloor` comes from `terminalReset`; later events from killed sessions are dropped.
 */
export function resetSessions(generationFloor: number) {
  floor = generationFloor
  epoch++
  lastSeq.clear()
  pending.clear()
  hydration.clear()
  replySnapshots.clear()
  persistedReplies.clear()
  fetchingReplies.clear()
  deferredForgets.clear()
  unlisted.clear()
  mapPresets.clear()
  fixSessions.clear()
  rejectionNotices.clear()
  starting.clear()
  restarting.clear()
  for (const sid of pendingChatLaunches.keys()) endAgentChat(sid)
  pendingChatLaunches.clear()
  closing.clear()
  closingSessions.clear()
  disposeAll()
}

/** Decodes a snapshot backlog (up to 2 MiB) without a per-character callback. */
function decodeBase64(data: string) {
  const text = atob(data)
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return bytes
}

interface ServiceRetirement {
  state: 'idle' | 'stopping' | 'reconnecting'
  error?: string | null
}
function applyRetirement(retirement: ServiceRetirement) {
  const current = useStore.getState()
  // A status request made before the click can arrive after it. Only a failure
  // or completed reconciliation can enable another stop while disconnected.
  if (
    retirement.state === 'idle' &&
    !retirement.error &&
    current.serviceRetirement !== 'idle' &&
    !current.serviceConnected
  )
    return
  useStore.setState({
    serviceRetirement: retirement.state,
    serviceRetirementError: retirement.error ?? undefined,
  })
}

/** Shared in this window; the backend also deduplicates calls across webviews. */
export async function retireOlderService(): Promise<void> {
  if (useStore.getState().serviceRetirement !== 'idle') return
  applyRetirement({ state: 'stopping' })
  try {
    await serviceRetire()
    // An event or reconciliation may already have observed the new service.
    if (!useStore.getState().serviceConnected) applyRetirement({ state: 'reconnecting' })
  } catch (e) {
    applyRetirement({ state: 'idle', error: String(e) })
  }
}

/** Each webview keeps one listener for its lifetime, including React StrictMode remounts. */
export function listenForTerminals() {
  if (listening) return listening
  const unsubscribe = useStore.subscribe((state, previous) => {
    if (state.projects === previous.projects) return
    for (const id of Object.keys(previous.projects))
      if (!state.projects[id]) {
        forgetCoordination(id)
        forgetProjectSessions(id)
      }
  })
  listening = Promise.all([
    onTerminalEvent(handleTerminalEvent),
    onInputFailure(inputFailure),
    listen<ServiceRetirement>(SERVICE_RETIREMENT_EVENT, (e) => applyRetirement(e.payload)),
    listen<{
      connected: boolean
      instanceId?: string
      issue?: ServiceIssue | null
      startup?: StartupFailure | null
    }>(SERVICE_EVENT, (e) => {
      if (!e.payload.connected)
        useStore.setState({
          serviceConnected: false,
          serviceIssue: e.payload.issue ?? undefined,
          serviceStartup: e.payload.startup ?? undefined,
        })
      else void reconcileSessions().catch(() => {})
    }),
  ])
    .then(() => {
      setInterval(() => void reconcileSessions(false).catch(() => {}), 2000)
    })
    .catch((e) => {
      unsubscribe()
      listening = undefined
      throw e
    })
  return listening
}

/** Everything a launch needs, read when it is requested, so a tab switch can't redirect it. */
interface Launch {
  takeover?: import('../types').Takeover
  purpose?: 'ordinary' | 'chat'
  sid: string
  componentId: string
  terminalId: string
  projectId: string
  task: string | null
  chatTask: string | null
  project: Project
  highlighted: string[]
  rootTerminal?: import('../types').TerminalSpec
  runtime?: RuntimeTerminal
  story?: string
  scanRound?: string
  build?: import('./buildTransition').BuildApproval
  beforeBuild?: () => void
  buildRequest?: string
  /** The reviewer a fix may continue. */
  fix?: import('./fixOwner').FixHandoff
  kickoff?: Kickoff
  /** What a planner the chat lead started should plan. */
  planRequest?: string
  /** Explicit one-off model for a planner launch. */
  modelOverride?: string
  /** Auto launches report every failure, like a kickoff. */
  auto?: AutoBrief
  /** The chat team that owns this worktree and asked for this stage. */
  chatTeam?: string
  restart?: boolean
  /**
   * An explicit run & test detection request: a stack to replace, the components whose checks
   * it considers, and whether an agent triggered it. Ordinary starts recover the retained ones.
   */
  stackDetection?: StackDetection
  freshConversation?: boolean
  /** Set once this launch's session is known to have started (also after a lost reply). */
  started?: boolean
}

/** A root agent added for a role launches on the model that role has now unless overridden. */
const roleModel = (terminal: TerminalSpec | undefined) => {
  if (!terminal?.role) return terminal
  const { role, ...spec } = terminal
  if (spec.modelOverride) return spec
  return withModel(spec, role)
}

/**
 * `task` defaults to the project's active task; `null` is its main worktree. Planners
 * use that checkout too; project drafts use their reserved planning identity.
 */
function captureLaunch(
  componentId: string,
  terminalId: string,
  task?: string | null,
  projectId?: string,
  auto = false,
): Launch {
  const s = useStore.getState()
  const id = projectId ?? s.project?.id ?? s.activeProjectId
  const project = id ? projectOf(id) : null
  if (!id || !project) throw new Error('Open a project first')
  const state = projectStateOf(id, s)
  // Only dependency detection is project-wide; planners follow their selected checkout.
  const planner = componentId === MAP_SCOPE
  const scope = planner ? null : task === undefined ? (state?.activeTask ?? null) : task
  const sid = sessionId(componentId, terminalId, scope, id)
  // Restart from the Plan dock keeps the tracked run's worktree, just like its initial launch.
  const tracked = componentId === PLAN_SCOPE ? autoTracking(id, sid) : undefined
  const workspaceTask =
    componentId === PLAN_SCOPE && tracked
      ? tracked.task
      : componentId === PLAN_SCOPE && auto && task !== undefined
        ? task
        : planner
          ? (state?.activeTask ?? null)
          : scope
  const workspace = state ? workspaceOf(state, workspaceTask) : undefined
  return {
    sid,
    componentId,
    terminalId,
    projectId: id,
    task: scope,
    chatTask: workspaceTask,
    project,
    // Saved task layouts can name components removed from the map since; the backend rejects those.
    highlighted: (workspace?.highlighted ?? []).filter((c) =>
      project.components.some((n) => n.id === c),
    ),
    rootTerminal:
      componentId === TASK_ROOT_SCOPE
        ? roleModel(workspace?.rootTerminals.find((t) => t.id === terminalId))
        : undefined,
    story:
      componentId === PLAN_SCOPE && workspace?.planStoryTerminal === terminalId
        ? (workspace.planStory ?? undefined)
        : undefined,
    runtime: s.runtimeTerminals[sid],
  }
}

export interface StartTerminalOptions {
  purpose?: 'ordinary' | 'chat'
  story?: string
  scanRound?: string
  build?: import('./buildTransition').BuildApproval
  beforeBuild?: () => void
  buildRequest?: string
  /** The reviewer a fix may continue. */
  fix?: import('./fixOwner').FixHandoff
  kickoff?: Kickoff
  /** What a planner the chat lead started should plan. */
  planRequest?: string
  /** Explicit one-off model for a planner launch. */
  modelOverride?: string
  /** The components this launch covers, instead of the worktree's highlighted ones. */
  components?: string[]
  /** Auto's instructions for this launch, in the backend-owned briefing. */
  auto?: AutoBrief
  /** Set when this agent takes over from one that ran out of usage. */
  takeover?: import('../types').Takeover
  /** The chat team that owns this worktree, when the stage is launched on its behalf. */
  chatTeam?: string
}

/**
 * Start a terminal of `projectId` (default: the active project) in `task`'s worktree (default:
 * that project's active task; `null` for its own worktree). Resolves to the launch's request id
 * once its session started, which stays the last of the record's `requestIds` for that run.
 */
export function startTerminal(
  componentId: string,
  terminalId: string,
  task?: string | null,
  projectId?: string,
  options: StartTerminalOptions = {},
): Promise<string | undefined> {
  let launch: Launch
  try {
    launch = captureLaunch(componentId, terminalId, task, projectId, !!options.auto)
    launch.purpose = options.purpose
    launch.scanRound = options.scanRound
    launch.build = options.build
    launch.beforeBuild = options.beforeBuild
    launch.buildRequest = options.buildRequest
    launch.fix = options.fix
    launch.kickoff = options.kickoff
    launch.planRequest = options.planRequest
    launch.modelOverride = options.modelOverride
    launch.takeover = options.takeover
    if (launch.rootTerminal && options.takeover?.continuation)
      launch.rootTerminal = {
        ...launch.rootTerminal,
        continuation: options.takeover.continuation,
      }
    if (options.components) launch.highlighted = options.components
    launch.story = options.story
    launch.auto = options.auto
    launch.chatTeam = options.chatTeam
  } catch (e) {
    if (options.kickoff || options.auto || options.story) return Promise.reject(e)
    useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    return Promise.resolve(undefined)
  }
  return launchTerminal(launch)
}

/**
 * Fix terminals this window launched, known before the session list reconciles and shows their
 * recorded branch, so starting one again at once still briefs it from its review.
 */
const fixSessions = new Set<string>()

/** A handoff's launch stopped before reaching the backend, so its agent isn't running. */
class LaunchCancelled extends Error {
  constructor() {
    super('The launch was cancelled')
  }
}

/**
 * The brief (and planner kickoff) an Auto run launched `sid` with, while that run still tracks it,
 * so a later start of the same terminal is briefed the same and can resume.
 */
function autoTracking(projectId: string, sid: string) {
  const state = projectStateOf(projectId)
  // A stopped, failed or finished run no longer briefs its agent.
  return state
    ? autoRuns(state).find(
        ({ run }) =>
          unfinished(run.status) && run.sessionId === sid && run.sessionBrief?.sessionId === sid,
      )
    : undefined
}

function autoBriefOf(projectId: string, sid: string) {
  return autoTracking(projectId, sid)?.run.sessionBrief
}

/** Presets chosen for map detection launches the session list doesn't record yet. */
const mapPresets = new Map<string, string>()

/**
 * The agent preset a map detection session (dependencies or stack) runs: the one just chosen, else the one its
 * record keeps (`metadata.lane`), else the planner's role. Never the recorded command, which
 * already carries its briefing.
 */
function mapPreset(sid: string): TerminalSpec {
  const s = useStore.getState()
  const id = mapPresetId(sid)
  const preset =
    planTerminals(s.devices).find((t) => t.id === id) ??
    roleTerminal(s.devices, s.agentRoles, 'plan')
  if (!preset) throw new Error('Add an agent preset to run detection')
  return withModel(preset, 'plan')
}

/** The preset id map detection session `sid` was last launched with, when known. */
export function mapPresetId(sid: string): string | undefined {
  return (
    mapPresets.get(sid) ??
    useStore.getState().sessionRecords.find((r) => r.id === sid)?.metadata.lane ??
    undefined
  )
}

/** Whether a launch or restart of `sid` is on its way. */
export const launching = (sid: string) => starting.has(sid) || restarting.has(sid)

/**
 * Start `projectId`'s map detection agent `terminalId` (dependencies, else the stack) with agent
 * preset `preset`. Resolves whether it started; failures are shown as a message. A launch already
 * on its way keeps its own preset, so this one starts nothing.
 */
/** What run & test detection is asked to do (`stack_proposals::Launch`). */
export interface StackDetection {
  stackId?: string
  componentIds?: string[]
  auto?: boolean
}
export async function startMapAgent(
  projectId: string,
  preset: TerminalSpec,
  terminalId = MAP_AGENT_TERMINAL,
  detection: StackDetection = {},
): Promise<boolean> {
  const launch = captureLaunch(MAP_SCOPE, terminalId, null, projectId)
  if (launching(launch.sid)) return false
  if (terminalId === STACK_AGENT_TERMINAL) launch.stackDetection = detection
  const previous = mapPresets.get(launch.sid)
  mapPresets.set(launch.sid, preset.id)
  try {
    await launchTerminal(launch)
    return !!launch.started
  } finally {
    if (!launch.started) {
      if (previous === undefined) mapPresets.delete(launch.sid)
      else mapPresets.set(launch.sid, previous)
    }
  }
}

/** `taskRootStart`'s trailing arguments for a Build or Fix, absent for any other launch. */
function handoffArgs({
  build,
  beforeBuild,
  fix,
}: Launch): [
  build?: { approval: NonNullable<Launch['build']>; beforeBuild?: () => void },
  fix?: Launch['fix'],
] {
  if (build) return [{ approval: build, beforeBuild }]
  return fix ? [undefined, fix] : []
}

/** A handoff or Auto launch, whose caller reports every failure itself. */
const reports = (launch: Launch) => !!(launch.kickoff || launch.auto || launch.story)

/**
 * The person's own launch, which a merge agent's reservation never refuses. Only they restart a
 * terminal, also one whose story it keeps.
 */
const manual = (launch: Launch) => !!launch.restart || !reports(launch)

/** A manual launch beside a running merge agent: see `warnReservedFolder`. */
function warnReservedWorktree(launch: Launch) {
  const worktree = launch.task
    ? projectStateOf(launch.projectId)?.tasks.find((t) => t.id === launch.task)?.worktree
    : launch.project.root
  if (worktree) void warnReservedFolder(launch.projectId, launch.sid, worktree)
}

/** A handoff must learn its agent didn't start, where other launches just stop quietly. */
const cancelled = (launch: Launch): Promise<undefined> =>
  reports(launch) ? Promise.reject(new LaunchCancelled()) : Promise.resolve(undefined)

async function checkLaunchAuth(launch: Launch) {
  const { componentId, terminalId, project, sid } = launch
  const terminal =
    launch.rootTerminal ??
    launch.runtime?.terminal ??
    (componentId === PLAN_SCOPE
      ? planTerminals(useStore.getState().devices).find((t) => t.id === terminalId)
      : componentId === MAP_SCOPE
        ? mapPreset(sid)
        : project.components
            .find((c) => c.id === componentId)
            ?.terminals.find((t) => t.id === terminalId))
  if (terminal) await requireProviderAuth({ terminal, project, componentId, task: launch.task })
}

/** Resolves to the launch's request id once its session started. */
function launchTerminal(launch: Launch): Promise<string | undefined> {
  const { sid, componentId, terminalId, project, runtime } = launch
  if (isClosing(launch)) return cancelled(launch)
  if (componentId === PLAN_SCOPE) {
    const state = projectStateOf(launch.projectId)
    const owner =
      state &&
      autoRuns(state).find(
        ({ task, run }) => task === launch.task && unfinished(run.status) && run.plannerTurn,
      )
    if (
      owner &&
      (owner.run.stage === 'scan' ||
        (owner.run.sessionId !== sid && launch.auto?.goal !== owner.run.goal))
    )
      return Promise.reject(
        new Error(
          'This worktree’s planner is reserved by an Auto run; finish its scans and plan or Stop the run',
        ),
      )
  }
  if (launch.story && (launch.auto || autoBriefOf(launch.projectId, sid)))
    return Promise.reject(new Error('Stop the Auto run before using its planner for a story'))
  const task = launch.task ?? undefined
  const existing = starting.get(sid)
  if (existing)
    return launch.auto || launch.story
      ? Promise.reject(new Error('This agent is already starting'))
      : existing
  // A retry reuses its request ID so a lost reply can't launch twice; Restart follows a stop,
  // so an earlier request is spent and would be answered as a duplicate without relaunching.
  const intent = launch.freshConversation ? 'fresh' : 'start'
  const previous = launchRequests.get(sid)
  const requestId =
    launch.buildRequest ||
    (!launch.restart && previous?.intent === intent && previous.id) ||
    crypto.randomUUID()
  launchRequests.set(sid, { id: requestId, intent })
  const sharedChat = componentId === MAP_SCOPE || componentId === PLAN_SCOPE
  const chatLaunch = sharedChat
    ? { projectId: launch.projectId, task: launch.chatTask, requestId }
    : undefined
  if (chatLaunch) {
    pendingChatLaunches.set(sid, chatLaunch)
    beginAgentChat(sid, launch.chatTask, useStore.getState().sessions[sid]?.generation)
  }
  const request = (async () => {
    const requestedEpoch = epoch
    try {
      await listenForTerminals()
      if (requestedEpoch !== epoch || isClosing(launch)) return await cancelled(launch)
      if (
        !isReservedScope(componentId) &&
        !runtime &&
        !projectOf(launch.projectId)?.components.some(
          (c) => c.id === componentId && c.terminals.some((t) => t.id === terminalId),
        )
      )
        return await cancelled(launch)
      if (!useStore.getState().serviceConnected)
        throw new Error('Disconnected; reconnect before starting work')
      const terminal =
        launch.rootTerminal ??
        runtime?.terminal ??
        project.components
          .find((c) => c.id === componentId)
          ?.terminals.find((t) => t.id === terminalId)
      if (launch.freshConversation || !useStore.getState().sessions[sid]?.running)
        await checkLaunchAuth(launch)
      // A fix agent works from review findings over the whole map, never the plan; one started
      // again asks the backend to brief it from the branch its record keeps.
      const again =
        componentId === TASK_ROOT_SCOPE &&
        !launch.kickoff &&
        (fixSessions.has(sid) ||
          useStore.getState().sessionRecords.some((r) => r.id === sid && !!r.metadata.branch))
      const recorded =
        launch.auto || launch.freshConversation ? undefined : autoBriefOf(launch.projectId, sid)
      const auto = launch.auto ?? recorded?.auto
      const kickoff: Kickoff | undefined = launch.freshConversation
        ? undefined
        : again
          ? { kind: 'fixFindings' }
          : (launch.kickoff ??
            (componentId === PLAN_SCOPE
              ? launch.story
                ? { kind: 'planStory' }
                : recorded?.kickoff
              : undefined))
      const fix = kickoff?.kind === 'fixFindings'
      if (
        componentId !== PLAN_SCOPE &&
        componentId !== MAP_SCOPE &&
        terminal?.kind === 'agent' &&
        !fix &&
        !launch.build
      )
        await savePlanDraft(launch.projectId, launch.task)
      if (requestedEpoch !== epoch || isClosing(launch)) return await cancelled(launch)
      if (terminal?.kind === 'agent' && componentId !== PLAN_SCOPE)
        await waitForSetup(
          launch.projectId,
          launch.task,
          () => requestedEpoch !== epoch || isClosing(launch),
        )
      if (requestedEpoch !== epoch || isClosing(launch)) return await cancelled(launch)
      if (launch.freshConversation && autoControlsAgent(launch.projectId, sid))
        throw new Error('Stop Auto before starting a new conversation')
      const resume = !!launch.restart && terminal?.kind === 'agent' && !runtime
      if (componentId === TASK_ROOT_SCOPE) {
        if (!launch.rootTerminal) throw new Error(`Unknown root terminal ${terminalId}`)
        const purpose =
          launch.purpose ??
          useStore.getState().sessionRecords.find((r) => r.id === sid)?.spec?.purpose
        const trailing = handoffArgs(launch)
        const base = [
          project,
          fix ? [] : launch.highlighted,
          launch.rootTerminal,
          task,
          requestId,
          kickoff,
          resume,
          auto,
          !!launch.freshConversation,
          purpose,
          launch.chatTeam,
          manual(launch),
        ] as const
        await (purpose === 'chat'
          ? taskRootStart(...base, trailing[0], trailing[1], readOnlyLeadEnabled())
          : taskRootStart(...base, ...trailing))
        if (fix) fixSessions.add(sid)
      } else if (runtime?.commandId)
        await executeExtensionCommand(runtime.commandId, [], componentId, project, launch.task)
      else if (runtime?.extensionId && runtime.key)
        await extensionTerminalRun(
          project,
          runtime.extensionId,
          componentId,
          runtime.run ?? { command: runtime.terminal.command },
          runtime.key,
          task,
          manual(launch),
        )
      else if (componentId === MAP_SCOPE && terminalId === STACK_AGENT_TERMINAL)
        await stackAgentStart(
          project,
          mapPreset(sid),
          requestId,
          !!launch.restart,
          launch.stackDetection,
          manual(launch),
        )
      else if (componentId === MAP_SCOPE)
        await mapAgentStart(project, mapPreset(sid), requestId, !!launch.restart, manual(launch))
      else if (componentId === PLAN_SCOPE) {
        const terminal = planTerminals(useStore.getState().devices).find((t) => t.id === terminalId)
        if (!terminal) throw new Error(`Unknown planner terminal ${terminalId}`)
        const ids = launch.highlighted
        const owner = projectStateOf(launch.projectId)
        const savedPlanModel = owner
          ? workspaceOf(owner, launch.task).planModels?.[terminalId]
          : undefined
        const explicitPlanModel =
          launch.modelOverride ??
          (!launch.takeover?.backupModel && launch.restart ? savedPlanModel : undefined)
        const planTerminal = explicitPlanModel
          ? { ...terminal, ...launch.takeover, model: explicitPlanModel, modelOverride: true }
          : withModel({ ...terminal, ...launch.takeover }, 'plan')
        await planStart(
          project,
          ids,
          planTerminal,
          requestId,
          !!launch.restart,
          kickoff,
          auto,
          launch.story,
          launch.scanRound,
          launch.task,
          !!launch.freshConversation,
          launch.planRequest,
          manual(launch),
        )
      } else {
        await terminalStart(
          project,
          componentId,
          terminalId,
          undefined,
          task,
          requestId,
          peersFor(componentId, launch.highlighted),
          resume,
          !!launch.freshConversation,
          manual(launch),
        )
      }
      launchRequests.delete(sid)
      // A reset hung the new session up, so a handoff or Auto must not count it as running.
      if (requestedEpoch !== epoch) return await cancelled(launch)
      launch.started = true
    } catch (e) {
      // Nothing was requested, so there is nothing to check; the handoff reports it.
      if (e instanceof LaunchCancelled || (launch.build && String(e).includes(BUILD_UNCERTAIN)))
        throw e
      // A Build, Fix or conversation replacement requires the exact request, even after exit.
      // Ordinary shells may have been started by another window.
      const exact = launch.freshConversation || launch.build || launch.fix
      const snapshot = exact ? null : await terminalSnapshot(sid, 0).catch(() => null)
      const fresh = componentId === TASK_ROOT_SCOPE && !!launch.kickoff
      const started = exact
        ? !!(await launchedRun(sid, requestId))
        : fresh
          ? !!snapshot
          : !!snapshot?.running
      if (started) {
        launchRequests.delete(sid)
        launch.started = true
      }
      if (!started) {
        // A handoff reports its own failure and removes its fresh tile, so nothing retries it.
        if (reports(launch)) {
          launchRequests.delete(sid)
          throw e
        }
        // Otherwise skip errors made stale by a reset.
        if (requestedEpoch === epoch)
          useStore.getState().setMessage(launchFailureText(e), undefined, undefined, 'error')
      }
    }
    if (launch.started && manual(launch)) warnReservedWorktree(launch)
    if (launch.started && sharedChat) {
      const run = await launchedRun(sid, requestId)
      if (requestedEpoch === epoch) claimPendingChat(sid, requestId, run)
    }
    if (launch.started && launch.freshConversation) {
      fixSessions.delete(sid)
      await logLaunch(
        launch.projectId,
        launch.chatTask,
        {
          kind: 'action',
          action: 'newConversation',
          stage: componentId === PLAN_SCOPE ? 'plan' : 'build',
          sessionId: sid,
        },
        requestId,
        { atRunStart: true },
      )
    }
    const planOwner = componentId === PLAN_SCOPE && projectStateOf(launch.projectId)
    if (launch.started && planOwner) {
      // A resumed planner may keep its earlier briefing, whose highlights stay the ones it knows.
      // Without its record that isn't known, so the warning stays too.
      const record = useStore
        .getState()
        .sessionRecords.find((r) => r.id === sid && r.requestIds?.at(-1) === requestId)
      if (record ? !record.conversationBriefing?.outdated : !launch.restart)
        markPlanStarted(launch.projectId, sid, launch.highlighted)
      if (!launch.restart) {
        const ws = workspaceOf(planOwner, launch.task)
        if (launch.modelOverride) {
          useStore.getState().patchTask(launch.projectId, launch.task, {
            planModels: { ...(ws.planModels ?? {}), [terminalId]: launch.modelOverride },
          })
        } else if (ws.planModels?.[terminalId]) {
          const nextModels = { ...ws.planModels }
          delete nextModels[terminalId]
          useStore.getState().patchTask(launch.projectId, launch.task, {
            planModels: Object.keys(nextModels).length ? nextModels : undefined,
          })
        }
      }
    }
    if (launch.started && !launch.freshConversation && planOwner) {
      if (launch.story || workspaceOf(planOwner, launch.task)?.planStoryTerminal === terminalId)
        useStore.getState().patchTask(launch.projectId, launch.task, {
          planStory: launch.story ?? null,
          planStoryTerminal: launch.story ? terminalId : null,
        })
    }
    return launch.started ? requestId : undefined
  })().finally(() => {
    if (!launch.started && chatLaunch && pendingChatLaunches.get(sid) === chatLaunch) {
      pendingChatLaunches.delete(sid)
      endAgentChat(sid)
    }
    if (starting.get(sid) === request) starting.delete(sid)
  })
  // A relaunch reuses the session id; a pending forget of its earlier run no longer applies.
  deferredForgets.delete(sid)
  starting.set(sid, request)
  return request
}

/** Record what a planner started with, in its own project even if another tab is active now. */
function markPlanStarted(projectId: string, sid: string, ids: string[]) {
  const current = useStore.getState()
  if (current.project?.id === projectId) {
    current.markPlanStarted(sid, ids)
    return
  }
  const entry = current.projects[projectId]
  if (!entry?.state) return
  useStore.setState({
    projects: {
      ...current.projects,
      [projectId]: {
        ...entry,
        state: {
          ...entry.state,
          planStartedWith: {
            ...entry.state.planStartedWith,
            [sid]: [...ids].sort().join(','),
          },
        },
      },
    },
  })
}

/** Fresh conversations are unavailable while Auto retains ownership of this agent. */
export function autoControlsAgent(projectId: string, sid: string): boolean {
  const state = projectStateOf(projectId)
  return (
    !!state &&
    autoRuns(state).some(
      ({ run }) =>
        unfinished(run.status) && (run.sessionId === sid || run.sessionBrief?.sessionId === sid),
    )
  )
}

export function newConversation(
  componentId: string,
  terminalId: string,
  task: string | null,
  projectId?: string,
) {
  const launch = captureLaunch(componentId, terminalId, task, projectId)
  if (autoControlsAgent(launch.projectId, launch.sid))
    return Promise.reject(new Error('Stop Auto before starting a new conversation'))
  const team = teamFor(launch.projectId, launch.chatTask)
  if (team?.lead.sessionId === launch.sid) return resetLead(team).then((team) => team.reset?.id)
  if (launching(launch.sid)) return Promise.resolve(undefined)
  if (
    launch.runtime ||
    (isReservedScope(componentId) && componentId !== PLAN_SCOPE && componentId !== TASK_ROOT_SCOPE)
  )
    return Promise.reject(
      new Error('New conversation requires an interactive component, planner or task agent'),
    )
  launch.freshConversation = true
  return launchTerminal(launch)
}

/**
 * Runs whose tile the user closed while they ran, by session id: the process generation closed,
 * or `undefined` when it wasn't known. Their exit must not keep the tile again, even when it
 * arrives before the service marks the session stopped. Any exit after the close consumes it.
 */
const closedRuns = new Map<string, number | undefined>()

/** Close session `sid`'s Build tile, so the exit of the run it showed doesn't bring it back. */
function closeTile(sid: string) {
  const s = useStore.getState()
  s.closeTerminalTile(sid)
  const session = s.sessions[sid]
  if (session?.running) closedRuns.set(sid, session.generation)
}

/** Whether exit `generation` of session `sid` ends a run whose tile was closed; consumes it. */
function exitOfClosedRun(sid: string, generation: number) {
  if (!closedRuns.has(sid)) return false
  const closed = closedRuns.get(sid)
  closedRuns.delete(sid)
  return closed === undefined || closed === generation
}

/** Cancel the Build still preparing `sid`, which the service may not know by session yet. */
function cancelPreparing(sid: string) {
  const pending = preparingBuilds.get(sid)
  return (
    pending &&
    buildControl(pending.projectId, pending.task, {
      kind: 'cancel',
      requestId: pending.requestId,
    })
  )
}

export function stopTerminal(sessionId: string) {
  const stop: Promise<unknown> = cancelPreparing(sessionId) ?? terminalStop(sessionId)
  void stop.catch((e) => useStore.getState().setMessage(String(e), undefined, undefined, 'error'))
}

/** Remember the lead run the user closed, so its tile stays away until a later run. */
function markLeadClosed(
  projectId: string,
  state: Parameters<typeof workspaceOf>[0],
  sid: string,
  task: string | null,
) {
  const s = useStore.getState()
  const record = s.sessionRecords.find((r) => r.id === sid)
  const generation = s.sessions[sid]?.generation ?? record?.snapshot?.generation ?? 0
  const simple = workspaceOf(state, task).simple ?? { startedMs: Date.now(), log: [] }
  s.patchTask(projectId, task, { simple: withClosedLead(simple, sid, generation) })
}

function dropRuntimeTerminal(sid: string) {
  useStore.setState((state) => {
    if (!state.runtimeTerminals[sid]) return {}
    const runtimeTerminals = { ...state.runtimeTerminals }
    delete runtimeTerminals[sid]
    return { runtimeTerminals }
  })
}

/**
 * Take a terminal out of the active task. A root or retained terminal is also stopped and its
 * service record forgotten, or the next reconcile would bring it back as a retained tile. A saved
 * component terminal just stops and stays on the map. The Chat lead stops too but keeps its
 * record, so Chat's next message resumes the same conversation. `before` carries the protection
 * shown to the user before confirmation so a race clearing it cannot discard promised state.
 */
export async function removeTaskTerminal(
  componentId: string,
  terminalId: string,
  sid: string,
  before?: { protected?: boolean; autoOwned?: boolean },
) {
  const s = useStore.getState()
  // Detection belongs to the project and tiles in every worktree: closing its tile stops it but
  // keeps its record (and the preset it ran), which detection reads back.
  if (componentId === MAP_SCOPE) {
    closeTile(sid)
    try {
      if (s.sessions[sid]?.running) await terminalStop(sid)
    } catch (e) {
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    }
    return
  }
  const saved = s.nodes.some(
    (n) => n.id === componentId && n.data.terminals.some((t) => t.id === terminalId),
  )
  const identity = sessionMetadata.get(sid)
  const record = s.sessionRecords.find((r) => r.id === sid) ?? {
    id: sid,
    metadata: {
      projectId: identity?.projectId ?? s.project!.id,
      componentId,
      task: identity ? identity.task : s.activeTask,
      kind:
        s.runtimeTerminals[sid]?.terminal.kind ??
        s.rootTerminals.find((t) => t.id === terminalId)?.kind ??
        ('agent' as const),
    },
  }
  const protection = sessionProtection(record)
  const auto = protection?.kind === 'auto' || isAutoOwned(record) || !!before?.autoOwned
  const keepsRecord = saved || auto || !!protection || !!before?.protected
  if (!auto) s.removeTaskTerminal(componentId, terminalId, identity)
  if (protection?.kind === 'lead' && !auto)
    markLeadClosed(record.metadata.projectId, s, sid, record.metadata.task ?? null)
  // An exited run Build kept for its output leaves with its tile, unless Auto still owns it.
  if (!auto) {
    closeTile(sid)
    dropRuntimeTerminal(sid)
  }
  try {
    await cancelPreparing(sid)
    if (keepsRecord) {
      if (useStore.getState().sessions[sid]?.running) await terminalStop(sid)
      return
    }
    if (!(await stopAndWait(sid, 'Terminal is still stopping; remove it again.'))) return
    if (sessionMetadata.has(sid) && !sessionProtection(record)) await forgetSessionRecord(sid)
  } catch (e) {
    useStore.getState().setMessage(String(e), undefined, undefined, 'error')
  }
}

export function finishedProtection(record: SessionRecord, storeState = useStore.getState()) {
  const { id } = record
  const session = storeState.sessions[id]
  if (launching(id) || session?.disconnected || (session?.running ?? sessionLive(record)))
    return { kind: 'running', reason: 'Still running' }
  if (
    session?.generation !== undefined &&
    record.snapshot &&
    record.snapshot.generation !== session.generation
  )
    return { kind: 'changed', reason: 'This terminal has restarted' }
  return sessionProtection(record, storeState)
}

export async function forgetFinished(record: SessionRecord, { allowUnknown = false } = {}) {
  const {
    id,
    metadata: { componentId, terminalId, projectId, task },
  } = record
  const protection = finishedProtection(record)
  if (protection && !(allowUnknown && isUnknownProtection(protection)))
    throw new Error(protection.reason)
  if (closingSessions.has(id)) throw new Error('Already closing')
  closingSessions.add(id)
  try {
    await forgetSessionRecord(id)
    if (componentId === TASK_ROOT_SCOPE || !isReservedScope(componentId))
      useStore
        .getState()
        .removeTaskTerminal(componentId, terminalId, { projectId, task: task ?? null })
    closeTile(id)
    dropRuntimeTerminal(id)
  } finally {
    closingSessions.delete(id)
  }
}

export async function discardFinished(records: SessionRecord[]) {
  const failures: string[] = []
  const discarded: string[] = []
  for (const record of records) {
    const {
      id,
      metadata: { name },
    } = record
    try {
      await forgetFinished(record)
      discarded.push(id)
    } catch (e) {
      failures.push(name + ' — ' + String(e))
    }
  }
  try {
    await reconcileFreshSessions()
  } catch (e) {
    failures.push('Session refresh failed — ' + String(e))
  }
  // A list already being read may predate the forget and bring back the runtime entry.
  for (const id of discarded) dropRuntimeTerminal(id)
  if (failures.length) throw new Error('Could not discard ' + failures.join(', '))
}

/**
 * Stop a session of any project, take its terminal out of its worktree and forget its record, as
 * the Sessions rail's × does. Terminals saved on the map stay there. Agents whose record something
 * reads back only stop: the Chat lead, detection, review, merge and coordinated runs, and those a
 * running lead stage or an unfinished Auto run owns. A closed project can't tell whether it needs an agent, so its agents
 * keep their records too.
 */
export async function closeSession(record: SessionRecord) {
  const { id: sid, metadata } = record
  if (closingSessions.has(sid)) return
  const { projectId, componentId, terminalId } = metadata
  const task = metadata.task ?? null
  const inWorktree = componentId === TASK_ROOT_SCOPE || !isReservedScope(componentId)
  closingSessions.add(sid)
  try {
    const before = sessionProtection(record)
    const autoBefore = before?.kind === 'auto' || isAutoOwned(record)
    await cancelPreparing(sid)
    // A launch between its stop and its start has no process yet, so would outlive the stop.
    await Promise.allSettled([restarting.get(sid), starting.get(sid)])
    await stopAndWait(sid, `${metadata.name} is still stopping. Try closing it again.`)
    // Its owner may have changed while it stopped; either one still reads the record.
    const now = sessionProtection(record)
    const autoNow = now?.kind === 'auto' || isAutoOwned(record)
    const lead = [before, now].some((p) => p?.kind === 'lead')
    const auto = autoBefore || autoNow
    const state = projectStateOf(projectId)
    // Only once it has stopped, so a failed close leaves the terminal where it was.
    if (lead && !auto && state) markLeadClosed(projectId, state, sid, task)
    if (inWorktree && !auto)
      useStore.getState().removeTaskTerminal(componentId, terminalId, { projectId, task })
    if (!auto) {
      closeTile(sid)
      dropRuntimeTerminal(sid)
    }
    const keepsRecord = before || now || (!inWorktree && componentId !== PLAN_SCOPE)
    if (!keepsRecord) await forgetSessionRecord(sid)
    // A list already being read may predate this close and bring back its row and tile.
    await reconcileFreshSessions()
    if (!keepsRecord) dropRuntimeTerminal(sid)
  } finally {
    closingSessions.delete(sid)
  }
}

/** Stop every worktree copy, including launches still waiting for a started event. */
export async function closeTerminal(componentId: string, terminalId: string) {
  const projectId = useStore.getState().project?.id
  if (!projectId) return false
  const key = terminalKey(projectId, componentId, terminalId)
  if (closing.has(key)) return false
  closing.add(key)
  const requestedEpoch = epoch
  let lease: string | undefined
  const matches = (sid: string) => {
    const identity = sessionMetadata.get(sid)
    return (
      identity?.projectId === projectId &&
      identity.componentId === componentId &&
      identity.terminalId === terminalId
    )
  }
  try {
    await Promise.allSettled(
      [...starting, ...restarting].filter(([sid]) => matches(sid)).map(([, request]) => request),
    )
    if (requestedEpoch !== epoch) return false
    lease = await terminalCloseGuard(projectId, componentId, terminalId)
    if (requestedEpoch !== epoch) return false
    const records = await sessionsList()
    const sids = new Set([...sessionMetadata.keys()].filter(matches))
    for (const record of records) {
      const m = record.metadata
      if (m.projectId === projectId && m.componentId === componentId && m.terminalId === terminalId)
        sids.add(record.id)
    }
    if (
      !(await stopAndWait(
        sids,
        'Terminal is still stopping. Try Close again.',
        () => requestedEpoch === epoch,
      ))
    )
      return false
    if (requestedEpoch !== epoch) return false
    useStore.getState().removeTerminal(componentId, terminalId, projectId)
    for (const sid of sids) forgetSession(sid)
    return true
  } catch (e) {
    if (requestedEpoch === epoch)
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    return false
  } finally {
    if (lease)
      await releaseMapEdit(projectId, lease).catch((e) =>
        useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
      )
    if (requestedEpoch === epoch) closing.delete(key)
  }
}

/** Keep restarts tracked across their stop/wait/start gap so removal can join them. */
/** Resolves to the new run's launch request id, or `undefined` when it didn't start. */
export function restartTerminal(
  componentId: string,
  terminalId: string,
  task?: string | null,
  projectId?: string,
): Promise<string | undefined> {
  const requestedEpoch = epoch
  let launch: Launch
  try {
    launch = captureLaunch(componentId, terminalId, task, projectId)
  } catch (e) {
    useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    return Promise.resolve(undefined)
  }
  if (isClosing(launch)) return Promise.resolve(undefined)
  const existing = restarting.get(launch.sid)
  // A caller joining a restart already under way didn't start it, so gets no request of its own.
  if (existing) return existing.then(() => undefined)
  const request = (async () => {
    try {
      await checkLaunchAuth(launch)
      await starting.get(launch.sid)
      if (requestedEpoch !== epoch || isClosing(launch)) return undefined
      if (
        !(await stopAndWait(
          launch.sid,
          'Terminal is still stopping. Try Restart again.',
          () => requestedEpoch === epoch && !isClosing(launch),
        ))
      )
        return undefined
      launch.restart = true
      if (requestedEpoch === epoch && !isClosing(launch)) return await launchTerminal(launch)
    } catch (e) {
      if (requestedEpoch === epoch)
        useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    }
    return undefined
  })().finally(() => {
    if (restarting.get(launch.sid) === request) restarting.delete(launch.sid)
  })
  restarting.set(launch.sid, request)
  return request
}

/** Apply a backend terminal event to the store and the session's xterm. */
export function handleTerminalEvent(e: TerminalEvent, { output = true } = {}) {
  if (e.instanceId && e.instanceId !== useStore.getState().serviceInstance) {
    void reconcileSessions().catch(() => {})
    return
  }
  if (e.generation <= floor) return
  const queue = pending.get(e.sessionId)
  if (queue) {
    queue.push(e)
    return
  }
  const s = useStore.getState()
  let cursor = lastSeq.get(e.sessionId)
  if (cursor && e.generation < cursor.generation) return
  const terminal = output && hasTerminal(e.sessionId)
  const newGeneration = !cursor || e.generation > cursor.generation
  if (newGeneration) {
    // Only a `started` event guarantees this xterm sees the run from its first byte.
    cursor = { generation: e.generation, end: 0, complete: terminal && e.type === 'started' }
    lastSeq.set(e.sessionId, cursor)
    // A start marks its run once its note is written, below.
    if (terminal && e.type !== 'started') markOutputGeneration(e.sessionId, e.generation)
  }
  if (!terminal) cursor!.complete = false
  switch (e.type) {
    case 'started':
      if (!newGeneration) break // Snapshot already includes this start.
      // A run started elsewhere (Resume, another window) revives a session forgotten here.
      if (s.projects[sessionMetadata.get(e.sessionId)?.projectId ?? ''])
        deferredForgets.delete(e.sessionId)
      s.setSession(e.sessionId, {
        generation: e.generation,
        running: true,
        startedMs: e.startedMs,
        chatStartup: e.chatStartup,
        notice: e.notice ?? undefined,
      })
      if (terminal) {
        restoreModes(e.sessionId)
        writeNote(e.sessionId, `── started ${new Date().toLocaleTimeString()} ──`)
        // The run owns its note's line, which exists by now. A marker below the cursor on the
        // last row would lie past the buffer, and xterm disposes it as if it scrolled away.
        markOutputGeneration(e.sessionId, e.generation, -1)
      }
      break
    case 'output': {
      const covered = Math.max(0, cursor!.end - e.seq)
      if (covered >= e.data.length) break
      if (terminal) writeOutput(e.sessionId, e.data.slice(covered))
      cursor!.end = e.seq + e.data.length
      break
    }
    case 'exited':
      if (!s.sessions[e.sessionId]?.running && s.sessions[e.sessionId]?.exitCode === e.exitCode)
        break
      void requestGitRefresh(sessionMetadata.get(e.sessionId)?.projectId)
      s.setSession(e.sessionId, {
        ...s.sessions[e.sessionId],
        activity: hydrateActivity(s.sessions[e.sessionId], e.generation),
        progress: hydrateProgress(s.sessions[e.sessionId], e.generation),
        replies: hydrateReplies(s.sessions[e.sessionId], e.generation),
        generation: e.generation,
        running: false,
        exitCode: e.exitCode,
        exitedMs: e.exitedMs,
      })
      if (terminal) {
        restoreModes(e.sessionId)
        writeNote(e.sessionId, `── exited ${e.exitCode} ──`)
      }
      // Successful background runs need a Finished button too. An explicit close wins.
      if (!exitOfClosedRun(e.sessionId, e.generation)) s.keepTerminal(e.sessionId)
      break
    case 'reply': {
      const prev = s.sessions[e.sessionId]
      const fresh = prev?.generation !== e.generation
      s.setSession(e.sessionId, {
        ...(fresh ? {} : prev),
        generation: e.generation,
        running: fresh || prev.running,
        replies: hydrateReplies(prev, e.generation, [e.reply]),
      })
      // A reply right after the covered ones (its run's first, or the one after the latest
      // covered) extends the coverage, so the next reconcile reads no snapshot for it.
      const covered = replySnapshots.get(e.sessionId)
      const seen = covered?.generation === e.generation ? covered.sequence : 0
      if ((covered?.generation ?? 0) <= e.generation && (e.previous ?? 0) === seen)
        replySnapshots.set(e.sessionId, { generation: e.generation, sequence: e.reply.sequence })
      persistReplies(e.sessionId, e.generation, [e.reply])
      break
    }
    case 'activity': {
      const prev = s.sessions[e.sessionId]
      // Live activity can be the first event this window sees of a run: nothing of the
      // previous run (exit, times, status) carries over. Preserve a known exit of this one.
      const fresh = prev?.generation !== e.generation
      s.setSession(e.sessionId, {
        ...(fresh ? {} : prev),
        generation: e.generation,
        running: fresh || prev.running,
        activity: hydrateActivity(prev, e.generation, [e.activity]),
      })
      break
    }
    case 'progress': {
      const prev = s.sessions[e.sessionId]
      // Like activity, progress can be the first event of a run this window sees.
      const fresh = prev?.generation !== e.generation
      s.setSession(e.sessionId, {
        ...(fresh ? {} : prev),
        generation: e.generation,
        running: fresh || prev.running,
        progress: addProgress(prev, e.generation, e.progress),
      })
      break
    }
    case 'status': {
      const prev = s.sessions[e.sessionId]
      // Exited runs still get status (stopped, seen); it never revives one.
      s.setSession(e.sessionId, {
        ...prev,
        generation: e.generation,
        running: newGeneration || (prev?.running ?? true),
        status: e.status,
        chatStartup: e.chatStartup,
        activity: hydrateActivity(prev, e.generation),
        progress: hydrateProgress(prev, e.generation),
        replies: hydrateReplies(prev, e.generation),
      })
      noticeRejection(e.sessionId, prev)
      break
    }
  }
}

/** The run of each session whose rejected model was reported, so every run reports once. */
const rejectionNotices = new Map<string, number | undefined>()
const openedMs = Date.now()
/**
 * Tell the user the provider refused the model session `sid` launched with, whatever launched it.
 * Call after storing its state over `prev`: the refusal may come live or with a first snapshot.
 * One from before this window opened was reported then.
 */
function noticeRejection(sid: string, prev: SessionState | undefined) {
  const session = useStore.getState().sessions[sid]
  if (!session?.status?.modelRejected || rejectionNotices.get(sid) === session.generation) return
  const seen = !!prev && prev.generation === session.generation
  if (seen ? prev.status?.modelRejected : (session.startedMs ?? 0) < openedMs) return
  rejectionNotices.set(sid, session.generation)
  void reportRejection(sid)
}
async function reportRejection(sid: string) {
  // A startup refusal can arrive before the list holds this launch and its model.
  await reconcileFreshSessions().catch(() => {})
  const record = useStore.getState().sessionRecords.find((r) => r.id === sid)
  const task =
    !!record &&
    !!useChatTeams
      .getState()
      .runs[record.metadata.projectId]?.some((run) =>
        run.jobs.some((j) => j.sessionId === sid && j.resultKind === 'task'),
      )
  const text = rejectionText(record, useStore.getState().sessions[sid], task)
  if (text) useStore.getState().setMessage(text, undefined, undefined, 'error')
}

/** Listen first, buffer live events during the snapshot, then replay only uncovered bytes. */
export function hydrateSession(
  sid: string,
  { terminal = false } = {},
): Promise<HydratedRun | null> {
  const replay = terminal || hasTerminal(sid)
  const existing = hydration.get(sid)
  if (existing) {
    if (!replay || existing.terminal) return existing.request
    // Finish the state-only request before upgrading, so it drains its own live events.
    return refreshSession(sid, { terminal })
  }
  const queue: TerminalEvent[] = []
  pending.set(sid, queue)
  const current = () => pending.get(sid) === queue
  const request = (async () => {
    try {
      await listenForTerminals()
      if (!current()) return null
      const snapshot = await terminalSnapshot(sid, replay ? undefined : 0)
      if (!snapshot || !current()) return null
      if (await applySnapshot(sid, snapshot, replay, current)) {
        if (!current()) return null
        // A run that ended mid-TUI must not leave this window's xterm in its modes.
        if (replay && !snapshot.running) restoreModes(sid)
        const s = useStore.getState()
        const prev = s.sessions[sid]
        const next = sessionFromSnapshot(
          prev,
          snapshot,
          s.sessionRecords.find((r) => r.id === sid),
        )
        s.setSession(sid, next)
        noticeRejection(sid, prev)
        if (prev?.running && !next.running && !exitOfClosedRun(sid, snapshot.generation))
          s.keepTerminal(sid)
      }
      if (!current()) return null
      rememberReplySnapshot(sid, snapshot)
      persistReplies(sid, snapshot.generation, snapshot.replies ?? [])
      const { generation, running, end } = snapshot
      return { generation, running, end }
    } finally {
      if (current()) {
        pending.delete(sid)
        // A state-only read leaves output to the replay that follows; an xterm opened meanwhile
        // would otherwise get this tail before the full backlog.
        for (const event of queue) handleTerminalEvent(event, { output: replay })
      }
    }
  })().catch((e) => {
    if (hydration.get(sid)?.request === request) hydration.delete(sid)
    throw e
  })
  hydration.set(sid, { terminal: replay, request })
  return request
}

/** Refresh a completed hydration after a graph action reused or started a run. */
export async function refreshSession(
  sid: string,
  options?: { terminal?: boolean },
): Promise<HydratedRun | null> {
  const started = epoch
  const previous = hydration.get(sid)
  if (previous) await previous.request.catch(() => null)
  // A forget during the wait leaves a fresh read of the service's state.
  if (started !== epoch) return null
  // Concurrent refreshes join the newer hydration rather than replacing its event queue.
  if (hydration.get(sid) === previous) hydration.delete(sid)
  return hydrateSession(sid, options)
}

/**
 * Sync the state cursor. An xterm that already holds this run gets only the missing tail so
 * earlier runs and notes stay in scrollback.
 */
async function applySnapshot(
  sid: string,
  snapshot: TerminalSnapshot,
  replay: boolean,
  current: () => boolean,
): Promise<boolean> {
  const cursor = lastSeq.get(sid)
  if (cursor && cursor.generation > snapshot.generation) return false
  if (!replay) {
    lastSeq.set(sid, { generation: snapshot.generation, end: snapshot.end, complete: false })
    return true
  }
  let bytes = decodeBase64(snapshot.data)
  const start = snapshot.end - bytes.length
  if (cursor?.complete && cursor.generation === snapshot.generation && cursor.end >= start) {
    const from = cursor.end - start
    if (from < bytes.length) replayOutput(sid, bytes.subarray(from))
    cursor.end = Math.max(cursor.end, snapshot.end)
    return true
  }
  // A truncated backlog can begin mid escape sequence or character; start at a line.
  if (start > 0) bytes = bytes.subarray(bytes.indexOf(0x0a) + 1)
  // Released before its output arrived (a preview closed mid-load): keep state, open no xterm.
  if (hydration.get(sid)?.terminal === false && !hasTerminalHost(sid)) {
    lastSeq.set(sid, { generation: snapshot.generation, end: snapshot.end, complete: false })
    return true
  }
  await restoreOutput(sid, bytes, snapshot.generation)
  if (!current()) return false
  // Replaying a running TUI's partial history, or at another width, garbles its frame.
  if (snapshot.running) requestRedraw(sid)
  // A release during the restore disposed the xterm this run was written into.
  lastSeq.set(sid, {
    generation: snapshot.generation,
    end: snapshot.end,
    complete: start === 0 && hasTerminal(sid),
  })
  return true
}

/** Whether this window's xterm lacks output the service has, e.g. after a gap in events. */
function behind(sid: string, snapshot: Pick<HydratedRun, 'generation' | 'end'> | null) {
  const cursor = lastSeq.get(sid)
  if (!cursor || !snapshot) return false
  return cursor.generation !== snapshot.generation || cursor.end < snapshot.end
}

function sameSession(a: SessionState | undefined, b: SessionState) {
  return (
    !!a &&
    a.generation === b.generation &&
    a.chatStartup === b.chatStartup &&
    a.running === b.running &&
    a.exitCode === b.exitCode &&
    a.startedMs === b.startedMs &&
    a.exitedMs === b.exitedMs &&
    a.notice === b.notice &&
    a.interrupted === b.interrupted &&
    a.disconnected === undefined &&
    JSON.stringify(a.status) === JSON.stringify(b.status) &&
    JSON.stringify(a.activity) === JSON.stringify(b.activity) &&
    JSON.stringify(a.progress) === JSON.stringify(b.progress) &&
    JSON.stringify(a.replies) === JSON.stringify(b.replies)
  )
}

const launchRequests = new Map<string, { id: string; intent: 'fresh' | 'start' }>()
let reconciling: Promise<void> | undefined
/** Wait out any pre-launch list, then read records fetched after the launch completed. */
export async function reconcileFreshSessions(): Promise<void> {
  if (reconciling) await reconciling
  await reconcileSessions()
}

/**
 * Drop the state of sessions the service listed before and has since forgotten (in any window, or
 * with a removed worktree), so no window keeps showing them. Unchanged when nothing was forgotten.
 */
export function withoutForgotten(
  sessions: Record<string, SessionState>,
  before: readonly SessionRecord[],
  after: readonly SessionRecord[],
): Record<string, SessionState> {
  const listed = new Set(after.map((r) => r.id))
  const gone = before.filter((r) => !listed.has(r.id) && r.id in sessions)
  if (!gone.length) return sessions
  const next = { ...sessions }
  for (const r of gone) delete next[r.id]
  return next
}

function rememberReplySnapshot(sid: string, snapshot: TerminalSnapshot) {
  const previous = replySnapshots.get(sid)
  const sequence = snapshot.lastReply ?? snapshot.replies?.at(-1)?.sequence ?? 0
  if (
    !previous ||
    snapshot.generation > previous.generation ||
    (snapshot.generation === previous.generation && sequence > previous.sequence)
  )
    replySnapshots.set(sid, { generation: snapshot.generation, sequence })
}

/** Session lists name only the latest reply: read a snapshot for replies this window missed. */
async function fetchReplies(record: SessionRecord) {
  if (fetchingReplies.has(record.id)) return
  const token = Symbol()
  const requestedEpoch = epoch
  fetchingReplies.set(record.id, token)
  try {
    const snapshot = await terminalSnapshot(record.id, 0)
    const s = useStore.getState()
    if (
      !snapshot ||
      requestedEpoch !== epoch ||
      fetchingReplies.get(record.id) !== token ||
      !s.sessionRecords.some((r) => r.id === record.id)
    )
      return
    const prev = s.sessions[record.id]
    if ((prev?.generation ?? 0) <= snapshot.generation) {
      if (prev?.generation === snapshot.generation) {
        // The same run keeps what this window has of it; a newer one comes whole from the snapshot.
        s.setSession(record.id, {
          ...prev,
          replies: hydrateReplies(prev, snapshot.generation, snapshot.replies),
        })
      } else {
        const next = sessionFromSnapshot(prev, snapshot, record)
        s.setSession(record.id, next)
        if (prev?.running && !next.running && !exitOfClosedRun(record.id, snapshot.generation))
          s.keepTerminal(record.id)
      }
    }
    rememberReplySnapshot(record.id, snapshot)
    persistReplies(record.id, snapshot.generation, snapshot.replies ?? [], record)
  } catch {
    // The next reconcile tries again.
  } finally {
    if (fetchingReplies.get(record.id) === token) fetchingReplies.delete(record.id)
  }
}

export function reconcileSessions(force = true): Promise<void> {
  reconciling ??= (async () => {
    try {
      const status = await serviceStatus()
      if (status.retirement) applyRetirement(status.retirement)
      if (!status.connected) {
        // An outdated service that is gone no longer needs a restart, unless one is under way.
        useStore.setState((s) => ({
          serviceConnected: false,
          // A window opened since the failure missed its event.
          ...(status.issue !== undefined
            ? {
                serviceIssue: status.issue ?? undefined,
                serviceStartup: status.startup ?? undefined,
              }
            : {}),
          ...(s.serviceRetirement === 'idle' ? { serviceOutdated: false } : {}),
        }))
        return
      }
      if (!!status.outdated !== !!useStore.getState().serviceOutdated)
        useStore.setState({ serviceOutdated: !!status.outdated })
      const own = ownProjectId()
      const beforeState = useStore.getState()
      const before = beforeState.sessionRecords
      const beforeSessions = beforeState.sessions
      const records = (await sessionsList()).filter((r) => !own || r.metadata.projectId === own)
      const current = useStore.getState()
      const changed = status.instanceId !== current.serviceInstance
      const reconnecting = !current.serviceConnected || changed
      if (changed) resetSessions(0)
      const listed = new Set(records.map((r) => r.id))
      const known = new Set([
        ...terminalIds(),
        ...lastSeq.keys(),
        ...hydration.keys(),
        ...replySnapshots.keys(),
        ...persistedReplies.keys(),
        ...fetchingReplies.keys(),
      ])
      // A launch can finish while the list is in flight; forget only after two misses in a row.
      const missing = new Set(
        [...known].filter((sid) => !listed.has(sid) && !launching(sid) && !hasTerminalHost(sid)),
      )
      for (const sid of missing) if (unlisted.has(sid)) forgetSession(sid)
      unlisted = missing
      // Remove worktree tiles of records forgotten elsewhere (e.g. Sessions > Forget in another
      // window) before `withoutForgotten` clears their session state, or a folded shell would
      // unfold and auto-start. Compare against `before` and keep records added, updated, or still
      // launching while the list was in flight so a stale list cannot drop a concurrent launch.
      const beforeById = new Map(before.map((r) => [r.id, r]))
      const currentById = new Map(current.sessionRecords.map((r) => [r.id, r]))
      const relaunched = (r: SessionRecord) => {
        const latest = currentById.get(r.id)
        if (!latest) return false
        return (
          (current.sessions[r.id]?.generation ?? -1) >
            Math.max(beforeSessions[r.id]?.generation ?? -1, r.snapshot?.generation ?? -1) ||
          (latest.snapshot?.generation ?? -1) > (r.snapshot?.generation ?? -1) ||
          (latest.requestIds?.at(-1) !== undefined &&
            latest.requestIds?.at(-1) !== r.requestIds?.at(-1))
        )
      }
      const kept = changed
        ? []
        : current.sessionRecords.filter((r) => {
            if (listed.has(r.id) || (own && r.metadata.projectId !== own)) return false
            const prev = beforeById.get(r.id)
            return !prev || relaunched(prev) || launching(r.id)
          })
      const nextRecords = kept.length ? [...records, ...kept] : records
      const forgotten = changed
        ? []
        : before.filter((r) => !listed.has(r.id) && !launching(r.id) && !relaunched(r))
      for (const r of forgotten) {
        // The service drops a never-started record if its first spawn fails; keep its tile to retry.
        if (!r.snapshot && beforeSessions[r.id]?.generation === undefined) continue
        const {
          id,
          metadata: { componentId, terminalId, projectId, task },
        } = r
        if (componentId === TASK_ROOT_SCOPE || !isReservedScope(componentId))
          current.removeTaskTerminal(componentId, terminalId, { projectId, task: task ?? null })
        current.closeTerminalTile(id)
        dropRuntimeTerminal(id)
      }
      useStore.setState((s) => ({
        serviceConnected: reconnecting ? false : current.serviceConnected,
        serviceInstance: status.instanceId,
        sessionRecords: nextRecords,
        sessions: withoutForgotten(s.sessions, changed ? before : forgotten, nextRecords),
      }))
      // Apply every record before awaiting anything, so events that arrive while
      // sessions hydrate aren't overwritten by this (by then older) list.
      const projects = useStore.getState().captureProjects()
      const onMap = (r: SessionRecord) =>
        projects[r.metadata.projectId]?.state?.nodes.some(
          (n) =>
            n.id === r.metadata.componentId &&
            n.data.terminals.some((t) => t.id === r.metadata.terminalId),
        ) ?? false
      for (const r of records) {
        sessionMetadata.set(r.id, { ...r.metadata, task: r.metadata.task ?? null })
        const snapshot = r.snapshot
        claimPendingChat(r.id, r.requestIds?.at(-1), snapshot)
        if (snapshot) {
          const next = sessionFromSnapshot(useStore.getState().sessions[r.id], snapshot, r)
          const prev = useStore.getState().sessions[r.id]
          // An exit already seen for this run is newer than a list saying it runs.
          const staleRun =
            prev &&
            prev.generation === next.generation &&
            !prev.running &&
            next.running &&
            prev.startedMs === next.startedMs
          if (
            (prev?.generation ?? 0) <= snapshot.generation &&
            !staleRun &&
            !sameSession(prev, next)
          ) {
            current.setSession(r.id, next)
            noticeRejection(r.id, prev)
            if (prev?.running && !next.running && !exitOfClosedRun(r.id, snapshot.generation))
              current.keepTerminal(r.id)
          }
        }
        // A live reply may have preceded its metadata or the chat's planner claim. Persist again
        // only once the replies or the chats receiving them changed since the last pass.
        const session = useStore.getState().sessions[r.id]
        if (showsSession(r.metadata) && session?.generation !== undefined) {
          const key = persistChangedReplies(
            r.id,
            session.generation,
            session.replies ?? [],
            r,
            persistedReplies.get(r.id),
          )
          persistedReplies.set(r.id, key)
        }
        const state = projects[r.metadata.projectId]?.state
        const root =
          r.metadata.componentId === TASK_ROOT_SCOPE &&
          (state?.activeTask === (r.metadata.task ?? null)
            ? state.rootTerminals
            : state?.taskWorkspaces[r.metadata.task ?? '']?.rootTerminals
          )?.some((t) => t.id === r.metadata.terminalId)
        const mapped = onMap(r) || root
        // A lead keeps its record after its tile is closed, which must not bring the tile back.
        const closedLead =
          !mapped &&
          !!state &&
          r.metadata.componentId === TASK_ROOT_SCOPE &&
          !useStore.getState().sessions[r.id]?.running &&
          leadTileClosed(
            workspaceOf(state, r.metadata.task ?? null).simple,
            r.id,
            r.snapshot?.generation,
          )
        if (
          (mapped || closedLead || !showsInBuild(r.metadata.componentId)) &&
          useStore.getState().runtimeTerminals[r.id]
        )
          useStore.setState((s) => {
            const runtimeTerminals = { ...s.runtimeTerminals }
            delete runtimeTerminals[r.id]
            return { runtimeTerminals }
          })
        if (
          showsInBuild(r.metadata.componentId) &&
          !mapped &&
          !closedLead &&
          !useStore.getState().runtimeTerminals[r.id]
        )
          current.addRuntimeTerminal(r.id, {
            projectId: r.metadata.projectId,
            taskId: r.metadata.task ?? null,
            commandId: r.metadata.commandId ?? undefined,
            extensionId: r.metadata.extensionId ?? undefined,
            key: r.metadata.key ?? undefined,
            ...(r.metadata.declared
              ? {
                  run: {
                    commandId: r.metadata.declared.commandId,
                    args: r.metadata.declared.args,
                  },
                }
              : {}),
            componentId: r.metadata.componentId,
            terminal: {
              id: r.metadata.terminalId,
              name: r.metadata.name,
              kind: r.metadata.kind,
              command: r.spec.command,
            },
          })
      }
      for (const r of records) {
        // Only sessions this window shows, and after lost events only those that fell behind.
        if (!showsSession(r.metadata)) continue
        if (reconnecting || (force && hasTerminal(r.id) && behind(r.id, r.snapshot)))
          await refreshSession(r.id)
        const covered = replySnapshots.get(r.id)
        const seen = covered?.generation === r.snapshot?.generation ? (covered?.sequence ?? 0) : 0
        if (
          r.snapshot &&
          (covered?.generation ?? 0) <= r.snapshot.generation &&
          (r.snapshot.lastReply ?? 0) > seen
        )
          void fetchReplies(r)
      }
      useStore.setState({
        serviceConnected: true,
        serviceIssue: undefined,
        serviceStartup: undefined,
        // A previous build stays connected while it stops for a restart, so only a new
        // connection ends a retirement; otherwise the service's own status above stands.
        ...(reconnecting
          ? { serviceRetirement: 'idle' as const, serviceRetirementError: undefined }
          : {}),
      })
      if (reconnecting) {
        forgetCoordination()
        window.dispatchEvent(new Event(RECONNECTED_EVENT))
      }
    } catch (e) {
      useStore.setState({ serviceConnected: false })
      throw e
    }
  })().finally(() => {
    reconciling = undefined
  })
  return reconciling
}
