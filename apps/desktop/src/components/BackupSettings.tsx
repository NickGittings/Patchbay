import { useEffect } from 'react'
import { loadBackupModels, strengthModels } from '../lib/agentBackups'
import {
  BACKUP_MODES,
  MAX_BACKUP_WAIT_MINUTES,
  MODEL_STRENGTHS,
  type AgentBackups,
  type BackupMode,
  type ModelStrength,
} from '../lib/backupSettings'
import { listsModels, modelProvider, useModelLists } from '../lib/agentModels'
import { AGENT_PROVIDERS, providerLabel } from '../lib/providers'
import { presetProvider } from '../lib/usage'
import { useStore } from '../store'
import type { AgentProvider, DeviceManifest } from '../types'
import { useRoleSettings } from './RoleDraft'
import { SettingsSection } from './SettingsDialog'

const MODES: Record<BackupMode, { label: string; hint: string }> = {
  ask: {
    label: 'Ask me',
    hint: 'Offers the next backup with its model ready. Nothing uses another subscription until you choose it.',
  },
  auto: {
    label: 'Switch automatically',
    hint: 'Starts the next backup, which uses that subscription. Each agent is tried once per stage.',
  },
  off: { label: 'Do nothing', hint: 'Shows the limit without offering a backup.' },
}
const STRENGTH_LABELS: Record<ModelStrength, string> = {
  strong: 'Strong',
  balanced: 'Balanced',
  fast: 'Fast',
}

/** What every role does when its agent runs out of usage. */
export default function BackupSettings({ agents }: { agents: DeviceManifest[] }) {
  const { backups, setBackups, waitMinutes, setWaitMinutes, switchPercent, setSwitchPercent } =
    useRoleSettings()
  const gateAuto = useStore((s) => s.usageSettings.gateAuto)
  const patch = (next: Partial<AgentBackups>) => setBackups({ ...backups, ...next })
  const automatic = agents.filter((a) => !!presetProvider(a))
  const providers = AGENT_PROVIDERS.filter((provider) =>
    agents.some((a) => modelProvider(a) === provider && listsModels(a)),
  )
  return (
    <SettingsSection title="Backups">
      <label className="settings-field">
        When an agent runs out of usage
        <select
          aria-label="When an agent runs out of usage"
          value={backups.mode}
          onChange={(e) => patch({ mode: e.target.value as BackupMode })}
        >
          {BACKUP_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {MODES[mode].label}
            </option>
          ))}
        </select>
      </label>
      <p className="hint">{MODES[backups.mode].hint}</p>
      {backups.mode !== 'off' && (
        <>
          <label className="settings-field">
            Backup order
            <select
              aria-label="Backup order"
              value={backups.order ? 'custom' : 'automatic'}
              onChange={(e) =>
                patch({
                  order: e.target.value === 'custom' ? automatic.map((a) => a.id) : undefined,
                })
              }
            >
              <option value="automatic">Automatic</option>
              <option value="custom">Custom</option>
            </select>
          </label>
          {backups.order ? (
            <BackupOrder
              agents={agents}
              order={backups.order}
              onChange={(order) => patch({ order })}
            />
          ) : (
            <p className="hint">
              Uses your other subscriptions in preset order. Local models and pay-per-use profiles
              are used only in a custom order.
            </p>
          )}
          <label className="settings-field">
            Switch before a stage at (% used)
            <input
              aria-label="Switch before a stage at percent used"
              inputMode="decimal"
              value={switchPercent}
              onChange={(e) => setSwitchPercent(e.target.value)}
            />
          </label>
          <p className="hint">
            Shared with the Usage panel. An agent that is already working continues until its limit
            stops it.
            {!gateAuto &&
              ' The Usage panel’s option to switch or pause at this threshold is off, so this has no effect until you turn it on.'}
          </p>
          {backups.mode === 'auto' && (
            <label className="settings-field">
              Wait instead if usage resets within (minutes)
              <input
                aria-label="Wait for a reset within minutes"
                type="number"
                min={0}
                max={MAX_BACKUP_WAIT_MINUTES}
                value={waitMinutes}
                onChange={(e) => setWaitMinutes(e.target.value)}
              />
            </label>
          )}
          <details>
            <summary>Model matches</summary>
            <p className="hint">
              A backup runs a model as strong as the one it replaces. A model you chose for a role
              above comes first. Change a match here once for every role.
            </p>
            {providers.map((provider) => (
              <StrengthRow key={provider} provider={provider} agents={agents} />
            ))}
          </details>
        </>
      )}
    </SettingsSection>
  )
}

function BackupOrder({
  agents,
  order,
  onChange,
}: {
  agents: DeviceManifest[]
  order: string[]
  onChange: (order: string[]) => void
}) {
  const move = (index: number, by: number) => {
    const next = [...order]
    ;[next[index], next[index + by]] = [next[index + by], next[index]]
    onChange(next)
  }
  const unused = agents.filter((a) => !order.includes(a.id))
  return (
    <div className="settings-field backup-order">
      <span>Try in this order</span>
      <ol>
        {order.map((id, i) => {
          const name = agents.find((a) => a.id === id)?.name ?? `${id} (not installed)`
          return (
            <li key={id}>
              <span>{name}</span>
              <button
                type="button"
                aria-label={`Move ${name} up`}
                disabled={!i}
                onClick={() => move(i, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Move ${name} down`}
                disabled={i === order.length - 1}
                onClick={() => move(i, 1)}
              >
                ↓
              </button>
              <button
                type="button"
                aria-label={`Remove ${name} from backups`}
                onClick={() => onChange(order.filter((o) => o !== id))}
              >
                ×
              </button>
            </li>
          )
        })}
      </ol>
      {!order.length && <p className="hint">No backups. Add at least one agent.</p>}
      {unused.length > 0 && (
        <select
          aria-label="Add a backup agent"
          value=""
          onChange={(e) => e.target.value && onChange([...order, e.target.value])}
        >
          <option value="">Add an agent…</option>
          {unused.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      )}
    </div>
  )
}

function StrengthRow({ provider, agents }: { provider: AgentProvider; agents: DeviceManifest[] }) {
  const { backups, setBackups } = useRoleSettings()
  const models = useModelLists((s) => s[provider]?.models) ?? []
  useEffect(() => {
    void loadBackupModels(agents.filter((a) => modelProvider(a) === provider))
  }, [agents, provider])
  const matched = strengthModels(provider, models)
  const chosen = backups.models[provider] ?? {}
  return (
    <fieldset className="backup-strengths">
      <legend>{providerLabel(provider)}</legend>
      {MODEL_STRENGTHS.map((strength) => {
        const value = chosen[strength] ?? ''
        const ids = [...new Set([matched[strength], value, ...models.map((m) => m.id)])].filter(
          (id): id is string => !!id,
        )
        return (
          <label key={strength}>
            {STRENGTH_LABELS[strength]}
            <select
              aria-label={`${providerLabel(provider)} ${strength} model`}
              value={value}
              onChange={(e) => {
                const { [strength]: _, ...rest } = chosen
                const group = e.target.value ? { ...rest, [strength]: e.target.value } : rest
                setBackups({ ...backups, models: { ...backups.models, [provider]: group } })
              }}
            >
              <option value="">
                {matched[strength] ? `Matched: ${matched[strength]}` : 'Default model'}
              </option>
              {ids.map((id) => (
                <option key={id} value={id}>
                  {models.find((m) => m.id === id)?.name ?? id}
                </option>
              ))}
            </select>
          </label>
        )
      })}
    </fieldset>
  )
}
