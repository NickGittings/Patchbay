import { useMemo } from 'react'
import { notifyUser } from './notifications'
import { coordinationReset, chatRevisions, ownershipReleases } from './chatRevisions'
import {
  confirmationKey,
  dropTeamConfirmations,
  needsConfirmation,
  saveConfirmation,
  useLeadConfirm,
} from './leadConfirm'
import { LEAD_REDIRECT } from './autoSettings'
import { councilSettings, driveCouncil, type CouncilSettings } from './council'
import { leadAutoCatalog, catalogKey, type AutoCatalog } from './leadAutoCatalog'
import {
  ensureConversationHistory,
  matchLeadConsent,
  needsConversationHistory,
  verifyLeadConsent,
} from './leadConsent'
import { checkLeadEditGuard } from './leadEditGuard'
import { readOnlyLeadEnabled } from './leadReadOnly'
import { autoWorktreeCleanupEnabled, setAutoWorktreeCleanup } from './worktreeCleanup'
import { awaitsMessage, limitStopped } from './chat'
import { planTerminals } from './plan'
import {
  modelProvider,
  ownModel,
  sameAgentModels,
  savedAgentModels,
  withModel,
  type AgentModels,
} from './agentModels'
import { checkHooks, hooksUsable } from './agentHooks'
import { ProviderSetupRequired, requireProviderAuth } from './providerAuth'
import { agentProvider, taskList } from './ipc'
import { LEAD_HOME_TASK } from './chatHome'
import { profileHookProvider } from './agentProfiles'
import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import {
  SET_AUTO_STAGE,
  SKIP_AUTO_STAGE,
  RETRY_AUTO,
  SCHEDULE_AUTO_RESUME,
  CANCEL_AUTO_RESUME,
  SET_AUTO_USAGE_RESUME,
  CREATE_WORKTREE,
  LEAD_RECIPIENT,
  type AgentProvider,
  type Project,
  type SessionRecord,
  type Task,
  type TerminalSpec,
  type WorkflowAction,
  type WorkflowState,
  LEGACY_WORKTREE_BUSY,
  WORKTREE_BUSY,
} from '../types'
import type { ProviderRun } from './orchestration'
import { LEAD_STAGE_ACTIONS, requestStories, savedStage } from './leadStageRun'
import { AUTO_CONTROL, clearedSimple, type SimpleEntry } from './simple'
import {
  appendTaskResultToChat,
  archiveChat,
  chatTitle,
  clearChatUnread,
  conversationLeads,
  liveEntries,
  loadChats,
  savedContext,
  setHistoryError,
  useChatHistory,
  type SavedChat,
} from './chatHistory'
import type { SimpleStep } from './simpleFlow'
import { logSimple } from './simpleActions'
import { claimAgentChat, selectChatAgent } from './agentChats'
import { forgetSimpleUi, returnQueuedToDraft, simpleKey, useSimpleUi } from './simpleUi'

interface ChatPoll {
  revision: string
  teams: ChatTeam[] | null
  runs: ProviderRun[] | null
}
export async function readChatTeams(projectId: string): Promise<ChatTeam[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const known = chatRevisions.get(projectId)
    const response = await invoke<ChatPoll>('chat_teams', { projectId, known })
    if (response.teams && response.runs) {
      if (known === chatRevisions.get(projectId)) {
        const { teams, runs } = response
        chatRevisions.set(projectId, response.revision)
        setChatRuns(projectId, runs, teams)
      }
      return response.teams
    }
    if (known === chatRevisions.get(projectId)) {
      loadArchivedTasks(projectId)
      return useChatTeams.getState().teams[projectId] ?? []
    }
  }
  const response = await invoke<ChatPoll>('chat_teams', { projectId, known: undefined })
  const teams = response.teams ?? []
  if (response.teams && response.runs && chatRevisions.get(projectId) === undefined) {
    const runs = response.runs
    chatRevisions.set(projectId, response.revision)
    setChatRuns(projectId, runs, teams)
  }
  return teams
}

/** Mirrors core `orchestration::RESTART_NOTICE`, set when a restart pauses a team. */
export const RESTART_NOTICE = 'Paused after restart'
/** Mirrors core `orchestration::RECOVERY_NOTICE`; only the user resumes a team paused with it. */
export const RECOVERY_NOTICE =
  'Paused after restoring a previous copy. Check for finished work before continuing.'

// Mirrors the core delegation failure in orchestration/chat.rs.
const SUB_BUILDERS_OFF =
  'Sub-builders are off (Settings → Agent roles → Sub-builders). Use a stage such as startPlan, startBuild or startAuto, or ask the user to turn sub-builders on.'

export interface TeamMessage {
  settledMs?: number
  id: string
  sequence: number
  sender: string
  recipient: string
  assignment: string | null
  text: string
  state: 'pending' | 'sending' | 'delivered' | 'uncertain'
  generation: number | null
  /** Waits for the recipient's next coordination delivery instead of starting a turn. */
  passive?: boolean
}
export interface ChatTeam {
  scopes?: Record<string, { generation: number; components: string[]; paths?: string[] }>
  id: string
  projectId: string
  task: string | null
  target: string
  lead: {
    sessionId: string
    generation: number
    conversation: string | null
    preset: TerminalSpec
  }
  state: 'running' | 'paused' | 'stopped' | 'complete'
  workers: TerminalSpec[]
  presets?: TerminalSpec[]
  agentRoles?: Record<string, string[]>
  agentModels?: AgentModels
  council?: CouncilSettings
  /** The `autoWorktreeCleanup` setting as the team last synced it. */
  autoWorktreeCleanup?: boolean
  /** The `readOnlyLead` setting as the team last synced it. */
  readOnlyLead?: boolean
  autoCatalog?: AutoCatalog
  limit: number
  rounds: string[]
  requests?: {
    id: string
    action: WorkflowAction
    settings: Record<string, unknown>
    state: WorkflowState
    result: string | null
    councilRun?: import('./council').CouncilRun
    council?: [CouncilSettings, TerminalSpec[]]
    /** A settled `startAuto`'s run, which `followLeadAuto` follows; kept once it ends. */
    follow?: unknown
    /** Unix milliseconds; missing on requests older builds saved. */
    createdMs?: number
    /** The open chat that owns a `startTask` request. */
    chatId?: string | null
    /** Display title of the owning chat, for cross-chat summaries. */
    chatTitle?: string | null
  }[]
  checkpoint: {
    goal: string
    constraints: string
    decisions: string
    remaining: string
    validation: string
  }
  /** Where the lead says the work stands; Chat shows it as its status. */
  status?: { step: SimpleStep; note?: string | null; atMs: number } | null
  informationRequests?: {
    id: string
    recipient: string
    generation: number
    question: string
    response: string | null
  }[]
  recovery?: boolean
  deliveries?: { recipient: string; generation: number; readySince: number }[]
  messages: TeamMessage[]
  reset: {
    /** A new lead's launch; absent when the replacement restarts an existing session. */
    launch?: object | null
    id: string
    nextSession: string
    phase: 'queued' | 'launching' | 'failed'
    clearHistory: boolean
    interruptCurrent?: boolean
    completeTask?: boolean
    error: string | null
    /** The provider conversation a chat switch resumes. */
    conversation?: string | null
    /** The saved chat a switch opens (`chatHistory.ts`). */
    chat?: string | null
    /** `ResumeConversation` confirmed the chat's provider conversation resumed. */
    resumed?: boolean
  } | null
  handoff: {
    startedMs?: number
    id: string
    sessionId: string
    generation: number
    text: string
    clearHistory: boolean
    completeTask?: boolean
    /** The lead the replacement ended, so its chat is saved with a conversation to resume. */
    previous?: {
      sessionId: string
      conversation: string | null
      presetName: string
      adapter: AgentProvider | null
    } | null
    chat?: string | null
    /** The chat's own provider conversation was resumed. */
    resumed?: boolean
  } | null
  error: string | null
}
export type TeamControl =
  | { kind: 'retryCouncil'; id: string }
  | {
      kind: 'catalog'
      presets: TerminalSpec[]
      roles: Record<string, string[]>
      models: AgentModels
      council?: CouncilSettings
      autoWorktreeCleanup: boolean
      readOnlyLead?: boolean
      autoCatalog?: AutoCatalog
    }
  | {
      kind: 'requestState'
      id: string
      state: Exclude<WorkflowState, 'queued' | 'uncertain' | 'held'>
      result: string | null
      passive?: boolean
      /** Only with a settled `startAuto`: the run to keep following. */
      follow?: unknown
      /** Owning chat for a `startTask` request. */
      chatId?: string
      /** Owning chat's display title for cross-chat summaries. */
      chatTitle?: string
    }
  | { kind: 'pause' | 'resume' | 'stop' }
  | { kind: 'block'; reason: string }
  | { kind: 'retry'; assignment: string; terminal?: TerminalSpec }
  /** Give up on a failed assignment: its round stops, so it no longer holds work back. */
  | { kind: 'discard'; assignment: string }
  /** Stop an active assignment: its session ends, its round unblocks, and the lead hears "Stopped by you". */
  | { kind: 'cancel'; assignment: string }
  | { kind: 'settings'; workers: TerminalSpec[]; limit: number }
  | { kind: 'reset'; id: string; session: string; clearHistory: boolean }
  /** Save the conversation and open saved chat `chat`, resuming `conversation` in `session`. */
  | {
      kind: 'openChat'
      id: string
      session: string
      chat: string
      conversation?: string
      savedContext?: string
    }
  | { kind: 'completeTask'; id: string; sinceMs?: number; worktree?: string }
  | { kind: 'resolveDelivery'; id: string; delivered: boolean }
  | { kind: 'handoffApplied'; id: string }
  | { kind: 'note'; id: string; text: string; sessions: string[] }
  | { kind: 'notesDelivered'; ids: string[] }
  /** Held requests the user resumes (queued again; work must be running) or discards. */
  | { kind: 'releaseHeld' | 'discardHeld'; ids: string[] }

/**
 * The team as seen from the worktree a lead request works in (its `worktree` setting, a task id),
 * so stages and Auto launch there. The project's lead keeps its own task otherwise.
 */
export function requestTeam(
  team: ChatTeam,
  request: { settings: Record<string, unknown> },
  /** A started request settles from its saved run even once a cleanup removed its worktree. */
  { started = false } = {},
): ChatTeam {
  const id = request.settings.worktree
  if (typeof id !== 'string' || id === team.task) return team
  const task = projectStateOf(team.projectId)?.tasks.find((t) => t.id === id)
  if (started && (!task || task.missing)) return { ...team, task: id, target: task?.worktree ?? '' }
  if (!task || task.missing)
    throw new Error(`Worktree ${id} is no longer open. Run agent team for the open worktrees.`)
  return { ...team, task: id, target: task.worktree }
}

/**
 * The team in worktree `id` as the service lists it: null when it is gone, undefined when the
 * list can't be read.
 */
function workspaceTask(
  team: ChatTeam,
  id: unknown,
  tasks: readonly Task[] | null,
): ChatTeam | null | undefined {
  if (typeof id !== 'string') return null
  if (!tasks) return undefined
  const task = tasks.find((t) => t.id === id && !t.missing)
  return task ? { ...team, task: id, target: task.worktree } : null
}

/** Lead request states that haven't started anything yet. */
export const PENDING_REQUESTS: readonly WorkflowState[] = ['queued', 'waiting']
/** Lead controls that start no work (halting an Auto run or one agent, or the cleanup setting), so they run while work is paused or stopped. Mirrors core `WorkflowAction::halts`. */
export const HALTING_ACTIONS: readonly string[] = [
  'pauseAuto',
  'stopAuto',
  'closeAgent',
  'setWorktreeCleanup',
  CANCEL_AUTO_RESUME,
]
/** Lead request states still under way: they keep the lead at work. */
export const UNSETTLED_REQUESTS: readonly WorkflowState[] = [
  ...PENDING_REQUESTS,
  'starting',
  'running',
]

/** Lead requests that pause, resume or stop an Auto run. */
const AUTO_CONTROLS: readonly string[] = [
  'pauseAuto',
  'resumeAuto',
  'stopAuto',
  RETRY_AUTO,
  SET_AUTO_STAGE,
  SKIP_AUTO_STAGE,
  SCHEDULE_AUTO_RESUME,
  CANCEL_AUTO_RESUME,
  SET_AUTO_USAGE_RESUME,
]

export { LEAD_HOME_TASK }

/** The project's lead team, wherever the user's focus is. */
export function projectTeam(projectId: string) {
  return teamFor(projectId, LEAD_HOME_TASK)
}

/**
 * The worktree a lead request works in: its `worktree`, the worktree a `newWorktree` Auto created
 * (from its saved run, else its linked story once settled; undefined until it exists), the run a
 * pauseAuto, resumeAuto or stopAuto `request` controls, else the lead's own.
 */
export function requestWorktree(
  team: Pick<ChatTeam, 'task' | 'projectId' | 'requests'>,
  request: NonNullable<ChatTeam['requests']>[number],
): string | null | undefined {
  const target = request.settings.request
  if (AUTO_CONTROLS.includes(request.action) && typeof target === 'string') {
    const started = team.requests?.find((r) => r.id === target && r.action === 'startAuto')
    if (started) return requestWorktree(team, started)
  }
  const named = request.settings.worktree
  if (typeof named === 'string') return named
  if (request.settings.newWorktree) {
    try {
      const task = (JSON.parse(request.result ?? '') as { task?: unknown } | null)?.task
      if (typeof task === 'string') return task
    } catch {
      // A settled request's result is its outcome text.
    }
    const story = projectStateOf(team.projectId)?.stories.find(
      (s) => requestStories(request.settings).includes(s.id) && s.task,
    )
    return story?.task ?? undefined
  }
  return team.task
}

/**
 * The project's lead as one worktree's stages see it: only its requests for that worktree, its
 * paused or stopped state only where it has requests, and its status only where its latest stage
 * or Auto request works. Older per-worktree teams are not
 * consulted.
 */
export function focusTeam(team: ChatTeam | undefined, task: string | null) {
  if (!team) return team
  const requests = team.requests ?? []
  const latest = requests.findLast(
    (r) =>
      LEAD_STAGE_ACTIONS.includes(r.action) ||
      r.action === 'startAuto' ||
      r.action === 'startCouncilReview' ||
      r.action === 'startReview',
  )
  const here = requests.filter((r) => requestWorktree(team, r) === task)
  return {
    ...team,
    // Pausing or stopping the lead halts only the worktrees it has work in.
    state: task === team.task || here.length ? team.state : 'running',
    status: !latest || requestWorktree(team, latest) === task ? team.status : null,
    requests: here,
  }
}

export const useChatTeams = create<{
  teams: Record<string, ChatTeam[]>
  runs: Record<string, ProviderRun[]>
  archivedTasks: Record<string, ProviderRun[]>
  awaitingArchive?: Record<string, ProviderRun[]>
}>(() => ({ teams: {}, runs: {}, archivedTasks: {} }))

const archiveReads = new Map<string, symbol>()
coordinationReset.add((id) => {
  if (id === undefined) archiveReads.clear()
  else archiveReads.delete(id)
  useChatTeams.setState((s) => {
    const archivedTasks = { ...s.archivedTasks }
    const awaitingArchive = { ...s.awaitingArchive }
    if (id === undefined) return { archivedTasks: {}, awaitingArchive: {} }
    delete archivedTasks[id]
    delete awaitingArchive[id]
    return { archivedTasks, awaitingArchive }
  })
})
function mergeRuns(...sources: (readonly ProviderRun[] | undefined)[]) {
  const byId = new Map<string, ProviderRun>()
  for (const runs of sources) for (const run of runs ?? []) byId.set(run.id, run)
  return [...byId.values()]
}
export function taskRuns(id: string, state = useChatTeams.getState()) {
  return mergeRuns(state.awaitingArchive?.[id], state.archivedTasks?.[id], state.runs[id])
}
export function useTaskRuns(id: string) {
  const hot = useChatTeams((s) => s.runs[id])
  const archived = useChatTeams((s) => s.archivedTasks[id])
  const pending = useChatTeams((s) => s.awaitingArchive?.[id])
  return useMemo(() => mergeRuns(pending, archived, hot), [pending, archived, hot])
}
function loadArchivedTasks(id: string, refresh = false) {
  if (!refresh && archiveReads.has(id)) return
  const pendingAtStart = useChatTeams.getState().awaitingArchive?.[id]
  const requested = pendingAtStart?.length ? new Set(pendingAtStart.map((r) => r.id)) : undefined
  const token = Symbol()
  archiveReads.set(id, token)
  void invoke<ProviderRun[]>('archived_task_runs', { projectId: id })
    .then((runs) => {
      if (archiveReads.get(id) !== token) return
      const s = useChatTeams.getState()
      const known = new Set(mergeRuns(s.archivedTasks[id], s.runs[id]).map((r) => r.id))
      const added = runs.filter((r) => !known.has(r.id))
      const addedIds = new Set(added.map((r) => r.id))
      const prevPending = s.awaitingArchive?.[id] ?? []
      const nextPending = prevPending.filter(
        (r) => !known.has(r.id) && !addedIds.has(r.id) && !requested?.has(r.id),
      )
      const pendingChanged = nextPending.length !== prevPending.length
      if (!added.length && !pendingChanged) return
      useChatTeams.setState({
        ...(pendingChanged ? { awaitingArchive: { ...s.awaitingArchive, [id]: nextPending } } : {}),
        ...(added.length
          ? { archivedTasks: { ...s.archivedTasks, [id]: mergeRuns(added, s.archivedTasks[id]) } }
          : {}),
      })
      if (added.length) return routeCompletedTaskResults(id, s.teams[id] ?? [], added)
    })
    .catch(() => {
      if (archiveReads.get(id) === token) archiveReads.delete(id)
    })
}
export function setChatRuns(id: string, runs: ProviderRun[], teams?: ChatTeam[]) {
  const s = useChatTeams.getState()
  const hot = new Set(runs.map((r) => r.id))
  const vanished = (s.runs[id] ?? []).filter(
    (r) => !hot.has(r.id) && r.jobs.some((j) => j.resultKind === 'task'),
  )
  const carried = vanished.filter((r) => r.state !== 'running' && r.state !== 'paused')
  // Keep task identity through the archive read without advertising vanished work as running.
  const pending: ProviderRun[] = vanished
    .filter((r) => !carried.includes(r))
    .map((r) => ({
      ...r,
      state: 'stopped',
      jobs: r.jobs
        .filter((j) => j.resultKind === 'task')
        .map((j) => (j.state === 'complete' ? j : { ...j, state: 'failed', stopped: true })),
    }))
  const prevPending = s.awaitingArchive?.[id]
  const superseded = new Set([...hot, ...carried.map((r) => r.id)])
  const keptPending = prevPending?.filter((r) => !superseded.has(r.id))
  const pendingChanged = !!prevPending && keptPending!.length !== prevPending.length

  useChatTeams.setState({
    teams: teams ? { ...s.teams, [id]: teams } : s.teams,
    runs: { ...s.runs, [id]: runs },
    awaitingArchive:
      pending.length || pendingChanged
        ? { ...s.awaitingArchive, [id]: mergeRuns(keptPending, pending) }
        : s.awaitingArchive,
    archivedTasks: carried.length
      ? { ...s.archivedTasks, [id]: mergeRuns(s.archivedTasks[id], carried) }
      : s.archivedTasks,
  })
  if (carried.length) void routeCompletedTaskResults(id, teams ?? s.teams[id] ?? [], carried)
  if (pending.length) loadArchivedTasks(id, true)
  else if (teams) loadArchivedTasks(id)
}

export function teamFor(projectId: string, task: string | null) {
  return useChatTeams.getState().teams[projectId]?.find((t) => t.task === task)
}
export function cacheTeam(team: ChatTeam) {
  chatRevisions.delete(team.projectId)
  useSimpleUi
    .getState()
    .patch(simpleKey(team.projectId, team.task), { coordinationReset: !!team.reset })
  useChatTeams.setState((s) => ({
    teams: {
      ...s.teams,
      [team.projectId]: [...(s.teams[team.projectId] ?? []).filter((t) => t.id !== team.id), team],
    },
  }))
  return team
}
export async function controlTeam(team: ChatTeam, control: TeamControl) {
  return cacheTeam(
    await invoke<ChatTeam>('chat_team_control', {
      projectId: team.projectId,
      id: team.id,
      control,
    }),
  )
}
export function leadPreset(record: SessionRecord): TerminalSpec {
  const state = useStore.getState()
  const command = record.metadata.command || record.spec.resume_command || record.spec.command
  // The linked preset first, so an edited one is still found by its id.
  const linked = record.metadata.device
  const model = record.metadata.model
  const preset =
    (linked ? state.devices.find((d) => d.id === linked) : undefined) ??
    state.devices.find((d) => d.id === record.metadata.terminalId || d.command === command)
  return {
    id: preset?.id ?? 'lead',
    name: preset?.name ?? record.metadata.name,
    command: preset?.command ?? command,
    kind: 'agent',
    adapter: preset?.adapter ?? record.metadata.adapter ?? undefined,
    ...(preset || linked ? { device: preset?.id ?? linked ?? undefined } : {}),
    // Unless the preset's own command names it, the model was chosen for this lead.
    ...(preset && model && model !== ownModel(preset) && modelProvider(preset) ? { model } : {}),
  }
}
export async function initializeTeam(
  projectId: string,
  task: string | null,
  record: SessionRecord,
  paused = false,
) {
  const team = await invoke<ChatTeam>('chat_team_initialize', {
    projectId,
    seed: {
      task,
      sessionId: record.id,
      preset: leadPreset(record),
      paused,
      checkpoint: {
        goal:
          workspaceOf(projectStateOf(projectId)!, task)
            .simple?.log.filter((e) => e.kind === 'prompt')
            .at(-1)
            ?.text?.slice(0, 8000) ?? '',
        constraints: '',
        decisions: '',
        // A handoff is context: the lead resumes nothing until the user asks in a new message.
        remaining:
          'Wait for the user’s next message before starting work. Inspect the worktree and durable team records when they ask.',
        validation: 'Not recorded',
      },
      readOnlyLead: readOnlyLeadEnabled(),
    },
  })
  const cached = cacheTeam(team)
  // The lead can delegate on its first prompt, before the background refresh runs. The team
  // already exists, so a failed sync is left to that refresh rather than failing coordination.
  return syncTeamCatalog(cached).catch(() => cached)
}
export async function requireTeamPreset(
  terminal: TerminalSpec,
  project: Project,
  task: string | null,
  interactive = true,
) {
  await requireProviderAuth({ terminal, project, task }, interactive)
  const provider =
    profileHookProvider(terminal.command) ?? terminal.adapter ?? (await agentProvider(terminal))
  if (!provider || !hooksUsable(await checkHooks(provider)))
    throw new Error(
      `Set up Agent status integration for ${terminal.name} in Settings → Integrations. The lead can't start this agent until then.`,
    )
}
/** Retry a failed assignment on a different agent. */
export async function retryOnAgent(
  team: ChatTeam,
  assignment: string,
  terminal: TerminalSpec,
  interactive = true,
) {
  const project = projectOf(team.projectId)
  if (!project) throw new Error('Open the project before changing agent')
  await requireTeamPreset(terminal, project, team.task, interactive)
  const job = useChatTeams
    .getState()
    .runs[team.projectId]?.flatMap((run) => run.jobs)
    .find((j) => j.id === assignment)
  return controlTeam(team, {
    kind: 'retry',
    assignment,
    terminal: withModel(terminal, job?.resultKind === 'task' ? 'task' : 'worker'),
  })
}
export async function newLead(team: ChatTeam, terminal: TerminalSpec) {
  const project = projectOf(team.projectId)
  if (!project) throw new Error('Open the project before changing lead')
  await requireTeamPreset(terminal, project, team.task)
  return cacheTeam(
    await invoke<ChatTeam>('chat_team_new_lead', {
      projectId: team.projectId,
      project,
      id: team.id,
      terminal,
      requestId: crypto.randomUUID(),
      readOnlyLead: readOnlyLeadEnabled(),
    }),
  )
}
/** Background coordination owns its submitted ready prompt until a later hook confirms a turn. */
export function leadDeliveryPending(
  projectId: string,
  task: string | null,
  sid: string,
  generation: number,
) {
  const team = teamFor(projectId, task)
  if (!team || team.lead.sessionId !== sid) return false
  const session = useStore.getState().sessions[sid]
  // Deliveries wait out a limit stop, and the user's prompt is what can start the next turn.
  const held = limitStopped(session)
  return (
    !!team.reset ||
    (!!team.recovery && !held) ||
    // A waiting passive message has no delivery coming, so it must not hold the user's prompt.
    (team.messages ?? []).some(
      (m) =>
        m.recipient === LEAD_RECIPIENT &&
        m.state !== 'delivered' &&
        !((m.passive || held) && m.state === 'pending'),
    ) ||
    (team.deliveries ?? []).some(
      (d) =>
        d.recipient === LEAD_RECIPIENT &&
        d.generation === generation &&
        d.readySince >= (session?.status?.agent?.sinceMs ?? 0),
    )
  )
}
/**
 * Notes waiting for the lead (`noteLead`), for the user's own prompt to carry: nothing else
 * delivers them until the lead's next coordination batch. `settleLeadNotes` settles them once sent.
 */
export function leadNotes(projectId: string, task: string | null, sid: string) {
  const team = teamFor(projectId, task)
  const waiting =
    team?.lead.sessionId === sid
      ? (team.messages ?? []).filter(
          (m) => m.recipient === LEAD_RECIPIENT && m.passive && m.state === 'pending',
        )
      : []
  const ids = waiting.map((m) => m.id)
  return {
    text: waiting.map((m) => `[Patchbay note, no reply needed]\n${m.text}`).join('\n\n'),
    ids,
  }
}
/** Settle notes a prompt carried to the lead, however that delivery came to be confirmed. */
export async function settleLeadNotes(projectId: string, task: string | null, ids: string[]) {
  const team = teamFor(projectId, task)
  if (team && ids.length) await controlTeam(team, { kind: 'notesDelivered', ids }).catch(() => {})
}
export type ChatFailureKind =
  'authentication' | 'access' | 'configuration' | 'connection' | 'uncertain'
export class ChatConnectionError extends Error {
  kind: ChatFailureKind
  constructor(kind: ChatFailureKind, message: string) {
    super(message)
    this.kind = kind
  }
}
export interface ChatContinuation {
  session: SessionRecord
  generation: number
  outcome: 'connected' | 'resumed' | 'reconstructed'
  team: ChatTeam
}
const continuations = new Map<string, Promise<ChatContinuation>>()
/** Resolve the same durable lead. Never infer failure classes from provider error text. */
export function continueChat(team: ChatTeam, { interactive = true } = {}) {
  const key = simpleKey(team.projectId, team.task)
  const pending = continuations.get(key)
  if (pending) return pending
  const continuation = resolveChat(team, interactive).finally(() => {
    continuations.delete(key)
    useSimpleUi.getState().patch(key, { connection: undefined })
  })
  continuations.set(key, continuation)
  return continuation
}
export function continuationContext(projectId: string, task: string | null) {
  const state = projectStateOf(projectId)
  const simple = state && workspaceOf(state, task).simple
  // A reopened chat's earlier turns come first, so a reconstruction keeps them.
  const saved =
    task === LEAD_HOME_TASK && simple?.chatId
      ? (useChatHistory.getState().chats[projectId]?.find((c) => c.id === simple.chatId)?.entries ??
        [])
      : []
  return savedContext([
    ...saved,
    ...(simple?.log ?? []).filter(
      (e) => !simple?.clearBoundary || e.atMs > simple.clearBoundary.atMs,
    ),
  ])
}
async function resolveChat(team: ChatTeam, interactive = true) {
  const key = simpleKey(team.projectId, team.task)
  const project = projectOf(team.projectId)
  if (!project) throw new Error('Open the project to reconnect. Your draft was kept.')
  const { reconcileFreshSessions } = await import('./sessions')
  await reconcileFreshSessions()
  const live = useStore.getState().sessions[team.lead.sessionId]?.running
  useSimpleUi.getState().patch(key, { connection: live ? 'Connecting…' : 'Restoring context…' })
  if (!live) {
    try {
      await requireTeamPreset(team.lead.preset, project, team.task, interactive)
    } catch (error) {
      throw new ChatConnectionError(
        error instanceof ProviderSetupRequired ? 'authentication' : 'configuration',
        String(error),
      )
    }
  }
  const currentState = projectStateOf(team.projectId)
  const currentSimple = currentState && workspaceOf(currentState, team.task).simple
  if (
    team.task === LEAD_HOME_TASK &&
    currentSimple?.chatId &&
    useChatHistory.getState().chats[team.projectId] === undefined
  )
    await loadChats(team.projectId).catch(() => {})
  const result = await invoke<ChatContinuation>('chat_continue', {
    projectId: team.projectId,
    project,
    id: team.id,
    savedContext: continuationContext(team.projectId, team.task),
    readOnlyLead: readOnlyLeadEnabled(),
  }).catch((error: { kind?: ChatFailureKind; message?: string }) => {
    throw new ChatConnectionError(error.kind ?? 'connection', error.message ?? String(error))
  })
  cacheTeam(result.team)
  // Sync lead settings before the caller reads pending notes for the next message.
  if (
    !!result.team.autoWorktreeCleanup !== autoWorktreeCleanupEnabled() ||
    !!result.team.readOnlyLead !== readOnlyLeadEnabled() ||
    !!result.team.autoCatalog?.allowAutonomous !==
      (useStore.getState().workspaceSettings[LEAD_REDIRECT] === true)
  )
    result.team = await syncTeamCatalog(result.team).catch(() => result.team)
  const saved = projectStateOf(team.projectId)
  if (saved) {
    const workspace = workspaceOf(saved, team.task)
    if (!workspace.rootTerminals.some((t) => t.id === result.session.metadata.terminalId))
      useStore.getState().patchTask(team.projectId, team.task, {
        rootTerminals: [
          ...workspace.rootTerminals,
          { ...result.team.lead.preset, id: result.session.metadata.terminalId },
        ],
      })
  }
  claimAgentChat(team.projectId, team.task, result.session.id, result.generation)
  selectChatAgent(team.projectId, team.task, result.session.id)
  await applyTeamHandoff(result.team)
  await reconcileFreshSessions()
  return result
}
export async function resetLead(team: ChatTeam, session = team.lead.sessionId) {
  const key = simpleKey(team.projectId, team.task)
  useSimpleUi.getState().patch(key, { coordinationReset: true })
  try {
    const result = await controlTeam(team, {
      kind: 'reset',
      id: crypto.randomUUID(),
      session,
      clearHistory: true,
    })
    returnQueuedToDraft(key)
    return result
  } catch (error) {
    useSimpleUi.getState().patch(key, { coordinationReset: !!team.reset })
    throw error
  }
}
/** Show a failed Chat history write in the History view and as a warning toast. */
function reportHistoryFailure(projectId: string, kind: 'lostChat' | 'save', message: string) {
  setHistoryError(projectId, { [kind]: message })
  // The toast shows over whichever project is in front, so name another one.
  const s = useStore.getState()
  const other = s.project?.id === projectId ? undefined : projectOf(projectId)?.name
  s.setMessage(other ? `${other}: ${message}` : message, undefined, undefined, 'warning')
}
/**
 * Save the project folder's conversation to Chat history before a return to main or a merge
 * clears it, returning the chat id to continue with. A failed save is reported, not retried:
 * finishing the branch never waits on it.
 */
export async function saveProjectChat(projectId: string, mark: string) {
  const state = projectStateOf(projectId)
  const simple = state && workspaceOf(state, LEAD_HOME_TASK).simple
  if (!simple) return crypto.randomUUID()
  const team = useChatTeams.getState().teams[projectId]?.find((t) => t.task === LEAD_HOME_TASK)
  await archiveChat(projectId, {
    chatId: simple.chatId ?? crypto.randomUUID(),
    entries: liveEntries(
      simple,
      useStore.getState().sessions,
      conversationLeads(simple, team?.lead.sessionId),
      team,
      taskRuns(projectId),
    ),
    lead: team && {
      sessionId: team.lead.sessionId,
      conversation: team.lead.conversation,
      presetName: team.lead.preset.name,
      adapter: team.lead.preset.adapter ?? null,
    },
    mark,
  }).catch((error) =>
    reportHistoryFailure(
      projectId,
      'lostChat',
      `Couldn’t save the last chat to Chat history: ${error}`,
    ),
  )
  return crypto.randomUUID()
}
/**
 * Save the conversation and reopen saved chat `chat`: its provider conversation resumes in the
 * slot that held it (or the lead's, for the same provider); otherwise a fresh lead starts with
 * the chat as reference. One lead stays: the current one stops first.
 */
export async function openSavedChat(team: ChatTeam, chat: SavedChat) {
  const records = useStore
    .getState()
    .sessionRecords.filter((r) => r.metadata.projectId === team.projectId)
  const slot = (id: string | undefined) =>
    records.find((r) => r.id === id && (r.metadata.task ?? null) === team.task)
  const saved = chat.lead
  const own = slot(saved?.sessionId)
  const current = slot(team.lead.sessionId)
  const resumable = (record: SessionRecord | undefined) =>
    !!record &&
    !!saved?.conversation &&
    !!saved.adapter &&
    (record.metadata.adapter ?? null) === saved.adapter
  const target = resumable(own) ? own : resumable(current) ? current : undefined
  const key = simpleKey(team.projectId, team.task)
  useSimpleUi.getState().patch(key, { coordinationReset: true })
  try {
    const result = await controlTeam(team, {
      kind: 'openChat',
      id: crypto.randomUUID(),
      session: target?.id ?? team.lead.sessionId,
      chat: chat.id,
      ...(target ? { conversation: saved!.conversation! } : {}),
      savedContext: savedContext(chat.entries),
    })
    returnQueuedToDraft(key)
    return result
  } catch (error) {
    useSimpleUi.getState().patch(key, { coordinationReset: !!team.reset })
    throw error
  }
}
/** Mirrors core: a completion waits while the lead runs work in other worktrees; retry later. */
export const LEAD_BUSY_ELSEWHERE = 'The lead is still at work in other worktrees'
/**
 * Start the next task with a fresh lead (for the project folder or an older per-worktree team),
 * unless the lead has moved on since `sinceMs`. For a completed worktree, also mark that
 * worktree's settled work finished on the project team without resetting its conversation. `id`
 * must be stable for this completion, so retries apply once. Reads durable teams, because the
 * cache may not be loaded yet after a restart. Stopped teams stay stopped.
 */
export async function completeTeamTask(
  projectId: string,
  task: string | null,
  id: string,
  sinceMs?: number,
) {
  const teams = await readChatTeams(projectId)
  const own = teams.find((t) => t.task === task)
  if (own && own.state !== 'stopped') {
    await controlTeam(own, { kind: 'completeTask', id, sinceMs })
  }
  if (task !== LEAD_HOME_TASK) {
    const project = teams.find((t) => t.task === LEAD_HOME_TASK)
    if (project && project.state !== 'stopped') {
      await controlTeam(project, { kind: 'completeTask', id, sinceMs, worktree: task })
    }
  }
}
/** Complete a finished in-place run's task. The saved mark keeps this retrying across restarts. */
export async function completeAutoTask(projectId: string, task: string | null) {
  const state = projectStateOf(projectId)
  const run = state && workspaceOf(state, task).auto
  if (!run?.taskDoneAtMs || run.status !== 'done') return
  await completeTeamTask(projectId, task, `task-done-${run.runId}`, run.taskDoneAtMs)
  const latest = projectStateOf(projectId)
  const current = latest && workspaceOf(latest, task).auto
  if (current?.runId === run.runId)
    useStore.getState().patchTask(projectId, task, {
      auto: { ...current, taskDoneAtMs: undefined },
    })
}
const pendingSideMessages = new Map<string, { id: string; text: string }>()
export async function sendWorkerMessage(team: ChatTeam, assignment: string, text: string) {
  const key = JSON.stringify([team.id, assignment])
  let pending = pendingSideMessages.get(key)
  if (pending && pending.text !== text) {
    if (!team.messages.some((m) => m.id === pending!.id))
      throw new Error(
        'The previous message is unconfirmed. Inspect its terminal in Sessions before resolving delivery.',
      )
    pending = undefined
  }
  pending ??= { id: crypto.randomUUID(), text }
  pendingSideMessages.set(key, pending)
  const result = cacheTeam(
    await invoke<ChatTeam>('chat_team_message', {
      projectId: team.projectId,
      id: team.id,
      assignment,
      messageId: pending.id,
      text,
    }),
  )
  pendingSideMessages.delete(key)
  return result
}
const handoffApplies = new Map<string, Promise<void>>()

/** Apply only a confirmed replacement, once, including when its worktree is in the background. */
export function applyTeamHandoff(team: ChatTeam) {
  const key = `${team.projectId}\0${team.id}`
  const next = (handoffApplies.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => applyTeamHandoffNow(team))
  const tracked = next.finally(() => {
    if (handoffApplies.get(key) === tracked) handoffApplies.delete(key)
  })
  handoffApplies.set(key, tracked)
  return tracked
}

async function applyTeamHandoffNow(team: ChatTeam) {
  const handoff = team.handoff
  const state = projectStateOf(team.projectId)
  if (!handoff || !state) return
  const before = workspaceOf(state, team.task).simple ?? { startedMs: Date.now(), log: [] }
  let archiveFailed = false
  if (before.coordinationHandoff !== handoff.id) {
    if (handoff.clearHistory && team.task === LEAD_HOME_TASK) {
      const fresh = (entry: (typeof before.log)[number]) =>
        entry.sessionId === handoff.sessionId && (entry.generation ?? -1) >= handoff.generation
      const sessions = Object.fromEntries(
        Object.entries(useStore.getState().sessions).filter(
          ([sid, session]) =>
            sid !== handoff.sessionId || (session.generation ?? -1) < handoff.generation,
        ),
      )
      const earlier = { ...before, log: before.log.filter((entry) => !fresh(entry)) }
      const previous = handoff.previous
      // The backend already replaced the lead; a failed save is reported visibly without wedging
      // the handoff so Clear lead context, New chat and opening chats still take effect.
      try {
        const runs = taskRuns(team.projectId)
        await archiveChat(team.projectId, {
          chatId: before.chatId ?? `chat-${handoff.id}`,
          entries: liveEntries(
            earlier,
            sessions,
            conversationLeads(before, previous?.sessionId, team.lead.sessionId),
            team,
            runs,
          ),
          lead: previous ?? undefined,
          mark: handoff.id,
          opening: handoff.chat ?? undefined,
        })
      } catch (error) {
        archiveFailed = true
        reportHistoryFailure(
          team.projectId,
          'lostChat',
          `Couldn’t save the previous chat to Chat history: ${error}`,
        )
      }
    }
    const latest = projectStateOf(team.projectId)
    if (!latest) return
    let simple = workspaceOf(latest, team.task).simple ?? { startedMs: Date.now(), log: [] }
    if (simple.coordinationHandoff !== handoff.id) {
      if (handoff.clearHistory) {
        const startedMs = handoff.startedMs || Date.now()
        const fresh = (entry: (typeof simple.log)[number]) =>
          entry.sessionId === handoff.sessionId && (entry.generation ?? -1) >= handoff.generation
        const incoming = simple.log.filter(fresh)
        const sessions = Object.fromEntries(
          Object.entries(useStore.getState().sessions).filter(
            ([sid, session]) =>
              sid !== handoff.sessionId || (session.generation ?? -1) < handoff.generation,
          ),
        )
        const earlier = { ...simple, log: simple.log.filter((entry) => !fresh(entry)) }
        const cleared = clearedSimple(earlier, sessions, startedMs - 1)
        simple = { ...cleared, log: incoming, chatId: handoff.chat ?? crypto.randomUUID() }
        if (!handoff.chat || handoff.completeTask) {
          dropTeamConfirmations(team.projectId, team.id)
        }
        if (handoff.chat)
          void clearChatUnread(team.projectId, handoff.chat).catch((error) => {
            // The failed save above already told the user about the same history.
            if (!archiveFailed)
              reportHistoryFailure(
                team.projectId,
                'save',
                `Couldn’t mark the chat as read in Chat history: ${error}`,
              )
          })
      }
      useStore.getState().patchTask(team.projectId, team.task, {
        simple: {
          ...simple,
          selectedAgent: handoff.sessionId,
          coordinationHandoff: handoff.id,
          agentRuns: [
            ...(simple.agentRuns ?? []),
            { sessionId: handoff.sessionId, generation: handoff.generation },
          ],
        },
      })
      logSimple(team.projectId, team.task, {
        kind: 'action',
        action: 'handoff',
        atMs: Math.max(handoff.startedMs || Date.now(), (simple.clearBoundary?.atMs ?? 0) + 1),
        stage: 'build',
        sessionId: handoff.sessionId,
        generation: handoff.generation,
        text: handoff.completeTask
          ? 'Task complete. New lead conversation.'
          : handoff.chat && handoff.resumed
            ? 'Reopened this chat with its lead conversation.'
            : handoff.chat
              ? `Reopened this chat. Its provider conversation was unavailable, so a new lead conversation has the chat as reference.\n\n${handoff.text}`
              : handoff.clearHistory
                ? `New lead conversation. A concise work handoff is retained.\n\n${handoff.text}`
                : 'Context restored from the saved conversation and team state.',
      })
    }
  }
  await controlTeam(team, { kind: 'handoffApplied', id: handoff.id })
}
/**
 * The backend retired this worktree's team with its deleted branch or worktree: start its Chat
 * over, dropping the conversation, workflow history, draft and queued message.
 */
export async function forgetTeamChat(projectId: string, task: string | null) {
  useStore.getState().patchTask(projectId, task, { simple: { startedMs: Date.now(), log: [] } })
  forgetSimpleUi(projectId, (id) => id === task)
  await refreshChatTeams(projectId).catch(() => {})
}
/** Mirrors core `sub_builders_enabled`: the worker role names an installed preset. */
export function teamSubBuildersEnabled(team: Pick<ChatTeam, 'agentRoles' | 'presets'>) {
  return (team.agentRoles?.worker ?? []).some((id) => team.presets?.some((p) => p.id === id))
}
async function syncTeamCatalog(team: ChatTeam) {
  const available = planTerminals(useStore.getState().devices).filter(
    (t) => !!(profileHookProvider(t.command) ?? t.adapter),
  )
  const council = councilSettings(
    useStore.getState().workspaceSettings.reviewCouncil,
    useStore.getState().agentRoles.review,
  )
  // An unavailable preset must disable new councils without blocking team reconciliation.
  council.enabled &&=
    council.members.length >= 2 && council.members.every((id) => available.some((p) => p.id === id))
  const roles = useStore.getState().agentRoles
  const models = savedAgentModels()
  const autoWorktreeCleanup = autoWorktreeCleanupEnabled()
  const readOnlyLead = readOnlyLeadEnabled()
  const autoCatalog = await leadAutoCatalog(
    team.projectId,
    team.task,
    useChatTeams.getState().runs[team.projectId] ?? [],
  )
  const rolesChanged = [
    ...new Set([...Object.keys(roles), ...Object.keys(team.agentRoles ?? {})]),
  ].some(
    (role) =>
      JSON.stringify(roles[role as keyof typeof roles] ?? []) !==
      JSON.stringify(team.agentRoles?.[role] ?? []),
  )
  if (
    JSON.stringify(team.council) !== JSON.stringify(council) ||
    !!team.autoWorktreeCleanup !== autoWorktreeCleanup ||
    !!team.readOnlyLead !== readOnlyLead ||
    catalogKey(autoCatalog) !== catalogKey(team.autoCatalog) ||
    rolesChanged ||
    !sameAgentModels(models, team.agentModels ?? {}) ||
    (team.presets ?? []).length !== available.length ||
    available.some(
      (preset) =>
        !(team.presets ?? []).some(
          (known) =>
            known.id === preset.id &&
            known.name === preset.name &&
            known.command === preset.command &&
            known.adapter === preset.adapter,
        ),
    )
  ) {
    team = await controlTeam(team, {
      kind: 'catalog',
      presets: available,
      roles,
      models,
      council,
      autoWorktreeCleanup,
      readOnlyLead,
      ...(autoCatalog || team.autoCatalog ? { autoCatalog } : {}),
    })
  }
  return syncTeamWorkers(team, available, roles.worker ?? [])
}
/** The Sub-builders role is the one preset list: isolated rounds draw on `team.workers`, so it
 * follows the role, edited presets included. An empty role leaves it alone, since the role gate
 * already stops delegation. */
async function syncTeamWorkers(team: ChatTeam, available: TerminalSpec[], ids: string[]) {
  const workers = ids.flatMap((id) => available.filter((p) => p.id === id))
  if (!workers.length || sameSpecs(workers, team.workers)) return team
  return updateTeamSettings(team, { workers })
}
const sameSpecs = (a: TerminalSpec[], b: TerminalSpec[]) =>
  a.length === b.length &&
  a.every(
    (p, i) =>
      p.id === b[i].id &&
      p.name === b[i].name &&
      p.command === b[i].command &&
      p.adapter === b[i].adapter,
  )
const settingsQueue = new Map<string, Promise<unknown>>()
/**
 * Changes a team's sub-builder presets or limit, keeping the other from the latest cached team.
 * Core's `settings` control takes both, so updates for one team go one at a time; otherwise the
 * role sync and the concurrency field could each write back the other's stale value.
 */
export function updateTeamSettings(
  team: ChatTeam,
  patch: { workers?: TerminalSpec[]; limit?: number },
): Promise<ChatTeam> {
  const key = `${team.projectId}\u0000${team.id}`
  const run = (settingsQueue.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      const latest =
        useChatTeams.getState().teams[team.projectId]?.find((t) => t.id === team.id) ?? team
      return controlTeam(latest, {
        kind: 'settings',
        workers: patch.workers ?? latest.workers,
        limit: patch.limit ?? latest.limit,
      })
    })
  settingsQueue.set(key, run)
  run
    .finally(() => {
      if (settingsQueue.get(key) === run) settingsQueue.delete(key)
    })
    .catch(() => {})
  return run
}

/** Migration adopts saved recipients paused and never launches workers. */
export async function refreshChatTeams(projectId: string) {
  const saved = projectStateOf(projectId)
  if (saved) {
    const workspaces = new Map(Object.entries(saved.taskWorkspaces))
    workspaces.set(saved.activeTask ?? '', {
      ...workspaceOf(saved, saved.activeTask),
      auto: saved.auto,
    })
    await Promise.allSettled(
      [...workspaces].flatMap(([task, workspace]) =>
        workspace.auto && ['done', 'stopped'].includes(workspace.auto.status)
          ? [
              autoOwnership(
                projectId,
                task || null,
                false,
                workspace.auto.ownershipId ?? workspace.auto.runId,
              ).then(() => completeAutoTask(projectId, task || null)),
            ]
          : [],
      ),
    )
  }
  let teams = await readChatTeams(projectId)

  teams = await retireWorktreeLeads(projectId, teams)
  for (const savedTeam of teams) {
    // A retired worktree lead has nothing left to drive.
    if (savedTeam.task !== LEAD_HOME_TASK && savedTeam.state === 'stopped') continue
    const team = await syncTeamCatalog(savedTeam)
    await applyTeamHandoff(team)
    await driveLeadRequests(team)
    await routeCompletedTaskResults(
      projectId,
      [team],
      useChatTeams.getState().runs[projectId] ?? [],
    )
    const state = projectStateOf(projectId)
    if (
      state &&
      !team.reset &&
      workspaceOf(state, team.task).simple?.selectedAgent !== team.lead.sessionId
    )
      selectChatAgent(projectId, team.task, team.lead.sessionId)
    const key = simpleKey(projectId, team.task)
    useSimpleUi.getState().patch(key, { coordinationReset: !!team.reset })
  }
  const state = projectStateOf(projectId)
  if (!state) return
  const workspaces = new Map(Object.entries(state.taskWorkspaces))
  workspaces.set(state.activeTask ?? '', {
    ...workspaceOf(state, state.activeTask),
    simple: state.simple,
  })
  for (const [key, workspace] of workspaces) {
    const task = key || null
    // One lead per project: only the project folder's Chat adopts its saved agent as the lead.
    if (
      task !== LEAD_HOME_TASK ||
      !workspace.simple?.selectedAgent ||
      teams.some((t) => t.task === task) ||
      (workspace.auto && !['done', 'stopped'].includes(workspace.auto.status))
    )
      continue
    const record = useStore
      .getState()
      .sessionRecords.find((r) => r.id === workspace.simple?.selectedAgent)
    if (record) await initializeTeam(projectId, task, record, true).catch(() => {})
  }
  await checkLeadEditGuard(projectId).catch(() => {})
}
/**
 * Unfinished requests, a pending replacement, a running round, an unfinished Auto run in its
 * worktree, a lead message still to deliver or a lead still in a turn keep a team at work.
 * `lead` is the lead's session as the service reports it.
 */
export function teamAtWork(
  team: ChatTeam,
  runs: readonly ProviderRun[],
  lead: SessionRecord | undefined,
) {
  const state = projectStateOf(team.projectId)
  const auto = state ? workspaceOf(state, team.task).auto : null
  const live = lead?.snapshot
  return (
    !!team.reset ||
    (team.requests ?? []).some((r) => UNSETTLED_REQUESTS.includes(r.state)) ||
    runs.some((r) => r.chatTeam === team.id && ['running', 'paused'].includes(r.state)) ||
    (!!auto && !['done', 'stopped'].includes(auto.status)) ||
    team.messages.some(
      (m) => m.recipient === LEAD_RECIPIENT && m.state !== 'delivered' && !m.passive,
    ) ||
    (!!live?.running && ['working', 'needsInput'].includes(live.status?.agent?.state ?? ''))
  )
}

/** How often a project's older per-worktree leads are checked for retirement. */
const RETIRE_CHECK_MS = 15_000
const retireChecked = new Map<string, number>()

/**
 * Before one lead per project, each worktree could have its own. Such a team is stopped once its
 * work settles, which releases its worktree to the project's lead. Chat shows only its questions,
 * never its replies: those stay in its terminal and the Agents view. A team still at work
 * finishes first, so nothing it started is cut short. Rounds and sessions are read from the
 * service, since the caches may not be loaded yet.
 */
async function retireWorktreeLeads(projectId: string, teams: ChatTeam[]) {
  const legacy = teams.filter((t) => t.task !== LEAD_HOME_TASK && t.state !== 'stopped')
  // Without the project's state its Auto runs are unknown, and might still be working.
  if (!legacy.length || !projectStateOf(projectId)) return teams
  // A legacy team's work takes a while to settle, so the service is asked only now and then.
  const now = Date.now()
  if (now - (retireChecked.get(projectId) ?? 0) < RETIRE_CHECK_MS) return teams
  retireChecked.set(projectId, now)
  const { providerRuns } = await import('./orchestration')
  const { sessionsList } = await import('./ipc')
  const [runs, records] = await Promise.all([
    providerRuns(projectId).catch(() => null),
    sessionsList().catch(() => null),
  ])
  // Unknown rounds or sessions might still be working.
  if (!runs || !records) return teams
  const result: ChatTeam[] = []
  for (const team of teams) {
    const lead = records.find((r) => r.id === team.lead.sessionId)
    if (!legacy.includes(team) || teamAtWork(team, runs, lead)) {
      result.push(team)
      continue
    }
    result.push(await controlTeam(team, { kind: 'stop' }).catch(() => team))
  }
  return result
}

export function autoOwnership(
  projectId: string,
  task: string | null,
  acquire: boolean,
  ownerId?: string,
) {
  const state = projectStateOf(projectId)
  const auto = state ? workspaceOf(state, task).auto : undefined
  const id = ownerId ?? auto?.ownershipId ?? auto?.runId
  if (!id) return Promise.resolve()
  const key = JSON.stringify([task, id])
  const releases = ownershipReleases.get(projectId) ?? new Map<string, symbol | true>()
  ownershipReleases.set(projectId, releases)
  if (!acquire && releases.get(key) === true) return Promise.resolve()
  // A release counts only if nothing acquired this id again while it was in flight.
  const release = Symbol()
  if (acquire) releases.delete(key)
  else releases.set(key, release)
  return invoke<void>('auto_worktree_ownership', { projectId, task, id, acquire }).then(() => {
    if (!acquire && releases.get(key) === release) releases.set(key, true)
  })
}

/**
 * Route completed `startTask` results belonging to a non-open chat into that chat's saved
 * history (paths and summary only) and mark that chat unread. A failed save is retried on the
 * next poll and shown once until its message changes or a write succeeds.
 */
export async function routeCompletedTaskResults(
  projectId: string,
  teams: readonly ChatTeam[],
  runs: readonly ProviderRun[],
) {
  const state = projectStateOf(projectId)
  if (!state) return
  const openChatId = workspaceOf(state, LEAD_HOME_TASK).simple?.chatId
  // Reported after the pass, since a later job's successful write clears the error.
  let failure: string | undefined
  for (const team of teams) {
    if (team.task !== LEAD_HOME_TASK) continue
    for (const run of runs) {
      if (run.chatTeam !== team.id) continue
      for (const job of run.jobs) {
        if (job.resultKind !== 'task' || job.state !== 'complete') continue
        const req = team.requests?.find((r) => r.action === 'startTask' && r.id === job.id)
        if (!req?.chatId || req.chatId === openChatId) continue
        // Nothing to show, as in the open chat, so nothing to mark unread.
        if (!job.outputs?.length && !job.summary?.trim()) continue
        await appendTaskResultToChat(projectId, req.chatId, {
          taskId: job.id,
          atMs: job.reportedMs ?? Date.now(),
          paths: job.outputs ?? [],
          summary: job.summary ?? undefined,
        }).catch((error) => {
          failure = `Couldn’t save a task result to Chat history: ${error}`
        })
      }
    }
  }
  // Compared now, not before the pass: an overlapping pass may have just shown it.
  if (failure && failure !== useChatHistory.getState().errors[projectId]?.save)
    reportHistoryFailure(projectId, 'save', failure)
}

/** Resolve the open chat's identity for a new `startTask` request. */
function openChatTaskContext(team: ChatTeam) {
  const state = projectStateOf(team.projectId)
  if (!state) return {}
  let simple = workspaceOf(state, LEAD_HOME_TASK).simple
  let chatId = simple?.chatId
  if (!chatId) {
    chatId = crypto.randomUUID()
    useStore.getState().patchTask(team.projectId, LEAD_HOME_TASK, {
      simple: { ...(simple ?? { startedMs: Date.now(), log: [] }), chatId },
    })
    simple = workspaceOf(projectStateOf(team.projectId) ?? state, LEAD_HOME_TASK).simple
  }
  const saved = useChatHistory.getState().chats[team.projectId]?.find((c) => c.id === chatId)
  const after = simple?.clearBoundary?.atMs ?? -Infinity
  const prompts = (simple?.log ?? []).filter(
    (e): e is Extract<SimpleEntry, { kind: 'prompt' }> => e.kind === 'prompt' && e.atMs > after,
  )
  const title = saved
    ? chatTitle(saved)
    : prompts.length
      ? chatTitle({ entries: prompts })
      : undefined
  return { chatId, chatTitle: title }
}

/**
 * Whether a `closeAgent` under way is stopping this stage's agent. That close settles the stage with
 * its reason, so a concurrent pass that sees the exit first must not report a plain finish. Reads
 * the newest saved requests: a restart marks the close `uncertain`, and the stage settles normally.
 */
function stageClosing(team: ChatTeam, stage: NonNullable<ChatTeam['requests']>[number]) {
  const session = savedStage(stage.result)?.sessionId
  const saved = useChatTeams.getState().teams[team.projectId]?.find((t) => t.id === team.id) ?? team
  return (
    !!session &&
    (saved.requests ?? []).some(
      (r) => r.action === 'closeAgent' && r.state === 'starting' && r.settings.session === session,
    )
  )
}

export async function answerLeadMerge(team: ChatTeam, id: string, approve: boolean) {
  const request = team.requests?.find((r) => r.id === id)
  if (!request || team.state !== 'running' || !PENDING_REQUESTS.includes(request.state)) return
  const key = confirmationKey(team, request)
  const entry = useLeadConfirm.getState().entries[key]
  if (!entry || entry.confirmed) return
  if (approve) saveConfirmation(key, { ...entry, confirmed: true })
  else
    await controlTeam(team, {
      kind: 'requestState',
      id,
      state: 'failed',
      result: "The user declined. Don't retry unless they ask.",
    })
  await refreshChatTeams(team.projectId)
}

// Stay under core's 64 KiB `MESSAGE_LIMIT` in orchestration/chat.rs when recording request errors.
const REQUEST_RESULT_LIMIT = 60 * 1024
const resultEncoder = new TextEncoder()
export function boundRequestResult(text: string): string {
  if (resultEncoder.encode(text).length <= REQUEST_RESULT_LIMIT) return text
  const marker = '… (truncated)'
  const budget = REQUEST_RESULT_LIMIT - resultEncoder.encode(marker).length
  let used = 0
  let end = 0
  for (const ch of text) {
    const size = resultEncoder.encode(ch).length
    if (used + size > budget) break
    used += size
    end += ch.length
  }
  return text.slice(0, end) + marker
}

const WAIT_REASONS = [
  'An unfinished provider run controls this worktree',
  'This worktree is controlled',
  WORKTREE_BUSY,
  LEGACY_WORKTREE_BUSY,
] as const

/** State and bounded message for a failed request; busy-worktree errors wait when safe to retry. */
export function requestFailure(
  error: unknown,
  canWait: boolean,
): { state: 'waiting' | 'failed'; result: string } {
  const message = String(error)
  const mergeBusy = [WORKTREE_BUSY, LEGACY_WORKTREE_BUSY].some((r) => message.includes(r))
  return {
    state: canWait && WAIT_REASONS.some((r) => message.includes(r)) ? 'waiting' : 'failed',
    result: boundRequestResult(
      mergeBusy
        ? `${message}. Ask the user whether to stop that merge agent, then try again.`
        : message,
    ),
  }
}

const historyReadNotified = new Set<string>()
function notifyHistoryReadWait(team: ChatTeam, requestId: string, error: unknown) {
  const key = `${team.projectId}\n${requestId}`
  if (historyReadNotified.has(key)) return
  historyReadNotified.add(key)
  const state = useStore.getState()
  const prefix =
    state.project?.id === team.projectId
      ? ''
      : `${projectOf(team.projectId)?.name ?? team.projectId}: `
  void notifyUser('needsInput', {
    message: `${prefix}Waiting on saved chat history before verifying a lead request: ${String(error)}`,
    kind: 'warning',
    heading: 'Chat history unavailable',
  })
}

function mayVerifyConsent(request: NonNullable<ChatTeam['requests']>[number]) {
  return (
    needsConfirmation(request) ||
    request.action === 'startMerge' ||
    request.action === 'startAuto' ||
    request.action === 'closeAgent' ||
    request.action === 'setWorktreeCleanup' ||
    (request.action === SET_AUTO_STAGE && request.settings.autonomous !== true) ||
    request.action === SKIP_AUTO_STAGE
  )
}

/** Claim durably before invoking existing workflow controls. Lost replies are never replayed. */
async function driveLeadRequests(team: ChatTeam) {
  if (team.reset) {
    const { sessionRecords, sessions } = useStore.getState()
    if (!awaitsMessage(team, sessionRecords, sessions)) return
    // Only a message restores the lead, which can take any time: settle work under way, as while
    // paused, and start nothing new until then.
    team = { ...team, state: 'paused' }
  }
  // Paused or stopped work starts nothing, but work already under way still settles, and the
  // lead's pauseAuto, stopAuto, closeAgent and setWorktreeCleanup still run.
  const running = team.state === 'running'
  // One listing from the service per pass, read only when the store doesn't know a worktree.
  let listing: Promise<Task[] | null> | undefined
  for (const request of team.requests ?? []) {
    // Another Patchbay build's action: leave it for that build instead of claiming it.
    if (request.action === 'unknown') continue
    if (
      !running &&
      PENDING_REQUESTS.includes(request.state) &&
      !HALTING_ACTIONS.includes(request.action)
    )
      continue
    // Its worktree may have been deleted since, such as by a merge's cleanup. A request that
    // hasn't started then fails, saying so; one already under way still settles from its saved
    // run, never from the project folder's state.
    let scoped = team
    // Settled requests only read their saved outcome, so they never need the disk.
    const acting =
      UNSETTLED_REQUESTS.includes(request.state) ||
      (request.action === 'startAuto' &&
        (request.state === 'failed' || request.state === 'needsUser'))
    try {
      scoped = requestTeam(team, request, { started: !acting })
    } catch (error) {
      // The store's task list can lag behind a worktree created since, so ask the disk first.
      listing ??= taskList(team.projectId).catch(() => null)
      const listed = workspaceTask(team, request.settings.worktree, await listing)
      if (listed === undefined) continue
      if (listed) scoped = listed
      else if (!PENDING_REQUESTS.includes(request.state))
        scoped = requestTeam(team, request, { started: true })
      else {
        await controlTeam(team, {
          kind: 'requestState',
          id: request.id,
          state: 'failed',
          result: String(error),
        }).catch(() => {})
        continue
      }
    }
    const reviewRound = ['startCouncilReview', 'startReview'].includes(request.action)
    const leadStage = LEAD_STAGE_ACTIONS.includes(request.action)
    if (leadStage && request.state === 'running') {
      if (stageClosing(team, request)) continue
      const { settleLeadStage } = await import('./leadStages')
      // A concurrent refresh may settle it first; the next one sees the saved outcome.
      await settleLeadStage(scoped, request).catch(() => {})
      continue
    }
    if (request.action === 'startAuto' && request.state === 'running') {
      const { settleLeadAuto } = await import('./leadAuto')
      await settleLeadAuto(scoped, request).catch(() => {})
      continue
    }
    if (
      request.action === 'startAuto' &&
      (request.state === 'failed' ||
        request.state === 'needsUser' ||
        (request.state === 'completed' && request.follow))
    ) {
      const { followLeadAuto } = await import('./leadAuto')
      await followLeadAuto(scoped, request).catch(() => {})
      continue
    }
    // A review still being claimed waits for work to run, since driving it could launch one.
    if (reviewRound && (request.state === 'running' || (running && request.state === 'starting'))) {
      try {
        await driveCouncil(scoped, request)
      } catch (error) {
        await controlTeam(team, {
          kind: 'requestState',
          id: request.id,
          state: 'failed',
          result: String(error),
        })
      }
      continue
    }
    if (!['queued', 'waiting'].includes(request.state)) continue
    const confirmKey = needsConfirmation(request) ? confirmationKey(team, request) : undefined
    const existingConfirm = confirmKey ? useLeadConfirm.getState().entries[confirmKey] : undefined
    const waitKey = `${team.projectId}\n${request.id}`
    if (
      !existingConfirm &&
      mayVerifyConsent(request) &&
      typeof request.settings.instruction === 'string' &&
      request.settings.instruction.trim() &&
      !matchLeadConsent(team, request.settings.instruction) &&
      needsConversationHistory(team.projectId)
    ) {
      try {
        await ensureConversationHistory(team.projectId)
        historyReadNotified.delete(waitKey)
      } catch (error) {
        notifyHistoryReadWait(team, request.id, error)
        continue
      }
    } else {
      historyReadNotified.delete(waitKey)
    }
    if (confirmKey) {
      if (!existingConfirm) {
        try {
          const { mergeConsentLabel, preflightLeadMerge } = await import('./leadStages')
          const { cited } = verifyLeadConsent(
            team,
            request.settings.instruction,
            mergeConsentLabel(request),
          )
          const { source, destination } = await preflightLeadMerge(scoped, request)
          if (!useLeadConfirm.getState().entries[confirmKey]) {
            saveConfirmation(confirmKey, {
              source: source.branch!,
              destination,
              cited,
              confirmed: false,
            })
            const state = useStore.getState()
            const prefix =
              state.project?.id === team.projectId
                ? ''
                : (projectOf(team.projectId)?.name ?? team.projectId) + ': '
            void notifyUser('needsInput', {
              message: prefix + 'Confirm merge in Chat: ' + source.branch + ' → ' + destination,
              kind: 'info',
              heading: 'Merge confirmation',
            })
          }
        } catch (error) {
          await controlTeam(team, {
            kind: 'requestState',
            id: request.id,
            state: 'failed',
            result: boundRequestResult(String(error)),
          }).catch(() => {})
          continue
        }
      }
      if (!useLeadConfirm.getState().entries[confirmKey]?.confirmed) continue
    }
    const taskContext = request.action === 'startTask' ? openChatTaskContext(team) : {}
    try {
      await controlTeam(team, {
        kind: 'requestState',
        id: request.id,
        state: 'starting',
        result: null,
        ...taskContext,
      })
    } catch {
      continue
    }
    try {
      if (request.action === 'startAgent' && !teamSubBuildersEnabled(team)) {
        await controlTeam(team, {
          kind: 'requestState',
          id: request.id,
          state: 'failed',
          result: SUB_BUILDERS_OFF,
        })
        continue
      }
      if (reviewRound) {
        await driveCouncil(scoped, request)
        continue
      }
      if (leadStage) {
        const { startLeadStage } = await import('./leadStages')
        await startLeadStage(scoped, request)
        continue
      }
      if (request.action === 'startAuto') {
        const { startLeadAuto } = await import('./leadAuto')
        await startLeadAuto(scoped, request)
        continue
      }
      let controlled = 'Workflow control applied'
      if (request.action === 'startAgent') {
        const project = projectOf(team.projectId)
        if (!project) throw new Error('Project is unavailable')
        const preset = (team.presets ?? team.workers).find((w) => w.id === request.settings.preset)
        if (!preset) throw new Error('Choose a configured agent preset from team.presets')
        await requireTeamPreset(preset, project, team.task)
        await invoke('chat_team_delegate_shared', {
          projectId: team.projectId,
          project,
          id: team.id,
          requestId: request.id,
          worktree: null,
          assignments: [
            {
              id: request.id,
              preset: preset.id,
              instructions: request.settings.instructions,
              components: request.settings.components ?? [],
              paths: request.settings.paths ?? [],
              dependencies: [],
              resultKind: request.settings.resultKind ?? 'code',
            },
          ],
        })
      } else if (request.action === 'startTask') {
        const project = projectOf(team.projectId)
        if (!project) throw new Error('Project is unavailable')
        const available = team.presets?.length ? team.presets : team.workers
        const requestedPresetId =
          typeof request.settings.preset === 'string' && request.settings.preset.trim()
            ? request.settings.preset.trim()
            : undefined
        let preset: TerminalSpec | undefined
        if (requestedPresetId) {
          preset = available.find((w) => w.id === requestedPresetId)
          if (!preset) throw new Error('Choose a configured agent preset from team.presets')
        } else {
          const roleId = team.agentRoles?.task?.[0] ?? useStore.getState().agentRoles.task?.[0]
          preset =
            (roleId ? available.find((w) => w.id === roleId) : undefined) ??
            available.find((w) => w.id === (team.lead.preset.device ?? team.lead.preset.id)) ??
            team.lead.preset
        }
        await requireTeamPreset(preset, project, scoped.task)
        const worktree =
          typeof request.settings.worktree === 'string' && request.settings.worktree
            ? request.settings.worktree
            : null
        await invoke('chat_team_delegate_shared', {
          projectId: team.projectId,
          project,
          id: team.id,
          requestId: request.id,
          worktree,
          assignments: [
            {
              id: request.id,
              preset: preset.id,
              instructions: String(request.settings.instructions ?? ''),
              components: Array.isArray(request.settings.components)
                ? request.settings.components
                : [],
              paths: [],
              dependencies: [],
              resultKind: 'task',
            },
          ],
        })
        controlled = 'Task accepted; wait for its team-report result.'
      } else if (request.action === CREATE_WORKTREE) {
        controlled = await (await import('./leadAuto')).createLeadWorktree(team, request.settings)
      } else if (AUTO_CONTROLS.includes(request.action)) {
        // Refresh the team so a startAuto claimed earlier in this poll is visible.
        const latestTeam =
          (await readChatTeams(team.projectId).catch(() => undefined))?.find(
            (t) => t.id === team.id,
          ) ?? team
        // `request` names the startAuto whose run to control, such as a story's own worktree.
        const target = request.settings.request
        const leadAuto = await import('./leadAuto')
        const pending =
          typeof target === 'string' &&
          leadAuto.pendingStartCommand(request.action, request.settings)
            ? leadAuto.pendingStartRequest(latestTeam, target)
            : null
        const task =
          typeof target === 'string'
            ? pending
              ? pending.task
              : leadAuto.leadAutoTask(latestTeam, target)
            : scoped.task
        controlled = await (
          await import('./leadAutoControls')
        ).applyLeadControl(latestTeam, task, request)
      } else if (request.action === 'closeAgent') {
        const { closeLeadAgent } = await import('./leadClose')
        controlled = await closeLeadAgent(team, request)
      } else if (request.action === 'setWorktreeCleanup') {
        const consent = verifyLeadConsent(
          team,
          request.settings.instruction,
          'Changing automatic worktree cleanup',
        )
        const enabled = request.settings.enabled === true
        setAutoWorktreeCleanup(enabled)
        logSimple(team.projectId, null, {
          kind: 'action',
          action: AUTO_CONTROL,
          stage: 'merge',
          origin: 'lead',
          text: `Worktree cleanup for Auto and Chat lead merges turned ${enabled ? 'on' : 'off'}`,
          cited: consent.cited,
        })
        // A failed sync is left to the next refresh: the setting itself is saved.
        await syncTeamCatalog(team).catch(() => {})
        controlled = `Worktree cleanup for Auto and Chat lead merges is now ${enabled ? 'on' : 'off'}`
      } else throw new Error('Unknown workflow action')
      await controlTeam(team, {
        kind: 'requestState',
        id: request.id,
        state: 'completed',
        result:
          request.action === 'startAgent'
            ? 'Assignment accepted; inspect team rounds for launch, coordination and completion'
            : controlled,
      })
    } catch (error) {
      const newWorktree =
        request.action === 'startAuto' &&
        !!(await import('./leadAuto')).newWorktreeSettings(request.settings.newWorktree)
      // A stage's handoff has side effects, so it reports failure instead of retrying, and so
      // does a startAuto that creates a worktree, which a retry would create again.
      // A merge agent's reservation waits like Auto's pause does, until it finishes.
      const failure = requestFailure(
        error,
        !leadStage &&
          !AUTO_CONTROLS.includes(request.action) &&
          request.action !== CREATE_WORKTREE &&
          !newWorktree,
      )
      // A request settled meanwhile (a merge that finished the task) rejects this; the others
      // still need driving.
      await controlTeam(team, {
        kind: 'requestState',
        id: request.id,
        state: failure.state,
        result: failure.result,
      }).catch(() => {})
    }
  }
}

/** The sender core gives the messages Patchbay itself sends (`append_passive` in orchestration/chat.rs). */
export const PATCHBAY_SENDER = 'patchbay'
/** The message id core gives a `note` control's `id` (`Control::Note` in orchestration/chat.rs). */
export const noteMessageId = (id: string) => `note-${id}`

/**
 * Tell the lead about work the user started independently, so it can account for the result.
 * The note and the finish of `sessions` wait for the lead's next coordination delivery.
 * Delivery is best effort because the launch already happened.
 */
export async function noteLead(
  team: ChatTeam | undefined,
  what: string,
  sessions: string[],
  id: string = crypto.randomUUID(),
  from: string,
) {
  if (!team) return
  await controlTeam(team, {
    kind: 'note',
    id,
    text: `The user started ${what} ${from}. It runs in its own agent: don’t start or repeat it, and take its result into account.`,
    sessions,
  }).catch(() => {})
}
