import { settledSessions } from '../lib/settledSessions'
import { useShallow } from 'zustand/react/shallow'
import { useEffect, useState } from 'react'
import { useStore } from '../store'
import type { DeviceManifest, SessionRecord } from '../types'
import {
  backupContext,
  backupPresets,
  loadBackupModels,
  recordPreset,
  savedBackups,
} from '../lib/agentBackups'
import { recordedModel, useModelLists } from '../lib/agentModels'
import { limitKey, useLimits } from '../lib/limitState'
import {
  useOtherLimits,
  backupLabel,
  useLimitedWork,
  type LimitNoticeState,
} from '../lib/useLimitedWork'
import { LimitResume, AlwaysSwitchItem, LimitMenuItems, LimitPrimary } from './LimitNotice'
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

/** A team's failed job has its own row, with Retry with…. Other provider jobs have only this one. */
const hasTeamRow = ({ work }: LimitNoticeState) => !!work.job?.run.chatTeam

/** A recipient stopped by its usage limit, formatted as a status-tray row. */
export function useLimitTrayRows(
  records: SessionRecord[],
  task: string | null,
  conversationScope?: string,
): CoordinationTrayRow[] {
  const s = useStore(
    useShallow((s) => ({
      project: s.project,
      devices: s.devices,
      sessions: settledSessions(s.sessions),
      selectedAgent: simpleOf(s, task)?.selectedAgent,
      autoStatus: autoOf(s, task)?.status,
    })),
  )
  const projectId = s.project?.id ?? ''
  const team = useChatTeams((t) => t.teams[projectId]?.find((team) => team.task === task))
  const ui = useSimpleUi((u) => u.worktrees[simpleKey(projectId, task)] ?? EMPTY_SIMPLE_UI)
  const usage = useUsage((u) => u.usage)
  const recipient = chatRecipient(records, s.selectedAgent)
  const errorScope = `${projectId}:${task ?? ''}:${recipient?.id ?? ''}:${conversationScope ?? ''}`
  const [errorState, setErrorState] = useState<{ scope: string; text: string }>({
    scope: '',
    text: '',
  })
  const error = errorState.scope === errorScope ? errorState.text : ''
  const session = recipient && s.sessions[recipient.id]
  const stages = useLimitedWork()
  const { waits, busy, failed } = useLimits()
  const { mode } = savedBackups()
  const provider = recipient ? recipientProvider(recipient) : null
  const presets = agentDevices(s.devices)
  // The lead isn't limited work, so its backups' model lists load here.
  useModelLists()
  const leadLimited = limitStopped(session) && team?.lead.sessionId === recipient?.id
  useEffect(() => {
    if (leadLimited) void loadBackupModels(agentDevices(s.devices))
  }, [leadLimited, s.devices])
  const now = useClockNow(
    [
      ...exhaustedWindows(usage, provider, 0),
      ...presets.flatMap((preset) => presetExhausted(usage, preset, 0)),
    ].map((w) => w.window.resetsAtMs),
  )
  const stageRows = stages
    .filter((state) => !hasTeamRow(state) && state.work.sid !== recipient?.id)
    .map((state): CoordinationTrayRow => ({
      id: `limit:${state.work.key}`,
      priority: 47,
      tone: 'warning',
      role: 'status',
      className: 'chat-limit-notice',
      content: (
        <>
          {state.text}
          <LimitResume limit={state.work.key} />
          {state.error && <> {state.error}</>}
        </>
      ),
      announcement: state.text,
      ...(state.backups.length
        ? {
            actions: <LimitPrimary state={state} />,
            overflowLabel: 'More backup options',
            overflow: <LimitMenuItems state={state} />,
          }
        : {}),
    }))
  for (const a of useOtherLimits())
    if (a.sid !== recipient?.id) {
      const text =
        (a.kind === 'lead' ? 'Chat lead' : a.record.metadata.name) + ' stopped at its usage limit.'
      stageRows.push({
        id: 'limit:' + a.key,
        priority: 47,
        tone: 'warning',
        role: 'status',
        className: 'chat-limit-notice',
        content: (
          <>
            {text}
            <LimitResume limit={a.key} />
          </>
        ),
        announcement: text,
      })
    }
  // A stage agent picked as the recipient is stopped work like any other.
  const recipientStage = stages.find(
    (state) => state.work.sid === recipient?.id && !hasTeamRow(state),
  )
  if (!recipient || !session || !limitStopped(session)) return stageRows
  const key = limitKey(recipient.id, session)
  const base = baseProvider(provider)
  const name = base ? providerLabel(base) : recipient.metadata.name
  const resetsAt = Math.max(
    0,
    ...exhaustedWindows(usage, provider, now).map((w) => w.window.resetsAtMs),
  )
  const isLead = team?.lead.sessionId === recipient.id
  const disabled =
    !!ui.pendingAction ||
    !!busy[key] ||
    !!ui.pendingWorkflow ||
    !!team?.reset ||
    chatAutoActive(s.autoStatus)
  const command = recipient.metadata.command || recipient.spec.command
  const linked = recipient.metadata.device
  // The lead's own preset, by its link first: an edited preset's command has changed.
  const own = (preset: { id: string; command: string }) =>
    linked ? preset.id === linked : preset.command === command
  // Backups first, in the order and with the models Settings gives; then any other preset.
  const offered = backupPresets(
    { role: 'chat', stopped: recordPreset(recipient), model: recordedModel(recipient.metadata) },
    backupContext(now),
  )
  const alternatives =
    isLead && mode !== 'off'
      ? [
          ...offered,
          ...presets.filter((preset) => !own(preset) && !offered.some((o) => o.id === preset.id)),
        ]
      : []
  const inlinePresets = alternatives.slice(0, 2)
  const overflowPresets = alternatives.slice(2)
  const switchTo = (preset: DeviceManifest) => {
    setErrorState({ scope: errorScope, text: '' })
    changeChatAgent(projectId, task, preset.id, preset.backupModel).catch((e) =>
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
          {waits[key] ? ' Patchbay continues it after the reset.' : ''}
          <LimitResume limit={key} />
          {failed[key] && <> {failed[key]}</>}
        </>
      ),
      actions: recipientStage?.backups.length ? (
        <LimitPrimary state={recipientStage} />
      ) : inlinePresets.length ? (
        <>
          {inlinePresets.map((preset) => {
            const blocked = presetExhausted(usage, preset, now).length > 0
            return (
              <button
                key={preset.id}
                disabled={disabled || blocked}
                title={blocked ? `${preset.name} is also at its usage limit` : undefined}
                onClick={() => switchTo(preset)}
              >
                Continue with {backupLabel(preset, 'chat')}
              </button>
            )
          })}
        </>
      ) : undefined,
      overflowLabel: 'More agents to continue with',
      overflow: recipientStage?.backups.length ? (
        <LimitMenuItems state={recipientStage} />
      ) : alternatives.length && (overflowPresets.length || mode === 'ask') ? (
        <>
          {overflowPresets.map((preset) => {
            const blocked = presetExhausted(usage, preset, now).length > 0
            return (
              <MenuItem
                key={preset.id}
                disabled={disabled || blocked}
                title={blocked ? `${preset.name} is also at its usage limit` : undefined}
                onClick={() => switchTo(preset)}
              >
                Continue with {backupLabel(preset, 'chat')}
              </MenuItem>
            )
          })}
          <AlwaysSwitchItem />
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
  return [...rows, ...stageRows]
}
