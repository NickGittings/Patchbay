import { markQuitting, registerUsageResumeFlush } from './usageResume'
import { returnedRuns, isMainWindow, PROJECT_PREFIX } from './mainWindow'
import { refreshProjectDrafts } from './simpleUi'
import { projectTake, projectWindowOpen } from './ipc'
import { AUTO_WAKE, type WakePreference } from './autoState'
import {
  CHAT_AUTO_MERGE,
  AUTO_DEFAULTS,
  normalizeAutoDefaults,
  type AutoDefaults,
} from './autoSettings'
import { HISTORY_DAYS_SETTING, confirmHistoryChange, historyDays } from './historySettings'
import { UPDATE_CHECK_SETTING } from './updates'
import { confirmQuitFlushes, guardAllEditorWindows } from './fileEditor'
import { AUTO_WORKTREE_CLEANUP } from './worktreeCleanup'
import { mergeRestoredUsage, restoredUsage } from './usageSettings'
import {
  mergeRestoredNotifications,
  restoredNotifications,
  sameNotifications,
} from './notificationSettings'
import { restoredAgentDefaults } from './agentRoles'
import { DANGEROUSLY_APPROVE_PERMISSIONS } from './agentPermissions'
import { AGENT_MODELS, validModel } from './agentModels'
import { mergeRestoredHookSources } from './agentHooks'
import { isBuildTab } from './buildTabs'
import { restoredSimple } from './simple'
import { restoredAuto } from './autoRestore'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { emptyTaskWorkspace, projectFrom, useStore, type ProjectState } from '../store'
import type { OpenedProject, Project, WorkspaceDocument } from '../types'
import { quitPatchbay, workspaceLoad, workspaceSave } from './ipc'
import { openComponentWindow } from './windows'
import { reconcileSessions } from './sessions'
import { initializeMapAutosave } from './mapSave'
import { quitStopsSessions, STOP_SESSIONS_ON_QUIT } from './quitSettings'

const RETIRED_IMPLEMENT_SETTING = 'implementSubagents'
export const QUIT_REQUEST_EVENT = 'patchbay://quit-request'
const WAKE_REPORT_EVENT = 'patchbay://wake-report'
const QUITTING_EVENT = 'patchbay://quitting'

let initialized: Promise<void> | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let writing = Promise.resolve()
let recoveryBlocked = false
export function acceptOpened(opened: OpenedProject) {
  const s = useStore.getState()
  s.loadProject({ ...opened.project, projectId: opened.id })
  useStore.setState((s) => ({
    projects: {
      ...s.projects,
      [opened.id]: {
        ...s.projects[opened.id],
        fingerprint: s.projects[opened.id].fingerprint || opened.fingerprint,
      },
    },
  }))
  if (opened.detected) useStore.setState({ dirty: true })
}
export function projectFromState(state: ProjectState): Project {
  return projectFrom(state)
}
export function workspaceDocument(): WorkspaceDocument {
  const s = useStore.getState()
  const projects = s.captureProjects()
  return {
    version: 1,
    activeProject: s.activeProjectId,
    windows: {},
    settings: {
      ...s.workspaceSettings,
      agentRoles: s.agentRoles,
      notifications: s.notifications,
      usage: s.usageSettings,
    },
    projects: s.projectOrder.map((id) => {
      const p = projects[id]
      const state = p.state
      return {
        id,
        root: p.root,
        name: p.name,
        savedFingerprint: p.conflict ? (p.draftFingerprint ?? p.fingerprint) : p.fingerprint,
        draft: p.conflict ?? (state?.dirty && state.project ? projectFromState(state) : null),
        layout: state
          ? {
              selectedId: state.selectedId,
              selectedEdgeId: state.selectedEdgeId,
              activeSession: state.activeSession,
              view: state.view,
              chatMode: state.chatMode,
              simple: state.simple,
              highlighted: state.highlighted,
              implementationComponents: state.implementationComponents,
              planActive: state.planActive,
              storyBoard: state.storyBoard,
              planStory: state.planStory,
              planModels: state.planModels,
              planStoryTerminal: state.planStoryTerminal,
              planStartedWith: state.planStartedWith,
              validatorDeclined: state.validatorDeclined,
              stackDeclined: state.stackDeclined,
              dependencyPromptDismissed: state.dependencyPromptDismissed,
              autoSetupOff: state.autoSetupOff,
              viewport: state.viewport,
              panels: state.panels,
              activeTask: state.activeTask,
              taskWorkspaces: state.taskWorkspaces,
              rootTerminals: state.rootTerminals,
              componentTerminals: state.componentTerminals,
              maximizedTerminal: state.maximizedTerminal,
              buildTab: state.buildTab,
              auto: state.auto,
              graphActionReport: state.graphActionReport,
            }
          : Object.fromEntries(
              Object.entries(p.unavailableLayout ?? {}).filter(
                ([key]) => key !== 'agentRoles' && key !== RETIRED_IMPLEMENT_SETTING,
              ),
            ),
      }
    }),
  }
}
/** Why the workspace can't be saved right now, or null when it can. */
export function workspaceSaveBlocked(): string | null {
  if (useStore.getState().restoring) return 'Wait until Patchbay finishes restoring the workspace'
  if (recoveryBlocked) return 'The saved workspace could not be read; resolve that first'
  return null
}
export async function saveHistorySettings(days: number) {
  const current = historyDays(useStore.getState().workspaceSettings)
  if (!(await confirmHistoryChange(current, days))) return
  const changes = { [HISTORY_DAYS_SETTING]: days }
  await flushWorkspace(true, changes, () =>
    useStore.setState((s) => ({ workspaceSettings: { ...s.workspaceSettings, ...changes } })),
  )
}

/** Publish wake authorization only after the write succeeds. An optimistic change
 * could schedule an unattended resume that outlives a failed settings save. */
export async function saveUpdateSettings(enabled: boolean) {
  const changes = { [UPDATE_CHECK_SETTING]: enabled }
  await flushWorkspace(true, changes, () =>
    useStore.setState((s) => ({ workspaceSettings: { ...s.workspaceSettings, ...changes } })),
  )
}

export async function saveAutoSettings(
  preference: WakePreference,
  awake: boolean,
  defaults?: AutoDefaults,
  chatAutoMerge?: boolean,
) {
  const changes: Record<string, unknown> = { [AUTO_WAKE]: preference, autoKeepAwake: awake }
  if (chatAutoMerge !== undefined) changes[CHAT_AUTO_MERGE] = chatAutoMerge
  if (defaults !== undefined) changes[AUTO_DEFAULTS] = normalizeAutoDefaults(defaults)
  await flushWorkspace(true, changes, () =>
    useStore.setState((s) => ({ workspaceSettings: { ...s.workspaceSettings, ...changes } })),
  )
}

export function flushWorkspace(
  strict = false,
  changes?: Record<string, unknown>,
  onSaved?: () => void,
) {
  clearTimeout(timer)
  if (useStore.getState().restoring || recoveryBlocked)
    return strict
      ? Promise.reject(
          new Error('Workspace history cannot be persisted until restoration or recovery finishes'),
        )
      : writing
  writing = writing
    .catch(() => {})
    .then(async () => {
      const document = workspaceDocument()
      if (changes) document.settings = { ...document.settings, ...changes }
      const settings = document.settings ?? {}
      document.settings = { ...changedSettings(settings, synced), ...changes }
      await workspaceSave(document)
      synced = { ...synced, ...document.settings }
      onSaved?.()
    })
    .catch((e) => {
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
      if (strict) throw e
    })
  return writing
}
registerUsageResumeFlush(flushWorkspace)
export function restoredLayout(
  layout: Record<string, unknown>,
  nested = false,
  live = false,
): Partial<ProjectState> {
  const out: Partial<ProjectState> = {}
  const models = layout.planModels
  out.planModels = undefined
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    const valid = Object.entries(models).filter(
      ([id, model]) => id.trim() && typeof model === 'string' && validModel(model),
    )
    if (valid.length) out.planModels = Object.fromEntries(valid)
  }
  out.auto = restoredAuto(layout.auto, live)
  out.simple = restoredSimple(layout.simple)
  out.planStory = typeof layout.planStory === 'string' ? layout.planStory : null
  out.planStoryTerminal =
    typeof layout.planStoryTerminal === 'string' ? layout.planStoryTerminal : null
  if (!nested) {
    // Layouts saved before the rename call the flag `simpleMode`.
    out.chatMode = (layout.chatMode ?? layout.simpleMode) === true
    out.storyBoard = layout.storyBoard === true
    out.planStory = typeof layout.planStory === 'string' ? layout.planStory : null
    out.planStoryTerminal =
      typeof layout.planStoryTerminal === 'string' ? layout.planStoryTerminal : null
  }
  if (['navigation', 'plan', 'implementation', 'review'].includes(String(layout.view)))
    out.view = layout.view as ProjectState['view']
  // The active session belongs to the active task's scope, so both are restored together;
  // loading the task list drops a task that no longer exists.
  for (const key of [
    'selectedId',
    'selectedEdgeId',
    'activeSession',
    'planActive',
    'activeTask',
  ] as const)
    if (typeof layout[key] === 'string' || layout[key] === null)
      out[key] = layout[key] as string | null
  if (Array.isArray(layout.highlighted))
    out.highlighted = layout.highlighted.filter((i) => typeof i === 'string')
  if (layout.implementationComponents === null) out.implementationComponents = null
  else if (Array.isArray(layout.implementationComponents)) {
    const seen = new Set<string>()
    out.implementationComponents = layout.implementationComponents.flatMap((value) => {
      if (!value || typeof value !== 'object') return []
      const c = value as { id?: unknown; visible?: unknown }
      if (typeof c.id !== 'string' || typeof c.visible !== 'boolean' || seen.has(c.id)) return []
      seen.add(c.id)
      return [{ id: c.id, visible: c.visible }]
    })
    out.highlighted = out.implementationComponents.filter((c) => c.visible).map((c) => c.id)
  }
  if (layout.viewport && typeof layout.viewport === 'object') {
    const v = layout.viewport as ProjectState['viewport']
    if (v && [v.x, v.y, v.zoom].every(Number.isFinite) && v.zoom > 0) out.viewport = v
  }
  if (layout.panels && typeof layout.panels === 'object') {
    // Plan view's split moved to `PlanView-2` when the inspector and planner went beside the
    // canvas; the old vertical split's sizes would never be read again.
    const { 'PlanView-1': _retired, ...panels } = layout.panels as ProjectState['panels']
    out.panels = panels
  }
  if (layout.planStartedWith && typeof layout.planStartedWith === 'object')
    out.planStartedWith = layout.planStartedWith as Record<string, string>
  if (!nested)
    out.validatorDeclined = Array.isArray(layout.validatorDeclined)
      ? [...new Set(layout.validatorDeclined.filter((k): k is string => typeof k === 'string'))]
      : []
  if (!nested)
    out.stackDeclined = Array.isArray(layout.stackDeclined)
      ? [...new Set(layout.stackDeclined.filter((k): k is string => typeof k === 'string'))]
      : []
  if (!nested) out.dependencyPromptDismissed = layout.dependencyPromptDismissed === true
  if (!nested) out.autoSetupOff = layout.autoSetupOff === true
  if (layout.graphActionReport && typeof layout.graphActionReport === 'object') {
    const report = layout.graphActionReport as ProjectState['graphActionReport']
    if (
      report &&
      Array.isArray(report.results) &&
      report.plan &&
      Array.isArray(report.plan.sessions) &&
      Array.isArray(report.plan.skipped)
    )
      out.graphActionReport = report
  }
  if (Array.isArray(layout.rootTerminals))
    out.rootTerminals = layout.rootTerminals.filter(
      (t) =>
        t &&
        typeof t === 'object' &&
        typeof t.id === 'string' &&
        typeof t.name === 'string' &&
        typeof t.command === 'string' &&
        ['shell', 'task', 'agent'].includes(t.kind),
    )
  if (Array.isArray(layout.componentTerminals))
    out.componentTerminals = layout.componentTerminals.filter(
      (t) =>
        t &&
        typeof t === 'object' &&
        typeof t.componentId === 'string' &&
        typeof t.terminalId === 'string',
    )
  if (typeof layout.maximizedTerminal === 'string' || layout.maximizedTerminal === null)
    out.maximizedTerminal = layout.maximizedTerminal
  if (isBuildTab(layout.buildTab)) out.buildTab = layout.buildTab
  if (!nested && layout.taskWorkspaces && typeof layout.taskWorkspaces === 'object') {
    out.taskWorkspaces = {}
    for (const [key, value] of Object.entries(layout.taskWorkspaces)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const restored = restoredLayout(value as Record<string, unknown>, true, live)
      out.taskWorkspaces[key] = { ...emptyTaskWorkspace(), ...restored }
    }
  }
  if (!nested)
    out.taskWorkspaces = {
      ...out.taskWorkspaces,
      [out.activeTask ?? '']: {
        ...emptyTaskWorkspace(),
        ...(out.taskWorkspaces?.[out.activeTask ?? ''] ?? {}),
        ...Object.fromEntries(
          Object.entries(out).filter(
            ([key]) =>
              ![
                'taskWorkspaces',
                'view',
                'chatMode',
                'activeTask',
                'selectedId',
                'selectedEdgeId',
                'viewport',
                'planStartedWith',
                'storyBoard',
                'agentRoles',
                'validatorDeclined',
                'stackDeclined',
                'dependencyPromptDismissed',
                'autoSetupOff',
              ].includes(key),
          ),
        ),
      },
    }
  return out
}
type Loaded = Awaited<ReturnType<typeof workspaceLoad>>
let synced: Record<string, unknown> = {}
let applyingSettings = false
const SETTINGS_EVENT = 'patchbay://settings'
const RETURN_EVENT = 'patchbay://project-returned'
export function changedSettings(
  settings: Record<string, unknown>,
  previous: Record<string, unknown>,
) {
  return Object.fromEntries(
    Object.entries(settings).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(previous[k])),
  )
}
export function applySettings(changes: NonNullable<WorkspaceDocument['settings']>) {
  synced = { ...synced, ...changes }
  applyingSettings = true
  try {
    const {
      agentRoles: _roles,
      notifications: _notifications,
      usage: _usage,
      ...workspaceChanges
    } = changes
    useStore.setState((s) => ({
      workspaceSettings: { ...s.workspaceSettings, ...workspaceChanges },
      notifications: changes.notifications
        ? restoredNotifications(changes.notifications)
        : s.notifications,
      usageSettings: changes.usage ? restoredUsage(changes.usage) : s.usageSettings,
      agentRoles: (changes.agentRoles as typeof s.agentRoles) ?? s.agentRoles,
    }))
  } finally {
    applyingSettings = false
  }
}
function restoreEntries(loaded: Loaded) {
  const { document, opened, errors } = loaded
  for (const entry of document.projects) {
    refreshProjectDrafts(entry.id)
    const project = opened.find((p) => p.id === entry.id)
    if (!project) {
      useStore.setState((s) => ({
        projects: {
          ...s.projects,
          [entry.id]: {
            id: entry.id,
            root: entry.root,
            name: entry.name,
            fingerprint: entry.savedFingerprint,
            unavailable: errors[entry.id] ?? 'Folder unavailable',
            conflict: entry.draft ?? undefined,
            draftFingerprint: entry.savedFingerprint,
            unavailableLayout: entry.layout,
          },
        },
        projectOrder: [...s.projectOrder, entry.id],
      }))
      continue
    }
    acceptOpened(project)
    const matching = entry.draft && entry.savedFingerprint === project.fingerprint
    if (matching) {
      useStore
        .getState()
        .syncProject({ ...entry.draft!, root: project.project.root, projectId: project.id })
      useStore.setState({ dirty: true })
    }
    const conflict = entry.draft && !matching ? entry.draft : undefined
    useStore.setState((s) => ({
      ...restoredLayout(entry.layout, false, loaded.live?.includes(entry.id)),
      projects: {
        ...s.projects,
        [entry.id]: {
          ...s.projects[entry.id],
          conflict,
          draftFingerprint: entry.savedFingerprint,
        },
      },
    }))
  }
}
async function takeProject(id: string) {
  const loaded = await projectTake(id)
  if (useStore.getState().projects[id]) return
  const previous = useStore.getState().activeProjectId
  const jobs = loaded.document.settings?.mergeCleanupJobs
  if (Array.isArray(jobs))
    useStore.setState((s) => ({
      workspaceSettings: {
        ...s.workspaceSettings,
        mergeCleanupJobs: [...((s.workspaceSettings.mergeCleanupJobs as unknown[]) ?? []), ...jobs],
      },
    }))
  restoreEntries(loaded)
  const run = useStore.getState().auto
  if (
    previous &&
    loaded.live?.includes(id) &&
    useStore.getState().project?.id === id &&
    run &&
    (run.status === 'running' || run.status === 'waitingOnYou')
  )
    returnedRuns.set(id, run.runId)
  if (previous) useStore.getState().activateProject(previous)
  await reconcileSessions()
}
async function followShared() {
  const { SHARED_EVENT } = await import('./sharedChanged')
  const { useWake } = await import('./autoWake')
  await listen<ReturnType<typeof useWake.getState>>(WAKE_REPORT_EVENT, ({ payload }) =>
    useWake.setState(payload),
  )
  await listen<string>(SHARED_EVENT, async ({ payload }) => {
    if (payload !== getCurrentWindow().label)
      await (await import('../extensions/host')).refreshExtensions()
  })
  await (await import('./projectWindows')).followProjectWindows()
}
export function initializeWorkspace() {
  initialized ??= (async () => {
    // Settings changed during restore win over the saved ones and are saved once it ends.
    const initialUsage = useStore.getState().usageSettings
    let savedUsage: unknown
    const initialNotifications = useStore.getState().notifications
    const initialChatAgent = useStore.getState().workspaceSettings.chatAgent
    const initialAgentModels = useStore.getState().workspaceSettings[AGENT_MODELS]
    let savedAgentModels: unknown
    const initialWake = useStore.getState().workspaceSettings[AUTO_WAKE]
    let savedWake: unknown
    const initialKeepAwake = useStore.getState().workspaceSettings.autoKeepAwake
    const initialMerge = useStore.getState().workspaceSettings[CHAT_AUTO_MERGE]
    const initialAutoDefaults = useStore.getState().workspaceSettings[AUTO_DEFAULTS]
    const initialStopOnQuit = useStore.getState().workspaceSettings[STOP_SESSIONS_ON_QUIT]
    const initialCleanup = useStore.getState().workspaceSettings[AUTO_WORKTREE_CLEANUP]
    const initialCheckUpdates = useStore.getState().workspaceSettings[UPDATE_CHECK_SETTING]
    const initialHookSources = useStore.getState().workspaceSettings.hookSources
    const initialAgentRoles = useStore.getState().agentRoles
    let savedAgentRoles: unknown
    let restoredSettings: unknown
    let savedHookSources: unknown
    let savedChatAgent: unknown
    let savedKeepAwake: unknown
    let savedStopOnQuit: unknown
    // Listen before restoring: the backend defers every quit to this listener, so a slow
    // restore must not swallow Cmd+Q. Flushing is a no-op until restore finishes.
    const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
    await getCurrentWebviewWindow().listen<NonNullable<WorkspaceDocument['settings']>>(
      SETTINGS_EVENT,
      ({ payload }) => applySettings(payload),
    )
    // Project windows also see sessions stop on quit, which must not cancel their resumes.
    await listen(QUITTING_EVENT, markQuitting)
    if (isMainWindow()) {
      await listen<string>(
        RETURN_EVENT,
        ({ payload }) =>
          void takeProject(payload).catch((e) =>
            useStore.getState().setMessage(String(e), false, undefined, 'error'),
          ),
      )
      await listen(QUIT_REQUEST_EVENT, async () => {
        if (!(await guardAllEditorWindows()) || !(await confirmQuitFlushes())) {
          const main = getCurrentWindow()
          if (!(await main.isVisible().catch(() => true))) {
            await main.show().catch(() => {})
            await main.unminimize().catch(() => {})
            await main.setFocus().catch(() => {})
          }
          return
        }
        markQuitting()
        await quitPatchbay(quitStopsSessions(initialStopOnQuit))
      })
    }
    await getCurrentWindow().onCloseRequested(async (event) => {
      event.preventDefault()
      if (await (await import('./projectWindows')).closeWorkspaceWindow()) return
      if (!(await guardAllEditorWindows()) || !(await confirmQuitFlushes())) return
      markQuitting()
      await getCurrentWindow().destroy()
    })
    let loaded: Awaited<ReturnType<typeof workspaceLoad>> | undefined
    try {
      loaded = await workspaceLoad()
    } catch (e) {
      // Keep an invalid document on disk for explicit recovery instead of autosaving over it.
      recoveryBlocked = true
      useStore.setState((s) => ({
        workspaceSettings: { ...s.workspaceSettings, [DANGEROUSLY_APPROVE_PERMISSIONS]: false },
      }))
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    }
    try {
      if (!loaded) return
      if (globalThis.window)
        void followShared().catch((e) =>
          useStore.getState().setMessage(String(e), false, undefined, 'error'),
        )
      const { document } = loaded
      synced = document.settings ?? {}
      savedUsage = document.settings?.usage
      restoredSettings = document.settings?.notifications
      savedHookSources = document.settings?.hookSources
      savedWake = document.settings?.[AUTO_WAKE]
      savedKeepAwake = document.settings?.autoKeepAwake
      savedStopOnQuit = document.settings?.[STOP_SESSIONS_ON_QUIT]
      savedChatAgent = document.settings?.chatAgent
      savedAgentRoles = document.settings?.agentRoles
      savedAgentModels = document.settings?.[AGENT_MODELS]
      const agentDefaults = restoredAgentDefaults(document)
      useStore.setState((s) => {
        const {
          hookSources: _saved,
          [RETIRED_IMPLEMENT_SETTING]: _retired,
          ...settings
        } = document.settings ?? {}
        const hookSources = mergeRestoredHookSources(
          savedHookSources,
          s.workspaceSettings.hookSources,
          initialHookSources,
        )
        return {
          agentRoles: s.agentRoles !== initialAgentRoles ? s.agentRoles : agentDefaults.agentRoles,
          usageSettings: mergeRestoredUsage(savedUsage, s.usageSettings, initialUsage),
          workspaceSettings: {
            ...settings,
            ...(s.workspaceSettings.chatAgent !== initialChatAgent
              ? { chatAgent: s.workspaceSettings.chatAgent }
              : {}),
            ...(s.workspaceSettings[AGENT_MODELS] !== initialAgentModels
              ? { [AGENT_MODELS]: s.workspaceSettings[AGENT_MODELS] }
              : {}),
            ...(hookSources ? { hookSources } : {}),
            ...(s.workspaceSettings[AUTO_WAKE] !== initialWake
              ? { [AUTO_WAKE]: s.workspaceSettings[AUTO_WAKE] }
              : {}),
            ...(s.workspaceSettings.autoKeepAwake !== initialKeepAwake
              ? { autoKeepAwake: s.workspaceSettings.autoKeepAwake }
              : {}),
            ...(s.workspaceSettings[CHAT_AUTO_MERGE] !== initialMerge
              ? { [CHAT_AUTO_MERGE]: s.workspaceSettings[CHAT_AUTO_MERGE] }
              : {}),
            ...(s.workspaceSettings[AUTO_DEFAULTS] !== initialAutoDefaults
              ? { [AUTO_DEFAULTS]: s.workspaceSettings[AUTO_DEFAULTS] }
              : {}),
            ...(s.workspaceSettings[AUTO_WORKTREE_CLEANUP] !== initialCleanup
              ? { [AUTO_WORKTREE_CLEANUP]: s.workspaceSettings[AUTO_WORKTREE_CLEANUP] }
              : {}),
            ...(s.workspaceSettings[STOP_SESSIONS_ON_QUIT] !== initialStopOnQuit
              ? { [STOP_SESSIONS_ON_QUIT]: s.workspaceSettings[STOP_SESSIONS_ON_QUIT] }
              : {}),
            ...(s.workspaceSettings[UPDATE_CHECK_SETTING] !== initialCheckUpdates
              ? { [UPDATE_CHECK_SETTING]: s.workspaceSettings[UPDATE_CHECK_SETTING] }
              : {}),
          },
          notifications: mergeRestoredNotifications(
            restoredSettings,
            s.notifications,
            initialNotifications,
          ),
        }
      })
      restoreEntries(loaded)
      if (document.activeProject && useStore.getState().projects[document.activeProject])
        useStore.getState().activateProject(document.activeProject)
      // The service may still be starting; the periodic reconcile catches up later.
      await reconcileSessions().catch(() => {})
      useStore.setState({ restoring: false })
      if (isMainWindow()) {
        const { followMoves } = await import('./projectWindows')
        await followMoves()
        for (const label of Object.keys(document.windows ?? {}))
          if (label.startsWith(PROJECT_PREFIX)) {
            const id = label.slice(PROJECT_PREFIX.length)
            await projectWindowOpen(id).catch(async (e) => {
              await takeProject(id)
              useStore.getState().setMessage(String(e), false, undefined, 'error')
            })
          }
      }
      for (const saved of Object.values(document.windows ?? {})) {
        if (!saved.projectId || !saved.componentId) continue
        const entry = useStore.getState().captureProjects()[saved.projectId]
        const component = entry?.state?.nodes.find((n) => n.id === saved.componentId)
        if (component)
          await openComponentWindow(component.id, component.data.name, saved.projectId).catch((e) =>
            useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
          )
      }
    } catch (e) {
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    } finally {
      useStore.setState({ restoring: false })
      if (!recoveryBlocked) initializeMapAutosave()
    }
    useStore.subscribe((s, prev) => {
      if (applyingSettings) return
      if (s.activeProjectId && s.activeProjectId !== prev.activeProjectId)
        returnedRuns.delete(s.activeProjectId)
      if (
        s.restoring ||
        (s.nodes === prev.nodes &&
          s.edges === prev.edges &&
          s.dirty === prev.dirty &&
          s.activeProjectId === prev.activeProjectId &&
          s.projects === prev.projects &&
          s.selectedId === prev.selectedId &&
          s.selectedEdgeId === prev.selectedEdgeId &&
          s.activeSession === prev.activeSession &&
          s.view === prev.view &&
          s.chatMode === prev.chatMode &&
          s.simple === prev.simple &&
          s.highlighted === prev.highlighted &&
          s.implementationComponents === prev.implementationComponents &&
          s.planActive === prev.planActive &&
          s.storyBoard === prev.storyBoard &&
          s.planStory === prev.planStory &&
          s.planModels === prev.planModels &&
          s.planStoryTerminal === prev.planStoryTerminal &&
          s.planStartedWith === prev.planStartedWith &&
          s.agentRoles === prev.agentRoles &&
          s.validatorDeclined === prev.validatorDeclined &&
          s.stackDeclined === prev.stackDeclined &&
          s.dependencyPromptDismissed === prev.dependencyPromptDismissed &&
          s.autoSetupOff === prev.autoSetupOff &&
          s.notifications === prev.notifications &&
          s.usageSettings === prev.usageSettings &&
          s.workspaceSettings === prev.workspaceSettings &&
          s.viewport === prev.viewport &&
          s.panels === prev.panels &&
          s.groups === prev.groups &&
          s.activeTask === prev.activeTask &&
          s.auto === prev.auto &&
          s.taskWorkspaces === prev.taskWorkspaces &&
          s.rootTerminals === prev.rootTerminals &&
          s.componentTerminals === prev.componentTerminals &&
          s.maximizedTerminal === prev.maximizedTerminal &&
          s.buildTab === prev.buildTab)
      )
        return
      clearTimeout(timer)
      timer = setTimeout(() => void flushWorkspace(), 500)
    })
    // The subscription above missed edits made while restoring.
    if (
      JSON.stringify(useStore.getState().usageSettings) !==
        JSON.stringify(restoredUsage(savedUsage)) ||
      !sameNotifications(
        useStore.getState().notifications,
        restoredNotifications(restoredSettings),
      ) ||
      useStore.getState().workspaceSettings[AUTO_WAKE] !== savedWake ||
      (useStore.getState().workspaceSettings.autoKeepAwake === true) !==
        (savedKeepAwake === true) ||
      (useStore.getState().workspaceSettings[STOP_SESSIONS_ON_QUIT] !== false) !==
        (savedStopOnQuit !== false) ||
      JSON.stringify(useStore.getState().workspaceSettings.hookSources) !==
        JSON.stringify(savedHookSources) ||
      useStore.getState().workspaceSettings.chatAgent !== savedChatAgent ||
      JSON.stringify(useStore.getState().workspaceSettings[AGENT_MODELS]) !==
        JSON.stringify(savedAgentModels) ||
      JSON.stringify(useStore.getState().agentRoles) !== JSON.stringify(savedAgentRoles)
    ) {
      clearTimeout(timer)
      timer = setTimeout(() => void flushWorkspace(), 500)
    }
  })()
  return initialized
}

/** Flush an explicit settings save and roll back only the state this edit published on failure. */
export async function saveWorkspaceSettings(apply: () => void) {
  const before = useStore.getState()
  apply()
  const applied = useStore.getState()
  try {
    await flushWorkspace(true)
  } catch (error) {
    useStore.setState((current) => ({
      ...(current.notifications === applied.notifications
        ? { notifications: before.notifications }
        : {}),
      ...(current.agentRoles === applied.agentRoles ? { agentRoles: before.agentRoles } : {}),
      ...(current.workspaceSettings === applied.workspaceSettings
        ? { workspaceSettings: before.workspaceSettings }
        : {}),
    }))
    throw error
  }
}
