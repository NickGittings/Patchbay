import {
  BUILD_CANCELLED,
  BUILD_UNCERTAIN,
  BUILDER_WORKING,
  preparingBuilds,
  type BuildStatus,
} from './buildTransition'
import { agentGoal } from './untrusted'
import { requireDeviceAuth } from './providerAuth'
import { createProviderRun, findProviderRun, providerRuns, startProviderJob } from './orchestration'
import { roleDevice, roleDevices } from './agentRoles'
import { findStory, startedStatus, updateStory } from './stories'
import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import {
  TASK_ROOT_SCOPE,
  plannerSessionId,
  sessionId,
  type DeviceManifest,
  type Takeover,
} from '../types'
import { buildControl, planRead, proposalApply, proposalRead, finishPlanning } from './ipc'
import { agentDevices, plannerDevice } from './plan'
import { savePlanDraft } from './planDrafts'
import { startTerminal } from './sessions'
import { refuseWhileAutoRuns } from './workBlocker'
import { refreshTasks } from './tasks'

const BUILD_DISPATCH = 'patchbay.buildDispatch'
const projectAuto = (projectId: string, task: string | null) => {
  const state = projectStateOf(projectId)
  return state ? workspaceOf(state, task).auto : undefined
}

export type HandoffTarget = {
  projectId: string
  task: string | null
  /** Auto's saved Fix conversation choice; other fixes read the setting. */
  continueReview?: boolean
  autoRunId?: string
  providerRunId?: string
  /** Set when the agent takes over from one that ran out of usage. */
  takeover?: Takeover
  /** The chat team that owns this worktree. Its lead coordinates workers, so one agent starts. */
  chatTeam?: string
}

/**
 * Accept the target worktree's own plan and assignments, then launch its implementation agent.
 * Provider order is an explicit preset, the global implement role, then its planner.
 */
async function handoffPlannerPlan(
  plannerId: string,
  auto?: import('../types').AutoBrief,
  deviceId?: string,
  presentation: 'stay' | 'follow' = 'follow',
  target?: HandoffTarget,
  workerIds?: string[],
  agentOverride?: DeviceManifest,
) {
  const approvedMs = Date.now()
  const initial = useStore.getState()
  const projectId = target?.projectId ?? initial.project?.id
  if (!projectId) throw new Error('Open a project first')
  const state = projectStateOf(projectId)
  if (!state) throw new Error('Open a project first')
  const task = target ? target.task : initial.activeTask
  const workspace = workspaceOf(state, task)
  const reserved = target?.autoRunId ? workspace.auto?.handoffPlanner : undefined
  const sid = reserved?.sessionId ?? plannerSessionId(plannerId, projectId, task)
  const generation = reserved
    ? reserved.generation
    : (initial.sessions[sid]?.generation ??
      initial.sessionRecords.find((r) => r.id === sid)?.snapshot?.generation)
  // Older saved runs have a stable worktree lease but no dedicated Build request.
  let buildRequest = target?.autoRunId
    ? (workspace.auto?.buildRequest ?? `build-${workspace.auto?.ownershipId ?? target.autoRunId}`)
    : undefined
  const story = workspace.planStoryTerminal === plannerId ? workspace.planStory : null
  const baseDevice =
    agentOverride ??
    ((deviceId && agentDevices(initial.devices).find((d) => d.id === deviceId)) ||
      roleDevice(
        initial.devices,
        initial.agentRoles,
        'implement',
        plannerDevice(initial.devices, plannerId),
      ))
  const device = {
    ...baseDevice,
    ...target?.takeover,
  }
  if (target?.takeover?.backupModel) delete device.modelOverride
  const current = () => {
    const s = useStore.getState()
    if (!target && (s.project?.id !== projectId || s.activeTask !== task))
      throw new Error('The task changed. Choose Implement in the task you want to work on.')
    if (!auto) refuseWhileAutoRuns(projectId, task)
    const state = projectStateOf(projectId, s)
    if (!state) throw new Error('Open the project first')
    if (target?.autoRunId) {
      const run = workspaceOf(state, task).auto
      if (run?.runId !== target.autoRunId || run.status !== 'running' || run.stage !== 'implement')
        throw new Error('Auto no longer owns this Build')
    }
    return state
  }
  const markStoryBuilding = async (approvedStory = story) => {
    const story = approvedStory
    if (story) {
      try {
        const item = await findStory(projectId, story)
        const patch = startedStatus(item, 'building')
        const link = task && item.task !== task
        if (link || patch.status)
          await updateStory(projectId, story, { ...patch, ...(link ? { task } : {}) })
        const state = projectStateOf(projectId)
        const planned = state && workspaceOf(state, task)
        if (planned?.planStory === story && planned.planStoryTerminal === plannerId)
          useStore
            .getState()
            .patchTask(projectId, task, { planStory: null, planStoryTerminal: null })
      } catch (e) {
        useStore
          .getState()
          .setMessage(
            `Implementation started, but its story could not be updated: ${String(e)}`,
            undefined,
            undefined,
            'error',
          )
      }
    }
  }
  current()
  const key = BUILD_DISPATCH + JSON.stringify([projectId, task])
  let outstanding = globalThis.localStorage?.getItem(key)
  const clear = (id: string) => {
    if (globalThis.localStorage?.getItem(key) === id) globalThis.localStorage.removeItem(key)
    if (outstanding === id) outstanding = null
  }
  /**
   * Give Auto a new request once its last one is known never to deliver, or its Builder is gone.
   * The run records it before dispatch, so Stop and a restart still find it.
   */
  const renewRequest = () => {
    const run = target?.autoRunId ? projectAuto(projectId, task) : undefined
    if (!run || run.runId !== target?.autoRunId) return
    const next = crypto.randomUUID()
    buildRequest = next
    useStore.getState().patchTask(projectId, task, { auto: { ...run, buildRequest: next } })
  }
  const inspect = (attempt: BuildStatus, reason?: string): never => {
    const prepared = attempt.state === 'prepared'
    const message =
      reason ??
      (prepared
        ? 'Build preparation is still reserved. Cancel it before trying again.'
        : `${BUILD_UNCERTAIN}. Inspect the original Builder (${attempt.destination}).`)
    useStore.getState().setMessage(
      message,
      true,
      {
        label: prepared ? 'Cancel preparation' : 'Inspect Builder',
        projectId,
        run: () => {
          if (prepared) {
            void buildControl(projectId, task, { kind: 'release', requestId: attempt.requestId })
              .then((result) => {
                if (result?.state === 'failedBeforeDelivery') {
                  clear(attempt.requestId)
                  useStore.getState().setMessage('Preparation cancelled')
                } else
                  useStore.getState().setMessage('Build may have started. Inspect the Builder.')
              })
              .catch((e) =>
                useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
              )
          } else
            void import('./attention').then(({ revealTerminal }) =>
              revealTerminal({ sid: attempt.destination, componentId: TASK_ROOT_SCOPE, task }),
            )
        },
      },
      'error',
    )
    throw new Error(
      reason ??
        `${BUILD_UNCERTAIN}. ${prepared ? 'Cancel the pending preparation.' : 'Inspect the original Builder.'}`,
    )
  }
  const latest = await buildControl(projectId, task, { kind: 'inspect' })
  current()
  if (outstanding && latest?.requestId !== outstanding) {
    const prior = latest
      ? await buildControl(projectId, task, { kind: 'inspect', requestId: outstanding })
      : null
    current()
    if (prior) {
      if (prior.state === 'failedBeforeDelivery' || prior.launchConfirmed) clear(outstanding)
      else inspect(prior)
    } else {
      const missing = outstanding
      useStore.getState().setMessage(
        `${BUILD_UNCERTAIN}. Missing original receipt. Inspect Build before trying again.`,
        true,
        {
          label: 'Clear warning',
          projectId,
          run: () => {
            clear(missing)
            useStore.getState().setMessage('Build warning cleared')
          },
        },
        'error',
      )
      throw new Error(`${BUILD_UNCERTAIN}. Missing original receipt. Inspect Build.`)
    }
  }
  if (latest?.state === 'failedBeforeDelivery') clear(latest.requestId)
  else if (latest) {
    if (!latest.launchConfirmed) inspect(latest)
    // Only a launch this window or Auto is still waiting for: any other click builds the plan
    // on screen. A Builder closed or resumed since is no longer this request's to adopt.
    if (latest.current && (buildRequest ?? outstanding) === latest.requestId) {
      await markStoryBuilding(latest.story)
      clear(latest.requestId)
      if (presentation === 'follow') {
        useStore.getState().setView('implementation')
        useStore.getState().showBuildTab(latest.destination, 'agents')
      }
      return {
        sessionId: latest.destination,
        requestId: latest.requestId,
        implementationRun: undefined,
      }
    }
    // One left at its prompt stays open beside the new Builder. The service also refuses a
    // running Builder that already has this exact plan.
    if (latest.working) inspect(latest, `${BUILDER_WORKING}. Wait for it to finish or stop it.`)
    clear(latest.requestId)
  }
  if (buildRequest && !target?.providerRunId) {
    const own =
      latest && latest.requestId !== buildRequest
        ? await buildControl(projectId, task, { kind: 'inspect', requestId: buildRequest })
        : latest
    current()
    if (own) {
      const settled = own.state === 'failedBeforeDelivery' || (own.launchConfirmed && !own.current)
      if (!settled) inspect(own)
      renewRequest()
    }
    const request = buildRequest
    // Older Auto launches may have a record without a receipt.
    const previous = useStore
      .getState()
      .sessionRecords.find(
        (r) =>
          r.metadata.projectId === projectId &&
          (r.metadata.task ?? null) === task &&
          r.metadata.componentId === TASK_ROOT_SCOPE &&
          r.requestIds?.includes(request),
      )
    if (previous) {
      if (!previous.snapshot || previous.requestIds?.at(-1) !== buildRequest)
        throw new Error(`${BUILD_UNCERTAIN}. Inspect the original Builder.`)
      current()
      await markStoryBuilding()
      return { sessionId: previous.id, requestId: buildRequest, implementationRun: undefined }
    }
  }
  const authWorkers = workerIds
    ? agentDevices(initial.devices).filter((d) => workerIds.includes(d.id))
    : auto || target?.chatTeam
      ? []
      : roleDevices(initial.devices, initial.agentRoles, 'worker')
  for (const provider of [device, ...authWorkers])
    await requireDeviceAuth(provider, projectId, task)
  current()
  await savePlanDraft(projectId, task)
  const proposal = await proposalRead(projectId, task ?? undefined)
  current()
  if (proposal) {
    const project = projectOf(projectId)
    if (!project) throw new Error('Open the project first')
    const ids = await proposalApply(project, task ?? undefined, proposal, task ?? undefined)
    current()
    useStore.getState().patchTask(projectId, task, {
      highlighted: ids,
      implementationComponents: ids.map((id) => ({ id, visible: true })),
    })
    await refreshTasks(projectId)
  }
  const plan = await planRead(projectId, task ?? undefined)
  if (!plan.text.trim())
    throw new Error(
      'No plan received yet. Ask the planner to finish its plan. Claude’s native plans require the Claude integration in Settings → Agent providers.',
    )
  const s = current()
  // A running agent cannot receive a new startup briefing. Keep previous work
  // available and create a fresh session for this accepted plan.
  const workers = workerIds
    ? workerIds.map((id) => {
        const found = agentDevices(initial.devices).find((d) => d.id === id)
        if (!found) throw new Error(`Sub-builder preset ${id} is not installed`)
        return found
      })
    : auto || target?.chatTeam
      ? []
      : roleDevices(initial.devices, useStore.getState().agentRoles, 'worker')
  const build = { planner: sid, generation, approvedMs, plan, manual: !auto }
  let launched: { sessionId: string; requestId?: string; implementationRun?: string }
  if (workers.length) {
    const project = projectOf(projectId)
    if (!project) throw new Error('Open the project first')
    const work = task === s.activeTask ? s : s.taskWorkspaces[task ?? '']
    const goal = auto ? agentGoal(auto) : plan.text
    const existing = (
      target?.providerRunId
        ? [await findProviderRun(projectId, target.providerRunId)]
        : await providerRuns(projectId)
    ).find(
      (r) =>
        r?.kind === 'implementation' &&
        !r.chatTeam &&
        r.task === task &&
        r.goal === goal &&
        (target?.providerRunId ? r.id === target.providerRunId : !auto) &&
        !['stopped', 'complete'].includes(r.state),
    )
    current()
    const run =
      existing ??
      (await createProviderRun(
        project,
        'implementation',
        goal,
        work?.highlighted ?? [],
        task,
        workers,
        device,
        target?.providerRunId,
        ...(auto?.autonomous ? [auto] : []),
      ))
    current()
    if (!run.coordinator?.sessionId) {
      await finishPlanning(projectId, task, build)
      current()
    }
    const started = run.coordinator?.sessionId
      ? run
      : await startProviderJob(project, run.id, run.coordinator!.id)
    if (!started.coordinator?.sessionId)
      throw new Error(started.error ?? 'Builder launch unconfirmed')
    launched = {
      sessionId: started.coordinator.sessionId,
      requestId: started.coordinator.requestId,
      implementationRun: run.id,
    }
  } else {
    const terminalId = useStore.getState().addRootTerminal(device, target, 'implement')
    const requestId = buildRequest ?? crypto.randomUUID()
    const destination = sessionId(TASK_ROOT_SCOPE, terminalId, task, projectId)
    preparingBuilds.set(destination, { projectId, task, requestId })
    let dispatched = false
    try {
      await buildControl(projectId, task, { kind: 'reserve', requestId, terminalId, build, story })
      dispatched = true
      globalThis.localStorage?.setItem(key, requestId)
      current()
      await startTerminal(TASK_ROOT_SCOPE, terminalId, task, projectId, {
        kickoff: { kind: 'implementPlan' },
        build,
        beforeBuild: current,
        buildRequest: requestId,
        auto,
        ...(target?.takeover ? { takeover: target.takeover } : {}),
        chatTeam: target?.chatTeam,
      })
    } catch (e) {
      if (dispatched) {
        const status = await buildControl(projectId, task, { kind: 'release', requestId }).catch(
          () => {
            throw new Error(`${BUILD_UNCERTAIN}. Inspect the original Builder.`)
          },
        )
        if (status && status.state !== 'failedBeforeDelivery') inspect(status)
        if (!status) throw new Error(`${BUILD_UNCERTAIN}. Missing original receipt.`)
        clear(requestId)
      }
      if (String(e).includes(BUILD_UNCERTAIN)) throw e
      // Its tile was closed before anything was reserved. Resume needs an uncancelled request.
      if (String(e).includes(BUILD_CANCELLED)) renewRequest()
      // Leave nothing behind for a build that didn't start.
      const failed = useStore.getState()
      if (target) failed.removeTaskTerminal(TASK_ROOT_SCOPE, terminalId, target)
      else if (failed.project?.id === projectId && failed.activeTask === task)
        failed.removeTaskTerminal(TASK_ROOT_SCOPE, terminalId)
      throw e
    } finally {
      preparingBuilds.delete(destination)
    }
    clear(requestId)
    launched = { sessionId: destination, requestId }
  }
  await markStoryBuilding()
  // The agent is running now, so a later switch away only skips the view change; its caller
  // still learns the session it has to track, and the launch request that started its run.
  const after = useStore.getState()
  if (after.project?.id === projectId && after.activeTask === task && presentation === 'follow') {
    after.setView('implementation')
    // A coordinated Builder's session may not be listed yet, but it is an agent.
    after.showBuildTab(launched.sessionId, 'agents')
  }
  return launched
}

const handingOff = new Set<string>()
/** Serialize acceptance within each planning scope, including manual Auto approvals. */
export async function implementPlannerPlan(
  plannerId: string,
  auto?: import('../types').AutoBrief,
  deviceId?: string,
  presentation: 'stay' | 'follow' = 'follow',
  target?: HandoffTarget,
  workerIds?: string[],
  agentOverride?: DeviceManifest,
) {
  const projectId = target?.projectId ?? useStore.getState().project?.id
  if (!projectId) throw new Error('Open a project first')
  const key = JSON.stringify([projectId, target ? target.task : useStore.getState().activeTask])
  if (handingOff.has(key)) throw new Error('This plan is already being implemented')
  handingOff.add(key)
  try {
    return await handoffPlannerPlan(
      plannerId,
      auto,
      deviceId,
      presentation,
      target,
      workerIds,
      agentOverride,
    )
  } finally {
    handingOff.delete(key)
  }
}
