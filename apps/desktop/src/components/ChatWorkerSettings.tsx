import { useRef, useState } from 'react'
import { useStore } from '../store'
import { LEAD_HOME_TASK, updateTeamSettings, useChatTeams, type ChatTeam } from '../lib/chatTeams'
import { profileHookProvider } from '../lib/agentProfiles'
import { agentDevices, planTerminals } from '../lib/plan'
import ModelPicker from './ModelPicker'
import { assigned } from '../lib/agentRoles'
import ReviewerPicker from './ReviewerPicker'
import { SettingsSection } from './SettingsDialog'

/** The one place sub-builders are set: the global role picks the presets (and turns them on for
 * Chat and the regular flow), and the project lead's team keeps only its concurrency. */
export default function ChatWorkerSettings() {
  const devices = useStore((s) => s.devices)
  const roles = useStore((s) => s.agentRoles)
  const setRoles = useStore((s) => s.setAgentRoles)
  const projectId = useStore((s) => s.project?.id)
  // The project's one lead owns the sub-builders, whichever worktree is in focus.
  const team = useChatTeams((s) => s.teams[projectId ?? '']?.find((t) => t.task === LEAD_HOME_TASK))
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
      <div className="settings-field">
        <span title="Agents the lead and Build can start for parallel work. None turns sub-builders off.">
          Agents
        </span>
        <ReviewerPicker
          label="Sub-builders"
          agents={agentDevices(devices)}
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
      {assigned(devices, roles, 'worker').map((preset) => (
        <ModelPicker key={preset.id} role="worker" roleName="Sub-builders" preset={preset} />
      ))}
      {unusable.length > 0 && (
        <p className="hint">
          {unusable.length === (roles.worker ?? []).length
            ? 'Chat’s lead can’t start any of these agents, so its sub-builders stay off.'
            : 'Chat’s lead can’t start some of these agents.'}{' '}
          Chat sub-builders need an installed Claude, Codex, Antigravity or Muse preset, or an
          OpenCode local model ({unusable.join(', ')} can’t be used).
        </p>
      )}
      {team && <ConcurrencyField key={team.id} team={team} />}
    </SettingsSection>
  )
}

function ConcurrencyField({ team }: { team: ChatTeam }) {
  // Edited text, until its save settles; otherwise the field shows the team's saved limit.
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const latest = useRef(0)
  return (
    <>
      <label className="settings-field">
        Concurrent sub-builders
        <input
          aria-label="Concurrent sub-builders"
          type="number"
          min={1}
          max={8}
          value={draft ?? String(team.limit)}
          onChange={async (e) => {
            const text = e.target.value
            setDraft(text)
            setError('')
            const next = Number(text)
            if (!Number.isInteger(next) || next < 1 || next > 8) return
            const request = ++latest.current
            try {
              await updateTeamSettings(team, { limit: next })
            } catch (err) {
              if (request === latest.current) setError(String(err))
            } finally {
              // Only the last save settles the field, which then shows what the team holds.
              if (request === latest.current) setDraft(null)
            }
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
    </>
  )
}
