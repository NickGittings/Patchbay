import { settledSessions } from '../lib/settledSessions'
import { useShallow } from 'zustand/react/shallow'
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import type { SessionRecord } from '../types'
import { agentDevices } from '../lib/plan'
import { awaitsForgottenLead, chatAutoActive, chatBusy, chatRecipient } from '../lib/chat'
import { EMPTY_SIMPLE_UI, simpleKey, useSimpleUi } from '../lib/simpleUi'
import { useChatTeams } from '../lib/chatTeams'
import { changeChatAgent, defaultChatPreset, pickerAgent } from '../lib/chatAgent'
import { autoOf, simpleOf } from '../lib/chatHome'
import { modelFor, ownModel, presetLabel } from '../lib/agentModels'

export default function ChatAgentPicker({
  records,
  task,
}: {
  records: SessionRecord[]
  /** The worktree whose conversation this is: Chat's lead lives in the project folder. */
  task: string | null
}) {
  const s = useStore(
    useShallow((s) => ({
      project: s.project,
      devices: s.devices,
      sessions: settledSessions(s.sessions),
      selectedAgent: simpleOf(s, task)?.selectedAgent,
      autoStatus: autoOf(s, task)?.status,
      agentRoles: s.agentRoles,
      workspaceSettings: s.workspaceSettings,
    })),
  )
  const projectId = s.project?.id ?? ''
  const key = simpleKey(projectId, task)
  const team = useChatTeams((s) => s.teams[projectId]?.find((t) => t.task === task))
  const ui = useSimpleUi((u) => u.worktrees[key] ?? EMPTY_SIMPLE_UI)
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState('')
  const [error, setError] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const recipient = chatRecipient(records, s.selectedAgent)
  const preset = defaultChatPreset(
    s.devices,
    s.agentRoles,
    ui.chatPreset ?? s.workspaceSettings.chatAgent,
  )
  const presets = agentDevices(s.devices)
  // The conversation's partner is its lead, or the agent that becomes it, unless another agent was
  // picked to talk to.
  const lead = !recipient || !team || recipient.id === team.lead.sessionId
  // A team can replace its lead at any time; only an unmanaged agent has to finish first.
  const leadBusy = chatBusy(s.sessions[team?.lead.sessionId ?? recipient?.id ?? ''])
  const disabled =
    !!ui.pendingAction ||
    !!ui.pendingWorkflow ||
    // A change waiting on a forgotten lead settles only once a lead exists, so picking one may.
    (!!team?.reset && !awaitsForgottenLead(team, records)) ||
    chatAutoActive(s.autoStatus) ||
    (!team && (!!ui.queued || leadBusy))
  const current = pickerAgent(recipient, team, s.devices, preset)
  const currentPresetId = current.presetId
  const currentModel = current.model
  const currentLabel = current.label

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
        setConfirming('')
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        const hadFocus = !!rootRef.current?.contains(document.activeElement)
        setOpen(false)
        setConfirming('')
        if (hadFocus) triggerRef.current?.focus()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const change = async (id: string) => {
    setConfirming('')
    if (!id || disabled || !projectId) return
    setError('')
    if (!recipient && !team) {
      useSimpleUi.getState().patch(key, { chatPreset: id })
      setOpen(false)
      return
    }
    try {
      await changeChatAgent(projectId, task, id)
      useSimpleUi.getState().patch(key, { composerError: undefined })
      setOpen(false)
    } catch (e) {
      setError(String(e))
      // Keep the popover visible if the user closed it while switching, so the failure isn't hidden.
      setOpen(true)
    }
  }

  const pick = (id: string) => {
    if (disabled) return
    // Clicking the already-active lead preset is a no-op, unless another model was chosen for it
    // since; close instead of restarting the lead.
    const picked = presets.find((a) => a.id === id)
    const model = picked && (modelFor('chat', picked) ?? ownModel(picked))
    // A failed replacement names another agent, so picking the forgotten lead's own changes it.
    const active = lead && id === currentPresetId && !team?.reset?.launch
    if (active && ((!recipient && !team) || model === currentModel)) {
      setOpen(false)
      setConfirming('')
      return
    }
    if (team && leadBusy) setConfirming(id)
    else void change(id)
  }

  const pending = presets.find((a) => a.id === confirming)
  return (
    <div className="chat-agent-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="chat-lead-pill"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${lead ? 'Lead' : 'Agent'}: ${currentLabel}`}
        title={`Switch ${lead ? 'lead' : 'agent'} (${currentLabel})`}
        onClick={() => {
          setOpen((was) => !was)
          setConfirming('')
          setError('')
        }}
      >
        <span className="chat-lead-pill-name">{currentLabel}</span>
        <span className="chat-lead-caret" aria-hidden>
          ▾
        </span>
      </button>
      <div
        className="chat-agent-switch"
        role={open ? 'dialog' : undefined}
        aria-label="Switch chat lead"
        data-open={open || undefined}
        aria-hidden={!open}
        inert={!open}
      >
        <p className="chat-agent-switch-note">
          Switching also starts a fresh conversation; any running sub-builders keep going and the
          new lead picks them up.
        </p>
        {/* Closed, it stays mounted for its exit transition but exposes no list roles. */}
        <div
          className="chat-agent-switch-list"
          role={open ? 'listbox' : undefined}
          aria-label="Agent presets"
        >
          {presets.map((a) => {
            const current = lead && currentPresetId === a.id
            return (
              <button
                type="button"
                key={a.id}
                role={open ? 'option' : undefined}
                aria-selected={open ? current : undefined}
                className={`chat-agent-option${current ? ' active' : ''}`}
                disabled={disabled}
                onClick={() => pick(a.id)}
              >
                <span className="chat-agent-option-name">{presetLabel(a, 'chat')}</span>
                {current && (
                  <span className="chat-agent-option-check" aria-hidden>
                    ✓
                  </span>
                )}
              </button>
            )
          })}
        </div>
        {pending && (
          <div className="chat-agent-confirm" role="group" aria-label="Confirm agent switch">
            <p>
              This stops the lead’s current turn and drops any question it is waiting on. Files it
              already wrote stay in the worktree.
            </p>
            <div className="chat-agent-confirm-actions">
              <button type="button" disabled={disabled} onClick={() => void change(pending.id)}>
                Stop and switch to {presetLabel(pending, 'chat')}
              </button>
              <button type="button" onClick={() => setConfirming('')}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {error && (
          <p className="chat-agent-switch-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
