import { useStore } from '../store'
import type {
  AgentProvider,
  Continuation,
  DeviceManifest,
  SessionRecord,
  Usage,
  UsageSettings,
} from '../types'
import {
  listsModels,
  loadModels,
  modelFor,
  modelProvider,
  ownModel,
  useModelLists,
  type AgentModels,
  type ModelPreset,
  type ModelRole,
} from './agentModels'
import { agentDevices } from './plan'
import {
  AGENT_BACKUPS,
  MODEL_STRENGTHS,
  restoredBackups,
  type AgentBackups,
  type ModelStrength,
  type StrengthModels,
} from './backupSettings'
import { exhaustedWindows, presetProvider, usageBlock, usageWarnings, useUsage } from './usage'

export const savedBackups = () =>
  restoredBackups(useStore.getState().workspaceSettings[AGENT_BACKUPS])

const CLAUDE_MODELS: Required<StrengthModels> = {
  strong: 'opus',
  balanced: 'sonnet',
  fast: 'haiku',
}
/** Words in a model's id that providers use for its size. Anything else says nothing. */
const HINTS: Record<ModelStrength, ReadonlySet<string>> = {
  strong: new Set(['fable', 'opus', 'pro', 'ultra']),
  balanced: new Set(['sonnet']),
  fast: new Set(['haiku', 'mini', 'nano', 'flash', 'lite']),
}

/** How strong `model` is, when the user or its name says so. */
export function modelStrength(
  provider: AgentProvider,
  model: string | undefined,
  corrections: AgentBackups['models'] = {},
): ModelStrength | undefined {
  if (!model) return undefined
  const corrected = MODEL_STRENGTHS.find((s) => corrections[provider]?.[s] === model)
  if (corrected) return corrected
  const words = model.toLowerCase().split(/[^a-z0-9]+/)
  // `flash-lite` and `pro-mini` are the smaller model.
  return (['fast', 'balanced', 'strong'] as const).find((s) => words.some((w) => HINTS[s].has(w)))
}

/** `provider`'s model at each strength: the user's, else one its name places there. */
export function strengthModels(
  provider: AgentProvider,
  listed: readonly { id: string }[] = [],
  corrections: AgentBackups['models'] = {},
): StrengthModels {
  const found: StrengthModels = provider === 'claude' ? { ...CLAUDE_MODELS } : {}
  for (const strength of MODEL_STRENGTHS)
    found[strength] ??= listed.find((m) => modelStrength(provider, m.id) === strength)?.id
  return { ...found, ...corrections[provider] }
}

/**
 * The model `backup` runs in place of `model` on `stopped`: one of the same strength. Undefined
 * leaves the backup on its preset's own model, as when the strength isn't known. A model the
 * user chose for the role still wins over it (`withModel`).
 */
export function matchedModel(
  stopped: ModelPreset,
  model: string | undefined,
  backup: ModelPreset,
  corrections: AgentBackups['models'],
  listed?: readonly { id: string }[],
): string | undefined {
  const from = modelProvider(stopped)
  const to = modelProvider(backup)
  // A preset whose command names its model was made for that model.
  if (!from || !to || !listsModels(backup) || ownModel(backup)) return undefined
  const strength = modelStrength(from, model ?? ownModel(stopped), corrections)
  return strength && strengthModels(to, listed, corrections)[strength]
}

export interface BackupRequest {
  role: ModelRole
  /** The preset that ran out, and the model it ran. */
  stopped: DeviceManifest
  model?: string
  /** Presets not to use: already tried for this stage, or doing other work in it. */
  exclude?: readonly string[]
}

export interface BackupContext {
  devices: DeviceManifest[]
  backups: AgentBackups
  usage: Usage | null
  usageSettings: UsageSettings
  models?: AgentModels
  lists?: Partial<Record<AgentProvider, { models?: readonly { id: string }[] }>>
  now: number
}

/** Whether a preset's subscription has no room left, by the threshold Auto launches under. */
export function presetSpent(
  preset: Pick<DeviceManifest, 'command' | 'adapter' | 'source'>,
  { usage, usageSettings, now }: Pick<BackupContext, 'usage' | 'usageSettings' | 'now'>,
) {
  const provider = presetProvider(preset)
  return (
    exhaustedWindows(usage, provider, now).length > 0 ||
    !!usageBlock(usage, provider, usageSettings, now)
  )
}

/** Provider windows that currently prevent a launch on this preset. */
export function spentWindows(
  preset: Pick<DeviceManifest, 'command' | 'adapter' | 'source'>,
  { usage, usageSettings, now }: Pick<BackupContext, 'usage' | 'usageSettings' | 'now'>,
) {
  const provider = presetProvider(preset)
  return [
    ...exhaustedWindows(usage, provider, now),
    ...(usageSettings.gateAuto
      ? usageWarnings(usage, usageSettings, now).filter(
          (w) => w.provider === provider && w.level === 'limit',
        )
      : []),
  ]
}
/** When every blocking window has reset, if known. */
export function presetResetMs(...args: Parameters<typeof spentWindows>) {
  const spent = spentWindows(...args)
  return spent.length ? Math.max(...spent.map((w) => w.window.resetsAtMs)) : undefined
}

/** `backup` carrying the model matched to what `stopped` ran, whether or not it is on offer. */
export function matchedPreset(
  { stopped, model, role }: Pick<BackupRequest, 'stopped' | 'model' | 'role'>,
  backup: DeviceManifest,
  { backups, lists, models }: Pick<BackupContext, 'backups' | 'lists' | 'models'>,
): DeviceManifest {
  const provider = modelProvider(backup)
  const backupModel = matchedModel(
    stopped,
    model ?? modelFor(role, stopped, models),
    backup,
    backups.models,
    provider ? lists?.[provider]?.models : undefined,
  )
  return backupModel ? { ...backup, backupModel } : backup
}

/**
 * The presets that can take over, best first, each carrying the model matched to it. Without a
 * chosen order only other subscriptions count: pay-per-use profiles and local models cost or
 * behave too differently to start unasked.
 */
export function backupPresets(request: BackupRequest, context: BackupContext): DeviceManifest[] {
  const { stopped, exclude = [] } = request
  const { backups } = context
  const agents = agentDevices(context.devices)
  const spentProvider = presetProvider(stopped)
  const ordered = backups.order
    ? backups.order.flatMap((id) => agents.find((d) => d.id === id) ?? [])
    : agents.filter((d) => !!presetProvider(d))
  return ordered
    .filter((d) => {
      const provider = presetProvider(d)
      return (
        d.id !== stopped.id &&
        !exclude.includes(d.id) &&
        (!provider || provider !== spentProvider) &&
        !presetSpent(d, context)
      )
    })
    .map((d) => matchedPreset(request, d, context))
}

export type BackupDecision =
  { kind: 'switch'; presets: DeviceManifest[] } | { kind: 'wait'; atMs: number } | { kind: 'none' }

/** When `preset` resets, if that is near enough for automatic mode to wait for it. */
export function nearResetMs(preset: DeviceManifest, context: BackupContext) {
  const atMs = presetResetMs(preset, context)
  return atMs !== undefined && atMs - context.now <= context.backups.waitMinutes * 60_000
    ? atMs
    : undefined
}

/**
 * What automatic mode does about a preset that ran out. Without `canWait`, as when the stopped
 * agent has exited and has no turn to continue, a near reset doesn't hold back a backup.
 */
export function decideBackup(
  request: BackupRequest,
  context: BackupContext,
  canWait = true,
): BackupDecision {
  const atMs = canWait ? nearResetMs(request.stopped, context) : undefined
  if (atMs !== undefined) return { kind: 'wait', atMs }
  const presets = backupPresets(request, context)
  return presets.length ? { kind: 'switch', presets } : { kind: 'none' }
}

/** What the app knows now, for `decideBackup` and `backupPresets`. */
export function backupContext(now = Date.now()): BackupContext {
  const { devices, usageSettings } = useStore.getState()
  return {
    devices,
    backups: savedBackups(),
    usage: useUsage.getState().usage,
    usageSettings,
    lists: useModelLists.getState(),
    now,
  }
}

/** Load the model lists matching needs. A list that can't be read leaves its preset's default. */
export async function loadBackupModels(presets: readonly DeviceManifest[]) {
  const providers = new Set(
    presets.flatMap((d) => (listsModels(d) ? (modelProvider(d) ?? []) : [])),
  )
  // Claude's strengths are its aliases, which need no list.
  providers.delete('claude')
  await Promise.allSettled([...providers].map((provider) => loadModels(provider)))
}

/** `device` as the replacement for a stopped agent, telling it whose work it continues. */
export const takingOver = (device: DeviceManifest, continuation: Continuation): DeviceManifest => ({
  ...device,
  continuation,
})

/** The preset `record` runs, or one standing in for a preset removed since. */
export function recordPreset(record: SessionRecord): DeviceManifest {
  const { metadata } = record
  const agents = agentDevices(useStore.getState().devices)
  return (
    agents.find((d) => d.id === metadata.device) ??
    agents.find((d) => d.command === metadata.command) ?? {
      id: metadata.device ?? record.id,
      name: metadata.name,
      command: metadata.command || record.spec.command,
      kind: 'agent',
      category: 'agent',
      source: '',
      ...(metadata.adapter ? { adapter: metadata.adapter } : {}),
    }
  )
}

/** The first of `presets` that `check` accepts: one signed out or without hooks is passed over. */
export async function firstUsable(
  presets: readonly DeviceManifest[],
  check: (preset: DeviceManifest) => Promise<unknown>,
) {
  for (const preset of presets)
    try {
      await check(preset)
      return preset
    } catch {
      // The next backup may work; with none left, the caller asks.
    }
  return undefined
}

/** How the timeline and notices word a switch. */
export const switchText = (stage: string, from: string, to: string) =>
  `${stage} moved from ${from} to ${to}: usage limit`
