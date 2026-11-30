import { invoke } from '@tauri-apps/api/core'

/** `local_models::LocalModel`: an agent running a model from a local server, kept in config.json. */
export interface LocalModel {
  id: string
  name: string
  adapter: 'claude' | 'codex'
  /** The server root for Claude (`http://host:1234`), `/v1` for Codex. */
  baseUrl: string
  model: string
  contextWindow?: number | null
  /** Empty runs the adapter's own program. */
  executable: string
  authToken?: string | null
  credentialEnv?: string | null
  /** Codex only. */
  wireApi?: 'responses' | 'chat' | null
  legacyCommand?: string | null
  archived: boolean
}

/** `local_models::MARKER`, which leads every command a local model generates. */
export const LOCAL_MODEL_MARKER = 'PATCHBAY_LOCAL_MODEL'
/** `local_models::LOCAL_SOURCE`, a local model preset's `DeviceManifest::source`. */
export const LOCAL_SOURCE = 'local'

/** The local model id a command was generated for (`local_models::marker`). */
export function localModelId(command: string): string | undefined {
  const tokens = command.trim().split(/\s+/)
  for (const token of tokens) {
    const assignment = /^([A-Za-z_]\w*)=(.*)$/.exec(token)
    if (!assignment) return undefined
    if (assignment[1] === LOCAL_MODEL_MARKER && /^[a-z0-9][a-z0-9-]*$/.test(assignment[2]))
      return assignment[2]
  }
  return undefined
}

/** A suggested id from a name: lowercase words joined by dashes. */
export function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export const listLocalModels = () => invoke<LocalModel[]>('local_models_list')
export const saveLocalModel = (model: LocalModel) =>
  invoke<LocalModel[]>('local_model_save', { model })
export const removeLocalModel = (id: string) => invoke<LocalModel[]>('local_model_remove', { id })
export const revealConfig = () => invoke<void>('config_reveal')
