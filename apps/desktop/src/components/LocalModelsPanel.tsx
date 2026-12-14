import { useEffect, useState } from 'react'
import SettingsDialog, { SettingsFeedback, SettingsSection } from './SettingsDialog'
import {
  listLocalModels,
  removeLocalModel,
  revealConfig,
  savedLocalModel,
  saveLocalModel,
  slug,
  type LocalModel,
} from '../lib/localModels'
import { removeDevice, saveDevice, USER_SOURCE } from '../lib/userDevices'
import { listDevices } from '../lib/ipc'
import { linkWorkspaceTerminals } from '../lib/linkTerminals'
import { SETTINGS_IMPORTED_EVENT } from '../lib/settingsBackup'
import { useStore } from '../store'
import type { DeviceManifest, TerminalKind } from '../types'

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const SAVED_NOTE =
  'Saved. Terminals made from this model use the new settings when they next start; running sessions keep their old command until restarted.'
const PRESET_NOTE = 'Saved. New terminals use this preset; existing ones keep their own command.'

const emptyModel = (): LocalModel => ({
  id: '',
  name: '',
  adapter: 'claude',
  baseUrl: 'http://localhost:1234',
  model: '',
  contextWindow: null,
  executable: '',
  authToken: null,
  credentialEnv: null,
  wireApi: null,
  legacyCommand: null,
  archived: false,
})

const emptyDevice = (): DeviceManifest => ({
  id: '',
  name: '',
  category: 'Custom',
  description: null,
  command: '',
  kind: 'task',
  source: USER_SOURCE,
})

const URL_HINT: Record<LocalModel['adapter'], string> = {
  claude: 'The server root, without /v1, e.g. http://192.168.0.131:1234',
  codex: 'The OpenAI-compatible endpoint, ending in /v1, e.g. http://192.168.0.131:1234/v1',
  opencode: 'The OpenAI-compatible endpoint, ending in /v1, e.g. http://192.168.0.131:1234/v1',
}

export default function LocalModelsPanel({ onClose }: { onClose: () => void }) {
  const [models, setModels] = useState<LocalModel[]>([])
  const [model, setModel] = useState<LocalModel>(emptyModel)
  const [devices, setDevices] = useState<DeviceManifest[]>([])
  const [device, setDevice] = useState<DeviceManifest>(emptyDevice)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  // Set only by choosing an entry, so typing a taken id into a new one can't turn it into an edit.
  const [editingModel, setEditingModel] = useState('')
  const [editingDevice, setEditingDevice] = useState('')
  const fail = (e: unknown) => {
    setIsError(true)
    setMessage(String(e))
  }
  const fetchAll = () => Promise.all([listLocalModels(), listDevices()])
  const apply = ([nextModels, all]: [LocalModel[], DeviceManifest[]]) => {
    setModels(nextModels)
    setDevices(all.filter((d) => d.source === USER_SOURCE))
    useStore.getState().setDevices(all)
  }
  const load = async () => apply(await fetchAll())
  useEffect(() => {
    void fetchAll()
      .then(apply)
      .catch(fail)
      .finally(() => setLoading(false))
    // An import replaces entries underneath this panel; drop the stale forms.
    const reload = () => {
      setModel(emptyModel())
      setDevice(emptyDevice())
      setEditingModel('')
      setEditingDevice('')
      setIsError(false)
      setMessage('Local models and presets changed by Import settings.')
      void load().catch(fail)
    }
    window.addEventListener(SETTINGS_IMPORTED_EVENT, reload)
    return () => window.removeEventListener(SETTINGS_IMPORTED_EVENT, reload)
  }, [])
  const existingModel = !!editingModel
  const existingDevice = !!editingDevice
  /** Ids a new entry can't take: every preset Patchbay lists, and archived local models. */
  const taken = (id: string) =>
    [...useStore.getState().devices, ...models, ...devices].some((x) => x.id === id)
  const update = (patch: Partial<LocalModel>) => setModel((m) => ({ ...m, ...patch }))
  const updateDevice = (patch: Partial<DeviceManifest>) => setDevice((d) => ({ ...d, ...patch }))
  const run = async (action: () => Promise<void>, done: string) => {
    setBusy(true)
    setMessage('')
    setIsError(false)
    try {
      await action()
      await load()
      await linkWorkspaceTerminals()
      setMessage(done)
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const saveModel = () =>
    run(async () => {
      const id = model.id || slug(model.name)
      if (!existingModel && !ID_PATTERN.test(id))
        throw new Error('Enter an id of lowercase letters, digits and dashes')
      if (!existingModel && taken(id)) throw new Error(`The id ${id} is already used`)
      const saved = savedLocalModel({ ...model, id })
      await saveLocalModel(saved)
      setModel(saved)
      setEditingModel(id)
    }, SAVED_NOTE)
  const saveCustom = () =>
    run(async () => {
      const id = device.id || slug(device.name)
      if (!existingDevice && !ID_PATTERN.test(id))
        throw new Error('Enter an id of lowercase letters, digits and dashes')
      if (!existingDevice && taken(id)) throw new Error(`The id ${id} is already used`)
      const saved = { ...device, id }
      await saveDevice(saved)
      setDevice(saved)
      setEditingDevice(id)
    }, PRESET_NOTE)
  return (
    <SettingsDialog
      title="Local models and presets"
      subtitle="Agents on your own model server, and custom terminal presets, saved in config.json"
      behavior="Changes apply when you save. Terminals made from a local model use its current settings each time they start; custom presets apply to new terminals."
      onClose={onClose}
      footer={
        <button disabled={busy} onClick={() => void revealConfig().catch(fail)}>
          Show config.json
        </button>
      }
    >
      {loading && <SettingsFeedback>Loading…</SettingsFeedback>}
      <fieldset disabled={busy || loading} className="settings-form">
        <SettingsSection title="Local models">
          <label className="settings-field">
            Model
            <select
              value={editingModel}
              onChange={(e) => {
                setModel(models.find((m) => m.id === e.target.value) ?? emptyModel())
                setEditingModel(e.target.value)
                setMessage('')
              }}
            >
              <option value="">New local model</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {m.archived ? ' (archived)' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="settings-field">
            Runs through
            <select
              value={model.adapter}
              onChange={(e) => update({ adapter: e.target.value as LocalModel['adapter'] })}
            >
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
              <option value="opencode">OpenCode</option>
            </select>
          </label>
          {model.adapter === 'opencode' && (
            <p>
              OpenCode works in terminals, every agent role, Auto and Chat. The context meter and
              /compact aren’t available because OpenCode doesn’t report them to Patchbay. To use
              another model for a role, add another local model.
            </p>
          )}
          <label className="settings-field">
            Display name
            <input value={model.name} onChange={(e) => update({ name: e.target.value })} />
          </label>
          {!existingModel && (
            <label className="settings-field">
              Id
              <input
                placeholder={slug(model.name) || 'my-local-model'}
                value={model.id}
                onChange={(e) => update({ id: e.target.value })}
              />
            </label>
          )}
          <label className="settings-field">
            Server URL
            <input value={model.baseUrl} onChange={(e) => update({ baseUrl: e.target.value })} />
          </label>
          <p>{URL_HINT[model.adapter]}</p>
          <label className="settings-field">
            Model id on the server
            <input
              placeholder="openai/gpt-oss-20b"
              value={model.model}
              onChange={(e) => update({ model: e.target.value })}
            />
          </label>
          <label className="settings-field">
            Context window (tokens)
            <input
              type="number"
              min={1}
              placeholder="The agent's default"
              value={model.contextWindow ?? ''}
              onChange={(e) =>
                update({ contextWindow: e.target.value ? Number(e.target.value) : null })
              }
            />
          </label>
          <p>Load the model with at least this context length on the server too.</p>
          {model.adapter === 'codex' && (
            <label className="settings-field">
              Wire API
              <select
                value={model.wireApi ?? ''}
                onChange={(e) =>
                  update({ wireApi: (e.target.value || null) as LocalModel['wireApi'] })
                }
              >
                <option value="">Codex default</option>
                <option value="responses">responses</option>
                <option value="chat">chat</option>
              </select>
            </label>
          )}
          <label className="settings-field">
            Executable
            <input
              placeholder={model.adapter}
              value={model.executable}
              onChange={(e) => update({ executable: e.target.value })}
            />
          </label>
          {model.adapter !== 'codex' && (
            <label className="settings-field">
              Token
              <input
                placeholder={
                  model.adapter === 'opencode'
                    ? "Optional; most local servers don't check it"
                    : "Any value; most local servers don't check it"
                }
                value={model.authToken ?? ''}
                onChange={(e) => update({ authToken: e.target.value || null })}
              />
            </label>
          )}
          <label className="settings-field">
            Or token environment variable
            <input
              value={model.credentialEnv ?? ''}
              onChange={(e) => update({ credentialEnv: e.target.value || null })}
            />
          </label>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={model.archived}
              onChange={(e) => update({ archived: e.target.checked })}
            />
            Archived (hidden from new-agent selectors)
          </label>
          <div className="row">
            <button className="primary" onClick={() => void saveModel()}>
              {busy ? 'Working…' : 'Save local model'}
            </button>
            {existingModel && (
              <button
                onClick={() =>
                  void run(async () => {
                    await removeLocalModel(model.id)
                    setModel(emptyModel())
                    setEditingModel('')
                  }, 'Removed. Terminals made from it keep running their last command.')
                }
              >
                Remove
              </button>
            )}
          </div>
        </SettingsSection>
        <SettingsSection title="Custom presets">
          <label className="settings-field">
            Preset
            <select
              value={editingDevice}
              onChange={(e) => {
                setDevice(devices.find((d) => d.id === e.target.value) ?? emptyDevice())
                setEditingDevice(e.target.value)
                setMessage('')
              }}
            >
              <option value="">New preset</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label className="settings-field">
            Display name
            <input value={device.name} onChange={(e) => updateDevice({ name: e.target.value })} />
          </label>
          {!existingDevice && (
            <label className="settings-field">
              Id
              <input
                placeholder={slug(device.name) || 'my-preset'}
                value={device.id}
                onChange={(e) => updateDevice({ id: e.target.value })}
              />
            </label>
          )}
          <label className="settings-field">
            Kind
            <select
              value={device.kind}
              onChange={(e) => updateDevice({ kind: e.target.value as TerminalKind })}
            >
              <option value="task">Task</option>
              <option value="agent">Agent</option>
              <option value="shell">Shell</option>
            </select>
          </label>
          <label className="settings-field">
            Category
            <input
              value={device.category}
              onChange={(e) => updateDevice({ category: e.target.value })}
            />
          </label>
          <label className="settings-field">
            Command
            <input
              placeholder="Empty for an interactive shell"
              value={device.command}
              onChange={(e) => updateDevice({ command: e.target.value })}
            />
          </label>
          <label className="settings-field">
            Ready when output contains
            <input
              value={device.readyWhen ?? ''}
              onChange={(e) => updateDevice({ readyWhen: e.target.value || undefined })}
            />
          </label>
          <div className="row">
            <button className="primary" onClick={() => void saveCustom()}>
              {busy ? 'Working…' : 'Save preset'}
            </button>
            {existingDevice && (
              <button
                onClick={() =>
                  void run(async () => {
                    await removeDevice(device.id)
                    setDevice(emptyDevice())
                    setEditingDevice('')
                  }, 'Removed. Terminals made from it keep running their last command.')
                }
              >
                Remove
              </button>
            )}
          </div>
        </SettingsSection>
      </fieldset>
      {message && <SettingsFeedback error={isError}>{message}</SettingsFeedback>}
    </SettingsDialog>
  )
}
