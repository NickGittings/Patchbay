import { useEffect, useState } from 'react'
import { LEAD_REDIRECT } from '../lib/autoSettings'
import { discardSettings } from '../lib/confirm'
import { RoleDraft, useRoleDraft } from './RoleDraft'
import BackupSettings from './BackupSettings'
import CouncilSettings from './CouncilSettings'
import ChatWorkerSettings from './ChatWorkerSettings'
import { useRail } from '../lib/rail'
import SettingsDialog, { SettingsSection } from './SettingsDialog'
import ReviewerPicker from './ReviewerPicker'
import { RoleModels } from './ModelPicker'
import { commandProfile } from '../lib/agentProfiles'
import { councilSettings } from '../lib/council'
import { assigned, ROLE_LABELS, roleDevice, roleDevices } from '../lib/agentRoles'
import { loadModels, useModelLists } from '../lib/agentModels'
import { AGENT_PROVIDERS } from '../lib/providers'
import { defaultChatPreset } from '../lib/chatAgent'
import { LEAD_HOME_TASK, useChatTeams } from '../lib/chatTeams'
import { CHAT_WORKFLOW } from '../lib/chatWorkflowSettings'
import {
  READ_ONLY_LEAD,
  loadReadOnlyLeadCapabilities,
  readOnlySupportFor,
} from '../lib/leadReadOnly'
import type { ReadOnlyLeadSupport } from '../lib/ipc'
import { DANGEROUSLY_APPROVE_PERMISSIONS } from '../lib/agentPermissions'
import { CONTINUE_REVIEW } from '../lib/fixOwner'
import { AUTO_WORKTREE_CLEANUP } from '../lib/worktreeCleanup'
import { agentDevices } from '../lib/plan'
import { useStore } from '../store'
import { AGENT_ROLES, type AgentRole } from '../types'

const DEFAULTS: Record<AgentRole, string> = {
  scan: 'Off',
  worker: 'Off',
  plan: 'the first agent preset',
  implement: 'the planner’s agent',
  review: 'the first agent preset',
  fix: 'the reviewer’s agent',
  merge: 'the first agent preset',
  task: 'the lead’s agent',
}

/** Global agents per role; dialogs and Auto may override them per run. */
export default function AgentRolesPanel({ onClose }: { onClose: () => void }) {
  const devices = useStore((s) => s.devices)
  const draft = useRoleDraft()
  const { roles, setRoles, settings, setSettings } = draft
  const agents = agentDevices(devices)
  const councilAgents = agents.filter((a) => !!(a.adapter || commandProfile(a.command)))
  const council = councilSettings(settings.reviewCouncil, roles.review)
  const { chatAgent, chatWorkflow, autoWorktreeCleanup: worktreeCleanup } = settings
  const chatDefault = defaultChatPreset(devices, roles, chatAgent)
  const [readOnlyCaps, setReadOnlyCaps] = useState<Record<string, ReadOnlyLeadSupport> | null>(null)
  useEffect(() => {
    let active = true
    void loadReadOnlyLeadCapabilities().then((caps) => {
      if (active) setReadOnlyCaps(caps)
    })
    return () => {
      active = false
    }
  }, [])
  const readOnlySupport = readOnlySupportFor(chatDefault?.adapter, readOnlyCaps)
  const projectId = useStore((s) => s.project?.id ?? '')
  const lead = useChatTeams(
    (s) => s.teams[projectId]?.find((t) => t.task === LEAD_HOME_TASK)?.lead.preset,
  )
  // Quick tasks follow the lead in use, which the composer can switch from the default.
  const leadDefault = lead
    ? (agents.find((a) => a.id === (lead.device ?? lead.id)) ?? lead)
    : chatDefault
  const lists = useModelLists()
  const loaded = AGENT_PROVIDERS.filter((provider) => lists[provider])
  /** The preset `role` launches while nothing is assigned to it, as `DEFAULTS` words it. */
  const fallback = (role: AgentRole) =>
    role === 'implement'
      ? roleDevice(devices, roles, 'plan')
      : role === 'fix'
        ? roleDevice(devices, roles, 'review')
        : undefined
  /**
   * The presets `role` can launch with a model: while nothing is assigned, the Builder takes
   * whichever agent planned, and Fix the first preset of whichever provider reviewed.
   */
  const launched = (role: AgentRole) => {
    const first = roleDevice(devices, roles, role, fallback(role))
    if (assigned(devices, roles, role).length || (role !== 'implement' && role !== 'fix'))
      return [first].filter(Boolean)
    const others =
      role === 'implement'
        ? agents
        : agents.filter((a, i) => agents.findIndex((b) => b.adapter === a.adapter) === i)
    return [...new Set([first, ...others])].filter(Boolean)
  }
  const reviewers = (
    <div key="review" className="settings-field">
      <span title="Select several agents to review independently in parallel.">Review</span>
      <ReviewerPicker
        agents={agents}
        selected={roles.review ?? []}
        showMissing
        dropdown
        emptyLabel={`Default: ${DEFAULTS.review}`}
        onChange={(next) => {
          const { review: _, ...rest } = roles
          setRoles(next.length ? { ...rest, review: next } : rest)
        }}
      />
    </div>
  )
  return (
    <RoleDraft.Provider value={draft}>
      <SettingsDialog
        dirty={draft.dirty}
        invalid={draft.invalid}
        onSave={draft.save}
        title="Agent roles"
        subtitle="Default agents for all projects"
        behavior="Save to apply defaults across all projects. Individual runs can override these defaults."
        onClose={onClose}
      >
        {draft.invalid && (
          <p role="alert">
            Check model IDs, backup limits and the sub-builder limit before saving.
          </p>
        )}
        <div className="settings-actions">
          <button
            onClick={async () => {
              if (!draft.dirty || (await discardSettings()))
                useRail.setState({ settings: 'profiles' })
            }}
          >
            Manage agent profiles…
          </button>
          <button
            disabled={!loaded.length || loaded.some((provider) => lists[provider]?.loading)}
            title="Refresh the model catalog for each provider"
            onClick={() => loaded.forEach((provider) => void loadModels(provider, true))}
          >
            Refresh model lists
          </button>
        </div>
        <SettingsSection title="Chat agent">
          <RoleModels role="chat" agents={agents} presets={chatDefault ? [chatDefault] : []}>
            <label className="settings-field">
              Agent
              <select
                autoFocus
                aria-label="Chat agent"
                value={chatDefault?.id ?? String(chatAgent ?? '')}
                onChange={(e) => setSettings({ ...settings, chatAgent: e.target.value })}
              >
                {!chatDefault && (
                  <option value={String(chatAgent ?? '')}>
                    Unavailable agent — choose another
                  </option>
                )}
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name}
                  </option>
                ))}
              </select>
            </label>
          </RoleModels>
          <p className="hint">
            To change a running lead’s model, reselect it in Chat’s lead picker.
          </p>
          <label className="settings-toggle">
            <input
              type="checkbox"
              checked={chatWorkflow}
              onChange={(e) => setSettings({ ...settings, [CHAT_WORKFLOW]: e.target.checked })}
            />
            Patchbay workflow
          </label>
          <p className="hint">
            Let the lead coordinate planning, building and review. Turn off for direct answers and
            delegated changes. Applies with your next message.
          </p>
          <label className="settings-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={settings[READ_ONLY_LEAD]}
              onChange={(e) => setSettings({ ...settings, [READ_ONLY_LEAD]: e.target.checked })}
            />
            Read-only lead
          </label>
          <p className="hint">
            Discourages and restricts the lead from editing project files while allowing Patchbay
            commands. Takes effect when the lead next starts or restarts.
            {chatDefault ? ` ${chatDefault.name} (${readOnlySupport.enforcement}): ` : ' '}
            {readOnlySupport.note}
          </p>
          <label className="settings-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={settings[LEAD_REDIRECT]}
              onChange={(e) => setSettings({ ...settings, [LEAD_REDIRECT]: e.target.checked })}
            />
            Allow the lead to change Auto stages autonomously
          </label>
          <p className="hint">
            On autonomous runs, the lead can interrupt active agents and restart or change stages.
            Other runs require your instruction. Merge approval stays with you.
          </p>
          <label className="settings-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={worktreeCleanup}
              onChange={(e) =>
                setSettings({ ...settings, [AUTO_WORKTREE_CLEANUP]: e.target.checked })
              }
            />
            Automatically clean up worktrees after Auto and Chat lead merges
          </label>
          <p className="hint">
            Deletes the merged worktree and local branch when safe. Keeps the project folder and
            worktrees with unfinished stories, other agents, or uncommitted or unmerged work. Manual
            Review merges still ask.
          </p>
        </SettingsSection>
        <SettingsSection title="Permissions">
          <label className="settings-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={settings[DANGEROUSLY_APPROVE_PERMISSIONS]}
              onChange={(e) =>
                setSettings({ ...settings, [DANGEROUSLY_APPROVE_PERMISSIONS]: e.target.checked })
              }
            />
            Dangerously auto-approve permissions
          </label>
          <p className="hint">
            All agents, including planners, reviewers, scanners and Chat agents, can run any command
            and change any file your user account can, inside or outside your project, without
            asking. Turns off supported provider sandboxes. Applies when agents start or resume.
            Before leaving Claude unattended, start it interactively and review its one-time bypass
            warning. Claude waits for your choice. On macOS and Linux, Patchbay skips the Claude
            bypass flag when running as root.
          </p>
        </SettingsSection>
        <SettingsSection title="Role defaults">
          {AGENT_ROLES.map((role) => {
            if (role === 'review')
              return (
                <RoleModels
                  key={role}
                  role={role}
                  agents={agents}
                  presets={roleDevices(devices, roles, role)}
                  pair={
                    assigned(devices, roles, role).length === 1 && (roles.review?.length ?? 0) === 1
                  }
                  councilMembers={council.members.filter((id) =>
                    councilAgents.some((a) => a.id === id),
                  )}
                >
                  {reviewers}
                </RoleModels>
              )
            // Sub-builders have their own section.
            if (role === 'worker') return null
            if (role === 'scan')
              return (
                <RoleModels
                  key={role}
                  role={role}
                  agents={agents}
                  presets={assigned(devices, roles, role)}
                  pair={
                    assigned(devices, roles, role).length === 1 && (roles.scan?.length ?? 0) === 1
                  }
                >
                  <div className="settings-field">
                    <span>{ROLE_LABELS[role]}</span>
                    <ReviewerPicker
                      label={ROLE_LABELS[role]}
                      agents={agents}
                      selected={roles[role] ?? []}
                      showMissing
                      dropdown
                      emptyLabel="Off"
                      onChange={(next) => setRoles({ ...roles, scan: next })}
                    />
                  </div>
                </RoleModels>
              )
            const id = roles[role]?.[0] ?? ''
            const missing = id && !agents.some((a) => a.id === id)
            return (
              <RoleModels
                key={role}
                role={role}
                agents={agents}
                pair={role !== 'implement' && role !== 'fix' && !!id && !missing}
                presets={
                  role === 'task' && !(id && !missing) && leadDefault
                    ? [leadDefault]
                    : launched(role)
                }
              >
                <label className="settings-field">
                  {ROLE_LABELS[role]}
                  <select
                    aria-label={ROLE_LABELS[role]}
                    value={id}
                    onChange={(e) => {
                      const { [role]: _, ...rest } = roles
                      setRoles(e.target.value ? { ...rest, [role]: [e.target.value] } : rest)
                    }}
                  >
                    <option value="">Default: {DEFAULTS[role]}</option>
                    {missing && <option value={id}>{id} (not installed)</option>}
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                {role === 'fix' && (
                  <label className="settings-field">
                    Fix conversation
                    <select
                      title="Continue reviewer lets one Claude reviewer fix all findings with its review in mind. It starts fresh when the Fix agent uses another provider or profile, or the provider can’t continue. Auto uses this setting when a run starts."
                      value={settings[CONTINUE_REVIEW] ? 'continue' : 'fresh'}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          [CONTINUE_REVIEW]: e.target.value === 'continue',
                        })
                      }
                    >
                      <option value="continue">Continue reviewer</option>
                      <option value="fresh">Start fresh</option>
                    </select>
                  </label>
                )}
              </RoleModels>
            )
          })}
        </SettingsSection>
        <BackupSettings agents={agents} />
        <ChatWorkerSettings />
        <CouncilSettings agents={councilAgents} value={council} />
      </SettingsDialog>
    </RoleDraft.Provider>
  )
}
