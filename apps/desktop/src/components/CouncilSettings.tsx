import { useRoleSettings } from './RoleDraft'
import { useState } from 'react'
import { useStore } from '../store'
import {
  type CouncilSettings as CouncilValue,
  cancelCouncil,
  savedCouncil,
  showReviewInSettings,
} from '../lib/council'
import { commandProfile } from '../lib/agentProfiles'
import type { DeviceManifest } from '../types'
import { controlTeam, LEAD_HOME_TASK, useChatTeams } from '../lib/chatTeams'
import { modelFor, ownModel } from '../lib/agentModels'
import { roleDevices } from '../lib/agentRoles'
import ModelPicker from './ModelPicker'
import ReviewerPicker from './ReviewerPicker'
import { SettingsSection } from './SettingsDialog'

export default function CouncilSettings({
  agents,
  value,
}: {
  agents: DeviceManifest[]
  value: CouncilValue
}) {
  const { roles, settings, setSettings, models } = useRoleSettings()
  const devices = useStore((s) => s.devices)
  const projectId = useStore((s) => s.project?.id)
  const teams = useChatTeams((s) => s.teams)
  const [error, setError] = useState('')
  // Their models are under Review in Role defaults.
  const reviewers = roleDevices(devices, roles, 'review')
  const missing = value.members.some((id) => !agents.some((a) => a.id === id))
  const valid = value.members.length >= 2 && !missing
  const update = (next: typeof value) =>
    setSettings({
      ...settings,
      reviewCouncil: { ...next, enabled: next.enabled && next.members.length >= 2 },
    })
  const team = teams[projectId ?? '']?.find((t) => t.task === LEAD_HOME_TASK)
  const reviews = team?.requests?.filter(showReviewInSettings) ?? []
  return (
    <SettingsSection title="Review council">
      <label className="settings-toggle">
        <input
          type="checkbox"
          checked={value.enabled}
          disabled={!valid && !value.enabled}
          onChange={(e) => update({ ...value, enabled: e.target.checked })}
        />
        Allow the lead to convene a council
      </label>
      <p className="hint">
        Each member reviews separately using its Review model. This can increase costs and use
        subscription limits faster.
      </p>
      <div className="settings-field">
        <span>Members</span>
        <ReviewerPicker
          label="Council members"
          agents={agents}
          selected={value.members}
          showMissing
          missingLabel="unavailable"
          dropdown
          emptyLabel="None"
          describe={(agent) => {
            const provider = commandProfile(agent.command)?.openRouter
              ? 'OpenRouter'
              : (agent.adapter ?? 'profile')
            const model = modelFor('review', agent, models) ?? ownModel(agent) ?? 'provider default'
            return `${agent.name} · ${provider} · ${model}`
          }}
          onChange={(members) => update({ ...value, members })}
        />
      </div>
      {!valid && (
        <p className="hint" role={value.enabled ? 'alert' : undefined}>
          {missing
            ? 'Remove unavailable presets and choose at least two available members.'
            : 'Choose at least two members to enable council reviews.'}
        </p>
      )}
      {agents
        .filter((a) => value.members.includes(a.id) && !reviewers.some((r) => r.id === a.id))
        .map((a) => (
          <ModelPicker key={a.id} role="review" roleName="Review" preset={a} />
        ))}
      <label className="settings-field">
        Concurrent reviewers
        <select
          value={value.concurrency}
          onChange={(e) => update({ ...value, concurrency: Number(e.target.value) })}
        >
          {Array.from({ length: 8 }, (_, i) => i + 1).map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      {reviews.map((request) => {
        const council = request.action === 'startCouncilReview'
        return (
          <div key={request.id}>
            <p role="status">
              {council ? 'Council' : 'Lead review'}: {request.state}
            </p>
            {savedCouncil(request)?.members.map((m) => (
              <p key={m.preset.id}>
                {m.preset.name}: {m.state}
                {m.error && ` — ${m.error}`}
              </p>
            ))}
            {request.state !== 'failed' && (
              <button
                onClick={() => void cancelCouncil(team!, request).catch((e) => setError(String(e)))}
              >
                {council ? 'Cancel council' : 'Cancel review'}
              </button>
            )}
            {council && request.state === 'failed' && (
              <button
                onClick={() =>
                  void controlTeam(team!, { kind: 'retryCouncil', id: request.id }).catch((e) =>
                    setError(String(e)),
                  )
                }
              >
                Run council again
              </button>
            )}
          </div>
        )
      })}
      {error && <p role="alert">{error}</p>}
    </SettingsSection>
  )
}
