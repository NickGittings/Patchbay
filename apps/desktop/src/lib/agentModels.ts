import { create } from 'zustand'
import { projectStateOf, useStore, workspaceOf } from '../store'
import {
  AGENT_ROLES,
  isReservedScope,
  TASK_ROOT_SCOPE,
  type AgentModel,
  type AgentProvider,
  type AgentRole,
  type SessionRecord,
  type SessionState,
  type TerminalSpec,
} from '../types'
import type { ProviderJob, ProviderRun } from './orchestration'
import { commandProfile } from './agentProfiles'
import { checkProviderAuth } from './providerAuth'
import { agentModels as readModels } from './ipc'
import { LOCAL_SOURCE, localModelId } from './localModels'
import { commandProvider, providerLabel } from './providers'
import { sessionRole } from './sessionList'

/** The workspace setting holding the choices; core's `PORTABLE_SETTINGS` names it too. */
export const AGENT_MODELS = 'agentModels'
/** An agent role, or `chat` for Chat's lead. */
export type ModelRole = AgentRole | 'chat'
/** Role → preset id → model id. A missing entry is Default: the preset's own model. */
export type AgentModels = Partial<Record<ModelRole, Record<string, string>>>

const MODEL_ROLES: readonly ModelRole[] = ['chat', ...AGENT_ROLES]

/** Mirrors `adapters::valid_model`: one safe argument. The provider decides whether it exists. */
export const validModel = (model: string) =>
  !!model &&
  [...model].length <= 200 &&
  !model.startsWith('-') &&
  // oxlint-disable-next-line no-control-regex
  !/[\s"%\u0000-\u001f\u007f-\u009f]/.test(model)

/** Saved choices, dropping anything malformed. */
export function restoredAgentModels(value: unknown): AgentModels {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: AgentModels = {}
  for (const role of MODEL_ROLES) {
    const models = (value as Record<string, unknown>)[role]
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue
    const valid = Object.entries(models).filter(
      (entry): entry is [string, string] =>
        !!entry[0] && typeof entry[1] === 'string' && validModel(entry[1]),
    )
    if (valid.length) out[role] = Object.fromEntries(valid)
  }
  return out
}

export const savedAgentModels = () =>
  restoredAgentModels(useStore.getState().workspaceSettings[AGENT_MODELS])
/** The setting's raw value, for components to re-render on; `modelFor` and the rest read it. */
export const useAgentModels = () => useStore((s) => s.workspaceSettings[AGENT_MODELS])

/** Whether two sets of choices are the same, whatever the order of their keys. */
export function sameAgentModels(a: AgentModels, b: AgentModels) {
  const entries = (models: AgentModels) =>
    JSON.stringify(
      Object.entries(models)
        .flatMap(([role, chosen]) =>
          Object.entries(chosen).map(([preset, model]) => [role, preset, model]),
        )
        .sort((x, y) => (x.join('\n') < y.join('\n') ? -1 : 1)),
    )
  return entries(a) === entries(b)
}

/** A preset, or the terminal made from one (whose `device` then names it). */
export interface ModelPreset {
  id: string
  command: string
  adapter?: AgentProvider | null
  source?: string
  device?: string
  /** The model matched to a backup, used while its role has no chosen one. */
  backupModel?: string
}

/** The provider behind `preset`; none for a local model or an unknown program. */
function presetProvider(preset: ModelPreset): AgentProvider | null {
  if (preset.source === LOCAL_SOURCE || localModelId(preset.command)) return null
  if (commandProfile(preset.command)) return 'claude'
  return preset.adapter ?? commandProvider(preset.command)
}

/**
 * The provider whose models `preset` can run: its command must start that provider's CLI, as
 * `adapters::with_model` requires, since after a wrapper the flag would go to the wrapper.
 */
export function modelProvider(preset: ModelPreset): AgentProvider | null {
  const provider = presetProvider(preset)
  return commandProfile(preset.command) || provider === commandProvider(preset.command)
    ? provider
    : null
}

/** Exclude presets already editable inline, including council-only Review choices. */
export function otherModelPresets<T extends ModelPreset>(
  agents: T[],
  inline: ModelPreset[],
  councilMembers: string[] = [],
) {
  const key = (p: ModelPreset) => p.device ?? p.id
  const shown = new Set([...inline.map(key), ...councilMembers])
  return agents.filter((p) => !shown.has(key(p)) && modelProvider(p))
}

/** Whether the provider's own list applies: OpenRouter serves other models than Claude's. */
export const listsModels = (preset: ModelPreset) =>
  !!modelProvider(preset) && !commandProfile(preset.command)?.openRouter

/** The model the preset's own command names (`adapters::command_model`). */
export function ownModel(preset: Pick<ModelPreset, 'command'>): string | undefined {
  const profile = commandProfile(preset.command)
  if (profile) return profile.model || undefined
  // Only Codex and Muse read `-m` as a model; `python -m` names a module.
  const provider = commandProvider(preset.command)
  const flag =
    provider === 'codex' || provider === 'muse'
      ? /(?:^|\s)(?:--model(?:=|\s+)|-m(?:=|\s*))("[^"]*"|'[^']*'|\S+)/
      : /(?:^|\s)--model(?:=|\s+)("[^"]*"|'[^']*'|\S+)/
  const named = preset.command.match(flag)?.[1]
  const argument = named?.replace(/^["']|["']$/g, '')
  // OpenCode's argument leads with the provider Patchbay defines for the local model.
  const model = provider === 'opencode' ? argument?.replace(/^pb-[^/]*\//, '') : argument
  return model && validModel(model) && !model.includes('$') ? model : undefined
}

/** The model chosen for `role` on `preset`; undefined keeps the preset's own. */
export function modelFor(
  role: ModelRole,
  preset: ModelPreset,
  models = savedAgentModels(),
): string | undefined {
  const model = models[role]?.[preset.device ?? preset.id]
  return model && modelProvider(preset) ? model : undefined
}

/** Choose `model` for `role` on preset `presetId`, or Default with an empty one. */
export function setModel(role: ModelRole, presetId: string, model: string) {
  useStore.setState((s) => {
    const models = restoredAgentModels(s.workspaceSettings[AGENT_MODELS])
    const { [presetId]: _, ...rest } = models[role] ?? {}
    return {
      workspaceSettings: {
        ...s.workspaceSettings,
        [AGENT_MODELS]: restoredAgentModels({
          ...models,
          [role]: model ? { ...rest, [presetId]: model } : rest,
        }),
      },
    }
  })
}

/** `preset` as `role` launches it: carrying the chosen model, else a backup's matched one. */
export function withModel<T extends ModelPreset>(preset: T, role: ModelRole): T {
  const { model: _, ...rest } = preset as T & { model?: string }
  const model = modelFor(role, preset) ?? preset.backupModel
  return { ...rest, ...(model ? { model } : {}) } as unknown as T
}

/** `preset`'s name and the model `role` launches it with, when one is named. */
export function presetLabel(preset: ModelPreset & { name: string }, role: ModelRole) {
  const model = modelFor(role, preset) ?? preset.backupModel ?? ownModel(preset)
  return model ? `${preset.name} · ${model}` : preset.name
}

/** The model a session launched with. Records from before it was recorded name it in their command. */
export const recordedModel = (metadata: { model?: string | null; command?: string | null }) =>
  metadata.model ?? ownModel({ command: metadata.command ?? '' })

/** The role whose model `job` launches with. */
export const jobRole = (
  run: Pick<ProviderRun, 'kind' | 'coordinator'>,
  job: Pick<ProviderJob, 'id' | 'resultKind'>,
): Extract<ModelRole, 'scan' | 'implement' | 'task' | 'worker'> =>
  run.kind === 'scan'
    ? 'scan'
    : run.coordinator?.id === job.id
      ? 'implement'
      : job.resultKind === 'task'
        ? 'task'
        : 'worker'

/** `job`'s terminal (or `terminal`, its new agent) on the model its role has now, for a retry. */
export const jobTerminal = (
  run: Pick<ProviderRun, 'kind' | 'coordinator'>,
  job: ProviderJob,
  terminal: TerminalSpec = job.terminal,
) => withModel(terminal, jobRole(run, job))

/** The terminal a manual retry of `job` sends, if any: a failed job's, on its role's model now. An
 * unconfirmed launch keeps its own agent, and one with no known provider has no model to change
 * (core refuses it as a new agent). */
export const retryTerminal = (run: Pick<ProviderRun, 'kind' | 'coordinator'>, job: ProviderJob) =>
  job.state === 'failed' && presetProvider(job.terminal) ? jobTerminal(run, job) : undefined

interface ModelList {
  models?: AgentModel[]
  error?: string
  loading?: boolean
}
/** Each provider's models, read once until Patchbay restarts or the user refreshes. */
export const useModelLists = create<Partial<Record<AgentProvider, ModelList>>>(() => ({}))

const loading = new Map<AgentProvider, Promise<void>>()
/** Resolves once the list is known or failed to load, also when another caller is loading it. */
export function loadModels(provider: AgentProvider, refresh = false): Promise<void> {
  const current = loading.get(provider)
  if (current) return current
  if (useModelLists.getState()[provider] && !refresh) return Promise.resolve()
  const load = readList(provider, refresh).finally(() => loading.delete(provider))
  loading.set(provider, load)
  return load
}
async function readList(provider: AgentProvider, refresh: boolean) {
  const known = useModelLists.getState()[provider]
  useModelLists.setState({ [provider]: { models: known?.models, loading: true } })
  try {
    const auth = await checkProviderAuth({ provider }, refresh)
    if (auth.state === 'cliMissing' || auth.state === 'signedOut') throw new Error(auth.message)
    const models = await readModels(provider)
    useModelLists.setState({ [provider]: { models } })
  } catch (e) {
    useModelLists.setState({
      [provider]: { models: known?.models, error: e instanceof Error ? e.message : String(e) },
    })
  }
}

/** What names a refused model in a saved error, such as a provider job's. */
const REJECTED_PHRASE = "can't use model ‘"
export const namesRejection = (error: string | null | undefined) =>
  !!error?.includes(REJECTED_PHRASE)

const CHOOSE = 'Choose another in Settings → Agent roles'
const CORRECT =
  'Start its server, or correct its model or Server URL in Settings → Local models and presets'
/** Mirrors `adapters::rejection_message`, whose remedy is the default. */
export const rejectionMessage = (
  role: string,
  model: string,
  provider: AgentProvider | null | undefined,
  message: string,
  remedy = provider === 'opencode' ? CORRECT : CHOOSE,
) =>
  `${role} ${REJECTED_PHRASE}${model}’${provider ? ` (${providerLabel(provider)})` : ''}: ${message.replace(/\.+$/, '')}. ${remedy}.`

/** Whether the user added this agent themselves, so its command names its model, not a role. */
function addedByHand({ componentId, projectId, task, terminalId }: SessionRecord['metadata']) {
  if (!isReservedScope(componentId)) return true
  if (componentId !== TASK_ROOT_SCOPE) return false
  const state = projectStateOf(projectId)
  const terminal =
    state && workspaceOf(state, task ?? null).rootTerminals.find((t) => t.id === terminalId)
  return !!terminal && !terminal.role
}

const REJECTED_ROLES: Record<string, string> = {
  Build: 'Builder',
  Fix: 'Fix agent',
  Merge: 'Merge agent',
  Review: 'Reviewer',
  Scan: 'Scanner',
  Dependencies: 'Dependency detection',
  Stack: 'Run & test detection',
}

/**
 * What to tell the user once the provider refused the session's model; undefined otherwise. The
 * scope names the role, except for a Chat quick task, which its caller knows from its run.
 */
export function rejectionText(
  record: SessionRecord | undefined,
  session: Pick<SessionState, 'status'> | null | undefined,
  task = false,
): string | undefined {
  const message = session?.status?.modelRejected
  if (!message || !record) return undefined
  const { metadata } = record
  const role = sessionRole(metadata).role
  const lead = record.spec.purpose === 'chat'
  const own = !lead && !task && addedByHand(metadata)
  const name = lead ? 'Lead' : task ? 'Task' : own ? metadata.name : (REJECTED_ROLES[role] ?? role)
  const remedy =
    metadata.adapter === 'opencode'
      ? CORRECT
      : lead
        ? `${CHOOSE}, then pick the agent again in Chat’s lead picker`
        : own
          ? 'Change the model in this agent’s command or profile'
          : CHOOSE
  return rejectionMessage(name, metadata.model ?? 'default', metadata.adapter, message, remedy)
}
