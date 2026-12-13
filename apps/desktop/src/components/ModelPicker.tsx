import { useEffect, useId, useState } from 'react'
import {
  listsModels,
  loadModels,
  modelFor,
  modelProvider,
  ownModel,
  setModel,
  useAgentModels,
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
}: {
  role: ModelRole
  /** Names the field beside the preset for screen readers. */
  roleName: string
  preset: ModelPreset & { name: string }
}) {
  useAgentModels()
  const provider = modelProvider(preset)
  const listed = listsModels(preset)
  const list = useModelLists((s) => (provider && listed ? s[provider] : undefined))
  const [typed, setTyped] = useState<string>()
  const [invalid, setInvalid] = useState(false)
  const hintId = useId()
  useEffect(() => {
    if (provider && listed) void loadModels(provider)
  }, [provider, listed])
  if (!provider) return null
  const saved = modelFor(role, preset) ?? ''
  const own = ownModel(preset)
  const models = list?.models ?? []
  const choose = (model: string) => {
    setTyped(undefined)
    setInvalid(false)
    setModel(role, preset.id, model)
  }
  const commit = () => {
    const model = typed?.trim() ?? ''
    if (!model) {
      setTyped(undefined)
      setInvalid(false)
    } else if (validModel(model)) choose(model)
    else setInvalid(true)
  }
  const label = `${roleName} model for ${preset.name}`
  return (
    <div className="settings-field model-picker">
      <span>{preset.name} model</span>
      <div>
        <select
          aria-label={label}
          value={typed === undefined ? saved : OTHER}
          onChange={(e) => {
            if (e.target.value === OTHER) setTyped(saved)
            else choose(e.target.value)
          }}
        >
          <option value="">Default{own ? ` (${own})` : ''}</option>
          {saved && !models.some((m) => m.id === saved) && <option value={saved}>{saved}</option>}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
          <option value={OTHER}>Other…</option>
        </select>
        {typed !== undefined && (
          <input
            autoFocus
            aria-label={`${label}, ID`}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? hintId : undefined}
            placeholder="Model ID"
            spellCheck={false}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value)
              setInvalid(false)
            }}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commit()
              }
            }}
          />
        )}
        {invalid && (
          <p id={hintId} className="hint" role="alert">
            Enter a model ID without spaces or quotes.
          </p>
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
