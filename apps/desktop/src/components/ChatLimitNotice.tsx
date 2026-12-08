import { useState } from 'react'
import { useStore } from '../store'
import type { SessionRecord } from '../types'
import { agentDevices } from '../lib/plan'
import { chatAutoActive, chatRecipient, limitStopped, recipientProvider } from '../lib/chat'
import { changeChatAgent } from '../lib/chatAgent'
import { useChatTeams } from '../lib/chatTeams'
import { autoOf, simpleOf } from '../lib/chatHome'
import { useClockNow } from '../lib/clock'
import { EMPTY_SIMPLE_UI, simpleKey, useSimpleUi } from '../lib/simpleUi'
import { exhaustedWindows, presetExhausted, resetLabel, resetsIn, useUsage } from '../lib/usage'
import { baseProvider, providerLabel } from '../lib/providers'
import type { CoordinationTrayRow } from './ChatCoordination'
import { MenuItem } from './Menu'

/** A recipient stopped by its usage limit, formatted as a status-tray row. */
export function useLimitTrayRows(
  records: SessionRecord[],
  task: string | null,
  conversationScope?: string,
): CoordinationTrayRow[] {
  const s = useStore()
  const projectId = s.project?.id ?? ''
  const team = useChatTeams((t) => t.teams[projectId]?.find((team) => team.task === task))
  const ui = useSimpleUi((u) => u.worktrees[simpleKey(projectId, task)] ?? EMPTY_SIMPLE_UI)
  const usage = useUsage((u) => u.usage)
  const recipient = chatRecipient(records, simpleOf(s, task)?.selectedAgent)
  const errorScope = `${projectId}:${task ?? ''}:${recipient?.id ?? ''}:${conversationScope ?? ''}`
  const [errorState, setErrorState] = useState<{ scope: string; text: string }>({
    scope: '',
    text: '',
  })
  const error = errorState.scope === errorScope ? errorState.text : ''
  const session = recipient && s.sessions[recipient.id]
  const provider = recipient ? recipientProvider(recipient) : null
  const presets = agentDevices(s.devices)
  const now = useClockNow(
    [
      ...exhaustedWindows(usage, provider, 0),
      ...presets.flatMap((preset) => presetExhausted(usage, preset, 0)),
    ].map((w) => w.window.resetsAtMs),
  )
  if (!recipient || !limitStopped(session)) return []
  const base = baseProvider(provider)
  const name = base ? providerLabel(base) : recipient.metadata.name
  const resetsAt = Math.max(
    0,
    ...exhaustedWindows(usage, provider, now).map((w) => w.window.resetsAtMs),
  )
  const isLead = team?.lead.sessionId === recipient.id
  const disabled =
    !!ui.pendingAction ||
    !!ui.pendingWorkflow ||
    !!team?.reset ||
    chatAutoActive(autoOf(s, task)?.status)
  const command = recipient.metadata.command || recipient.spec.command
  const linked = recipient.metadata.device
  // The lead's own preset, by its link first: an edited preset's command has changed.
  const own = (preset: { id: string; command: string }) =>
    linked ? preset.id === linked : preset.command === command
  const alternatives = isLead ? presets.filter((preset) => !own(preset)) : []
  const inlinePresets = alternatives.slice(0, 2)
  const overflowPresets = alternatives.slice(2)
  const switchTo = (presetId: string) => {
    setErrorState({ scope: errorScope, text: '' })
    changeChatAgent(projectId, task, presetId).catch((e) =>
      setErrorState({ scope: errorScope, text: String(e) }),
    )
  }
  const rows: CoordinationTrayRow[] = [
    {
      id: 'chat-limit-notice',
      priority: 48,
      tone: 'warning',
      role: 'status',
      className: 'chat-limit-notice',
      content: (
        <>
          {name} stopped at its usage limit.{' '}
          {resetsAt
            ? `Resets ${resetLabel(resetsAt, now)} · in ${resetsIn(resetsAt, now)}.`
            : 'Send again once it resets.'}
        </>
      ),
      actions: inlinePresets.length ? (
        <>
          {inlinePresets.map((preset) => {
            const blocked = presetExhausted(usage, preset, now).length > 0
            return (
              <button
                key={preset.id}
                disabled={disabled || blocked}
                title={blocked ? `${preset.name} is also at its usage limit` : undefined}
                onClick={() => switchTo(preset.id)}
              >
                Continue with {preset.name}
              </button>
            )
          })}
        </>
      ) : undefined,
      overflowLabel: 'More agents to continue with',
      overflow: overflowPresets.length ? (
        <>
          {overflowPresets.map((preset) => {
            const blocked = presetExhausted(usage, preset, now).length > 0
            return (
              <MenuItem
                key={preset.id}
                disabled={disabled || blocked}
                title={blocked ? `${preset.name} is also at its usage limit` : undefined}
                onClick={() => switchTo(preset.id)}
              >
                Continue with {preset.name}
              </MenuItem>
            )
          })}
        </>
      ) : undefined,
    },
  ]
  if (error) {
    rows.push({
      id: 'chat-limit-error',
      priority: 26,
      tone: 'error',
      role: 'alert',
      content: error,
    })
  }
  return rows
}
