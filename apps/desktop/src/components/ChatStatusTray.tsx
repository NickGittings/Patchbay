import { settledSessions } from '../lib/settledSessions'
import { useLeadConfirmRows } from './LeadConfirmRows'
import { useComposerProviders } from '../lib/useComposerProviders'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import type { SessionRecord } from '../types'
import {
  missingHooks,
  openIntegrations,
  useAgentHooksInstalled,
  type HookProvider,
} from '../lib/agentHooks'
import { pendingQuestion, useAgentQuestions } from '../lib/agentQuestions'
import { autoOf, simpleOf } from '../lib/chatHome'
import {
  awaitsForgottenLead,
  awaitsMessage,
  chatAutoActive,
  chatRecipient,
  limitStopped,
} from '../lib/chat'
import type { ChatTeam } from '../lib/chatTeams'
import type { WorkCommand, WorkOutcome } from '../lib/chatWork'
import { useClockNow } from '../lib/clock'
import { baseProvider } from '../lib/providers'
import { selectPanel } from '../lib/rail'
import { restartTerminal } from '../lib/sessions'
import {
  COMPOSER_STATUS,
  compactSettleAt,
  composerStatus,
  composerStatusSeverity,
  followDeliveries,
  idleComposerStatus,
  interruptible,
  interruptSession,
  isSending,
  lastSubmission,
  promptReady,
  resolveUnconfirmedRetry,
  resolveUnconfirmedSent,
} from '../lib/simpleComposer'
import { cancelQueued, flushQueued, sendableNow, sendNowOffered } from '../lib/simpleQueue'
import { EMPTY_SIMPLE_UI, REVEAL_TRAY_ROW_EVENT, useSimpleUi } from '../lib/simpleUi'
import {
  exhaustedWindows,
  providerName,
  resetLabel,
  resetsIn,
  useUsage,
  windowName,
} from '../lib/usage'
import { worktreeLabel } from '../lib/workBlocker'
import { showSettings, useCoordinationTrayRows, type CoordinationTrayRow } from './ChatCoordination'
import { useLeftoverTrayRows } from './ChatLeftoverWork'
import { useLeadEditAlerts } from '../lib/leadEditGuard'
import { useLimitTrayRows } from './ChatLimitNotice'
import Menu, { MenuItem } from './Menu'
import WorkFeedback from './WorkFeedback'

const WORK_PENDING: Record<WorkCommand, string> = {
  pause: 'Pausing work',
  continue: 'Continuing work',
  stop: 'Stopping work',
}

export type TrayRow = CoordinationTrayRow

export interface ComposerRetryHandle {
  retrySend: () => void
  fillPrompt: (text: string) => void
}

/**
 * Unified status tray directly above the composer: gathers coordination alerts, usage/hook
 * warnings, leftover work, queued prompts, and delivery/composer issues into one visual language.
 * Shows the most urgent row and collapses the rest behind "+N more".
 */
export default function ChatStatusTray({
  scopeKey,
  conversationScope,
  task,
  workTarget,
  records,
  team,
  projectBranch,
  hookProviders,
  reporting,
  pendingWork,
  workOutcomes,
  dismissWorkOutcomes,
  mergeGateError,
  readerError,
  extraRows = [],
  hidden,
  openTerminal,
  composerActionsRef,
}: {
  scopeKey: string
  /** Changes on chat switch or context clear so transient action errors reset cleanly. */
  conversationScope?: string
  task: string | null
  workTarget: { projectId: string; task: string | null }
  records: SessionRecord[]
  team: ChatTeam | undefined
  projectBranch?: string
  hookProviders: HookProvider[]
  reporting: ReadonlySet<HookProvider>
  pendingWork: string
  workOutcomes: WorkOutcome[]
  /** Clears the last work command's results. */
  dismissWorkOutcomes?: () => void
  mergeGateError?: string
  readerError?: string
  extraRows?: TrayRow[]
  hidden?: boolean
  openTerminal: (record: SessionRecord) => void
  composerActionsRef?: RefObject<ComposerRetryHandle | null>
}) {
  const [expanded, setExpanded] = useState(false)
  const pendingFocusId = useRef<string | null>(null)
  const s = useStore(
    useShallow((s) => ({
      project: s.project,
      sessions: settledSessions(s.sessions),
      devices: s.devices,
      agentRoles: s.agentRoles,
      chatAgent: s.workspaceSettings.chatAgent,
      serviceConnected: s.serviceConnected,
      selectedAgent: simpleOf(s, task)?.selectedAgent,
      autoStatus: autoOf(s, task)?.status,
    })),
  )
  const ui = useSimpleUi((u) => u.worktrees[scopeKey] ?? EMPTY_SIMPLE_UI)
  const patch = (change: Parameters<ReturnType<typeof useSimpleUi.getState>['patch']>[1]) =>
    useSimpleUi.getState().patch(scopeKey, change)
  const projectId = s.project?.id ?? ''
  const recipient = chatRecipient(records, s.selectedAgent)
  const session = recipient ? s.sessions[recipient.id] : undefined
  const running = !!session?.running
  // Delivery completion and unanswered `/compact` settlement live outside zustand: re-render on both.
  const [, tickDelivery] = useState(0)
  useEffect(() => followDeliveries(() => tickDelivery((n) => n + 1)), [])
  const lastSubmit = recipient ? lastSubmission(recipient.id, session?.generation) : undefined
  const compactSettle = compactSettleAt(session, lastSubmit)
  const [, tickCompactSettle] = useState(0)
  useEffect(() => {
    if (compactSettle === undefined) return
    const timer = setTimeout(
      () => tickCompactSettle((n) => n + 1),
      Math.max(0, compactSettle - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [compactSettle])
  const ready = promptReady(session, lastSubmit)
  const awaiting = awaitsMessage(team, records, s.sessions)
  const pending =
    !!ui.pendingAction ||
    (!!ui.coordinationReset && team?.reset?.clearHistory !== false && !awaiting)
  const autoActive = !team && chatAutoActive(s.autoStatus)
  const { provider, hookProvider, hasPreset } = useComposerProviders(
    recipient,
    team,
    !!s.project && !autoActive,
    s.devices,
    s.agentRoles,
    ui.chatPreset ?? s.chatAgent,
  )

  const allHookProviders = hookProvider
    ? [...new Set([...hookProviders, hookProvider])]
    : hookProviders
  const hooks = useAgentHooksInstalled(allHookProviders)
  const installed = hookProvider ? hooks[hookProvider] : undefined
  const deliveryStatus = composerStatus({
    pending,
    connected: s.serviceConnected,
    provider: provider === undefined ? undefined : baseProvider(provider),
    installed,
    session,
    ready: ready || awaiting,
  })
  const status =
    !recipient || autoActive
      ? idleComposerStatus({
          autoActive,
          hasTeam: !!team,
          hasProject: !!s.project,
          hasPreset,
          pending,
          connected: s.serviceConnected,
          provider: hookProvider === undefined ? undefined : baseProvider(hookProvider),
          installed,
        })
      : deliveryStatus

  const usage = useUsage((u) => u.usage)
  const usageNow = useClockNow(exhaustedWindows(usage, provider, 0).map((w) => w.window.resetsAtMs))
  const spent = exhaustedWindows(usage, provider, usageNow)
  const exhausted = ui.limitTried === provider && !limitStopped(session) ? spent : []

  const coordination = useCoordinationTrayRows(team, openTerminal, conversationScope)
  const limitRows = useLimitTrayRows(records, task, conversationScope)
  const confirmations = useLeadConfirmRows(team)
  const leftoverRows = useLeftoverTrayRows(team, projectBranch, conversationScope)
  const leadEditAlert = useLeadEditAlerts((a) => (task === null ? a.alerts[projectId] : undefined))
  const activityMissing = missingHooks(hookProviders, hooks, reporting)

  const activeQuestion = useAgentQuestions((q) =>
    recipient ? pendingQuestion(q.pending, recipient.id, session?.generation) : undefined,
  )
  const queuedSession = ui.queued ? s.sessions[ui.queued.sessionId] : undefined
  const canInterrupt =
    !autoActive && !activeQuestion && s.serviceConnected && interruptible(session, ready)
  const drafted = !pending && !!ui.draft.trim()
  const activeStatusLabel = ui.connection ?? status.label
  const statusSeverity = composerStatusSeverity(activeStatusLabel)

  const rows: TrayRow[] = [
    ...extraRows,
    ...confirmations,
    ...coordination.rows,
    ...limitRows,
    ...leftoverRows,
  ]

  if (leadEditAlert) {
    rows.push({
      id: `lead-edit-alert:${leadEditAlert.id}`,
      priority: 22,
      tone: 'warning',
      role: 'alert',
      content: leadEditAlert.message,
      actions: (
        <button type="button" onClick={() => useLeadEditAlerts.getState().dismiss(projectId)}>
          Dismiss
        </button>
      ),
    })
  }

  // A forgotten lead's composer already says to send; a held change replaces the conversation.
  if (awaiting && !ui.pendingAction && !awaitsForgottenLead(team, records)) {
    rows.push({
      id: 'held-replacement',
      priority: 47,
      tone: 'warning',
      role: 'status',
      content: team?.reset?.chat
        ? 'Your next message opens the chat you chose.'
        : 'Your next message starts a new conversation. The current one stays in History.',
    })
  }

  if (readerError) {
    rows.push({
      id: 'reader-error',
      priority: 15,
      tone: 'error',
      role: 'alert',
      content: readerError,
    })
  }

  if (ui.composerError?.text) {
    const err = ui.composerError
    if (err.command) {
      rows.push({
        id: 'composer-command-error',
        priority: 18,
        tone: 'error',
        role: 'alert',
        content: err.text,
      })
    } else {
      const canRestart = !err.kind && !!recipient && running && !autoActive
      const secondaryInline =
        err.kind === 'access' ? (
          <button onClick={() => selectPanel('project')}>Folder access</button>
        ) : canRestart ? (
          <button
            disabled={pending || !!ui.unconfirmed}
            title="Stops this agent’s process and starts it again; its conversation resumes when possible"
            onClick={() => {
              patch({ composerError: undefined })
              void restartTerminal(
                recipient.metadata.componentId,
                recipient.metadata.terminalId,
                recipient.metadata.task ?? null,
              )
            }}
          >
            Restart agent
          </button>
        ) : err.kind !== 'authentication' ? (
          <button onClick={showSettings}>Agent settings</button>
        ) : null
      rows.push({
        id: 'composer-send-error',
        priority: 18,
        tone: 'error',
        role: 'alert',
        content: err.text,
        actions: (
          <>
            <button
              disabled={!!ui.unconfirmed}
              onClick={() => composerActionsRef?.current?.retrySend()}
            >
              {err.kind === 'authentication' ? 'Sign in and retry' : 'Retry connection'}
            </button>
            {secondaryInline}
          </>
        ),
        overflowLabel: 'More error options',
        overflow:
          canRestart && err.kind !== 'authentication' ? (
            <MenuItem onClick={showSettings}>Agent settings</MenuItem>
          ) : undefined,
      })
    }
  }

  // Composer unconfirmed delivery stays separate from team coordination unconfirmed messages so
  // retrying or marking sent never resolves an unrelated agent's message.
  if (ui.unconfirmed) {
    const deliveryPending = !!ui.unconfirmed.sessionId && isSending(ui.unconfirmed.sessionId)
    const unconfirmedRecord = records.find((r) => r.id === ui.unconfirmed?.sessionId)
    rows.push({
      id: 'composer-unconfirmed-delivery',
      priority: 34,
      tone: 'warning',
      role: 'alert',
      content:
        'Message delivery was not confirmed. Chat marks it sent once the agent reports it; otherwise inspect the terminal before retrying.',
      actions: (
        <>
          <button disabled={deliveryPending} onClick={() => resolveUnconfirmedRetry(scopeKey)}>
            Retry delivery
          </button>
          <button
            disabled={deliveryPending}
            onClick={() => resolveUnconfirmedSent(scopeKey, projectId, task, true)}
          >
            Mark sent
          </button>
        </>
      ),
      overflowLabel: 'More delivery options',
      overflow: unconfirmedRecord ? (
        <MenuItem onClick={() => openTerminal(unconfirmedRecord)}>Inspect terminal</MenuItem>
      ) : undefined,
    })
  }

  const composerHooksNoticeShown =
    drafted && !!hookProvider && (status.notice === 'missing' || status.notice === 'failed')
  const composerUnsupportedShown = drafted && status.notice === 'unsupported'

  if (composerHooksNoticeShown && hookProvider) {
    rows.push({
      id: 'composer-hooks-notice',
      priority: 46,
      tone: 'warning',
      role: 'status',
      className: 'simple-hook-notice',
      content:
        status.notice === 'missing'
          ? 'Chat can message an agent only with Agent status integration.'
          : 'Agent status integration couldn’t be checked; Chat can message an agent only once its hooks report.',
      actions: <button onClick={() => openIntegrations(hookProvider)}>Set up…</button>,
    })
  }
  if (composerUnsupportedShown) {
    rows.push({
      id: 'composer-unsupported-notice',
      priority: 46,
      tone: 'warning',
      role: 'status',
      className: 'simple-hook-notice',
      content: 'This agent does not report a ready prompt. Continue in its terminal.',
    })
  }

  // Composer problem status ("Session service disconnected", "Answer in terminal", etc.).
  const duplicateHooksStatus =
    (composerHooksNoticeShown && activeStatusLabel === COMPOSER_STATUS.needsHooks) ||
    (composerUnsupportedShown && activeStatusLabel === COMPOSER_STATUS.unsupportedAgent)
  const problemHooksShown =
    (statusSeverity === 'error' || statusSeverity === 'warning') &&
    !duplicateHooksStatus &&
    activeStatusLabel === COMPOSER_STATUS.needsHooks &&
    !!hookProvider
  if ((statusSeverity === 'error' || statusSeverity === 'warning') && !duplicateHooksStatus) {
    let statusActions = undefined
    if (activeStatusLabel === COMPOSER_STATUS.answerInTerminal && recipient) {
      statusActions = <button onClick={() => openTerminal(recipient)}>Open terminal</button>
    } else if (activeStatusLabel === COMPOSER_STATUS.startupFailed && recipient) {
      statusActions = (
        <>
          <button
            disabled={pending || !!ui.unconfirmed}
            title="Stops this agent’s process and starts it again; its conversation resumes when possible"
            onClick={() => {
              patch({ composerError: undefined })
              void restartTerminal(
                recipient.metadata.componentId,
                recipient.metadata.terminalId,
                recipient.metadata.task ?? null,
              )
            }}
          >
            Restart agent
          </button>
          <button onClick={() => openTerminal(recipient)}>Open terminal</button>
        </>
      )
    } else if (
      activeStatusLabel === COMPOSER_STATUS.interruptToSend &&
      canInterrupt &&
      recipient &&
      session?.generation !== undefined
    ) {
      const sid = recipient.id
      const generation = session.generation
      statusActions = (
        <button
          disabled={pending}
          onClick={() => {
            patch({ composerError: undefined })
            void interruptSession(sid, generation).catch((e) =>
              patch({ composerError: { text: String((e as { message?: string })?.message ?? e) } }),
            )
          }}
        >
          Interrupt
        </button>
      )
    } else if (activeStatusLabel === COMPOSER_STATUS.chooseAgent) {
      statusActions = <button onClick={showSettings}>Agent settings</button>
    } else if (activeStatusLabel === COMPOSER_STATUS.needsHooks && hookProvider) {
      statusActions = <button onClick={() => openIntegrations(hookProvider)}>Set up…</button>
    }
    rows.push({
      id: 'composer-problem-status',
      priority: statusSeverity === 'error' ? 16 : 42,
      tone: statusSeverity,
      role: statusSeverity === 'error' ? 'alert' : 'status',
      content: activeStatusLabel,
      actions: statusActions,
    })
  }

  if (mergeGateError) {
    rows.push({
      id: 'merge-gate-error',
      priority: 44,
      tone: 'warning',
      role: 'status',
      content: `Couldn’t check merge status: ${mergeGateError}`,
    })
  }

  if (
    activityMissing &&
    !(
      (composerHooksNoticeShown || problemHooksShown) &&
      hookProvider &&
      activityMissing.provider === hookProvider
    )
  ) {
    rows.push({
      id: 'activity-hooks-notice',
      priority: 58,
      tone: 'warning',
      role: 'status',
      className: 'simple-hook-notice',
      content:
        activityMissing.check === false
          ? 'Live tool activity needs Agent status integration.'
          : 'Agent status integration couldn’t be checked, so live tool activity may be missing.',
      actions: <button onClick={() => openIntegrations(activityMissing.provider)}>Set up…</button>,
    })
  }

  for (const { provider: p, key: windowKey, window } of exhausted) {
    rows.push({
      id: `usage-exhausted:${p}:${windowKey}`,
      priority: 52,
      tone: 'warning',
      role: 'status',
      className: 'simple-usage-warning',
      content: (
        <>
          {providerName(p)} {windowName(windowKey)} usage exhausted (
          {Math.round(window.usedPercent)}%). Resets {resetLabel(window.resetsAtMs, usageNow)} · in{' '}
          {resetsIn(window.resetsAtMs, usageNow)}.
        </>
      ),
    })
  }

  if (ui.queued) {
    rows.push({
      id: 'composer-queued',
      priority: 65,
      tone: 'warning',
      role: 'status',
      className: 'simple-queued',
      content: ui.coordinationReset
        ? 'Queued — cancel to move it to your draft before starting the new conversation'
        : limitStopped(queuedSession)
          ? 'Queued — this agent stopped at its usage limit. Send now once it resets; switching agents returns this as a draft'
          : queuedSession?.status?.agent?.state === 'needsInput'
            ? 'Queued — sends once you answer in the terminal and the agent finishes its turn'
            : queuedSession?.status?.agent?.authoritative
              ? 'Queued — sends when the agent finishes its turn'
              : 'Queued — the agent isn’t confirmed working, so this may not send; continue in its terminal or cancel',
      actions: (
        <>
          {!ui.coordinationReset && sendNowOffered(queuedSession) && (
            <button
              disabled={pending || !s.serviceConnected || !sendableNow(ui.queued, queuedSession)}
              title={
                limitStopped(queuedSession)
                  ? 'Sends to the agent’s prompt once its usage limit resets'
                  : 'Types into the agent now, even mid-turn'
              }
              onClick={() => void flushQueued(scopeKey, true)}
            >
              Send now
            </button>
          )}
          <button onClick={() => cancelQueued(scopeKey)}>Cancel</button>
        </>
      ),
    })
  }

  if (Object.hasOwn(WORK_PENDING, pendingWork)) {
    rows.push({
      id: `work-pending:${pendingWork}`,
      priority: 75,
      tone: 'info',
      role: 'status',
      content: `${WORK_PENDING[pendingWork as WorkCommand]} in ${worktreeLabel(workTarget)}…`,
    })
  }

  for (const { target, result } of workOutcomes) {
    rows.push({
      id: `work-outcome:${target}`,
      priority: typeof result === 'string' ? 78 : 28,
      tone: typeof result === 'string' ? 'info' : 'error',
      role: typeof result === 'string' ? 'status' : undefined,
      announcement:
        typeof result === 'string'
          ? undefined
          : target
            ? `${target} could not complete the command. ${result.message}`
            : result.message,
      content:
        typeof result === 'string' ? (
          target ? (
            `${target} ${result} in ${worktreeLabel(workTarget)}.`
          ) : (
            result
          )
        ) : (
          <WorkFeedback error={result} label={target} />
        ),
      actions: dismissWorkOutcomes && (
        <button type="button" aria-label="Dismiss" title="Dismiss" onClick={dismissWorkOutcomes}>
          ×
        </button>
      ),
    })
  }

  const sorted = rows.toSorted((a, b) => a.priority - b.priority)
  const [primary, ...rest] = sorted
  if (expanded && rest.length === 0) setExpanded(false)
  const isExpanded = expanded && rest.length > 0

  useEffect(() => {
    const onReveal = (event: Event) => {
      const elementId = (event as CustomEvent<{ elementId?: string }>).detail?.elementId
      if (!elementId) return
      pendingFocusId.current = elementId
      setExpanded(true)
    }
    window.addEventListener(REVEAL_TRAY_ROW_EVENT, onReveal)
    return () => window.removeEventListener(REVEAL_TRAY_ROW_EVENT, onReveal)
  }, [])

  useEffect(() => {
    if (!rest.length) {
      pendingFocusId.current = null
      return
    }
    if (!isExpanded || !pendingFocusId.current) return
    const id = pendingFocusId.current
    pendingFocusId.current = null
    const target = document.getElementById(id)
    if (target) {
      target.focus()
      target.scrollIntoView({ block: 'nearest' })
    }
  }, [isExpanded, rest.length, sorted.length])

  if (hidden || !rows.length) return null

  // Keep one stable live-region entry per active row across expand/collapse and priority changes
  // so screen readers announce each issue once instead of re-reading collapsed alerts on toggle.
  const liveAnnouncements = sorted.filter(
    (row) => row.role === 'alert' || row.role === 'status' || !!row.announcement,
  )

  return (
    <div className="chat-status-tray" aria-label="Chat status">
      <div className="chat-status-tray-inner">
        {liveAnnouncements.length > 0 && (
          <div className="chat-tray-live">
            {liveAnnouncements.map((row) => (
              <div key={row.id} role={row.role ?? 'alert'}>
                {row.announcement ?? row.content}
              </div>
            ))}
          </div>
        )}
        {rest.length > 0 && (
          <div
            className={`chat-tray-collapse${isExpanded ? ' expanded' : ''}`}
            aria-hidden={!isExpanded}
            inert={!isExpanded}
          >
            <div className="chat-tray-collapse-inner">
              {rest.map((row) => (
                <TrayRowItem key={row.id} row={row} />
              ))}
            </div>
          </div>
        )}
        <TrayRowItem
          row={primary}
          more={
            rest.length > 0 ? (
              <button
                type="button"
                className="chat-tray-more"
                aria-expanded={isExpanded}
                onClick={() => setExpanded((open) => !open)}
              >
                {isExpanded ? 'Less' : `+${rest.length} more`}
              </button>
            ) : undefined
          }
        />
      </div>
    </div>
  )
}

function TrayRowItem({ row, more }: { row: TrayRow; more?: React.ReactNode }) {
  return (
    <div
      className={`chat-tray-row${row.className ? ` ${row.className}` : ''}`}
      data-tone={row.tone}
    >
      <div className="chat-tray-text">{row.content}</div>
      {(row.actions || row.overflow || more) && (
        <div className="chat-tray-actions">
          {row.actions}
          {row.overflow && (
            <Menu
              label="•••"
              triggerLabel={row.overflowLabel ?? 'More actions'}
              caret={false}
              align="right"
              portal
              above
            >
              {row.overflow}
            </Menu>
          )}
          {more}
        </div>
      )}
    </div>
  )
}
