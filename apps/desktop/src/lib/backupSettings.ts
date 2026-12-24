import type { AgentProvider } from '../types'
import { validModel } from './agentModels'
import { AGENT_PROVIDERS } from './providers'

/** The workspace setting holding the backup policy; core's `PORTABLE_SETTINGS` names it too. */
export const AGENT_BACKUPS = 'agentBackups'
export const BACKUP_MODES = ['ask', 'auto', 'off'] as const
/** What happens when an agent runs out of usage: offer a backup, start it, or neither. */
export type BackupMode = (typeof BACKUP_MODES)[number]
export const MODEL_STRENGTHS = ['strong', 'balanced', 'fast'] as const
export type ModelStrength = (typeof MODEL_STRENGTHS)[number]
export type StrengthModels = Partial<Record<ModelStrength, string>>
export const MAX_BACKUP_WAIT_MINUTES = 300

export interface AgentBackups {
  mode: BackupMode
  /** Preset ids to try in turn; absent picks installed presets on other subscriptions. */
  order?: string[]
  /** In automatic mode, wait for a reset at most this far away instead of switching. */
  waitMinutes: number
  /** The user's corrections to a provider's models by strength, for every role. */
  models: Partial<Record<AgentProvider, StrengthModels>>
}

export const DEFAULT_BACKUPS: AgentBackups = { mode: 'ask', waitMinutes: 15, models: {} }

/** The saved policy, with anything malformed back at its default. */
export function restoredBackups(value: unknown): AgentBackups {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DEFAULT_BACKUPS
  const saved = value as Record<string, unknown>
  const models: AgentBackups['models'] = {}
  const groups = saved.models && typeof saved.models === 'object' ? saved.models : {}
  for (const provider of AGENT_PROVIDERS) {
    const group = (groups as Record<string, unknown>)[provider]
    if (!group || typeof group !== 'object') continue
    const valid = MODEL_STRENGTHS.flatMap((strength) => {
      const model = (group as Record<string, unknown>)[strength]
      return typeof model === 'string' && validModel(model) ? [[strength, model]] : []
    })
    if (valid.length) models[provider] = Object.fromEntries(valid)
  }
  const wait = saved.waitMinutes
  return {
    mode: BACKUP_MODES.find((m) => m === saved.mode) ?? DEFAULT_BACKUPS.mode,
    ...(Array.isArray(saved.order)
      ? {
          order: [
            ...new Set(saved.order.filter((id): id is string => typeof id === 'string' && !!id)),
          ],
        }
      : {}),
    waitMinutes:
      typeof wait === 'number' &&
      Number.isInteger(wait) &&
      wait >= 0 &&
      wait <= MAX_BACKUP_WAIT_MINUTES
        ? wait
        : DEFAULT_BACKUPS.waitMinutes,
    models,
  }
}
