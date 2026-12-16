import { discardSettings } from '../lib/confirm'
import { RoleDraft, useRoleDraft } from './RoleDraft'
import { useState, Fragment, type ComponentProps } from 'react'
import CouncilSettings from './CouncilSettings'
import ChatWorkerSettings from './ChatWorkerSettings'
import { useRail } from '../lib/rail'
import SettingsDialog, { SettingsSection } from './SettingsDialog'
import ReviewerPicker from './ReviewerPicker'
import ModelPicker from './ModelPicker'
import { assigned, ROLE_LABELS, roleDevice, roleDevices } from '../lib/agentRoles'
import { loadModels, useModelLists, modelProvider, type ModelRole } from '../lib/agentModels'
import { AGENT_PROVIDERS } from '../lib/providers'
import { defaultChatPreset } from '../lib/chatAgent'
import { LEAD_HOME_TASK, useChatTeams } from '../lib/chatTeams'
import { CHAT_WORKFLOW } from '../lib/chatWorkflowSettings'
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
  const [modelRole, setModelRole] = useState<ModelRole>('chat')
  const agents = agentDevices(devices)
  const { chatAgent, chatWorkflow, autoWorktreeCleanup: worktreeCleanup } = settings
  const chatDefault = defaultChatPreset(devices, roles, chatAgent)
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
  const models = (role: AgentRole, presets: ComponentProps<typeof ModelPicker>['preset'][]) =>
    presets.map((preset) => (
      <ModelPicker
        key={`${role}:${preset.id}`}
        role={role}
        roleName={ROLE_LABELS[role]}
        preset={preset}
      />
    ))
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
          <p role="alert">Check model IDs and the sub-builder limit before saving.</p>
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
        <SettingsSection title="Provider models">
          <label className="settings-field">
            Choose models for
            <select
              autoFocus
              value={modelRole}
              onChange={(e) => setModelRole(e.target.value as ModelRole)}
            >
              <option value="chat">Chat agent</option>
              {AGENT_ROLES.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <p className="hint">Choices are saved per role and preset. Assignments stay the same.</p>
          {agents.filter(modelProvider).map((preset) => (
            <ModelPicker
              key={modelRole + ':' + preset.id}
              role={modelRole}
              roleName={modelRole === 'chat' ? 'Chat agent' : ROLE_LABELS[modelRole]}
              preset={preset}
              scopeLabel="Provider models"
            />
          ))}
        </SettingsSection>
        <SettingsSection title="Chat agent">
          <label className="settings-field">
            Chat agent
            <select
              aria-label="Chat agent"
              value={chatDefault?.id ?? String(chatAgent ?? '')}
              onChange={(e) => setSettings({ ...settings, chatAgent: e.target.value })}
            >
              {!chatDefault && (
                <option value={String(chatAgent ?? '')}>Unavailable agent — choose another</option>
              )}
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          {chatDefault && (
            <ModelPicker
              key={chatDefault.id}
              role="chat"
              roleName="Chat agent"
              preset={chatDefault}
            />
          )}
          <p className="hint">
            A running lead keeps its model, New chat included, until you choose it again in Chat’s
            lead picker.
          </p>
          <label className="settings-field">
            <input
              type="checkbox"
              checked={chatWorkflow}
              onChange={(e) => setSettings({ ...settings, [CHAT_WORKFLOW]: e.target.checked })}
            />
            Patchbay workflow
          </label>
          <p className="hint">
            Off: the lead answers you directly, reads the code itself and starts agents to make
            changes. On: the lead proposes stories and runs plan → build → review stages, handing
            all work, questions included, to agents. Also available from the Workflow toggle in the
            Chat composer. Applies with your next message.
          </p>
          <label className="settings-field">
            <input
              type="checkbox"
              role="switch"
              checked={worktreeCleanup}
              onChange={(e) =>
                setSettings({ ...settings, [AUTO_WORKTREE_CLEANUP]: e.target.checked })
              }
            />
            Auto decides whether to delete merged worktrees
          </label>
          <p className="hint">
            After Auto’s merge, deletes the worktree and branch unless the run worked in the project
            folder, a story is unfinished or an agent is open there, or work is uncommitted or
            unmerged. Also available by asking the Chat lead.
          </p>
        </SettingsSection>
        <ChatWorkerSettings />
        <CouncilSettings />
        <SettingsSection title="Role defaults">
          {AGENT_ROLES.map((role) => {
            if (role === 'review')
              return (
                <Fragment key={role}>
                  {reviewers}
                  {models(role, roleDevices(devices, roles, role))}
                </Fragment>
              )
            // Sub-builders have their own section above.
            if (role === 'worker') return null
            if (role === 'scan')
              return (
                <Fragment key={role}>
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
                  {models(role, assigned(devices, roles, role))}
                </Fragment>
              )
            const id = roles[role]?.[0] ?? ''
            const missing = id && !agents.some((a) => a.id === id)
            return (
              <Fragment key={role}>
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
                {models(
                  role,
                  role === 'task' && !(id && !missing) && leadDefault
                    ? [leadDefault]
                    : launched(role),
                )}
              </Fragment>
            )
          })}
        </SettingsSection>
      </SettingsDialog>
    </RoleDraft.Provider>
  )
}
