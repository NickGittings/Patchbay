import { useRoleSettings } from './RoleDraft'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import {
  listsModels,
  loadModels,
  modelFor,
  modelProvider,
  ownModel,
  otherModelPresets,
  useModelLists,
  validModel,
  type ModelPreset,
  type ModelRole,
} from '../lib/agentModels'
import { ROLE_LABELS } from '../lib/agentRoles'
import { providerLabel } from '../lib/providers'

/** Not a valid model id, so it never hides one. */
const OTHER = ' other'

/**
 * The model `role` launches `preset` with. Shows nothing for a preset without a choice: a local
 * model, whose server defines it, or an unknown program.
 */
export default function ModelPicker({
  role,
  roleName,
  preset,
}: {
  role: ModelRole
  /** Names the field beside the preset for screen readers. */
  roleName: string
  preset: ModelPreset & { name: string }
}) {
  const { models: choices, setModel } = useRoleSettings()
  const provider = modelProvider(preset)
  const listed = listsModels(preset)
  const list = useModelLists((s) => (provider && listed ? s[provider] : undefined))
  const [typing, setTyping] = useState(false)

  const hintId = useId()
  useEffect(() => {
    if (provider && listed) void loadModels(provider)
  }, [provider, listed])
  if (!provider) return null
  const saved = modelFor(role, preset, choices) ?? ''
  const invalid = !!saved && !validModel(saved)
  const own = ownModel(preset)
  const models = list?.models ?? []
  const detail = models.find((m) => m.id === saved)
  const detailParts = detail
    ? [
        detail.id.toLowerCase() !== detail.name.toLowerCase() && detail.id,
        detail.description,
        detail.contextWindow && detail.contextWindow.toLocaleString() + ' context tokens',
        detail.reasoningLevels?.length && 'Reasoning: ' + detail.reasoningLevels.join(', '),
      ].filter(Boolean)
    : []
  const label = `${roleName} model for ${preset.name}`
  return (
    <div className="settings-field model-picker">
      <span>{preset.name} model</span>
      <div>
        <select
          title={label}
          aria-label={label}
          value={typing || invalid ? OTHER : saved}
          onChange={(e) => {
            setTyping(e.target.value === OTHER)
            if (e.target.value !== OTHER) setModel(role, preset.device ?? preset.id, e.target.value)
          }}
        >
          <option value="">Default model{own ? ` (${own})` : ''}</option>
          {!invalid && saved && !models.some((m) => m.id === saved) && (
            <option value={saved}>{saved}</option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
          <option value={OTHER}>Other…</option>
        </select>
        {(typing || invalid) && (
          <input
            autoFocus
            aria-label={`${label}, ID`}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? hintId : undefined}
            placeholder="Model ID"
            spellCheck={false}
            value={saved}
            onChange={(e) => setModel(role, preset.device ?? preset.id, e.target.value)}
          />
        )}
        {invalid && (
          <p id={hintId} className="hint" role="alert">
            Enter a model ID without spaces or quotes.
          </p>
        )}
        {!listed && <p className="hint">Enter a model ID with Other.</p>}
        {list?.loading && <p className="hint">Checking models…</p>}

        {detailParts.length > 0 && (
          <details className="hint">
            <summary>Model details</summary>
            <p>{detailParts.join(' · ')}</p>
          </details>
        )}
        {list?.error && (
          <p className="hint" role="status">
            Couldn’t list {providerLabel(provider)} models: {list.error}. You can still use Default
            or Other.
          </p>
        )}
      </div>
    </div>
  )
}

type NamedPreset = ModelPreset & { name: string }

export function RoleModels({
  role,
  agents,
  presets,
  councilMembers,
  pair = true,
  children,
}: {
  role: ModelRole
  agents: NamedPreset[]
  presets: NamedPreset[]
  councilMembers?: string[]
  /** Pair a single model picker beside the agent control when that control already names the preset. */
  pair?: boolean
  children: ReactNode
}) {
  const { models } = useRoleSettings()
  const roleName = role === 'chat' ? 'Chat agent' : ROLE_LABELS[role]
  const others = otherModelPresets(agents, presets, councilMembers)
  const disclosure = useRef<HTMLDetailsElement>(null)
  const invalidIds = others
    .filter((p) => {
      const choice = modelFor(role, p, models)
      return !!choice && !validModel(choice)
    })
    .map((p) => p.device ?? p.id)
    .join('\n')
  useEffect(() => {
    if (invalidIds && disclosure.current) disclosure.current.open = true
  }, [invalidIds])
  const picker = (preset: NamedPreset) => (
    <ModelPicker key={preset.device ?? preset.id} role={role} roleName={roleName} preset={preset} />
  )
  const paired = pair && presets.length === 1 && !!modelProvider(presets[0])
  return (
    <div className="role-models">
      <div className={paired ? 'role-pair' : 'role-stack'}>
        {children}
        {presets.map(picker)}
      </div>
      {others.length > 0 && (
        <details ref={disclosure}>
          <summary aria-label={`Other presets for ${roleName}`}>Other presets</summary>
          {others.map(picker)}
        </details>
      )}
    </div>
  )
}
