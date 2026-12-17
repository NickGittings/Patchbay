import { useRoleSettings } from './RoleDraft'
import { useStore } from '../store'
import { profileHookProvider } from '../lib/agentProfiles'
import { agentDevices, planTerminals } from '../lib/plan'
import { RoleModels } from './ModelPicker'
import { assigned } from '../lib/agentRoles'
import ReviewerPicker from './ReviewerPicker'
import { SettingsSection } from './SettingsDialog'

/** The one place sub-builders are set: the global role picks the presets (and turns them on for
 * Chat and the regular flow), and the project lead's team keeps only its concurrency. */
export default function ChatWorkerSettings() {
  const devices = useStore((s) => s.devices)
  const agents = agentDevices(devices)
  const { roles, setRoles, team, limit, setLimit } = useRoleSettings()
  // Chat's lead can start only presets with a provider adapter or hook profile, as
  // `syncTeamCatalog` offers them; the regular flow can use the rest.
  const chatUsable = new Set(
    planTerminals(devices)
      .filter((t) => !!(profileHookProvider(t.command) ?? t.adapter))
      .map((t) => t.id),
  )
  const unusable = (roles.worker ?? [])
    .filter((id) => !chatUsable.has(id))
    .map((id) => devices.find((d) => d.id === id)?.name ?? id)
  return (
    <SettingsSection title="Sub-builders">
      <RoleModels
        role="worker"
        agents={agents}
        presets={assigned(devices, roles, 'worker')}
        pair={assigned(devices, roles, 'worker').length === 1 && (roles.worker?.length ?? 0) === 1}
      >
        <div className="settings-field">
          <span title="Agents the lead and Build can start for parallel work. None turns sub-builders off.">
            Agents
          </span>
          <ReviewerPicker
            label="Sub-builders"
            agents={agents}
            selected={roles.worker ?? []}
            showMissing
            dropdown
            emptyLabel="Off"
            onChange={(next) => {
              const { worker: _, ...rest } = roles
              setRoles(next.length ? { ...rest, worker: next } : rest)
            }}
          />
        </div>
      </RoleModels>
      {unusable.length > 0 && (
        <p className="hint">
          {unusable.length === (roles.worker ?? []).length
            ? 'Chat’s lead can’t start any of these agents, so its sub-builders stay off.'
            : 'Chat’s lead can’t start some of these agents.'}{' '}
          Chat sub-builders need an installed Claude, Codex, Antigravity or Muse preset, or an
          OpenCode local model ({unusable.join(', ')} can’t be used).
        </p>
      )}
      {team && (
        <label className="settings-field">
          Concurrent sub-builders
          <input
            aria-label="Concurrent sub-builders"
            type="number"
            min={1}
            max={8}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
      )}
    </SettingsSection>
  )
}
