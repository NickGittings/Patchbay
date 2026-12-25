import { flushWorkspace } from './workspace'
import { clearedSimple } from './simple'
import { savePlanDraft } from './planDrafts'
import { planTerminals } from './plan'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import {
  projectOf,
  projectStateOf,
  reconcileTaskList,
  switchTaskWorkspace,
  useStore,
  workspaceOf,
} from '../store'
import { PROJECT_DRAFT, plannerSessionId, type Task, type TaskDraft } from '../types'
import { taskActionState, unseenFinished } from './taskActions'
import { forgetAutoDrafts } from './autoDrafts'
import { forgetSimpleUi } from './simpleUi'
import { forgetTeamChat } from './chatTeams'
import { invalidateGitRefresh, requestGitRefresh } from './git'
import { reconcileFreshSessions, launching } from './sessions'
import {
  planRead,
  planTransfer,
  planTransferPending,
  planWrite,
  reviewPrune,
  taskActivate,
  taskAttach,
  taskCreate,
  taskList,
  taskRemove,
  taskUpdate,
} from './ipc'
import { MAIN_WINDOW_LABEL } from './mainWindow'

const TASK_ACTIVITY_EVENT = 'patchbay://task-activity'

type Snapshot = Pick<ReturnType<typeof useStore.getState>, 'tasks' | 'activeTask'>

/** The active task, if any. */
export const activeTaskOf = (s: Snapshot): Task | undefined =>
  s.activeTask ? s.tasks.find((t) => t.id === s.activeTask) : undefined

/**
 * The worktree path to pass to `gitDiff`/`gitReview` for the active task; `undefined` for the
 * open worktree (including a task whose worktree the project is open in).
 */
export function activeWorktree(s: Snapshot): string | undefined {
  const task = activeTaskOf(s)
  return task && !task.current ? task.worktree : undefined
}

/** Each project's latest task list request, and the newest one whose list was applied. */
const requested = new Map<string, number>()
const applied = new Map<string, number>()
const pending = new Map<string, Promise<{ error: unknown } | undefined>>()

/**
 * Reload a project's task list from the backend (main window only; pop-outs get it broadcast). A
 * failure keeps the list as it was (a project outside a git repo simply has none). A list older
 * than one already applied may miss a worktree created since, which would drop it as the active
 * task and prune its draft, so it is ignored; callers return once the newest request settles.
 * `quiet` refreshes (background watcher signals) keep a failure to themselves instead of
 * repeating the error with every signal. `requireSuccess` propagates a failed refresh to callers
 * that need this request or a later one to have applied a fresh list before acting.
 */
export async function refreshTasks(
  projectId = useStore.getState().project?.id,
  { quiet = false, requireSuccess = false }: { quiet?: boolean; requireSuccess?: boolean } = {},
) {
  if (getCurrentWebviewWindow().label !== MAIN_WINDOW_LABEL || !projectId) return
  const seq = (requested.get(projectId) ?? 0) + 1
  requested.set(projectId, seq)
  const request = (async () => {
    try {
      const tasks = await taskList(projectId)
      if (seq <= (applied.get(projectId) ?? 0)) return
      applyTasks(projectId, tasks)
      applied.set(projectId, seq)
    } catch (e) {
      const s = useStore.getState()
      if (
        !quiet &&
        seq === requested.get(projectId) &&
        s.project?.id === projectId &&
        s.tasks.length
      )
        s.setMessage(String(e), undefined, undefined, 'error')
      return { error: e }
    }
  })()
  pending.set(projectId, request)
  const failure = await request
  await tasksSettled(projectId)
  if (requireSuccess && failure && (applied.get(projectId) ?? 0) < seq) throw failure.error
}

/** Resolves once `projectId`'s task list requests, including any started meanwhile, settle. */
export async function tasksSettled(projectId: string) {
  for (let current = pending.get(projectId); current;) {
    await current
    const next = pending.get(projectId)
    if (next === current) return
    current = next
  }
}

/** Set a project's tasks, whether or not its tab is active, dropping a vanished active task. */
function applyTasks(projectId: string, tasks: Task[]) {
  const map = projectOf(projectId)
  if (map) {
    const ids = new Set(map.components.map((c) => c.id))
    tasks = tasks.map((task) => ({
      ...task,
      components: task.components.filter((id) => ids.has(id)),
    }))
  }
  // Worktrees removed elsewhere (another window, the CLI, by hand) leave no draft behind. Chat
  // drafts persist, so only tasks an applied list held count as removed: a list requested
  // before a worktree was created lacks it, and its new drafts must survive.
  const s = useStore.getState()
  const previous = new Set(
    (s.project?.id === projectId ? s.tasks : (projectStateOf(projectId, s)?.tasks ?? [])).map(
      (t) => t.id,
    ),
  )
  const listed = new Set(tasks.map((t) => t.id))
  forgetAutoDrafts(projectId, (task) => task !== null && !listed.has(task))
  forgetSimpleUi(
    projectId,
    (task) => task !== null && task !== PROJECT_DRAFT && previous.has(task) && !listed.has(task),
  )
  if (s.project?.id === projectId) {
    s.setTasks(tasks)
    return
  }
  const state = projectStateOf(projectId, s)
  if (!state) return
  s.patchProject(projectId, reconcileTaskList(state, tasks))
}

/** Switch a project's task, whether or not its tab is active. */
function activateTaskIn(projectId: string, task: string | null) {
  const s = useStore.getState()
  if (s.project?.id === projectId) s.setActiveTask(task)
  else {
    const state = projectStateOf(projectId, s)
    if (!state) return
    s.patchProject(projectId, switchTaskWorkspace(state, task))
  }
}

/**
 * Keep each project's backend watcher and Git badges on its active task's worktree. The main
 * window calls this once; switching tasks never stops terminals, and switching project tabs is
 * not a task switch.
 */
/** How long a failed worktree activation waits before store changes retry it. */
const ACTIVATION_RETRY_MS = 5000

export function followActiveTask() {
  const listener = listen<import('../types').TaskActivity>(TASK_ACTIVITY_EVENT, (event) =>
    applyTaskActivity(event.payload),
  )
  // The task last sent to each project's backend, so a slow earlier call can't leave the
  // watcher on a worktree the user already switched away from.
  const scopeWrites = new Map<string, Promise<unknown>>()
  const scopeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingScopes = new Map<string, { projectId: string; task: string; components: string[] }>()
  const flushScope = (key: string) => {
    clearTimeout(scopeTimers.get(key))
    scopeTimers.delete(key)
    const pending = pendingScopes.get(key)
    if (!pending) return
    pendingScopes.delete(key)
    const { projectId, task, components } = pending
    const write = (scopeWrites.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => taskUpdate(task, { components }, projectId))
      .then((updated) => {
        const state = useStore.getState().captureProjects()[projectId]?.state
        if (state)
          applyTasks(
            projectId,
            state.tasks.map((t) => (t.id === task ? updated : t)),
          )
      })
      .catch((e) => useStore.getState().setMessage(String(e), undefined, undefined, 'error'))
      .finally(() => {
        if (scopeWrites.get(key) === write) scopeWrites.delete(key)
      })
    scopeWrites.set(key, write)
  }
  const sent = new Map<string, string | null>()
  // Never a task id: an activation that failed, which a later store change retries once a choice
  // of worktree changes or `ACTIVATION_RETRY_MS` passed, so constant store updates don't flood it.
  const UNSENT = '\0unsent'
  const retryAt = new Map<string, number>()
  const failedWith = new Map<string, string>()
  const activating = new Map<string, Promise<void>>()
  const activate = (projectId: string): Promise<void> => {
    const current = () => useStore.getState().captureProjects()[projectId]?.state?.activeTask
    let running = activating.get(projectId)
    running ??= (async () => {
      while (current() !== undefined && sent.get(projectId) !== current()) {
        const task = current() ?? null
        sent.set(projectId, task)
        const failed = await taskActivate(task, projectId).then(
          () => false,
          (e) => {
            // A retry failing the same way doesn't bring the same error back.
            const error = `${task}\0${String(e)}`
            if (failedWith.get(projectId) !== error)
              useStore.getState().setMessage(String(e), undefined, undefined, 'error')
            failedWith.set(projectId, error)
            return true
          },
        )
        // The backend never heard of this choice, so a later store change sends it again.
        if (failed) {
          if (sent.get(projectId) === task) sent.set(projectId, UNSENT)
          // A worktree chosen meanwhile is sent now; only a retry of this one waits.
          if ((current() ?? null) !== task) continue
          retryAt.set(projectId, Date.now() + ACTIVATION_RETRY_MS)
          break
        }
        failedWith.delete(projectId)
        retryAt.delete(projectId)
      }
    })().finally(() => activating.delete(projectId))
    activating.set(projectId, running)
    return running
  }
  const unsubscribe = useStore.subscribe((s, prev) => {
    // A closed project's backend state is gone; reopening it starts from scratch.
    if (s.projects !== prev.projects)
      for (const id of sent.keys()) if (!s.projects[id] && s.project?.id !== id) sent.delete(id)
    const id = s.project?.id
    if (!id) return
    if (
      s.activeTask &&
      s.activeTask === prev.activeTask &&
      id === prev.project?.id &&
      s.highlighted !== prev.highlighted
    ) {
      const task = s.activeTask
      const components = [...s.highlighted]
      const key = `${id}/${task}`
      pendingScopes.set(key, { projectId: id, task, components })
      clearTimeout(scopeTimers.get(key))
      scopeTimers.set(
        key,
        setTimeout(() => flushScope(key), 250),
      )
    }
    // Also covers a task restored with the workspace, which the backend hasn't heard of.
    const chose = id !== prev.project?.id || s.activeTask !== prev.activeTask
    if ((sent.get(id) ?? null) !== s.activeTask && (chose || Date.now() >= (retryAt.get(id) ?? 0)))
      void activate(id)
    if (id !== prev.project?.id || s.activeTask === prev.activeTask) return
    invalidateGitRefresh(id)
    useStore.getState().setGitStatus({ changes: {}, repos: {} })
    void requestGitRefresh(id)
  })
  return () => {
    unsubscribe()
    for (const key of pendingScopes.keys()) flushScope(key)
    void listener.then((unlisten) => unlisten())
  }
}

/** `goal` becomes the new worktree's saved plan when it has none yet. */
export async function createTask(draft: TaskDraft, goal?: string): Promise<Task> {
  const projectId = useStore.getState().project?.id
  if (!projectId) throw new Error('Open a project first')
  if (onNewTask?.copyPlan) {
    assertDraftStopped(projectId)
    if (
      (await planTransferPending(projectId)) ||
      projectStateOf(projectId)?.taskWorkspaces[PROJECT_DRAFT]?.simple?.transferTarget
    )
      throw new Error(
        'Retry the pending project draft transfer in Plan before creating another worktree',
      )
    await savePlanDraft(projectId, PROJECT_DRAFT)
  }
  const task = await taskCreate(draft, projectId)
  await refreshTasks(projectId)
  activateTaskIn(projectId, task.id)
  await afterNewTask(task, projectId, true, goal)
  return task
}

/**
 * Create a worktree for work that runs in the background, such as a lead's story Auto run. It
 * never switches to the new worktree or takes a New worktree dialog's follow-up, so what the user
 * has on screen (and the Chat they are talking in) stays put.
 */
export async function createBackgroundTask(projectId: string, draft: TaskDraft): Promise<Task> {
  const task = await taskCreate(draft, projectId)
  // Auto reads the worktree's setup and components from the list, so it must include it.
  try {
    await refreshTasks(projectId, { quiet: true, requireSuccess: true })
  } catch (error) {
    // The worktree exists now, so the failure must say where it is.
    throw new Error(
      `Worktree branch ${draft.branch ?? task.id} was created, but the worktree list could not refresh: ${String(error)}`,
    )
  }
  return task
}

export async function attachTask(
  worktree: string,
  components: string[],
  title?: string,
  goal?: string,
): Promise<Task> {
  const projectId = useStore.getState().project?.id
  if (!projectId) throw new Error('Open a project first')
  const task = await taskAttach(worktree, title, components, projectId)
  await refreshTasks(projectId)
  activateTaskIn(projectId, task.id)
  await afterNewTask(task, projectId, false, goal)
  return task
}

/**
 * Forget the task and, with `deleteWorktree`, remove its worktree. The backend stops the task's
 * sessions in every project first and forgets them after, since they can't resume without it.
 * Stays with the project it was asked in.
 */
export async function removeTask(id: string, deleteWorktree: boolean) {
  const projectId = useStore.getState().project?.id
  if (!projectId) return
  let cleared: boolean
  try {
    cleared = await taskRemove(id, deleteWorktree, projectId)
  } catch (e) {
    await refreshTasks(projectId).catch(() => {})
    throw e
  }
  await forgetTeamChat(projectId, id)
  // The removal succeeded; refreshing the lists must neither report it as failed nor skip the
  // cleanup after it.
  await refreshTasks(projectId).catch(() => {})
  // Also when the refresh failed and the list still holds it.
  forgetAutoDrafts(projectId, (task) => task === id)
  // Findings of a branch deleted with it go too, whichever view is open.
  void reviewPrune(projectId).catch(() => {})
  const state = useStore.getState().captureProjects()[projectId]?.state
  if (state?.activeTask === id) activateTaskIn(projectId, null)
  await reconcileFreshSessions().catch(() => {})
  if (!cleared)
    useStore
      .getState()
      .setMessage(
        deleteWorktree
          ? 'Worktree removed, but its sessions could not be cleared from Sessions.'
          : 'Worktree forgotten, but its sessions could not be cleared from Sessions.',
        undefined,
        undefined,
        'warning',
      )
}

/** How the open New worktree dialog was asked for. */
interface NewTaskSeed {
  /** The worktree's name to start from. */
  title?: string
  /** The goal to start from; saved as the worktree's plan, never used for its name. */
  goal?: string
  /** Explicit project-draft transfer; ordinary creation and attachment inherit nothing. */
  copyPlan?: boolean
  components?: string[]
}
/**
 * `plan` is the given goal once it is the worktree's plan: `null` when the goal was cleared, not
 * saved, or a different plan was kept, `undefined` when none was asked for.
 */
type NewTaskFollowUp = (task: Task, projectId: string, plan?: string | null) => void
/** What to do with the worktree the open New worktree dialog makes, once it is active. */
let onNewTask: {
  then?: NewTaskFollowUp
  copyPlan: boolean
} | null = null
/** Close the dialog without leaving its follow-up attached to a later worktree. */
export function cancelNewTask() {
  onNewTask = null
  useStore.getState().setNewTask(null)
}

async function afterNewTask(task: Task, projectId: string, created: boolean, goal?: string) {
  const pending = onNewTask
  onNewTask = null
  // Before the follow-up, so an Auto panel it opens already infers its goal from the copy.
  if (created && pending?.copyPlan) await transferProjectDraft(projectId, task.id)
  // After any transfer, so the goal never replaces a carried or existing plan.
  const typed = goal?.trim()
  const plan = typed
    ? await saveGoalAsPlan(projectId, task, typed)
    : goal === undefined
      ? goal
      : null
  pending?.then?.(task, projectId, plan)
}

/**
 * Write `goal` as the worktree's plan if it has none. A plan already there, also one saved during
 * the write, is kept and the goal shown as unsaved, as it is after a failure. Returns the goal if
 * it is now the whole plan, else `null`.
 */
async function saveGoalAsPlan(projectId: string, task: Task, goal: string) {
  const unsaved = (error?: string) =>
    useStore.getState().setUnsavedGoal({ title: task.title, goal, error })
  try {
    for (let writes = 0; ; writes++) {
      const current = await planRead(projectId, task.id)
      if (current.cut || current.text.trim()) {
        if (!current.cut && current.text.trim() === goal) return goal
        unsaved()
        return null
      }
      if (writes === 2) throw new Error('The plan kept changing while it was saved')
      if (await planWrite(projectId, task.id, `${goal}\n`, current.text)) return goal
    }
  } catch (e) {
    unsaved(String(e))
    return null
  }
}

/** A transfer cannot move a live planner or race a launch already in flight. */
function assertDraftStopped(projectId: string) {
  const s = useStore.getState()
  for (const terminal of planTerminals(s.devices)) {
    const sid = plannerSessionId(terminal.id, projectId, PROJECT_DRAFT)
    if (launching(sid) || s.sessions[sid]?.running)
      throw new Error('Finish or stop the project draft planner before creating its worktree')
  }
}

export async function transferProjectDraft(projectId: string, task: string) {
  assertDraftStopped(projectId)
  await savePlanDraft(projectId, PROJECT_DRAFT)
  const state = projectStateOf(projectId)
  if (!state) throw new Error('Open the project first')
  const source = workspaceOf(state, PROJECT_DRAFT)
  const destination = workspaceOf(state, task)
  const conversation = source.simple ?? { startedMs: 0, log: [] }
  const carried = { ...conversation, transferredFrom: PROJECT_DRAFT, transferTarget: undefined }
  if (
    destination.simple?.transferredFrom === PROJECT_DRAFT &&
    JSON.stringify(destination.simple) !== JSON.stringify(carried)
  )
    throw new Error(
      'The destination conversation changed during handoff; both histories were preserved',
    )
  if (
    destination.simple?.transferredFrom !== PROJECT_DRAFT &&
    (destination.simple?.log.length || destination.simple?.clearBoundary)
  )
    throw new Error('The destination already has chat history; the draft was preserved')
  await planTransfer(projectId, task, false)
  useStore.getState().patchTask(projectId, PROJECT_DRAFT, {
    simple: { ...conversation, transferTarget: task },
  })
  // The history belongs to Patchbay; no live provider process or conversation ID is moved.
  useStore.getState().patchTask(projectId, task, {
    simple: carried,
    planStory: source.planStory,
    planStoryTerminal: source.planStoryTerminal,
    planActive: source.planActive,
    highlighted: source.highlighted,
  })
  await flushWorkspace(true)
  await planTransfer(projectId, task, true)
  const cleared = clearedSimple(conversation, useStore.getState().sessions, Date.now())
  useStore.getState().patchTask(projectId, PROJECT_DRAFT, {
    simple: {
      startedMs: cleared.clearBoundary!.atMs,
      log: [],
      clearBoundary: cleared.clearBoundary,
    },
    planStory: null,
    planStoryTerminal: null,
    planActive: null,
    highlighted: [],
  })
  await flushWorkspace(true)
}

/**
 * Open the new-worktree dialog for the highlighted components, else the selected one; `then` runs
 * once it has created or attached a worktree and made it active.
 */
export function seedNewTask(
  then?: NewTaskFollowUp,
  { title, goal, copyPlan = false, components }: NewTaskSeed = {},
) {
  onNewTask = then || copyPlan ? { then, copyPlan } : null
  const s = useStore.getState()
  s.setNewTask({
    components:
      components ??
      (s.highlighted.length ? [...s.highlighted] : s.selectedId ? [s.selectedId] : []),
    title,
    goal,
  })
}

/** Branch names, and the worktree folders named after them, stay this short. */
const BRANCH_LIMIT = 60

/** A branch name from a worktree name: `Fix login bug` → `fix-login-bug`. */
export function branchFor(title: string) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9/._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .slice(0, BRANCH_LIMIT)
    .replace(/^[-./]+|[-./]+$/g, '')
}

export function applyTaskActivity(activity: import('../types').TaskActivity) {
  const s = useStore.getState()
  if (
    s.taskActivities[activity.id]?.state !== undefined &&
    s.taskActivities[activity.id].state !== 'running' &&
    activity.state === 'running'
  )
    return
  // Finishing in the worktree on screen, it is seen already.
  const onScreen = unseenFinished(activity, s.project?.id, s.activeTask, new Set(s.seenActivities))
  useStore.setState({
    taskActivities: { ...s.taskActivities, [activity.id]: activity },
    seenActivities: onScreen ? [...s.seenActivities, activity.id] : s.seenActivities,
  })
  s.patchTask(activity.projectId, activity.task, {
    ...taskActionState(useStore.getState().taskActivities, activity.projectId, activity.task),
    ...(activity.report ? { graphActionReport: activity.report } : {}),
  })
}
