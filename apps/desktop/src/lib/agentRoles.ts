import {
  AGENT_ROLES,
  AUTO_AGENT_ROLES,
  type AgentRole,
  type AgentRoles,
  type DeviceManifest,
  type TerminalSpec,
  type WorkspaceDocument,
} from '../types'
import { agentDevices, planTerminals } from './plan'

export const ROLE_LABELS: Record<AgentRole, string> = {
  scan: 'Scan',
  worker: 'Sub-builders',
  plan: 'Plan',
  implement: 'Builder',
  review: 'Review',
  fix: 'Fix',
  merge: 'Merge',
  task: 'Quick tasks',
}

/** Installed presets assigned to `role`, in order; empty when it has none or all are gone. */
export function assigned(devices: DeviceManifest[], roles: AgentRoles, role: AgentRole) {
  const agents = agentDevices(devices)
  return (roles[role] ?? []).flatMap((id) => agents.find((d) => d.id === id) ?? [])
}

/**
 * The preset `role` launches: its assigned one while installed, else the caller's `fallback`
 * (the planner's agent for implement, the reviewer's provider for fix), else the first preset.
 */
export function roleDevice(
  devices: DeviceManifest[],
  roles: AgentRoles,
  role: AgentRole,
  fallback?: DeviceManifest,
): DeviceManifest {
  return assigned(devices, roles, role)[0] ?? fallback ?? agentDevices(devices)[0]
}

/** [`roleDevice`]'s preset as an agent terminal, as planners and job agents launch it. */
export function roleTerminal(
  devices: DeviceManifest[],
  roles: AgentRoles,
  role: AgentRole,
): TerminalSpec | undefined {
  const id = roleDevice(devices, roles, role)?.id
  return planTerminals(devices).find((t) => t.id === id)
}

/** Every reviewer assigned to `role`, else the single preset [`roleDevice`] picks. */
export function roleDevices(
  devices: DeviceManifest[],
  roles: AgentRoles,
  role: AgentRole,
): DeviceManifest[] {
  const all = assigned(devices, roles, role)
  if (role === 'scan' || role === 'worker') return all
  if (all.length) return role === 'review' ? all : all.slice(0, 1)
  const fallback = roleDevice(devices, roles, role)
  return fallback ? [fallback] : []
}

/** Saved preset ids, preserving order and dropping malformed/duplicate entries. */
export function restoredPresetIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === 'string' && !!id))]
    : []
}

/** Known role entries from a saved object, shared by layout and Auto restoration. */
function restoredRoles<T>(
  value: unknown,
  restore: (value: unknown, role: AgentRole) => T | undefined,
): Partial<Record<AgentRole, T>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Partial<Record<AgentRole, T>> = {}
  for (const role of AGENT_ROLES) {
    const valid = restore((value as Record<string, unknown>)[role], role)
    if (valid !== undefined) out[role] = valid
  }
  return out
}

/** Saved assignments, dropping anything malformed. */
export function restoredAgentRoles(value: unknown): AgentRoles {
  return restoredRoles(value, (ids, role) => {
    const valid = restoredPresetIds(ids)
    return valid.length
      ? ['review', 'scan', 'worker'].includes(role)
        ? valid
        : valid.slice(0, 1)
      : undefined
  })
}

/** Global settings win, including explicit empty defaults. Migrate legacy project roles once,
 * preferring the active project and filling unassigned roles from the remaining projects. */
export function restoredAgentDefaults(
  document: Pick<WorkspaceDocument, 'settings' | 'projects' | 'activeProject'>,
) {
  const settings = document.settings ?? {}
  const projects = [
    ...document.projects.filter((p) => p.id === document.activeProject),
    ...document.projects.filter((p) => p.id !== document.activeProject),
  ]
  const legacyRoles: AgentRoles = {}
  for (const project of projects) {
    const roles = restoredAgentRoles(project.layout.agentRoles)
    for (const role of AGENT_ROLES) legacyRoles[role] ??= roles[role]
  }
  return {
    agentRoles: Object.hasOwn(settings, 'agentRoles')
      ? restoredAgentRoles(settings.agentRoles)
      : restoredAgentRoles(legacyRoles),
  }
}

/** Per-stage Auto presets; older runs have no per-stage assignments. */
export function restoredAgents(value: unknown): Partial<Record<AgentRole, string>> | undefined {
  const agents = restoredRoles(value, (id) => (typeof id === 'string' && id ? id : undefined))
  return Object.keys(agents).length ? agents : undefined
}

/**
 * The presets a worktree's stages launch, each once: the planner, Builder (else the planner's),
 * every reviewer, Fix when assigned (else a preset of a reviewer's provider) and Merge.
 */
export function chatRolePresets(devices: DeviceManifest[], roles: AgentRoles): DeviceManifest[] {
  const plan = roleDevice(devices, roles, 'plan')
  return [
    ...new Set([
      ...assigned(devices, roles, 'scan'),
      ...assigned(devices, roles, 'worker'),
      plan,
      roleDevice(devices, roles, 'implement', plan),
      ...roleDevices(devices, roles, 'review'),
      ...assigned(devices, roles, 'fix'),
      roleDevice(devices, roles, 'merge'),
      ...assigned(devices, roles, 'task'),
    ]),
  ].filter((d): d is DeviceManifest => !!d)
}

export interface AutoRolePicks {
  agents?: Partial<Record<AgentRole, string>>
  reviewers?: string[]
  scanners?: string[]
  workers?: string[]
  /** Preset to fall back to when a required role has no global assignment (e.g. a Chat lead's). */
  fallback?: string
}

/**
 * Resolve every Auto stage preset from explicit picks and global agent roles: uninstalled single
 * or review picks drop back to the role (uninstalled scanner/worker picks stay off rather than
 * turning on unchosen global presets), `implement` falls back to `plan`, `fix` falls back to
 * `review`, unassigned required roles prefer `picks.fallback` before the first installed preset,
 * and `device` matches `agents.plan`.
 */
export function autoRoleAgents(
  devices: DeviceManifest[],
  roles: AgentRoles,
  picks: AutoRolePicks = {},
): {
  device: string
  agents: Record<AgentRole, string>
  reviewers: string[]
  scanners: string[]
  workers: string[]
} {
  const installed = agentDevices(devices)
  const installedById = new Map(installed.map((a) => [a.id, a]))
  const defaultDevice = picks.fallback ? installedById.get(picks.fallback) : undefined
  const keptOf = (ids: string[]) =>
    [...new Set(ids)].flatMap((id) => (installedById.has(id) ? [id] : []))
  const defaultReviewers = () => {
    const roleReviewers = assigned(devices, roles, 'review')
    if (roleReviewers.length) return roleReviewers.map((a) => a.id)
    const fallback = defaultDevice ?? roleDevice(devices, roles, 'review')
    return fallback ? [fallback.id] : []
  }
  const picked = picks.agents ?? {}
  const pickedReviewers = picks.reviewers ?? (picked.review ? [picked.review] : undefined)
  const keptReviewers = pickedReviewers && keptOf(pickedReviewers)
  // Reviewer picks whose presets were all removed since give way to the role (Auto requires at
  // least one reviewer); an explicit empty list stays empty so the dialog can disable Start.
  const reviewers =
    keptReviewers && (keptReviewers.length || !pickedReviewers.length)
      ? keptReviewers
      : defaultReviewers()
  // Scanners and sub-builders are opt-in: uninstalled explicit picks stay off instead of starting
  // global role presets the caller didn't choose.
  const scanners =
    picks.scanners !== undefined
      ? keptOf(picks.scanners)
      : roleDevices(devices, roles, 'scan').map((a) => a.id)
  const workers =
    picks.workers !== undefined
      ? keptOf(picks.workers)
      : roleDevices(devices, roles, 'worker').map((a) => a.id)
  const agents = {} as Record<AgentRole, string>
  const fallback: Partial<Record<AgentRole, AgentRole>> = { implement: 'plan', fix: 'review' }
  for (const stage of AUTO_AGENT_ROLES) {
    const choiceId = stage === 'review' ? reviewers[0] : picked[stage]
    const choice = choiceId ? installedById.get(choiceId) : undefined
    const after = fallback[stage]
    const stageFallback = (after ? installedById.get(agents[after]) : undefined) ?? defaultDevice
    agents[stage] = (choice ?? roleDevice(devices, roles, stage, stageFallback))?.id ?? ''
  }
  return { device: agents.plan, agents, reviewers, scanners, workers }
}
