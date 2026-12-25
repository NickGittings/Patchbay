import { projectOf, projectStateOf, useStore, workspaceOf } from '../store'
import {
  TASK_ROOT_SCOPE,
  sessionId,
  type AgentRoles,
  type DeviceManifest,
  type SessionRecord,
} from '../types'
import { agentDevices, planTerminals } from './plan'
import { ownModel, presetLabel, recordedModel, withModel } from './agentModels'
import { simpleKey, useSimpleUi } from './simpleUi'
import { reconcileFreshSessions, startTerminal } from './sessions'
import {
  ChatConnectionError,
  initializeTeam,
  newLead,
  requireTeamPreset,
  teamFor,
  type ChatTeam,
} from './chatTeams'
import { ProviderSetupRequired } from './providerAuth'
import { selectChatAgent } from './agentChats'
import { logSimple } from './simpleActions'

export function defaultChatPreset(
  devices: DeviceManifest[],
  roles: AgentRoles,
  configured: unknown,
) {
  const agents = agentDevices(devices)
  if (typeof configured === 'string' && configured) return agents.find((a) => a.id === configured)
  return agents.find((a) => a.id === roles.implement?.[0]) ?? agents[0]
}

/**
 * The agent the composer's picker names: the recipient, else the team's lead (whose record may
 * have been forgotten; the next message rebuilds it from this preset), else the default preset.
 */
export function pickerAgent(
  recipient: SessionRecord | undefined,
  team: ChatTeam | undefined,
  devices: DeviceManifest[],
  fallback: DeviceManifest | undefined,
) {
  const joined = (name: string, model: string | undefined) =>
    [name, model].filter(Boolean).join(' · ')
  if (recipient) {
    const { name, device } = recipient.metadata
    const model = recordedModel(recipient.metadata)
    return { presetId: device ?? fallback?.id, model, label: joined(name, model) }
  }
  if (team) {
    const lead = team.lead.preset
    const presetId = lead.device ?? lead.id
    const device = devices.find((d) => d.id === presetId)
    const model = lead.model ?? (device && ownModel(device))
    return { presetId, model, label: joined(lead.name, model) }
  }
  return {
    presetId: fallback?.id,
    model: undefined,
    label: fallback ? presetLabel(fallback, 'chat') : 'Unavailable',
  }
}

export function chatPreset(projectId: string, task: string | null) {
  const s = useStore.getState()
  const chosen = useSimpleUi.getState().worktrees[simpleKey(projectId, task)]?.chatPreset
  return defaultChatPreset(s.devices, s.agentRoles, chosen ?? s.workspaceSettings.chatAgent)
}

function rollbackTerminal(projectId: string, task: string | null, terminalId: string) {
  const current = projectStateOf(projectId)
  if (!current) return
  const { rootTerminals } = workspaceOf(current, task)
  if (rootTerminals.some((t) => t.id === terminalId))
    useStore.getState().patchTask(projectId, task, {
      rootTerminals: rootTerminals.filter((t) => t.id !== terminalId),
    })
}

const launches = new Map<string, Promise<import('../types').SessionRecord>>()
/** One startup per worktree; callers own message delivery and navigation checks. */
export function startChatAgent(
  projectId: string,
  task: string | null,
  /** The model matched to a backup, used while Chat has none chosen for the preset. */
  backupModel?: string,
) {
  const key = simpleKey(projectId, task)
  const existing = launches.get(key)
  if (existing) return existing
  const launch = launchChatAgent(projectId, task, backupModel).finally(() => launches.delete(key))
  launches.set(key, launch)
  return launch
}
async function launchChatAgent(projectId: string, task: string | null, backupModel?: string) {
  if (teamFor(projectId, task))
    throw new Error(
      'Reconnect the existing lead before starting another agent. Your draft was kept.',
    )
  const s = useStore.getState()
  const preset = chatPreset(projectId, task)
  if (!preset) throw new Error('Choose an available Chat agent in Settings → Agent roles.')
  const base = planTerminals(s.devices).find((t) => t.id === preset.id)!
  const terminal = {
    ...withModel({ ...base, ...(backupModel ? { backupModel } : {}) }, 'chat'),
    id: `chat-${crypto.randomUUID()}`,
  }
  const project = projectStateOf(projectId)
  const mapped = projectOf(projectId)
  if (!project || !mapped)
    throw new Error('The project is no longer available. Your draft was kept.')
  try {
    await requireTeamPreset(terminal, mapped, task)
  } catch (error) {
    throw new ChatConnectionError(
      error instanceof ProviderSetupRequired ? 'authentication' : 'configuration',
      String(error),
    )
  }
  const latestProject = projectStateOf(projectId)
  if (!latestProject) throw new Error('The project is no longer available. Your draft was kept.')
  const workspace = workspaceOf(latestProject, task)
  useStore.getState().patchTask(projectId, task, {
    rootTerminals: [...workspace.rootTerminals, terminal],
  })
  const sid = sessionId(TASK_ROOT_SCOPE, terminal.id, task, projectId)
  let started = false
  let record: SessionRecord | undefined
  try {
    started = !!(await startTerminal(TASK_ROOT_SCOPE, terminal.id, task, projectId, {
      purpose: 'chat',
    }))
    await reconcileFreshSessions()
    record = useStore.getState().sessionRecords.find((r) => r.id === sid)
    if (!record || !useStore.getState().sessions[sid]?.running)
      throw new Error(
        started
          ? 'The agent started but could not be confirmed running. Your draft was kept. Check its terminal before retrying.'
          : 'The agent did not start. Your draft was kept.',
      )
  } catch (error) {
    // A failed refresh cannot undo a successful spawn. Keep its tile and reconnect on retry.
    if (started && projectStateOf(projectId)) selectChatAgent(projectId, task, sid)
    else rollbackTerminal(projectId, task, terminal.id)
    throw error
  }
  // Keep a successfully launched session available even if coordination is unavailable.
  selectChatAgent(projectId, task, sid)
  try {
    await initializeTeam(projectId, task, record)
  } catch (error) {
    logSimple(projectId, task, {
      kind: 'action',
      action: 'selectAgent',
      stage: 'build',
      sessionId: sid,
      text: `Coordination unavailable: ${String(error)}. Continuing locally with this agent.`,
    })
  }
  logSimple(projectId, task, {
    kind: 'action',
    action: 'selectAgent',
    stage: 'build',
    sessionId: sid,
    text: `Lead: ${record.metadata.name}.`,
  })
  return record
}

/** A user's choice of agent: holds the worktree's composer until the change is queued. */
export async function changeChatAgent(
  projectId: string,
  task: string | null,
  presetId: string,
  /** The model matched to a backup, used while Chat has none chosen for the preset. */
  backupModel?: string,
) {
  const key = simpleKey(projectId, task)
  useSimpleUi.getState().patch(key, { pendingAction: true })
  try {
    await switchChatAgent(projectId, task, presetId, backupModel)
  } finally {
    useSimpleUi.getState().patch(key, { pendingAction: false })
  }
}

export async function switchChatAgent(
  projectId: string,
  task: string | null,
  presetId: string,
  backupModel?: string,
) {
  const preset = planTerminals(useStore.getState().devices).find((p) => p.id === presetId)
  if (!preset) throw new Error('This agent preset is no longer available.')
  const team = teamFor(projectId, task)
  // An agent chatting without a team (coordination couldn't start, or waits for a project-folder
  // Auto run) is replaced like a first start: a fresh agent of the chosen preset becomes the
  // recipient, and coordination starts with it where it can.
  if (!team) {
    useSimpleUi.getState().patch(simpleKey(projectId, task), { chatPreset: presetId })
    await startChatAgent(projectId, task, backupModel)
    return
  }
  const terminal = {
    ...withModel({ ...preset, ...(backupModel ? { backupModel } : {}) }, 'chat'),
    id: `chat-${crypto.randomUUID()}`,
  }
  const project = projectStateOf(projectId)
  if (!project) throw new Error('The project is no longer available. Your draft was kept.')
  const workspace = workspaceOf(project, task)
  useStore.getState().patchTask(projectId, task, {
    rootTerminals: [...workspace.rootTerminals, terminal],
  })
  try {
    await newLead(team, terminal)
  } catch (error) {
    rollbackTerminal(projectId, task, terminal.id)
    throw error
  }
}
