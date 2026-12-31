import { invoke } from '@tauri-apps/api/core'
import { useStore } from '../store'
import type { AgentRoles, DeviceManifest } from '../types'
import { restoredAgentRoles } from './agentRoles'
import { CONTINUE_REVIEW } from './fixOwner'
import { AGENT_BACKUPS, restoredBackups } from './backupSettings'
import { AGENT_MODELS } from './agentModels'
import { READ_ONLY_LEAD } from './leadReadOnly'
import { restoredNotifications } from './notificationSettings'
import { restoredUsage } from './usageSettings'
import { UPDATE_CHECK_SETTING } from './updates'
import {
  AUTO_DEFAULTS,
  chatAutoMergeEnabled,
  keptMergeGateFields,
  mergeImportedAutoDefaults,
} from './autoSettings'
import { listDevices } from './ipc'
import { sharedChanged } from './sharedChanged'
import { flushWorkspace, workspaceDocument, workspaceSaveBlocked } from './workspace'

/** The workspace settings that travel (mirrors `settings_bundle::PORTABLE_SETTINGS`). Others,
 * such as hook sources and pending merge cleanups, describe this machine. */
export const PORTABLE_SETTINGS = [
  'agentRoles',
  AGENT_MODELS,
  AGENT_BACKUPS,
  'notifications',
  'usage',
  'chatAgent',
  'autoKeepAwake',
  'autoWorktreeCleanup',
  CONTINUE_REVIEW,
  'mergeCleanup',
  'reviewCouncil',
  UPDATE_CHECK_SETTING,
  AUTO_DEFAULTS,
  READ_ONLY_LEAD,
] as const
/** Portable settings kept in their own store fields rather than in `workspaceSettings`. */
const STORE_FIELDS = new Set<string>(['agentRoles', 'notifications', 'usage'])
/** Tells open settings panels that profiles changed underneath them. */
export const SETTINGS_IMPORTED_EVENT = 'patchbay:settings-imported'

export interface ImportedSettings {
  settings: Record<string, unknown>
  profilesNeedingKeys: string[]
  profilesMissingPrograms: string[]
  profilesRelocated: string[]
  /** Claude local models with no token on this machine (`Imported::local_models_without_tokens`). */
  localModelsWithoutTokens?: string[]
}

const settingsExport = (settings: Record<string, unknown>) =>
  invoke<string | null>('settings_export', { settings })
const settingsImport = () => invoke<ImportedSettings | null>('settings_import')

interface SettingsState {
  agentRoles: AgentRoles
  workspaceSettings: Record<string, unknown>
}

const GATE_FIELD_LABELS = {
  severityFloor: 'severity floor',
  validate: 'validation default',
} as const

/** The store after importing `settings`: each preference in the file replaces the user's, and
 * everything else, including this machine's runtime state, stays as it is. When automatic Chat
 * merges are enabled locally, imported `autoDefaults` cannot weaken the local gate. */
export function importedSettingsState(
  settings: Record<string, unknown>,
  current: Pick<SettingsState, 'workspaceSettings'>,
) {
  const has = (key: string) => Object.hasOwn(settings, key)
  const workspaceSettings = { ...current.workspaceSettings }
  const autoMerge = chatAutoMergeEnabled(current.workspaceSettings)
  for (const key of PORTABLE_SETTINGS)
    if (!STORE_FIELDS.has(key) && has(key)) {
      workspaceSettings[key] =
        key === AUTO_DEFAULTS && autoMerge
          ? mergeImportedAutoDefaults(current.workspaceSettings[AUTO_DEFAULTS], settings[key])
          : settings[key]
    }
  return {
    workspaceSettings,
    ...(has('agentRoles') ? { agentRoles: restoredAgentRoles(settings.agentRoles) } : {}),
    ...(has('notifications')
      ? { notifications: restoredNotifications(settings.notifications) }
      : {}),
    ...(has('usage') ? { usageSettings: restoredUsage(settings.usage) } : {}),
  }
}

/** Preset ids the imported settings refer to that this machine doesn't have. */
export function missingPresets(state: SettingsState, devices: Pick<DeviceManifest, 'id'>[]) {
  const known = new Set(devices.map((d) => d.id))
  const council = state.workspaceSettings.reviewCouncil as { members?: unknown } | undefined
  const ids = [
    ...Object.values(state.agentRoles).flat(),
    state.workspaceSettings.chatAgent,
    ...(restoredBackups(state.workspaceSettings[AGENT_BACKUPS]).order ?? []),
    ...(Array.isArray(council?.members) ? council.members : []),
  ].filter((id): id is string => typeof id === 'string' && !!id)
  return [...new Set(ids.filter((id) => !known.has(id)))]
}

/** What the user still has to do after an import. */
export function importNotes(imported: ImportedSettings): string[] {
  const without = imported.localModelsWithoutTokens ?? []
  return [
    imported.profilesNeedingKeys.length &&
      `Add API keys in Agent profiles for: ${imported.profilesNeedingKeys.join(', ')}.`,
    imported.profilesMissingPrograms.length &&
      `Install or locate the executable for: ${imported.profilesMissingPrograms.join(', ')}.`,
    imported.profilesRelocated.length &&
      `These profiles now use Patchbay's default configuration folder: ${imported.profilesRelocated.join(', ')}.`,
    without.length &&
      `Set a token in Local models if the server needs one, for: ${without.join(', ')}.`,
  ].filter((note): note is string => !!note)
}

export async function exportSettings() {
  const s = useStore.getState()
  const blocked = workspaceSaveBlocked()
  if (blocked) return s.setMessage(blocked, true, undefined, 'warning')
  try {
    const path = await settingsExport(workspaceDocument().settings ?? {})
    if (path) s.setMessage(`Settings exported to ${path}`, true)
  } catch (e) {
    s.setMessage(String(e), undefined, undefined, 'error')
  }
}

export async function importSettings() {
  const s = useStore.getState()
  const blocked = workspaceSaveBlocked()
  if (blocked) return s.setMessage(blocked, true, undefined, 'warning')
  let imported: ImportedSettings | null
  try {
    imported = await settingsImport()
  } catch (e) {
    return s.setMessage(String(e), undefined, undefined, 'error')
  }
  if (!imported) return
  // Profiles and editor preferences are saved by now; report them even if a step below fails.
  window.dispatchEvent(new Event(SETTINGS_IMPORTED_EVENT))
  const notes = importNotes(imported)
  const settings = imported.settings
  try {
    const current = useStore.getState().workspaceSettings
    const kept =
      chatAutoMergeEnabled(current) && Object.hasOwn(settings, AUTO_DEFAULTS)
        ? keptMergeGateFields(current[AUTO_DEFAULTS], settings[AUTO_DEFAULTS])
        : []
    useStore.setState((s) => importedSettingsState(settings, s))
    const devices = await listDevices()
    useStore.getState().setDevices(devices)
    await flushWorkspace(true)
    sharedChanged(undefined)
    if (kept.length)
      notes.push(
        `Kept stricter local ${kept.map((field) => GATE_FIELD_LABELS[field]).join(' and ')} for automatic Chat merges.`,
      )
    const missing = missingPresets(useStore.getState(), devices)
    if (missing.length)
      notes.push(`Missing presets, reassign them in Agent roles: ${missing.join(', ')}.`)
    s.setMessage(['Settings imported.', ...notes].join(' '), !notes.length)
  } catch (e) {
    s.setMessage(
      [
        `Agent profiles, local models and editor preferences were imported, but the other settings could not be saved: ${String(e)}`,
        ...notes,
      ].join(' '),
      undefined,
      undefined,
      'error',
    )
  }
}
