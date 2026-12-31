import { notifyUser } from './notifications'
import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import type { MergeCleanup, MergeRequest, Project } from '../types'
import {
  mergeCleanup,
  mergeCleanupPreview,
  mergeOutcome,
  reviewPrune,
  storyList,
  terminalStop,
  gitWorktrees,
  gitBranches,
} from './ipc'
import {
  completeTeamTask,
  controlTeam,
  forgetTeamChat,
  projectTeam,
  saveProjectChat,
} from './chatTeams'
import {
  autoWorktreeCleanupEnabled,
  decideWorktreeCleanup,
  unattendedCleanup,
  openStories,
  type CleanupDecision,
  type OpenStory,
} from './worktreeCleanup'
import { LEAD_HOME_TASK } from './chatHome'
import { autoRuns } from './autoState'
import { reviewerBusy, waitingOnBackground } from './review'
import { sessionLive } from './sessionList'
import { reconcileFreshSessions } from './sessions'
import { refreshTasks } from './tasks'
import { requestGitRefresh } from './git'
import { refreshMainWorktree } from './mainWorktree'
import { clearedSimple } from './simple'

export interface CleanupJob {
  id: string
  projectId: string
  request: MergeRequest
  sessionId: string
  /** Unset on an Auto job whose run named none. */
  choice?: MergeCleanup
  /** An explicit delete failed: its prompt stays for the user. */
  retry?: boolean
  /** Stories unfinished in the source worktree when the merge started, beside the run's own. */
  openStories?: OpenStory[]
  launchBoardUnreadable?: boolean
  auto: boolean
  /** Direct Chat lead merge. Older non-Auto jobs still prompt. */
  lead?: boolean
  /** The run's stable ownership identity, preserved across controller resumes. */
  autoOwnershipId?: string
  notified?: boolean
  chatCleared?: boolean
  handled?: boolean
  /** When the merge was started, to tell later lead work from the merged task's. */
  startedMs?: number
  /** The source worktree's task id (or null for the project folder), kept after deletion. */
  task?: string | null
  /** Handled, but the lead hasn't been told the task is complete yet. */
  contextPending?: boolean
  /** Handled, but Git couldn't say what the failed deletion left: the original failure. */
  unverified?: string
}

/** Merge cleanup treats a merge into this branch as the end of its source's task. */
export const TASK_END_BRANCH = 'main'
export const mergeEndsTask = (request: Pick<MergeRequest, 'destinationBranch'>) =>
  request.destinationBranch === TASK_END_BRANCH

const cleaning = new Map<string, number>()

export const cleaningProject = (projectId: string) => (cleaning.get(projectId) ?? 0) > 0

export async function runProjectCleanup<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  cleaning.set(projectId, (cleaning.get(projectId) ?? 0) + 1)
  try {
    return await work()
  } finally {
    const next = (cleaning.get(projectId) ?? 1) - 1
    if (next > 0) cleaning.set(projectId, next)
    else cleaning.delete(projectId)
  }
}

export function cleanupJobs(): CleanupJob[] {
  return (useStore.getState().workspaceSettings.mergeCleanupJobs as CleanupJob[] | undefined) ?? []
}

/** A finished cleanup whose result is still unknown, kept so the user can check it again. */
export const isUnverified = (job: CleanupJob) => job.unverified !== undefined

type CleanupOrigin = { lead: true } | { auto: true; autoOwnershipId?: string }
type CleanupSnapshot = CleanupOrigin &
  Pick<CleanupJob, 'task' | 'openStories' | 'launchBoardUnreadable'>

/** Capture the board before the merge can mark stories done. A failed read blocks
 * automatic deletion, but needn't block the merge itself. */
export async function captureCleanupStories(
  project: Project,
  request: MergeRequest,
  origin: CleanupOrigin,
): Promise<CleanupSnapshot> {
  const projectId = project.projectId
  if (!projectId) return { ...origin, launchBoardUnreadable: true }
  const task = sourceChatFor(projectId, request.source)
  if (!task) return { ...origin, task, launchBoardUnreadable: task === undefined }
  const owner = 'auto' in origin ? origin.autoOwnershipId : undefined
  const ownIds = owner ? [owner, autoRunFor(projectId, undefined, owner)?.runId] : []
  const known = openStories(projectStateOf(projectId)?.stories ?? [], task, ownIds)
  try {
    const saved = openStories(await storyList(projectId), task, ownIds)
    const added = saved.filter((s) => !known.some((k) => k.id === s.id))
    return { ...origin, task, openStories: [...known, ...added] }
  } catch {
    return { ...origin, task, openStories: known, launchBoardUnreadable: true }
  }
}

export function trackMergeCleanup(
  project: Project,
  request: MergeRequest,
  sessionId: string,
  id: string,
  choice: MergeCleanup | undefined,
  snapshot?: CleanupSnapshot,
) {
  if (!project.projectId) return
  const projectId = project.projectId
  const task = snapshot ? snapshot.task : sourceChatFor(projectId, request.source)
  useStore.setState((s) => ({
    workspaceSettings: {
      ...s.workspaceSettings,
      mergeCleanupJobs: [
        ...cleanupJobs().filter(
          (j) =>
            (!j.handled || j.contextPending || isUnverified(j)) &&
            !(
              j.projectId === project.projectId &&
              j.request.source === request.source &&
              j.request.destination === request.destination
            ),
        ),
        {
          id,
          projectId: project.projectId!,
          request,
          sessionId,
          choice,
          auto: false,
          ...snapshot,
          startedMs: Date.now(),
          ...(task !== undefined ? { task } : {}),
        },
      ],
    },
  }))
}

function cleanupRun(job: CleanupJob) {
  return job.auto ? autoRunFor(job.projectId, job.sessionId, job.autoOwnershipId) : undefined
}

/** The Auto run behind a cleanup job, by its ownership identity, else its merge session. */
function autoRunFor(projectId: string, sessionId: string | undefined, ownershipId?: string) {
  const state = useStore.getState().captureProjects()[projectId]?.state
  if (!state) return
  return autoRuns(state).find(({ run }) =>
    ownershipId ? (run.ownershipId ?? run.runId) === ownershipId : run.sessionId === sessionId,
  )?.run
}

export function announceMerge(job: CleanupJob) {
  if (job.notified || cleanupJobs().some((j) => j.id === job.id && j.notified)) return
  patchCleanup(job.id, { notified: true })
  const run = cleanupRun(job)
  if (
    job.auto &&
    run?.status === 'done' &&
    run.reason === 'Branch is integrated' &&
    useStore.getState().notifications.autoRuns
  )
    return
  void notifyUser('merged', {
    heading: 'Merged',
    message: job.request.sourceBranch + ' → ' + job.request.destinationBranch,
    kind: 'info',
  })
}

function patchCleanup(id: string, update: Partial<CleanupJob>) {
  useStore.setState((s) => ({
    workspaceSettings: {
      ...s.workspaceSettings,
      mergeCleanupJobs: cleanupJobs().map((j) => (j.id === id ? { ...j, ...update } : j)),
    },
  }))
}

export function handledCleanup(id: string) {
  patchCleanup(id, { handled: true })
}

/** Only confirmed integration and a finished merge turn can offer cleanup. */
export async function readyCleanup(job: CleanupJob) {
  const s = useStore.getState()
  const project = projectOf(job.projectId)
  if (!project) return false
  const record = s.sessionRecords.find((r) => r.id === job.sessionId)
  const session = s.sessions[job.sessionId]
  if (!record && !session) {
    // A partial restoration may already have retired the destination's merge session.
    return (await mergeCleanupPreview(project, job.request).catch(() => null))?.retry ?? false
  }
  // Background work, such as a dev server, outlives the merge: Git's outcome below decides.
  if (
    !waitingOnBackground(session) &&
    reviewerBusy(session, session?.running ?? (record ? sessionLive(record) : false))
  )
    return false
  if (job.auto) {
    const run = cleanupRun(job)
    if (!run || run.status !== 'done') return false
  }
  const result = await mergeOutcome(project, job.request)
  return result === 'merged' || result === 'alreadyIntegrated'
}

/** Clear the source worktree's Chat once Git and the merge agent confirm completion. */
export async function completeMergeChat(job: CleanupJob) {
  if (!(await readyCleanup(job))) return false
  // A newer merge or a dismissed prompt may have replaced this job during the Git read.
  const current = cleanupJobs().find((j) => j.id === job.id && !j.handled)
  if (!current) return false
  if (current.chatCleared || !mergeEndsTask(job.request)) return true
  const state = projectStateOf(job.projectId)
  if (!state) return false
  const task = sourceChat(job)
  // Unattached Git worktrees have no Chat workspace, but still support merge cleanup.
  if (task === undefined) return true
  // The project folder's conversation is saved to Chat history first.
  const chatId =
    task === LEAD_HOME_TASK ? await saveProjectChat(job.projectId, `merge-${job.id}`) : undefined
  const refreshed = cleanupJobs().find((j) => j.id === job.id && !j.handled)
  if (!refreshed) return false
  if (refreshed.chatCleared) return true
  const latest = projectStateOf(job.projectId)
  if (!latest) return false
  const now = Date.now()
  const simple = workspaceOf(latest, task).simple ?? { startedMs: now, log: [] }
  useStore.getState().patchTask(job.projectId, task, {
    simple: {
      ...clearedSimple(simple, useStore.getState().sessions, now),
      ...(chatId && { chatId }),
    },
  })
  patchCleanup(job.id, { chatCleared: true })
  return true
}

/**
 * The merge into `main` finished the task: stop the merge agent and complete its task context
 * (starting a fresh lead for the project folder or an older per-worktree team, and marking a
 * worktree's settled work finished on the project team even after deletion). False or a rejection
 * means it should be retried.
 */
export async function completeTaskContext(job: CleanupJob) {
  if (!mergeEndsTask(job.request)) return true
  const state = projectStateOf(job.projectId)
  if (!state) return false
  const task = sourceChat(job)
  if (task === undefined) return true
  if (useStore.getState().sessions[job.sessionId]?.running)
    await terminalStop(job.sessionId).catch(() => {})
  await completeTeamTask(job.projectId, task, `task-done-${job.id}`, job.startedMs)
  return true
}

/** Try the lead's completion. A job left pending is retried by the cleanup poll. */
export async function settleTaskContext(job: CleanupJob) {
  if (await completeTaskContext(job).catch(() => false))
    patchCleanup(job.id, { contextPending: false })
}

/** The user's cleanup decision is final at once; the lead's fresh start never holds it up. */
export async function finishCleanup(job: CleanupJob) {
  patchCleanup(job.id, { handled: true, contextPending: true })
  await settleTaskContext(job)
}

/** The Chat of a merge source path: a task id, null for the project folder, undefined if none. */
function sourceChatFor(projectId: string, sourcePath: string) {
  const state = projectStateOf(projectId)
  const source = state?.tasks.find((t) => t.worktree === sourcePath)
  if (source) return source.id
  return sourcePath === state?.project?.root ? null : undefined
}

/** The Chat of a job's source: a task, null for the project folder, undefined if it has none. */
function sourceChat(job: CleanupJob) {
  const live = sourceChatFor(job.projectId, job.request.source)
  if (live !== undefined) return live
  const saved = job.task !== undefined ? job.task : cleanupJobs().find((j) => j.id === job.id)?.task
  return saved
}

const OWNERSHIP_MISMATCH = 'the source worktree no longer belongs to the original task'

/** Rejection raised before `mergeCleanup` mutates Git or stops sessions. */
class CleanupNotStartedError extends Error {}

/** Ask, keep or delete, reading the setting and the story board as they are now. */
export async function decideCleanup(job: CleanupJob): Promise<CleanupDecision> {
  const enabled = autoWorktreeCleanupEnabled()
  const unattended = unattendedCleanup(job, enabled)
  const root = projectOf(job.projectId)?.root
  const task = unattended ? job.task : sourceChat(job)
  if (
    unattended &&
    task !== null &&
    job.request.source !== root &&
    task &&
    sourceChatFor(job.projectId, job.request.source) !== task
  )
    return { decided: true, action: 'keep', reason: OWNERSHIP_MISMATCH }
  let linked: OpenStory[] | null = []
  if (task && unattended && job.request.source !== root) {
    const run = cleanupRun(job)
    try {
      linked = openStories(await storyList(job.projectId), task, [job.autoOwnershipId, run?.runId])
    } catch {
      linked = null
    }
  }
  return decideWorktreeCleanup(
    { ...job, task, intoMain: mergeEndsTask(job.request) },
    enabled,
    linked,
    root,
  )
}

/** Carry out a decision Patchbay made itself, then report it. It never prompts or retries. */
export async function settleDecidedCleanup(
  job: CleanupJob,
  decision: Extract<CleanupDecision, { decided: true }>,
) {
  if (!cleanupJobs().some((j) => j.id === job.id && !j.handled)) return
  const branch = job.request.sourceBranch
  let message: string
  if (decision.action === 'keep') message = `Kept worktree ${branch}: ${decision.reason}`
  else {
    const run = cleanupRun(job)
    const spare = [
      job.sessionId,
      run?.sessionId,
      ...(run?.laneSessions ?? []).map((l) => l.sessionId),
    ].filter((id): id is string => !!id)
    try {
      await deleteMergedWork(job, { spare })
      message = `Deleted worktree ${branch}: merged into ${job.request.destinationBranch} with nothing left in it`
    } catch (e) {
      if (e instanceof CleanupNotStartedError) {
        message = `Kept worktree ${branch}: ${e.message}`
      } else {
        const failed = await failedCleanup(job, e)
        message = failed.message
        if (failed.unknown) patchCleanup(job.id, { unverified: String(e) })
      }
    }
  }
  // After the task's completion, so a merge into main doesn't bury the note in a cleared chat.
  await finishCleanup(job)
  await reportWorktreeCleanup(job.projectId, job.id, message)
}

/**
 * What a cleanup that failed partway left behind, as far as Git can tell. `unknown` when the
 * worktrees couldn't be listed, which proves neither that the source was kept nor deleted.
 */
export async function failedCleanup(
  job: CleanupJob,
  error: unknown,
): Promise<{ message: string; unknown: boolean }> {
  const branch = job.request.sourceBranch
  const why = String(error)
  const known = (message: string) => ({ message, unknown: false })
  // Returning the original folder to its branch keeps the source and removes the destination, and
  // its errors already say how far it got.
  const { source } = job.request
  if (source === projectOf(job.projectId)?.root) return known(why)
  const trees = await gitWorktrees(job.projectId).catch(() => undefined)
  if (trees?.some((w) => w.path === source && w.main)) return known(why)
  // A repository always has a worktree, so an empty list is one Git couldn't read.
  if (!trees?.length)
    return {
      message: `Couldn’t confirm whether worktree ${branch} was deleted: ${why}`,
      unknown: true,
    }
  if (trees.some((w) => w.path === source)) return known(`Kept worktree ${branch}: ${why}`)
  const branches = await gitBranches(job.projectId).catch(() => undefined)
  // A repository always has a branch, so an empty list is one Git couldn't read.
  if (!branches?.length)
    return known(`Worktree ${branch} deleted, but cleanup was incomplete: ${why}`)
  return known(
    branches.includes(branch)
      ? `Worktree ${branch} deleted, branch kept: ${why}`
      : `Deleted worktree and branch ${branch}, but cleanup was incomplete: ${why}`,
  )
}

/** Stop offering to check a cleanup whose result is unknown. */
export function dismissUnverified(id: string) {
  patchCleanup(id, { unverified: undefined })
}

/**
 * Read again what an unverified cleanup left behind and report it once known. It only lists
 * worktrees and branches; the deletion is never retried. False while the result is still unknown.
 */
export async function recheckCleanup(job: CleanupJob) {
  const { message, unknown } = await failedCleanup(job, job.unverified)
  if (unknown) return false
  // Dismissed, or replaced by a newer merge, during the read.
  if (!cleanupJobs().some((j) => j.id === job.id && isUnverified(j))) return true
  dismissUnverified(job.id)
  await reportWorktreeCleanup(job.projectId, `${job.id}-recheck`, message)
  return true
}

/** Tell the user now, and the project's lead with its next message. `key` makes the note unique. */
export async function reportWorktreeCleanup(projectId: string, key: string, message: string) {
  useStore.getState().setMessage(message, false, undefined, 'info', undefined, 'teamUpdates')
  const team = projectTeam(projectId)
  if (!team) return
  await controlTeam(team, {
    kind: 'note',
    id: `worktree-cleanup-${key}`.slice(0, 80),
    text: message,
    sessions: [],
  }).catch(() => {})
}

/** `onlyIfUnused` refuses, before stopping anything, a worktree something else is using. */
export async function deleteMergedWork(job: CleanupJob, onlyIfUnused?: { spare: string[] }) {
  let chat: string | null | undefined
  let cleaned = false
  try {
    const project = projectOf(job.projectId)
    if (!project) throw new CleanupNotStartedError('Project is no longer open')
    if (
      onlyIfUnused &&
      (!job.task || sourceChatFor(job.projectId, job.request.source) !== job.task)
    )
      throw new CleanupNotStartedError(OWNERSHIP_MISMATCH)
    // Read and persist before deletion: the deleted worktree's task is about to disappear.
    chat = sourceChat(job)
    if (chat !== undefined && job.task === undefined) patchCleanup(job.id, { task: chat })
    const cleared = await mergeCleanup(project, job.request, onlyIfUnused)
    cleaned = true
    if (cleared === false)
      useStore
        .getState()
        .setMessage(
          'Merged work cleaned up, but its sessions could not be cleared from Sessions.',
          undefined,
          undefined,
          'warning',
        )
    if (chat !== undefined) await forgetTeamChat(job.projectId, chat)
  } finally {
    refreshMainWorktree(job.projectId)
    await refreshTasks(job.projectId).catch(() => {})
    // A later cleanup step can fail after the worktree went, and its task and team went with it.
    if (
      !cleaned &&
      chat &&
      projectOf(job.projectId) &&
      !projectStateOf(job.projectId)?.tasks.some((t) => t.id === chat)
    )
      await forgetTeamChat(job.projectId, chat)
    await reconcileFreshSessions().catch(() => {})
    await requestGitRefresh(job.projectId).catch(() => {})
    // The merged branch is gone; so are its findings, whichever view is open.
    await reviewPrune(job.projectId).catch(() => {})
  }
}
