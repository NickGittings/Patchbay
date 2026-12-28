import { continuingRun, transferring } from './mainWindow'
import { chatRevisions } from './chatRevisions'
import {
  refreshChatTeams,
  routeCompletedTaskResults,
  useChatTeams,
  controlTeam,
  teamFor,
  requireTeamPreset,
} from './chatTeams'
import { requireProviderAuth, ProviderSetupRequired } from './providerAuth'
import { waitForSetup } from './worktreeSetup'
import { invoke } from '@tauri-apps/api/core'
import { projectOf, projectStateOf, useStore } from '../store'
import type { DeviceManifest, Project, TerminalSpec } from '../types'
import { orchestrationDamage } from './ipc'
import { autoRuns } from './autoState'
import { withModel } from './agentModels'
import { agentTerminal } from './plan'
import { retireFinishedReviewers } from './reviewRetire'
import { listenForTerminals, reconcileFreshSessions } from './sessions'

/** Mirrors `orchestration::DRIVEN_ELSEWHERE`: another Patchbay process coordinates the project. */
export const DRIVEN_ELSEWHERE =
  'Another Patchbay is coordinating this project. Continue there, or close the project there first.'

export type JobState =
  'pending' | 'launching' | 'running' | 'complete' | 'failed' | 'integrating' | 'integrated'
export interface ScanReport {
  references: string[]
  findings: string
  uncertainties: string
  suggestedWork: string
}
export interface ProviderJob {
  resultKind?: 'report' | 'code' | 'task'
  sharedWorktree?: boolean
  id: string
  preset: string
  terminal: TerminalSpec
  state: JobState
  requestId: string
  sessionId: string | null
  error: string | null
  report: ScanReport | null
  instructions: string
  components: string[]
  dependencies: string[]
  task: string | null
  base: string | null
  commit: string | null
  summary: string | null
  outputs?: string[]
  reportedMs?: number | null
  /** A failed chat assignment the user discarded or the lead closed. */
  discarded?: boolean
  /** A chat assignment the user stopped from the Agents canvas. */
  stopped?: boolean
  integratedHead: string | null
}
export interface ProviderRun {
  chatTeam?: string | null
  auto?: import('../types').AutoBrief
  id: string
  projectId: string
  task: string | null
  kind: 'scan' | 'implementation'
  state: 'running' | 'paused' | 'stopped' | 'complete'
  goal: string
  components: string[]
  target: string
  branch: string
  sourceRevision: string
  integratedHead: string
  jobs: ProviderJob[]
  coordinator: ProviderJob | null
  workers: TerminalSpec[]
  sealed: boolean
  acceptedPartial: boolean
  /** A planner started with this scan's findings; absent in runs from older builds. */
  planned?: boolean
  error: string | null
}
export type ProviderControl =
  | { kind: 'pause' | 'resume' | 'stop' | 'continueScan' }
  | { kind: 'retry'; job: string; terminal?: TerminalSpec }
  | { kind: 'continueJob'; job: string; requestId: string }
/** Whether a job of `run` still needs a retry, which keeps core from resuming the run. */
export const hasFailedJob = (run: Pick<ProviderRun, 'coordinator' | 'jobs'>) =>
  [run.coordinator, ...run.jobs].some((job) => job?.state === 'failed')
export const providerRuns = (projectId: string) =>
  invoke<ProviderRun[]>('provider_runs', { projectId })
export async function findProviderRun(projectId: string, id: string, live?: ProviderRun[]) {
  return (
    (live ?? (await providerRuns(projectId))).find((r) => r.id === id) ??
    (await invoke<ProviderRun | null>('provider_run_read', { projectId, id })) ??
    undefined
  )
}
export const controlProviderRun = (projectId: string, id: string, control: ProviderControl) =>
  invoke<ProviderRun>('provider_run_control', { projectId, id, control })
export const startProviderJob = async (
  project: Project,
  id: string,
  job: string,
  known?: ProviderRun,
) => {
  const run = known ?? (await findProviderRun(project.projectId!, id))
  const target = [run?.coordinator, ...(run?.jobs ?? [])].find((j) => j?.id === job)
  if (target) {
    try {
      if (run?.chatTeam) await requireTeamPreset(target.terminal, project, run.task)
      else await requireProviderAuth({ terminal: target.terminal, project, task: run?.task })
    } catch (e) {
      if (run?.chatTeam) {
        const team =
          useChatTeams.getState().teams[project.projectId!]?.find((t) => t.id === run.chatTeam) ??
          teamFor(project.projectId!, run.task)
        if (team) await controlTeam(team, { kind: 'block', reason: String(e) })
      } else if (e instanceof ProviderSetupRequired)
        await controlProviderRun(project.projectId!, id, { kind: 'pause' })
      throw e
    }
  }
  return invoke<ProviderRun>('provider_job_start', {
    projectId: project.projectId,
    project,
    id,
    job,
  }).catch(async (e) => {
    if (
      run?.chatTeam &&
      !String(e).includes('Waiting for coordination') &&
      !String(e).includes('concurrency limit')
    ) {
      const team =
        useChatTeams.getState().teams[project.projectId!]?.find((t) => t.id === run.chatTeam) ??
        teamFor(project.projectId!, run.task)
      if (team) await controlTeam(team, { kind: 'block', reason: String(e) })
    }
    throw e
  })
}
export async function createProviderRun(
  project: Project,
  kind: ProviderRun['kind'],
  goal: string,
  components: string[],
  task: string | null,
  devices: DeviceManifest[],
  coordinator?: DeviceManifest,
  id: string = crypto.randomUUID(),
  auto?: import('../types').AutoBrief,
) {
  for (const device of [...devices, ...(coordinator ? [coordinator] : [])])
    await requireProviderAuth({ terminal: device, project, task })
  if (kind === 'implementation') await waitForSetup(project.projectId!, task)
  await listenForTerminals()
  return invoke<ProviderRun>('provider_run_create', {
    projectId: project.projectId,
    project,
    draft: {
      ...(auto ? { auto } : {}),
      id,
      kind,
      goal,
      components,
      task,
      presets: devices.map((d) => agentTerminal(withModel(d, kind === 'scan' ? 'scan' : 'worker'))),
      coordinator: coordinator ? agentTerminal(withModel(coordinator, 'implement')) : null,
    },
  })
}
/**
 * What differs from the goal and components a scan investigated, or '' when nothing does or a
 * planner already has its findings: accepting that plan changes the scope on purpose.
 */
export function scanDrift(
  run: ProviderRun,
  goal: string,
  components: string[],
  nameOf: (id: string) => string,
): string {
  if (run.planned) return ''
  const scanned = new Set(run.components)
  const current = new Set(components)
  const names = (ids: Set<string>, except: Set<string>) =>
    [...ids]
      .filter((id) => !except.has(id))
      .map(nameOf)
      .join(', ')
  const added = names(current, scanned)
  const removed = names(scanned, current)
  const changes = [
    goal !== run.goal && 'Goal changed since this scan.',
    added && `Components added: ${added}.`,
    removed && `Components removed: ${removed}.`,
  ].filter(Boolean)
  return changes.length
    ? [...changes, 'Start a new scan round, or change them back.'].join(' ')
    : ''
}
/** Only jobs whose prerequisites were integrated can start from the latest target revision. */
export function readyJobs(run: ProviderRun) {
  if (run.state !== 'running') return []
  return [run.coordinator, ...run.jobs].filter(
    (job): job is ProviderJob =>
      !!job &&
      job.state === 'pending' &&
      job.dependencies.every((id) =>
        run.jobs.some(
          (dependency) =>
            dependency.id === id &&
            (dependency.state === 'integrated' ||
              ((dependency.resultKind === 'report' ||
                dependency.resultKind === 'task' ||
                dependency.sharedWorktree) &&
                dependency.state === 'complete' &&
                !!dependency.summary)),
        ),
      ),
  )
}
/** One scheduler per project; the backend reserves each launch before spawning it. */
const driving = new Set<string>()
export async function driveProviderRuns(
  projectId: string,
  polled?: ProviderRun[],
): Promise<ProviderRun[]> {
  if (driving.has(projectId)) return polled ?? providerRuns(projectId)
  driving.add(projectId)
  try {
    let launched = false
    const runs = polled ?? (await providerRuns(projectId))
    if (!polled) {
      chatRevisions.delete(projectId)
      useChatTeams.setState((s) => ({ runs: { ...s.runs, [projectId]: runs } }))
    }
    await routeCompletedTaskResults(projectId, useChatTeams.getState().teams[projectId] ?? [], runs)
    const project = projectOf(projectId)
    if (!project) return runs
    for (const run of runs) {
      const state = projectStateOf(projectId)
      const owner =
        state &&
        autoRuns(state).find(
          ({ run: auto }) => auto.scanRound === run.id || auto.implementationRun === run.id,
        )
      if (owner) {
        const active = useStore.getState()
        const foreground = active.project?.id === projectId && active.activeTask === owner.task
        if (
          !['running', 'waitingOnYou'].includes(owner.run.status) ||
          (!foreground &&
            owner.run.background !== true &&
            owner.run.autonomous !== true &&
            !continuingRun(projectId, owner.run.runId))
        )
          continue
      }
      const team = run.chatTeam
        ? (useChatTeams.getState().teams[projectId]?.find((t) => t.id === run.chatTeam) ??
          teamFor(projectId, run.task))
        : undefined
      if (run.chatTeam && (!team || team.state !== 'running' || team.reset)) continue
      const capacity = team
        ? Math.max(
            0,
            team.limit -
              run.jobs.filter(
                (j) => j.resultKind !== 'task' && ['running', 'launching'].includes(j.state),
              ).length,
          )
        : Infinity
      const ready = readyJobs(run)
      // Task assignments are exempt from the sub-builder concurrency limit.
      const toLaunch = [
        ...ready.filter((j) => j.resultKind === 'task'),
        ...ready.filter((j) => j.resultKind !== 'task').slice(0, capacity),
      ]
      // Start all independent jobs even if one fails; successful findings/work survive.
      if (toLaunch.length) launched = true
      await Promise.allSettled(
        toLaunch.map((job) => startProviderJob(project, run.id, job.id, run)),
      )
    }
    if (!launched) return runs
    await reconcileFreshSessions().catch(() => {})
    const updated = await providerRuns(projectId)
    chatRevisions.delete(projectId)
    useChatTeams.setState((s) => ({ runs: { ...s.runs, [projectId]: updated } }))
    return updated
  } finally {
    driving.delete(projectId)
  }
}
/** Scheduler outlives individual views, so manual builds progress while another view is open. */
const busy = new Set<string>()
export const pollingProject = (id: string) => busy.has(id)
export function watchProviderRuns() {
  let stopped = false

  const tick = () => {
    if (stopped || !useStore.getState().serviceConnected) return
    for (const id of useStore.getState().projectOrder) {
      if (transferring.has(id) || busy.has(id)) continue
      busy.add(id)
      void poll(id).finally(() => busy.delete(id))
    }
  }
  async function poll(id: string) {
    let failed = false
    let elsewhere = false as boolean
    const refused = (error: unknown) => {
      if (String(error).includes(DRIVEN_ELSEWHERE)) elsewhere = true
      else failed = true
    }
    let chatFailed = false
    await refreshChatTeams(id).catch((error) => {
      chatFailed = true
      refused(error)
    })
    if (!elsewhere) {
      const polled = chatFailed ? undefined : (useChatTeams.getState().runs[id] ?? [])
      await driveProviderRuns(id, polled).catch(refused)
    }
    if (elsewhere !== !!useStore.getState().drivenElsewhere[id]) {
      const next = { ...useStore.getState().drivenElsewhere }
      if (elsewhere) next[id] = true
      else delete next[id]
      useStore.setState({ drivenElsewhere: next })
    }
    const damage = failed ? await orchestrationDamage(id).catch(() => undefined) : null
    if (damage !== undefined && (damage || useStore.getState().orchestrationDamage[id])) {
      const next = { ...useStore.getState().orchestrationDamage }
      if (damage) next[id] = damage
      else delete next[id]
      useStore.setState({ orchestrationDamage: next })
    }
    await retireFinishedReviewers(id).catch(() => {})
  }
  const timer = setInterval(() => void tick(), 1500)
  void tick()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}
