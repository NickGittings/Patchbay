import { useRoleSettings } from './RoleDraft'
import { useEffect, useId, useState } from 'react'
import {
  listsModels,
  loadModels,
  modelFor,
  modelProvider,
  ownModel,
  useModelLists,
  validModel,
  type ModelPreset,
  type ModelRole,
} from '../lib/agentModels'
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
  scopeLabel,
}: {
  role: ModelRole
  /** Names the field beside the preset for screen readers. */
  roleName: string
  preset: ModelPreset & { name: string }
  /** Distinguishes pickers that appear in more than one section of the same dialog. */
  scopeLabel?: string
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
        detail.id !== detail.name && detail.id,
        detail.description,
        detail.contextWindow && detail.contextWindow.toLocaleString() + ' context tokens',
        detail.reasoningLevels?.length && 'Reasoning: ' + detail.reasoningLevels.join(', '),
      ].filter(Boolean)
    : []
  const label = `${scopeLabel ? `${scopeLabel}: ` : ''}${roleName} model for ${preset.name}`
  return (
    <div className="settings-field model-picker">
      <span>{preset.name} model</span>
      <div>
        <select
          aria-label={label}
          value={typing || invalid ? OTHER : saved}
          onChange={(e) => {
            setTyping(e.target.value === OTHER)
            if (e.target.value !== OTHER) setModel(role, preset.id, e.target.value)
          }}
        >
          <option value="">Default{own ? ` (${own})` : ''}</option>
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
            onChange={(e) => setModel(role, preset.id, e.target.value)}
          />
        )}
        {invalid && (
          <p id={hintId} className="hint" role="alert">
            Enter a model ID without spaces or quotes.
          </p>
        )}
        {!listed && <p className="hint">Enter a model ID with Other.</p>}
        {list?.loading && <p className="hint">Checking models…</p>}
        {models[0]?.builtIn && (
          <p className="hint">Built-in aliases are included. Use Other for a model ID.</p>
        )}
        {detailParts.length > 0 && <p className="hint">{detailParts.join(' · ')}</p>}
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
