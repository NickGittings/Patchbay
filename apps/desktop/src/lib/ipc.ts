import { sharedChanged } from './sharedChanged'
import { inProjectFolder, recordProjectWrite } from './projectWrites'
import { planningScope, planningTask } from '../types'
import { authenticateInvocation, type AuthRequest, type AuthStatus } from './providerAuth'
import { extraContext } from '../extensions/context'
import type { FileRequest } from './fileEditor'
import type { ExtensionRegistry, ExtensionRunCommand } from '../types'
import { Channel, invoke as tauriInvoke } from '@tauri-apps/api/core'
import { projectStateOf, useStore, workspaceOf } from '../store'
import type {
  Choice,
  Damage,
  OpenedProject,
  PlanText,
  SessionRecord,
  WorkspaceDocument,
} from '../types'
function invoke<T>(
  command: string,
  args: Record<string, unknown> = {},
  interactive = true,
): Promise<T> {
  const projectId = useStore.getState().project?.id
  return authenticateInvocation(command, args, interactive).then(() =>
    tauriInvoke<T>(command, { projectId, ...args }),
  )
}
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type {
  Added,
  Link,
  MapIssue,
  MapEdit,
  ReconciliationPreview,
  ActionPlan,
  ActionReport,
  ActionRequest,
  ChangedFile,
  GroupStop,
  DeviceManifest,
  DirEntry,
  EditorPreferences,
  EditorTarget,
  EditorLauncher,
  FileSearchResult,
  FileDiff,
  GitStatus,
  SyncAction,
  SyncStatus,
  AutoBrief,
  Kickoff,
  Project,
  Review,
  Task,
  TaskDraft,
  TaskPatch,
  Story,
  StoryDraft,
  StoryPatch,
  TerminalEvent,
  TerminalSnapshot,
  TerminalSpec,
  Worktree,
} from '../types'
import { MAIN_WINDOW_LABEL } from './mainWindow'

export const GIT_DIRTY_EVENT = 'patchbay://git-dirty'
/** Mirrors `BRANCHES_CHANGED_EVENT`: a watched `HEAD` or ref changed in the named project. */
export const BRANCHES_CHANGED_EVENT = 'patchbay://branches-changed'
/** Mirrors `service::TERMINAL_EVENT`. */
const TERMINAL_EVENT = 'patchbay://terminal'
const FILE_ACCESS_EVENT = 'patchbay://file-access'
const AGENT_QUESTION_EVENT = 'patchbay://agent-question'
const AGENT_QUESTION_CLOSED_EVENT = 'patchbay://agent-question-closed'
/** Mirrors `agent_commands.rs` `AUTO_SETUP_EVENT`. */
const AUTO_SETUP_EVENT = 'patchbay://auto-setup'
/** Mirrors `lib.rs` `USAGE_CHANGED_EVENT`: a background provider usage refresh completed. */
const USAGE_CHANGED_EVENT = 'patchbay://usage'
/** Mirrors `lib.rs` `FIX_SELECTION_CHANGED_EVENT`: a branch's Fix selection changed. */
const FIX_SELECTION_CHANGED_EVENT = 'patchbay://fix-selection'

/** Backend folder picker; may also ask whether external folders may be read. */
export const openProject = () =>
  invoke<OpenedProject | null>('open_project').then(
    (opened) => opened && { ...opened, project: { ...opened.project, projectId: opened.id } },
  )
/** Release backend access and the watcher after removing a workspace tab. */
export const projectClose = (projectId: string) => invoke<void>('project_close', { projectId })
export const rescanProject = (project: Project) =>
  invoke<ReconciliationPreview>('rescan_project', { project, projectId: project.projectId })
/** Detected dependencies between components already on the map that it lacks. */
export const detectLinks = (project: Project) =>
  invoke<Link[]>('detect_links', { project, projectId: project.projectId })
export const mapIssues = (project: Project) =>
  invoke<MapIssue[]>('map_issues', { project, projectId: project.projectId })
export const applyReconciliation = (project: Project, previewId: string, selected: string[]) =>
  invoke<MapEdit>('apply_reconciliation', {
    project,
    projectId: project.projectId,
    previewId,
    selected,
  })
export const editMapComponents = (
  project: Project,
  remove: string[],
  componentId?: string,
  path?: string,
) =>
  invoke<MapEdit>('edit_map_components', {
    project,
    projectId: project.projectId,
    remove,
    componentId,
    path,
  })
export const cleanupComponentScopes = (project: Project, removed: string[]) =>
  invoke<void>('cleanup_component_scopes', { project, projectId: project.projectId, removed })
export const releaseMapEdit = (projectId: string, token: string) =>
  invoke<void>('release_map_edit', { projectId, token })
export type ProjectSaveResult =
  | { status: 'saved'; path: string; fingerprint: string }
  | { status: 'conflict'; fingerprint: string }
export const saveProject = (project: Project, expectedFingerprint: string | null) =>
  invoke<ProjectSaveResult>('save_project', {
    project,
    projectId: project.projectId,
    expectedFingerprint,
  }).then((result) => {
    if (result.status === 'saved') recordProjectWrite(project.projectId)
    return result
  })
export const reloadProject = (projectId: string) =>
  invoke<OpenedProject>('reload_project', { projectId })
export const graphActionPlan = (project: Project, request: ActionRequest, task?: string) =>
  invoke<ActionPlan>('graph_action_plan', {
    project,
    projectId: project.projectId,
    request,
    task,
  })
/** Runs in the session service, which owns the terminals it starts. */
export const graphActionRun = (project: Project, request: ActionRequest, task?: string) =>
  invoke<ActionReport>('graph_action_run', {
    project,
    projectId: project.projectId,
    request,
    task,
  })
/** What stopped in `task`'s checkout, and where else the stack runs (`actions::GroupStop`). */
export const graphGroupStop = (
  groupId: string,
  task?: string,
  projectId = useStore.getState().project?.id,
) => invoke<GroupStop>('graph_group_stop', { groupId, task, projectId })
/**
 * Stop the running validation in `task`'s checkout (or a project-wide one); `false` if none was
 * running. Parallel validation in other worktrees keeps running.
 */
export const graphValidationCancel = (
  projectId = useStore.getState().project?.id,
  task: string | null = useStore.getState().activeTask,
) => invoke<boolean>('graph_validation_cancel', { projectId, task })
export const componentContext = async (
  project: Project,
  componentId: string,
  task?: string,
  peers?: string[],
) =>
  invoke<string>('component_context', {
    project,
    projectId: project.projectId,
    componentId,
    extraContext: await extraContext(project, [componentId], undefined, task),
    task,
    peers,
  })
/** Opens a folder picker; `null` if cancelled. */
export const addFolder = (project: Project) =>
  invoke<Added | null>('add_folder', { project, projectId: project.projectId })
/** Opens a folder picker for a component's folder; the path relative to the root, or `null`. */
export const pickComponentFolder = () => invoke<string | null>('pick_component_folder')
/** Tell the backend which component folders are on the map; it can only narrow file access. */
export const syncRoots = (paths: string[], projectId = useStore.getState().project?.id) =>
  invoke<void>('sync_roots', { paths, projectId })
export const onFileAccessChanged = (handler: () => void) => listen(FILE_ACCESS_EVENT, handler)
/** `task` reads the task's worktree instead of the project's own. */
export const gitStatus = (
  components: { id: string; path: string }[],
  task?: string,
  projectId = useStore.getState().project?.id,
) => invoke<GitStatus>('git_status', { components, task, projectId })
/** Every component on the map is sent so files are attributed as `gitStatus` counts them. */
export const gitChanges = (
  components: { id: string; path: string }[],
  componentId: string,
  task?: string,
  projectId = useStore.getState().project?.id,
) => invoke<ChangedFile[]>('git_changes', { components, componentId, task, projectId })
/**
 * `path` must be one of the component's changes, relative to the project root; `oldPath` is the
 * one it lists for a rename, so the diff shows the rename.
 */
export const gitDiff = (
  components: { id: string; path: string }[],
  componentId: string,
  path: string,
  oldPath?: string,
  worktree?: string,
  base?: string,
) => invoke<FileDiff>('git_diff', { components, componentId, path, oldPath, worktree, base })
/** `worktree` is a path `gitWorktrees` returned; omitted for the open one. */
export const gitDiscardChange = (
  project: Project,
  file: ChangedFile,
  worktree?: string,
  confirmed?: string,
) => {
  const writes = !!confirmed && inProjectFolder(project.projectId, worktree)
  return invoke<string>('git_discard_change', {
    projectId: project.projectId,
    project,
    file,
    worktree,
    confirmed,
  }).then((result) => {
    if (writes) recordProjectWrite(project.projectId)
    return result
  })
}
export const gitReview = (project: Project, worktree?: string, base?: string) =>
  invoke<Review>('git_review', { project, projectId: project.projectId, worktree, base })
export const gitWorktrees = (projectId = useStore.getState().project?.id) =>
  invoke<Worktree[]>('git_worktrees', { projectId })
export const gitBranches = (projectId = useStore.getState().project?.id) =>
  invoke<string[]>('git_branches', { projectId })

export interface WorktreeFingerprint {
  signals?: Record<string, string>
  head: string | null
  entries: string[]
}

/** Snapshot of the project folder's `HEAD` and working-tree status, or null outside Git. */
export const gitWorktreeFingerprint = (projectId = useStore.getState().project?.id) =>
  invoke<WorktreeFingerprint | null>('git_worktree_fingerprint', { projectId })

export interface ReadOnlyLeadSupport {
  supported: boolean
  enforcement: 'native' | 'hook' | 'unsupported'
  note: string
}

/** Provider capability matrix and limitation notes for optional read-only Chat lead mode. */
export const readOnlyLeadCapabilities = () =>
  invoke<Record<string, ReadOnlyLeadSupport>>('read_only_lead_capabilities')
/** Preview the selected worktree or project draft briefing. */
export const planContext = async (
  project: Project,
  componentIds: string[],
  story?: string,
  task: string | null = null,
) =>
  invoke<string>('plan_context', {
    project,
    projectId: project.projectId,
    componentIds,
    story,
    planningScope: planningScope(task),
    extraContext: await extraContext(project, componentIds),
  })
/** The simple-mode planning conversation a planner continues, as Patchbay's own section. */
function transferredPlan(projectId: string, task: string | null) {
  const state = projectStateOf(projectId)
  const simple = state && workspaceOf(state, task).simple
  if (!simple?.transferredFrom) return undefined
  const text = simple.log
    .flatMap((e) =>
      e.kind === 'prompt' || e.kind === 'reply'
        ? [`${e.kind === 'prompt' ? 'User' : 'Planner'}: ${e.text}`]
        : [],
    )
    .join('\n\n')

  return Array.from(text).slice(-16000).join('') || undefined
}
/** A legacy shared artifact migrates only when saved launch/Auto facts identify one owner. */
function legacyPlanClaims(projectId: string) {
  const state = projectStateOf(projectId)
  if (!state) return {}
  const workspaces = new Map(Object.entries(state.taskWorkspaces))
  workspaces.set(state.activeTask ?? '', workspaceOf(state, state.activeTask))
  return Object.fromEntries(
    [...workspaces].map(([task, workspace]) => [
      task,
      [
        ...new Set([
          ...(workspace.simple?.agentRuns?.map((r) => r.sessionId) ?? []),
          ...[
            ...(workspace.simple?.retainedWorkflow ?? []),
            ...(workspace.simple?.log ?? []),
          ].flatMap((e) =>
            e.stage === 'plan' && e.kind !== 'reply' && e.sessionId ? [e.sessionId] : [],
          ),
          ...(workspace.auto?.sessionId ? [workspace.auto.sessionId] : []),
          ...(workspace.auto?.sessionBrief?.sessionId
            ? [workspace.auto.sessionBrief.sessionId]
            : []),
        ]),
      ],
    ]),
  )
}
/** The plan the planner saved for the project (or task); empty when there is none. */
export const planTransferPending = (projectId: string) =>
  invoke<string | null>('plan_transfer_pending', { projectId })
export const planTransfer = (projectId: string, task: string, finish: boolean) =>
  invoke<void>('plan_transfer', { projectId, task, finish })
/** Save an image for Chat's composer; resolves to the path the agent reads it from. */
export const saveChatAttachment = (projectId: string, bytes: Uint8Array) =>
  // Raw bytes, not JSON: a screenshot can be several megabytes.
  tauriInvoke<string>('save_chat_attachment', bytes, {
    headers: { 'patchbay-project': encodeURIComponent(projectId) },
  })
export const planRead = (projectId: string, task?: string) =>
  invoke<PlanText>('plan_read', {
    projectId,
    task: planningTask(task),
    legacyClaims: legacyPlanClaims(projectId),
  })
/**
 * Replace the saved plan that component agents receive in their briefing, while the file still
 * holds `expected` (`null` replaces any content); `false` when it didn't.
 */
export const planWrite = (
  projectId: string,
  task: string | undefined,
  text: string,
  expected: string | null,
) => invoke<boolean>('plan_write', { projectId, task: planningTask(task), text, expected })
export const planStart = async (
  project: Project,
  componentIds: string[],
  terminal: TerminalSpec,
  requestId: string = crypto.randomUUID(),
  resume = false,
  kickoff?: Kickoff,
  auto?: AutoBrief,
  story?: string,
  scanRound?: string,
  task: string | null = null,
  freshConversation = false,
  planRequest?: string,
  /** Launched by the person: never refused because a merge agent holds the worktree. */
  manual = false,
) =>
  invoke<string>('plan_start', {
    project,
    projectId: project.projectId,
    componentIds,
    terminal,
    requestId,
    auto,
    story,
    scanRound,
    planRequest,
    planningScope: planningScope(task),
    kickoff,
    resume,
    ...(freshConversation ? { freshConversation } : {}),
    ...(manual ? { manual } : {}),
    extraContext: await extraContext(project, componentIds),
    transferredPlan: transferredPlan(project.projectId ?? '', task),
  })

const activeId = () => useStore.getState().project?.id
export const taskList = (projectId = activeId()) => invoke<Task[]>('task_list', { projectId })
/** Creates the branch (unless it exists) and a worktree beside the repo. */
export const taskCreate = (draft: TaskDraft, projectId = activeId()) =>
  invoke<Task>('task_create', { draft, projectId })
/** `worktree` is a path `gitWorktrees` returned. */
export const taskAttach = (
  worktree: string,
  title: string | undefined,
  components: string[],
  projectId = activeId(),
) => invoke<Task>('task_attach', { worktree, title, components, projectId })
export const taskUpdate = (id: string, patch: TaskPatch, projectId = activeId()) =>
  invoke<Task>('task_update', { id, patch, projectId })
/**
 * git refuses to remove a worktree with changes; the branch is always kept. The task's sessions are
 * stopped first and forgotten after; resolves to whether forgetting them succeeded.
 */
export const taskRemove = (id: string, deleteWorktree: boolean, projectId = activeId()) =>
  invoke<boolean>('task_remove', { id, deleteWorktree, projectId })
/** Watch the task's worktree (none for the project's own). */
export const taskActivate = (id: string | null, projectId = useStore.getState().project?.id) =>
  invoke<void>('task_activate', { id, projectId })

export const listDevices = () => invoke<DeviceManifest[]>('list_devices')

/**
 * Only agent terminals get a briefing, so only they wait for extension context. With `task`, the
 * terminal runs in that task's worktree.
 */
export const terminalStart = async (
  project: Project,
  componentId: string,
  terminalId: string,
  caller?: string,
  task?: string,
  requestId: string = crypto.randomUUID(),
  peers?: string[],
  resume = false,
  freshConversation = false,
  /** Launched by the person: never refused because a merge agent holds the worktree. */
  manual = false,
) => {
  const terminal = project.components
    .find((c) => c.id === componentId)
    ?.terminals.find((t) => t.id === terminalId)
  return invoke<string>('terminal_start', {
    project,
    projectId: project.projectId,
    componentId,
    terminalId,
    requestId,
    resume,
    ...(freshConversation ? { freshConversation } : {}),
    extraContext:
      terminal?.kind === 'agent' ? await extraContext(project, [componentId], caller, task) : [],
    task,
    peers,
    ...(manual ? { manual } : {}),
  })
}
const INPUT_EVENT = 'patchbay://terminal-input'
export interface InputFailure {
  sessionId: string
  message: string
  uncertain: boolean
}
export const onInputFailure = (handler: (failure: InputFailure) => void) =>
  getCurrentWebviewWindow().listen<InputFailure>(INPUT_EVENT, (e) => handler(e.payload))
export const terminalWrite = (sessionId: string, data: string) =>
  invoke<void>('terminal_write', { sessionId, data })
export const terminalResize = (sessionId: string, cols: number, rows: number) =>
  invoke<void>('terminal_resize', { sessionId, cols, rows })
export const terminalCloseGuard = (projectId: string, componentId: string, terminalId: string) =>
  invoke<string>('terminal_close_guard', { projectId, componentId, terminalId })
export const terminalStop = (sessionId: string) => invoke<void>('terminal_stop', { sessionId })
export const sessionsStopAll = () => invoke<void>('sessions_stop_all')
/** A window showed the session to the user; every window hears the new status. */
export const terminalSeen = (sessionId: string) => invoke<void>('terminal_seen', { sessionId })
/** Stop every session, retaining output; returns the highest observed generation. */
export const terminalReset = () => invoke<number>('terminal_reset')
/** Stop an older Patchbay version's session service, ending its running work. */
export const serviceRetire = () => invoke<void>('service_retire')
/** Running merge agents that reserve `path` (or a folder overlapping it), by the service's rule. */
export const worktreeReservations = (path: string) =>
  invoke<{ id: string; name: string }[]>('worktree_reservations', { path })

/** The main window hears every session; a pop-out only its own component's (`Bridge::route`). */
export function onTerminalEvent(handler: (e: TerminalEvent) => void): Promise<UnlistenFn> {
  const label = getCurrentWebviewWindow().label
  const channel = label === MAIN_WINDOW_LABEL ? TERMINAL_EVENT : `${TERMINAL_EVENT}/${label}`
  return listen<{ instanceId: string; event: TerminalEvent }>(channel, (e) =>
    handler({ ...e.payload.event, instanceId: e.payload.instanceId }),
  )
}

export const terminalSnapshot = (sessionId: string, outputLimit?: number) =>
  invoke<TerminalSnapshot | null>('terminal_snapshot', { sessionId, outputLimit })
/** `path` is relative to the open project's root; the backend refuses anything outside it. */
export const listDir = (
  path: string,
  projectId = useStore.getState().project?.id,
  task: string | null = null,
) => invoke<DirEntry[]>('list_dir', { path, projectId, task })
export const revealPath = (
  path: string,
  worktree?: string,
  projectId = useStore.getState().project?.id,
  task: string | null = useStore.getState().activeTask,
) => invoke<void>('reveal_path', { path, projectId, task, worktree })
/** The absolute path of `path` (relative to the project root) in the task's worktree, or the open
 * folder without one. */
export const resolvePath = (
  path: string,
  projectId = useStore.getState().project?.id,
  task: string | null = useStore.getState().activeTask,
) => invoke<string>('resolve_path', { path, projectId, task })
export const editorPreferences = () => invoke<EditorPreferences>('editor_preferences')
export const editorSavePreferences = (preferences: EditorPreferences) =>
  invoke<void>('editor_save_preferences', { preferences })
export const editorDiscover = () => invoke<EditorLauncher[]>('editor_discover')
export const editorOpen = (
  target: EditorTarget,
  projectId: string,
  task: string | null,
  worktree?: string,
) => invoke<void>('editor_open', { target, projectId, task, worktree })
export const fileSearch = (query: string, projectId: string, task: string | null) =>
  invoke<FileSearchResult[]>('file_search', { query, projectId, task })
/** Opens a terminal file reference externally, or with `resolveOnly` returns it for the built-in editor. */
export function terminalOpenReference(
  sessionId: string,
  generation: number,
  reference: string,
  resolveOnly: true,
): Promise<FileRequest & { isDir: boolean }>
export function terminalOpenReference(
  sessionId: string,
  generation: number,
  reference: string,
  resolveOnly?: false,
): Promise<void>
export function terminalOpenReference(
  sessionId: string,
  generation: number,
  reference: string,
  resolveOnly = false,
) {
  // The backend always returns the request when `resolveOnly` is set, and nothing otherwise.
  return resolveOnly
    ? invoke<FileRequest & { isDir: boolean }>('terminal_open_reference', {
        sessionId,
        generation,
        reference,
        resolveOnly,
      })
    : invoke<void>('terminal_open_reference', { sessionId, generation, reference })
}
export const editorResolveTarget = (
  path: string,
  projectId: string,
  task: string | null,
  worktree?: string,
) =>
  invoke<{ path: string; isDir: boolean }>('editor_resolve_target', {
    projectId,
    task,
    worktree,
    path,
  })

export const listExtensions = () => invoke<ExtensionRegistry>('list_extensions')
export const reloadExtensions = () =>
  invoke<ExtensionRegistry>('reload_extensions').then(sharedChanged)
export const setExtensionEnabled = (id: string, enabled: boolean) =>
  invoke<ExtensionRegistry>('set_extension_enabled', { id, enabled }).then(sharedChanged)
/** The new extension waits, disabled, until the person approves it. */
export const installExtension = () =>
  invoke<{ registry: ExtensionRegistry; id: string } | null>('install_extension').then(
    sharedChanged,
  )
/** Only Patchbay's own approval dialog calls this, with the digest it displayed. */
export const approveExtension = (id: string, expected: string) =>
  invoke<ExtensionRegistry>('approve_extension', { id, expected }).then(sharedChanged)
export const revealExtensionsDir = () => invoke<void>('reveal_extensions_dir')
export const commandRun = (
  project: Project,
  componentId: string,
  commandId: string,
  task?: string,
) =>
  invoke<string>('command_run', {
    task,
    project,
    projectId: project.projectId,
    componentId,
    commandId,
    requestId: crypto.randomUUID(),
  })
export const extensionTerminalRun = (
  project: Project,
  extensionId: string,
  componentId: string,
  run: ExtensionRunCommand,
  key: string,
  task?: string,
  manual?: boolean,
) =>
  invoke<string>('extension_terminal_run', {
    task,
    manual,
    project,
    projectId: project.projectId,
    requestId: crypto.randomUUID(),
    request: { extensionId, componentId, key, ...run },
  })
/** An extension's `terminals.start`: a task or shell terminal on the map, never an agent. */
export const extensionTerminalStart = (
  project: Project,
  extensionId: string,
  componentId: string,
  terminalId: string,
  task?: string,
) =>
  invoke<string>('extension_terminal_start', {
    project,
    projectId: project.projectId,
    requestId: crypto.randomUUID(),
    extensionId,
    componentId,
    terminalId,
    task,
  })
/** What an extension's `files.write` would replace (null: a new file), for the review dialog. */
export const extensionFilePreview = (
  projectId: string,
  extensionId: string,
  path: string,
  task?: string,
) =>
  invoke<{ current: { path: string; text: string; fingerprint: string } | null }>(
    'extension_file_preview',
    { projectId, extensionId, path, task },
  )
/** Only Patchbay's review dialog calls this, with the text the person approved. */
export const extensionFileWrite = (
  projectId: string,
  extensionId: string,
  path: string,
  text: string,
  expected: string | null,
  task?: string,
) =>
  invoke<void>('extension_file_write', { projectId, extensionId, path, text, expected, task }).then(
    (result) => {
      if (!task) recordProjectWrite(projectId)
      return result
    },
  )
export const extensionMapPreview = (extensionId: string, project: Project, changes: unknown[]) =>
  invoke<string[]>('extension_map_preview', { extensionId, project, changes })
/** Only Patchbay's review dialog calls this; the result goes through the map's own save. */
export const extensionMapApply = (
  projectId: string,
  extensionId: string,
  project: Project,
  changes: unknown[],
) => invoke<Project>('extension_map_apply', { projectId, extensionId, project, changes })
export const extensionStorageGet = (extensionId: string) =>
  invoke<Record<string, unknown>>('extension_storage_get', { extensionId })
export const extensionStorageSet = (extensionId: string, data: Record<string, unknown>) =>
  invoke<void>('extension_storage_set', { extensionId, data })
export const extensionStorageSetKey = (extensionId: string, key: string, value: unknown) =>
  invoke<void>('extension_storage_set_key', {
    extensionId,
    key,
    value: value === undefined ? null : value,
    remove: value === undefined,
  })
export const extensionFileRead = (
  extensionId: string,
  path: string,
  projectId = useStore.getState().project?.id,
  task?: string,
) => invoke<string>('extension_file_read', { extensionId, path, projectId, task })

/** Register as a viewer; `claim` makes this window the one that types and sizes the PTY. */
export const terminalAttach = (sessionId: string, claim = false) =>
  invoke<void>('terminal_attach', { sessionId, claim })
export const terminalDetach = (sessionId: string) => invoke<void>('terminal_detach', { sessionId })
export const sessionsList = () => invoke<SessionRecord[]>('sessions_list')
/** `manual`: the person resumed it, so a merge agent's reservation of its worktree doesn't apply. */
export const sessionResume = (
  sessionId: string,
  requestId: string = crypto.randomUUID(),
  manual = false,
  interactive = true,
) =>
  invoke<string>(
    'session_resume',
    { sessionId, requestId, ...(manual ? { manual } : {}) },
    interactive,
  )
export const sessionConversation = (sessionId: string, conversationId: string) =>
  invoke<void>('session_conversation', { sessionId, conversationId })
export const sessionForget = (sessionId: string) => invoke<void>('session_forget', { sessionId })
/** `stopSessions` undefined: the backend uses the saved "stop all sessions on quit" setting. */
export const quitPatchbay = (stopSessions?: boolean) =>
  invoke<void>('quit_patchbay', { stopSessions })
export const setStopSessionsOnQuitSetting = (enabled: boolean) =>
  invoke<void>('set_stop_sessions_on_quit', { enabled })
export const workspaceLoad = () =>
  invoke<{
    live?: string[]
    document: WorkspaceDocument
    opened: OpenedProject[]
    errors: Record<string, string>
  }>('workspace_load')
export const workspaceSave = (document: WorkspaceDocument) =>
  invoke<void>('workspace_save', { incoming: document })
export const projectRelink = (projectId: string) =>
  invoke<OpenedProject | null>('project_relink', { projectId })

export const sessionHistory = (sessionId: string, incarnation: number) =>
  invoke<TerminalSnapshot | null>('session_history', { sessionId, incarnation })

/** The models `provider`'s CLI offers; empty when it can't list them. */
export const agentModels = (provider: import('../types').AgentProvider) =>
  invoke<import('../types').AgentModel[]>('agent_models', { provider })
export const agentProvider = (terminal: Pick<TerminalSpec, 'command' | 'adapter'>) =>
  invoke<import('../types').AgentProvider | null>('agent_provider', {
    terminal: { id: 'auto', name: 'Auto', kind: 'agent', ...terminal },
  })

export const agentHooksCheck = (
  provider: import('./agentHooks').HookProvider,
  sourceOverride?: string,
) =>
  invoke<import('../types').AgentIntegration>('agent_hooks_check', {
    provider: provider.startsWith('claude:') ? 'claude' : provider,
    sourceOverride,
  })
export const agentHooksConfigure = (
  provider: import('./agentHooks').HookProvider,
  install: boolean,
  sourceOverride?: string,
) =>
  invoke<import('../types').AgentIntegration>('agent_hooks_configure', {
    provider: provider.startsWith('claude:') ? 'claude' : provider,
    install,
    sourceOverride,
  })

export const extensionSessionsList = (
  extensionId: string,
  project: Project,
  componentId: string,
  task?: string,
) =>
  invoke<import('../types').ComponentSessionSummary[]>('extension_sessions_list', {
    extensionId,
    project,
    projectId: project.projectId,
    componentId,
    task,
  })
export const extensionUrlOpen = (extensionId: string, projectId: string, url: string) =>
  invoke<void>('extension_url_open', { extensionId, projectId, url })
export const extensionStoriesList = (extensionId: string, projectId: string) =>
  invoke<Story[]>('extension_stories_list', { extensionId, projectId })
export const extensionStoriesUpsert = (
  extensionId: string,
  projectId: string,
  items: import('../types').ExternalStoryItem[],
) =>
  invoke<import('../types').StoryImportReport>('extension_stories_upsert', {
    extensionId,
    projectId,
    items,
  })
export const extensionFilePick = (
  extensionId: string,
  title: string | null,
  extensions: string[],
) =>
  invoke<{ name: string; text: string } | null>('extension_file_pick', {
    extensionId,
    title,
    extensions,
  })
export interface ExtensionHttpRequest {
  url: string
  method?: 'GET' | 'POST' | 'PATCH' | 'HEAD'
  headers?: [string, string][]
  body?: string | null
  auth?: { secret: string; scheme: 'bearer' | 'basic' | 'raw'; username?: string } | null
}
export interface ExtensionHttpResponse {
  status: number
  url: string
  headers: [string, string][]
  body: string
}
export const extensionHttpFetch = (extensionId: string, request: ExtensionHttpRequest) =>
  invoke<ExtensionHttpResponse>('extension_http_fetch', { extensionId, request })
export const extensionSecretSet = (
  extensionId: string,
  name: string,
  value: string,
  hosts: string[],
) => invoke<void>('extension_secret_set', { extensionId, name, value, hosts })
export const extensionSecretHas = (extensionId: string, name: string) =>
  invoke<boolean>('extension_secret_has', { extensionId, name })
export const extensionSecretDelete = (extensionId: string, name: string) =>
  invoke<void>('extension_secret_delete', { extensionId, name })
export const setExtensionHosts = (id: string, hosts: string[]) =>
  invoke<ExtensionRegistry>('set_extension_hosts', { id, hosts }).then(sharedChanged)

/** The task a fix for review session `sessionId` runs in; `null` for the project folder. */
/** Refuses a clean review unless `cleanOk`: Auto fixing validation failures beside it. */
export const reviewFixTask = (
  sessionId: string,
  projectId: string,
  cleanOk = false,
  useSelection = !cleanOk,
) =>
  invoke<string | null>('review_fix_task', {
    sessionId,
    projectId,
    cleanOk,
    useSelection,
  })
export const buildControl = (
  projectId: string,
  task: string | null,
  action: import('./buildTransition').BuildAction,
) =>
  invoke<import('./buildTransition').BuildStatus | null>('build_control', {
    projectId,
    task,
    action,
  })

export const finishPlanning = (
  projectId: string,
  task: string | null,
  build: import('./buildTransition').BuildApproval,
) => invoke<void>('finish_planning', { projectId, task, build })
export const taskRootStart = async (
  project: Project,
  componentIds: string[],
  terminal: TerminalSpec,
  task?: string,
  requestId: string = crypto.randomUUID(),
  kickoff?: Kickoff,
  resume = false,
  auto?: AutoBrief,
  freshConversation = false,
  purpose?: 'ordinary' | 'chat',
  chatTeam?: string,
  /** Launched by the person: never refused because a merge agent holds the worktree. */
  manual = false,
  handoff?: { approval: import('./buildTransition').BuildApproval; beforeBuild?: () => void },
  fix?: import('./fixOwner').FixHandoff,
  readOnlyLead?: boolean,
) => {
  const context =
    terminal.kind === 'agent' ? await extraContext(project, componentIds, undefined, task) : []
  handoff?.beforeBuild?.()
  return invoke<string>('task_root_start', {
    ...(handoff ? { build: handoff.approval } : {}),
    ...(fix ? { fix } : {}),
    ...(readOnlyLead !== undefined ? { readOnlyLead } : {}),
    projectId: project.projectId,
    project,
    componentIds,
    terminal,
    task,
    requestId,
    auto,
    resume,
    ...(purpose ? { purpose } : {}),
    ...(freshConversation ? { freshConversation } : {}),
    ...(chatTeam ? { chatTeam } : {}),
    ...(manual ? { manual } : {}),
    kickoff: kickoff?.kind === 'fixFindings' ? { kind: kickoff.kind } : kickoff,
    reviewSession: kickoff?.kind === 'fixFindings' ? kickoff.reviewSession : undefined,
    extraContext: context,
  })
}
/** A planner submitted a proposal (`agent_commands.rs` emits it). */
export const PROPOSAL_EVENT = 'patchbay://proposal'
export const onProposal = (
  handler: (event: { projectId: string; task: string | null }) => void,
): Promise<UnlistenFn> =>
  listen<{ projectId: string; task: string | null }>(PROPOSAL_EVENT, (e) => handler(e.payload))
/** An agent's question waits for Chat (`agent_commands.rs` emits it); closed when it ends. */
export const onAgentQuestion = (
  handler: (question: import('../types').AgentQuestion) => void,
): Promise<UnlistenFn> =>
  listen<import('../types').AgentQuestion>(AGENT_QUESTION_EVENT, (e) => handler(e.payload))
export const onAgentQuestionClosed = (
  handler: (event: { id: string; answered: boolean }) => void,
): Promise<UnlistenFn> =>
  listen<{ id: string; answered: boolean }>(AGENT_QUESTION_CLOSED_EVENT, (e) => handler(e.payload))
export const agentQuestions = () => invoke<import('../types').AgentQuestion[]>('agent_questions')
export const agentQuestionsWatch = (sessionIds: string[]) =>
  invoke<void>('agent_questions_watch', { sessionIds })
export const agentQuestionClaim = (id: string) => invoke<boolean>('agent_question_claim', { id })
/** `null` leaves the question to the agent's own terminal menu. */
export const agentQuestionAnswer = (id: string, answers: string[] | null) =>
  invoke<boolean>('agent_question_answer', { id, answers })
export const MAP_LINKS_EVENT = 'patchbay://map-links'
export const onMapLinks = (handler: (event: { projectId: string }) => void): Promise<UnlistenFn> =>
  listen<{ projectId: string }>(MAP_LINKS_EVENT, (e) => handler(e.payload))
export const mapLinksRead = (projectId: string) =>
  invoke<import('../types').PendingLinks | null>('map_links_read', { projectId })
/** Forget submission `id`; a newer one stays. */
export const mapLinksClear = (projectId: string, id: string) =>
  invoke<boolean>('map_links_clear', { projectId, id })
/** Launch the dependency detection agent with agent preset `terminal`. */
export const mapAgentStart = (
  project: Project,
  terminal: TerminalSpec,
  requestId: string,
  resume?: boolean,
  manual?: boolean,
) =>
  invoke<string>('map_agent_start', {
    projectId: project.projectId,
    project,
    terminal,
    requestId,
    resume,
    manual,
  })
/** A stack detection agent submitted a stack (`agent_commands.rs` emits it). */
export const STACK_PROPOSALS_EVENT = 'patchbay://stack-proposals'
export const onStackProposals = (
  handler: (event: { projectId: string }) => void,
): Promise<UnlistenFn> =>
  listen<{ projectId: string }>(STACK_PROPOSALS_EVENT, (e) => handler(e.payload))
export const stackProposalRead = (projectId: string) =>
  invoke<import('../types').PendingStack | null>('stack_proposal_read', { projectId })
/** Forget submission `id`; a newer one stays. */
export const stackProposalClear = (projectId: string, id: string) =>
  invoke<boolean>('stack_proposal_clear', { projectId, id })
/**
 * Launch run & test detection with agent preset `terminal`. `detection` is an explicit request
 * (a stack to replace, a check selection, an agent's automatic setup); without it a restart
 * keeps the retained one.
 */
export const stackAgentStart = (
  project: Project,
  terminal: TerminalSpec,
  requestId: string,
  resume?: boolean,
  detection?: { stackId?: string; componentIds?: string[]; auto?: boolean },
  manual?: boolean,
) =>
  invoke<string>('stack_agent_start', {
    projectId: project.projectId,
    project,
    terminal,
    requestId,
    resume,
    stackId: detection?.stackId,
    componentIds: detection?.componentIds,
    auto: detection?.auto,
    newDetection: !!detection,
    manual,
  })
/** An agent asked to set up run & test (`agent_commands.rs` `request_setup`). */
export const onAutoSetup = (
  handler: (event: { projectId: string; task: string | null; sessionId: string }) => void,
): Promise<UnlistenFn> =>
  listen<{ projectId: string; task: string | null; sessionId: string }>(AUTO_SETUP_EVENT, (e) =>
    handler(e.payload),
  )
/** What happened to an automatic setup; the agents waiting on it continue. */
export type AutoSetupOutcome =
  | { kind: 'applied'; setup?: string | null }
  | { kind: 'review'; reason: string }
  | { kind: 'failed'; reason: string }
export const autoSetupReport = (projectId: string, outcome: AutoSetupOutcome) =>
  invoke<boolean>('auto_setup_report', { projectId, outcome })
/** Whether agents may set up run & test for the project themselves. */
export const autoSetupSet = (projectId: string, enabled: boolean) =>
  invoke<void>('auto_setup_set', { projectId, enabled })
export const proposalRead = (projectId: string, task?: string) =>
  invoke<import('../types').PlannerProposal | null>('proposal_read', {
    projectId,
    task: planningTask(task),
  })
export const proposalApply = (
  project: Project,
  task: string | undefined,
  expected: import('../types').PlannerProposal,
  /** The task that receives it; defaults to `task`, which holds the proposal. */
  target?: string,
) =>
  invoke<string[]>('proposal_apply', {
    projectId: project.projectId,
    project,
    task: planningTask(task),
    target: planningTask(target ?? task),
    expected,
  })
export const taskActivities = (projectId: string) =>
  invoke<import('../types').TaskActivity[]>('task_activities', { projectId })

export const syncAgentProject = (project: Project) =>
  invoke<void>('sync_agent_project', { projectId: project.projectId, project })

/** Resolve/create a local destination checkout without activating it. */
export const mergeDestinationResolve = (
  project: Project,
  source: string,
  sourceBranch: string,
  destinationBranch: string,
  commitSource?: string[],
) =>
  invoke<import('../types').MergeRequest>('merge_destination_resolve', {
    projectId: project.projectId,
    project,
    source,
    sourceBranch,
    destinationBranch,
    commitSource,
  })

/** The source worktree's uncommitted `git status --porcelain` entries. */
export const mergeSourceChanges = (project: Project, source: string, sourceBranch: string) =>
  invoke<string[]>('merge_source_changes', {
    projectId: project.projectId,
    project,
    source,
    sourceBranch,
  })

/** Launch a dedicated merge session; validates the worktrees immediately before starting. */
export const mergeAgentStart = (
  project: Project,
  request: import('../types').MergeRequest,
  terminal: TerminalSpec,
  requestId: string,
  auto?: import('../types').AutoBrief,
) =>
  invoke<string>('merge_agent_start', {
    projectId: project.projectId,
    project,
    request,
    terminal,
    requestId,
    auto,
  })

export const reviewAgentStart = (
  project: Project,
  request: import('../types').ReviewRequest,
  terminal: TerminalSpec,
  requestId: string,
  auto?: import('../types').AutoBrief,
) =>
  invoke<string>('review_agent_start', {
    projectId: project.projectId,
    project,
    request,
    terminal,
    requestId,
    auto,
  })

export const reviewRead = (projectId: string, branch: string) =>
  invoke<import('../types').ReviewFindings | null>('review_read', { projectId, branch })

export const reviewFixSelectionRead = (
  projectId: string,
  branch: string,
  commit?: string,
  round?: string,
) =>
  invoke<import('../types').FixSelection | null>('review_fix_selection_read', {
    projectId,
    branch,
    commit,
    round,
  })

export const reviewFixSelectionWrite = (
  projectId: string,
  branch: string,
  selection: import('../types').FixSelection,
) =>
  invoke<import('../types').FixSelection>('review_fix_selection_write', {
    projectId,
    branch,
    selection,
  })

export const onFixSelectionChanged = (
  handler: (payload: { projectId: string; branch: string }) => void,
) =>
  listen<{ projectId: string; branch: string }>(FIX_SELECTION_CHANGED_EVENT, (e) =>
    handler(e.payload),
  )

export const reviewPrune = (projectId: string) => invoke<void>('review_prune', { projectId })

export const mergeConflicts = (projectId: string, source: string, destination: string) =>
  invoke<string[]>('merge_conflicts', {
    projectId,
    source,
    destination,
  })

export const mergeBranchOutcome = (
  projectId: string,
  source: string,
  sourceBranch: string,
  destinationBranch: string,
) =>
  invoke<import('../types').MergeOutcome>('merge_branch_outcome', {
    projectId,
    source,
    sourceBranch,
    destinationBranch,
  })

export const mergeOutcome = (project: Project, request: import('../types').MergeRequest) =>
  invoke<import('../types').MergeOutcome>('merge_outcome', {
    projectId: project.projectId,
    project,
    request,
  })

/**
 * Pastes and submits a message for one generation and waits for acknowledgment.
 * Failures carry an `uncertain` delivery flag. Never automatically retried.
 */
export const terminalPrompt = (
  sessionId: string,
  generation: number,
  text: string,
  force?: boolean,
) =>
  invoke<void>('terminal_prompt', { sessionId, generation, text, force }).catch(
    (error: unknown) => {
      const failure = error as { message?: unknown; uncertain?: unknown } | null | undefined
      const message =
        typeof failure?.message === 'string'
          ? failure.message
          : typeof error === 'string'
            ? error
            : 'Prompt delivery could not be confirmed'
      throw Object.assign(new Error(message, { cause: error }), {
        // Tauri rejects before dispatch with a string. The command returns PromptFailure.
        uncertain:
          typeof error !== 'string' &&
          !(typeof failure?.message === 'string' && failure.uncertain === false),
      })
    },
  )
/** Chat's Interrupt: Esc for this process, after which its prompt reads as ready. */
export const terminalInterrupt = (sessionId: string, generation: number) =>
  invoke<void>('terminal_interrupt', { sessionId, generation })

export interface NativeMenuEntry {
  id: string
  title: string
  group: 'project' | 'settings'
  enabled: boolean
}
export const updateNativeMenu = (entries: NativeMenuEntry[]) =>
  invoke<void>('update_native_menu', { entries })
/** Only available in desktop debug builds, for smoke checks. */
export const inspectNativeMenu = () => invoke<[string, string, boolean][]>('inspect_native_menu')

export const storyList = (projectId: string) => invoke<Story[]>('story_list', { projectId })
export const storyCreate = (projectId: string, draft: StoryDraft) =>
  invoke<Story>('story_create', { projectId, draft })
export const storyUpdate = (projectId: string, id: string, patch: StoryPatch) =>
  invoke<Story>('story_update', { projectId, id, patch })
export const storyAutoLinks = (
  projectId: string,
  expected: Story[],
  change:
    | { kind: 'claim'; task: string; runId: string; status: Story['status'] | null }
    | { kind: 'restore'; previous: Story[] }
    | { kind: 'relink'; runId: string },
) => invoke<Story[]>('story_auto_links', { projectId, expected, change })
/** Sets one complete sibling group's top-to-bottom priority. */
export const storyReorder = (projectId: string, ids: string[]) =>
  invoke<void>('story_reorder', { projectId, ids })
export const storyRemove = (projectId: string, id: string, cascade: boolean) =>
  invoke<void>('story_remove', { projectId, id, cascade })
export const storyCompleteAuto = (projectId: string, task: string, runId: string) =>
  invoke<Story[]>('story_complete_auto', { projectId, task, runId })
export const storySourceOpen = (projectId: string, id: string) =>
  invoke<void>('story_source_open', { projectId, id })

/** `force` asks providers read by running their CLI again instead of reusing a recent reading. */
export const usageRead = (force = false) =>
  invoke<import('../types').Usage>('usage_read', { force })
export const onUsageChanged = (handler: () => void) => listen(USAGE_CHANGED_EVENT, handler)
export const usageStatusLineCheck = (sourceOverride?: string) =>
  invoke<import('../types').StatusLineCapture>('usage_status_line_check', { sourceOverride })
export const usageStatusLineConfigure = (install: boolean, sourceOverride?: string) =>
  invoke<import('../types').StatusLineCapture>('usage_status_line_configure', {
    install,
    sourceOverride,
  })

export const providerAuthCheck = (request: AuthRequest, force = false) =>
  invoke<AuthStatus>('provider_auth_check', { request, force })
const providerLoginListeners = new Set<(event: TerminalEvent) => void>()
export const providerLoginStart = (request: AuthRequest, id: string) => {
  const onEvent = new Channel<TerminalEvent>()
  onEvent.onmessage = (event) => {
    for (const handler of providerLoginListeners) handler(event)
  }
  return invoke<void>('provider_login_start', { request, id, onEvent })
}
export const providerLoginCancel = (id: string) => invoke<void>('provider_login_cancel', { id })
export const providerLoginWrite = (id: string, data: string) =>
  invoke<void>('provider_login_write', { id, data })
export const providerLoginResize = (id: string, cols: number, rows: number) =>
  invoke<void>('provider_login_resize', { id, cols, rows })
export const onProviderLoginEvent = async (handler: (event: TerminalEvent) => void) => {
  providerLoginListeners.add(handler)
  return () => {
    providerLoginListeners.delete(handler)
  }
}
/**
 * Read (`read`: as shown, offering the project's current command when it would run next;
 * `gate`: what ran, which launches wait on) or start, stop or skip a task's worktree setup.
 */
export const worktreeSetup = (projectId: string, task: string, action = 'read') =>
  invoke<import('../types').WorktreeSetup | null>('worktree_setup', { projectId, task, action })
/** Enable `command` locally; returns the command enabled before, for Undo. */
export const enableWorktreeSetup = (projectId: string, command: string) =>
  invoke<string | null>('worktree_setup_enable', { projectId, command })
export const disableWorktreeSetup = (projectId: string) =>
  invoke<void>('worktree_setup_disable', { projectId })

/** A submission the retired validation discovery agent left, reviewed once more. */
export const validationProposalRead = (projectId: string) =>
  invoke<import('../types').PendingValidation | null>('validation_proposal_read', { projectId })
export const validationProposalClear = (projectId: string, id: string) =>
  invoke<boolean>('validation_proposal_clear', { projectId, id })

/** Read-only history; omitted repo lists the authorized repositories. */
export const gitHistory = <T>(
  components: { id: string; path: string }[],
  worktree?: string,
  repo?: string,
  limit?: number,
  commit?: string,
  path?: string,
) => invoke<T>('git_history', { components, query: { worktree, repo, limit, commit, path } })

/** The current branch of a `gitHistory` repository compared with its upstream. */
export const gitSyncStatus = (
  components: { id: string; path: string }[],
  repo: string,
  worktree?: string,
  projectId = useStore.getState().project?.id,
) => invoke<SyncStatus>('git_sync_status', { components, worktree, repo, projectId })
export const gitUncommitted = (
  components: { id: string; path: string }[],
  repo: string,
  worktree?: string,
  projectId = useStore.getState().project?.id,
) => invoke<ChangedFile[]>('git_uncommitted', { components, worktree, repo, projectId })

// A repository on the map can be outside the project folder.
const writesProject = (projectId: string | undefined, repo: string, worktree?: string) =>
  inProjectFolder(projectId, worktree) && inProjectFolder(projectId, repo)

export const gitCommit = (
  components: { id: string; path: string }[],
  repo: string,
  files: ChangedFile[],
  message: string,
  worktree?: string,
  projectId = useStore.getState().project?.id,
) => {
  const writes = writesProject(projectId, repo, worktree)
  return invoke<void>('git_commit', { components, worktree, repo, files, message, projectId }).then(
    () => {
      if (writes) recordProjectWrite(projectId)
    },
  )
}

/** Fetch, pull, or push a `gitHistory` repository's current branch. */
export const gitSync = (
  components: { id: string; path: string }[],
  repo: string,
  action: SyncAction,
  worktree?: string,
  projectId = useStore.getState().project?.id,
) => {
  // Read first: the open worktree may change while Git runs.
  const writes = action === 'pull' && writesProject(projectId, repo, worktree)
  return invoke<SyncStatus>('git_sync', { components, worktree, repo, action, projectId }).then(
    (result) => {
      if (writes) recordProjectWrite(projectId)
      return result
    },
  )
}

/** Resolves whether the finished chat's sessions were cleared, as `taskRemove` does. */
export const mergeCleanup = (
  project: Project,
  request: import('../types').MergeRequest,
  /** For a cleanup Patchbay decides on: refuse while another agent is open there. */
  onlyIfUnused?: { spare: string[] },
) =>
  invoke<boolean>('merge_cleanup', {
    projectId: project.projectId,
    project,
    request,
    onlyIfUnused,
  })

export interface MergeCleanupPreview {
  restore: boolean
  retry: boolean
  removedWorktree: string
}

export const mergeCleanupPreview = (project: Project, request: import('../types').MergeRequest) =>
  invoke<MergeCleanupPreview>('merge_cleanup_preview', {
    projectId: project.projectId,
    project,
    request,
  })

export type BranchAction = { kind: 'switch' | 'rename' | 'delete'; branch: string }

export const gitBranchAction = (
  projectId: string,
  expectedHead: string,
  expectedBranch: string | undefined,
  action: BranchAction,
  worktree?: string,
  stopSessions = false,
) => {
  const writes = inProjectFolder(projectId, worktree)
  return invoke<'applied' | 'needsStop'>('git_branch_action', {
    projectId,
    expectedHead,
    expectedBranch: expectedBranch ?? null,
    action,
    worktree,
    stopSessions,
  }).then((result) => {
    if (writes && result === 'applied') recordProjectWrite(projectId)
    return result
  })
}

export const orchestrationDamage = (projectId: string) =>
  invoke<Damage | null>('orchestration_damage', { projectId })
export const orchestrationRecover = (projectId: string, choice: Choice) =>
  invoke<void>('orchestration_recover', { projectId, choice })
export const sessionHistoryRecover = (choice: Choice) =>
  invoke<void>('session_history_recover', { choice })

export const projectWindowOpen = (projectId: string) =>
  invoke<void>('project_window_open', { projectId })
export const projectTake = (projectId: string) =>
  invoke<Awaited<ReturnType<typeof workspaceLoad>>>('project_take', { projectId })
export const workspaceWindowShow = (label: string) =>
  invoke<void>('workspace_window_show', { label })
export type WindowProject = {
  id: string
  root: string
  name: string
  owner: string
  active: boolean
  unavailable?: boolean
}
export const windowsProjects = () => invoke<WindowProject[]>('windows_projects')
