import { useState } from 'react'
import { useStore } from '../store'
import { controlTeam, LEAD_HOME_TASK, useChatTeams, type ChatTeam } from '../lib/chatTeams'
import { agentDevices } from '../lib/plan'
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
      {team && <ConcurrencyField key={team.id} team={team} />}
    </SettingsSection>
  )
}

function ConcurrencyField({ team }: { team: ChatTeam }) {
  const [limit, setLimit] = useState(String(team.limit))
  const [error, setError] = useState('')
  return (
    <>
      <label className="settings-field">
        Concurrent sub-builders
        <input
          aria-label="Concurrent sub-builders"
          type="number"
          min={1}
          max={8}
          value={limit}
          onChange={async (e) => {
            setLimit(e.target.value)
            setError('')
            const next = Number(e.target.value)
            if (!Number.isInteger(next) || next < 1 || next > 8 || next === team.limit) return
            try {
              await controlTeam(team, { kind: 'settings', workers: team.workers, limit: next })
            } catch (err) {
              setError(String(err))
            }
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
    </>
  )
}
