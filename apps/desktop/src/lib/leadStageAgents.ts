import { useStore } from '../store'
import type { DeviceManifest } from '../types'
import { roleDevice, roleDevices } from './agentRoles'
import { modelProvider, validModel, withModel } from './agentModels'
import { agentDevices } from './plan'

export interface ResolvedStageAgent {
  device: DeviceManifest
  /** Set only when the lead explicitly passed `model` for this launch. */
  modelOverride?: string
  overridden: boolean
  /** Human-readable description shown in start notes and settled results. */
  label: string
}

export interface ResolvedStageReviewers {
  devices: DeviceManifest[]
  overridden: boolean
  label: string
}

function formatDeviceLabel(device: Pick<DeviceManifest, 'name'>, model?: string): string {
  return model ? `${device.name} (${model})` : device.name
}

function resolveInstalledDevice(agentId: string): DeviceManifest {
  const installed = agentDevices(useStore.getState().devices)
  const found = installed.find((d) => d.id === agentId)
  if (!found) {
    const names = installed.map((d) => d.id).join(', ') || 'none'
    throw new Error(`Unknown or unavailable agent preset "${agentId}". Installed agents: ${names}`)
  }
  return found
}

function resolveModelOverride(device: DeviceManifest, requestedModel: string): string {
  const model = requestedModel.trim()
  const provider = modelProvider(device)
  if (!provider) {
    throw new Error(
      `Agent preset "${device.id}" does not support model selection (local models and wrappers use their configured command).`,
    )
  }
  if (!validModel(model)) {
    throw new Error(`Invalid model id "${requestedModel}" for ${device.name} (${provider}).`)
  }
  return model
}

/**
 * Resolve the agent preset and optional model for one stage launch without mutating global
 * `agentRoles` or `agentModels`.
 */
export function resolveStageAgent(
  role: 'plan' | 'implement' | 'fix' | 'merge',
  settings: Record<string, unknown>,
  fallbackDevice?: DeviceManifest,
): ResolvedStageAgent {
  const { devices, agentRoles } = useStore.getState()
  const requestedAgent =
    typeof settings.agent === 'string' && settings.agent.trim() ? settings.agent.trim() : undefined
  const requestedModel =
    typeof settings.model === 'string' && settings.model.trim() ? settings.model.trim() : undefined
  const overridden = requestedAgent !== undefined || requestedModel !== undefined

  const base = requestedAgent
    ? resolveInstalledDevice(requestedAgent)
    : (fallbackDevice ??
      (roleDevice(devices, agentRoles, role) as ReturnType<typeof roleDevice> | undefined))
  if (!base)
    throw new Error(`Choose an agent for the ${role === 'implement' ? 'build' : role} role first`)

  if (requestedModel !== undefined) {
    const model = resolveModelOverride(base, requestedModel)
    return {
      device: { ...base, model, modelOverride: true },
      modelOverride: model,
      overridden: true,
      label: formatDeviceLabel(base, model),
    }
  }
  const withDefault = withModel(base, role)
  return {
    device: withDefault,
    overridden,
    label: formatDeviceLabel(withDefault, withDefault.model),
  }
}

/**
 * Resolve one-off reviewer overrides (`(string | { agent, model? })[]`) for `startReview` /
 * `startCouncilReview`, or fall back to the caller's configured reviewers.
 */
export function resolveStageReviewers(
  settings: Record<string, unknown>,
  configured?: DeviceManifest[],
): ResolvedStageReviewers {
  const raw = settings.reviewers
  if (raw === undefined || raw === null) {
    const { devices, agentRoles } = useStore.getState()
    const defaults = configured ?? roleDevices(devices, agentRoles, 'review').filter(Boolean)
    const withModels = defaults.map((device) => withModel(device, 'review'))
    return {
      devices: withModels,
      overridden: false,
      label: withModels.map((d) => formatDeviceLabel(d, d.model)).join(', '),
    }
  }
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error(
      'reviewers must be a non-empty array of agent preset ids or {agent, model?} objects',
    )
  }
  const resolved = raw.map((entry, index) => {
    if (typeof entry === 'string' && entry.trim()) {
      const device = withModel(resolveInstalledDevice(entry.trim()), 'review')
      return device
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>
      const agentId = typeof record.agent === 'string' ? record.agent.trim() : ''
      if (!agentId) {
        throw new Error(`reviewers[${index}].agent must be a non-empty agent preset id`)
      }
      const base = resolveInstalledDevice(agentId)
      if (record.model !== undefined) {
        if (typeof record.model !== 'string' || !record.model.trim()) {
          throw new Error(`reviewers[${index}].model must be a non-empty model id`)
        }
        const model = resolveModelOverride(base, record.model)
        return { ...base, model, modelOverride: true }
      }
      return withModel(base, 'review')
    }
    throw new Error(`reviewers[${index}] must be a preset id string or {agent, model?} object`)
  })
  if (new Set(resolved.map((device) => device.id)).size !== resolved.length)
    throw new Error('Each reviewer must use a distinct agent preset')
  return {
    devices: resolved,
    overridden: true,
    label: resolved.map((d) => formatDeviceLabel(d, d.model)).join(', '),
  }
}
