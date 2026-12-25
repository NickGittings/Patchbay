import { projectStateOf, useStore } from '../store'
import {
  PLAN_SCOPE,
  plannerChatTask,
  type DeviceManifest,
  type Project,
  type ReviewRequest,
  type SessionRecord,
  type Worktree,
} from '../types'
import { roleDevice } from './agentRoles'
import { sessionTimeMs } from './sessionList'
import { gitWorktrees, reviewFixTask, reviewRead } from './ipc'
import { implementPlannerPlan, type HandoffTarget } from './planHandoff'
import { reviewWorktreeBusy, startMerge, type MergeOptions } from './reviewAgents'
import { MergeNotReady, mergeReadiness } from './reviewGate'
import { fixReviewFindings } from './reviewHandoff'
import { startSimpleReview } from './simpleReview'
import { autoBlocker, refuseWhileAutoRuns } from './workBlocker'
import { recordStageLaunch, type StageLaunch } from './stageRecord'

/** The agent already runs, so a failure to record it never reports the launch as failed. */
const recordQuietly = (launch: StageLaunch) => recordStageLaunch(launch).catch(() => {})

/**
 * The planner whose plan a build of `task` hands off: the newest one that planned for this
 * worktree, else the plan role's preset. The lead's Build and Chat's Build pick it the same way.
 */
export function planningAgent(projectId: string, task: string | null) {
  const { sessionRecords, devices, agentRoles } = useStore.getState()
  return (
    sessionRecords
      .filter(
        (r) =>
          r.metadata.projectId === projectId &&
          r.metadata.componentId === PLAN_SCOPE &&
          !!r.metadata.task &&
          plannerChatTask(r.metadata.task) === task,
      )
      .sort((a, b) => (sessionTimeMs(b) ?? 0) - (sessionTimeMs(a) ?? 0))[0]?.metadata.terminalId ??
    roleDevice(devices, agentRoles, 'plan')?.id
  )
}

/** Build the saved plan from the Plan view. */
export async function launchBuild(
  origin: 'chat' | 'manual',
  planner: string,
  projectId: string,
  task: string | null,
  presentation: 'stay' | 'follow',
  target?: HandoffTarget,
) {
  refuseWhileAutoRuns(projectId, task)
  const launched = await implementPlannerPlan(planner, undefined, undefined, presentation, target)
  await recordQuietly({ projectId, task, origin, action: 'implement', launched: [launched] })
  return launched
}

/** Fix a review's findings in its worktree. */
export async function launchFix(
  origin: 'chat' | 'manual',
  reviewer: SessionRecord,
  presentation: 'stay' | 'follow',
  target?: HandoffTarget,
) {
  // The backend names the reviewed worktree's task, whatever form its path takes.
  refuseWhileAutoRuns(
    reviewer.metadata.projectId,
    target ? target.task : await reviewFixTask(reviewer.id, reviewer.metadata.projectId),
  )
  const fixing = await fixReviewFindings(reviewer, undefined, undefined, presentation, target)
  await recordQuietly({
    projectId: reviewer.metadata.projectId,
    task: fixing.task,
    origin,
    action: 'fix',
    launched: [fixing],
  })
  return fixing
}

/**
 * Review a worktree with the review role's presets, replacing reviewers that settled. Every
 * reviewer that starts is recorded; the others' errors are returned.
 */
export async function launchReview(
  origin: 'chat' | 'manual',
  project: Project,
  /** `undefined` for a worktree without a chat: the review runs, unrecorded. */
  task: string | null | undefined,
  request: ReviewRequest,
  devices: DeviceManifest[],
) {
  refuseWhileAutoRuns(project.projectId!, task)
  const result = await startSimpleReview(project, request, devices, () =>
    refuseWhileAutoRuns(project.projectId!, task),
  )
  if (task === undefined) return result
  await recordQuietly({
    projectId: project.projectId!,
    task,
    origin,
    action: 'review',
    launched: result.started,
    base: request.base,
    round: result.round,
    what: `a review of ${request.branch}`,
  })
  return result
}

/**
 * Whether the review lets `source` merge into `destinationBranch` now (`mergeReadiness`), from the
 * saved findings and the reviewers still running in its worktree.
 */
export async function sourceMergeReadiness(
  projectId: string,
  source: Worktree,
  destinationBranch: string,
) {
  const findings = source.branch ? await reviewRead(projectId, source.branch) : null
  const { sessionRecords, sessions } = useStore.getState()
  return mergeReadiness({
    findings,
    source,
    destination: destinationBranch,
    busy: reviewWorktreeBusy(sessionRecords, sessions, source.path),
  })
}

/**
 * Refuse a merge the review holds back (`MergeNotReady`), unless `force`: the user confirmed
 * Merge anyway, or asked the lead to merge regardless. Returns the reviewed HEAD a passed check
 * pins the merge to (`expectedSourceHead`), so a commit landing before it starts isn't merged
 * unreviewed.
 */
export async function requireMergeReadiness(
  projectId: string,
  source: Worktree,
  destinationBranch: string,
  force = false,
): Promise<string | undefined> {
  if (force) return undefined
  const readiness = await sourceMergeReadiness(projectId, source, destinationBranch)
  if (!readiness.ready) throw new MergeNotReady(readiness)
  return source.head
}

/**
 * Merge from the Review view through the shared preflight. Only a merge that started is
 * recorded; conflicts and uncommitted changes come back for the caller to show. The review gate
 * refuses a merge it holds back unless `force` confirms it.
 */
export async function launchMerge(
  origin: 'chat' | 'manual',
  /** `undefined` for a source worktree without a chat: the merge runs, unrecorded. */
  task: string | null | undefined,
  { force, ...options }: Extract<MergeOptions, { source: unknown }> & { force?: boolean },
) {
  const projectId = options.project.projectId!
  refuseWhileAutoRuns(projectId, task)
  const expectedSourceHead = await requireMergeReadiness(
    projectId,
    options.source,
    options.destinationBranch,
    force,
  )
  // The merge agent works in the destination, which Auto may own too.
  const destination = (await gitWorktrees(projectId)).find(
    (w) => w.branch === options.destinationBranch,
  )
  const check = (target?: Pick<Worktree, 'path'> & Partial<Pick<Worktree, 'main'>>) => {
    const blocker = mergeAutoBlocker(projectId, task, target)
    if (blocker) throw blocker
  }
  check(destination)
  const started = await startMerge({
    ...options,
    expectedSourceHead,
    beforeResolve: () => check(destination),
    beforeLaunch: (request) =>
      check(
        request.destination === destination?.path ? destination : { path: request.destination },
      ),
  })
  if (started.kind === 'started' && task !== undefined)
    await recordQuietly({
      projectId: options.project.projectId!,
      task,
      origin,
      action: 'merge',
      launched: [started],
      request: started.request,
      what: `a merge of ${started.request.sourceBranch} into ${started.request.destinationBranch}`,
    })
  return started
}

/**
 * The task whose worktree this is: `null` for the project folder (git's main worktree), and
 * `undefined` for a worktree Patchbay doesn't know (one created outside it), which has no chat.
 */
export function taskOfWorktree(
  worktree: Pick<Worktree, 'path'> & Partial<Pick<Worktree, 'main'>>,
  projectId = useStore.getState().project?.id,
): string | null | undefined {
  // The launching project's tasks, even if another project's tab is now shown.
  const state = projectId ? projectStateOf(projectId) : undefined
  // The project folder may itself be attached as a task, whose chat is then the task's.
  const task = state?.tasks.find((t) => !t.missing && t.worktree === worktree.path)
  if (task) return task.id
  return worktree.main || worktree.path === state?.project?.root ? null : undefined
}

/** Auto may control the source or the checkout where the merge agent will run. */
export function mergeAutoBlocker(
  projectId: string | undefined,
  source: string | null | undefined,
  destination?: Pick<Worktree, 'path'> & Partial<Pick<Worktree, 'main'>>,
) {
  if (!projectId) return
  return (
    autoBlocker(projectId, source) ??
    (destination && autoBlocker(projectId, taskOfWorktree(destination, projectId)))
  )
}
