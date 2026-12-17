import { mentionKey } from '../lib/chatMentions'
import type { ChatFailureKind } from '../lib/chatTeams'
import { useChatIdentity } from '../lib/chatIdentity'
import {
  awaitsMessage,
  chatRecipient,
  chatAutoActive,
  limitStopped,
  recipientProvider,
} from '../lib/chat'
import { useClockNow } from '../lib/clock'
import { exhaustedWindows, useUsage } from '../lib/usage'
import { chatPreset, defaultChatPreset, startChatAgent } from '../lib/chatAgent'
import { chatWorkflowEnabled, setChatWorkflow } from '../lib/chatWorkflowSettings'
import {
  continueChat,
  leadDeliveryPending,
  refreshChatTeams,
  teamFor,
  useChatTeams,
} from '../lib/chatTeams'
import { persistReplies } from '../lib/simpleReplies'
import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  caretPoint,
  clippingAncestor,
  MENTION_MAX_HEIGHT,
  placeMention,
  samePlacement,
  type MentionPlacement,
} from '../lib/caretPoint'
import { useStore } from '../store'
import { autoOf, simpleOf } from '../lib/chatHome'
import { useShallow } from 'zustand/react/shallow'
import type { SessionRecord } from '../types'
import { recordStage, type SimpleStage } from '../lib/simple'
import { appendDraft, useSimpleUi, EMPTY_SIMPLE_UI } from '../lib/simpleUi'
import {
  CLEAR_COMMAND,
  COMPACT_COMMAND,
  commandCandidates,
  completedCommand,
  compactSettleAt,
  composerCommand,
  composerSendAction,
  composerStatus,
  composerStatusSeverity,
  idleComposerStatus,
  isControlCommand,
  resumeRecipient,
  type ComposerCommand,
  type ComposerSendMode,
  sendToSession,
  lastSubmission,
  componentMentions,
  editedMentions,
  storyToken,
  forceable,
  imageFiles,
  interruptible,
  interruptSession,
  deliveryConfirmed,
  followDeliveries,
  isSending,
  promptReady,
  resolveUnconfirmedSent,
  transmittedText,
  waitForPrompt,
  withImages,
} from '../lib/simpleComposer'
import { isMac } from '../lib/platform'
import { confirmAction } from '../lib/confirm'
import type { ComposerRetryHandle } from './ChatStatusTray'
import ChatAgentPicker from './ChatAgentPicker'
import RailIcon from './RailIcon'
import Menu, { MenuItem } from './Menu'
import { saveChatAttachment } from '../lib/ipc'
import { logLaunch, logSimple } from '../lib/simpleActions'
import { enqueuePrompt, flushQueued } from '../lib/simpleQueue'
import { refreshSession, reconcileFreshSessions } from '../lib/sessions'
import { useAgentHooksInstalled, usePresetProviders } from '../lib/agentHooks'
import { pendingQuestion, useAgentQuestions } from '../lib/agentQuestions'
import { boardOrder } from '../lib/stories'
import { warnAfterResume } from '../lib/reservedWorktree'
import type { StoryKind } from '../types'
import { baseProvider } from '../lib/providers'

/**
 * An autocomplete option: a map component, a story board item when `story` names its kind, or a
 * composer command when `command` names it.
 */
interface MentionCandidate {
  id: string
  label: string
  story?: StoryKind
  command?: ComposerCommand
}

export default function SimpleComposer({
  scopeKey,
  task,
  stage,
  records,
  terminalRecord,
  openTerminal,
  hidden,
  clearLead,
  actionsRef,
}: {
  scopeKey: string
  /** The worktree whose conversation this is: Chat's lead lives in the project folder. */
  task: string | null
  stage: SimpleStage
  records: SessionRecord[]
  terminalRecord?: SessionRecord
  openTerminal: (r: SessionRecord) => void
  /** The terminal panel covers it; it stays mounted so its draft and errors survive. */
  hidden?: boolean
  /**
   * Ask to clear the lead's context (`/clear`): a reason it can't now, else nothing. Absent
   * without a coordinated lead.
   */
  clearLead?: () => string | undefined
  /** Lets ChatStatusTray retry a failed send without lifting composer submission state. */
  actionsRef?: RefObject<ComposerRetryHandle | null>
}) {
  const s = useStore(
    useShallow((s) => ({
      project: s.project,
      nodes: s.nodes,
      stories: s.stories,
      devices: s.devices,
      agentRoles: s.agentRoles,
      chatAgent: s.workspaceSettings.chatAgent,
      selectedAgent: simpleOf(s, task)?.selectedAgent,
      autoStatus: autoOf(s, task)?.status,
      serviceConnected: s.serviceConnected,
    })),
  )
  const ui = useSimpleUi((s) => s.worktrees[scopeKey] ?? EMPTY_SIMPLE_UI)
  const patch = (change: Parameters<ReturnType<typeof useSimpleUi.getState>['patch']>[1]) =>
    useSimpleUi.getState().patch(scopeKey, change)
  const recipient = useStore((s) => chatRecipient(records, simpleOf(s, task)?.selectedAgent))
  const team = useChatTeams((state) =>
    state.teams[s.project?.id ?? '']?.find((t) => t.task === task),
  )
  const state = useStore((s) => (recipient ? s.sessions[recipient.id] : undefined))
  // The drawer renders only its record; one whose session is gone reads as closed.
  const open = ui.terminal !== 'closed' && !!terminalRecord
  const shown = open ? terminalRecord : recipient
  const terminalIdentity = useChatIdentity(shown)
  const awaiting = useStore((s) => awaitsMessage(team, records, s.sessions))
  const pending =
    !!ui.pendingAction ||
    (!!ui.coordinationReset && team?.reset?.clearHistory !== false && !awaiting)
  const setError = (text: string, kind?: ChatFailureKind) =>
    patch({ composerError: text ? { text, kind } : undefined })
  const setCommandError = (text: string) =>
    patch({ composerError: text ? { text, command: true } : undefined })
  const [caret, setCaret] = useState(0)
  const [attaching, setAttaching] = useState(0)
  const workflow = useStore((s) => chatWorkflowEnabled(s.workspaceSettings))
  const [sendMenuAt, setSendMenuAt] = useState<{ x: number; y: number }>()
  const longPressTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const longPressResetTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const longPressed = useRef(false)
  useEffect(
    () => () => {
      clearTimeout(longPressTimer.current)
      clearTimeout(longPressResetTimer.current)
    },
    [],
  )
  const shownScope = useRef(scopeKey)
  useEffect(() => {
    shownScope.current = scopeKey
  }, [scopeKey])
  /**
   * Take over a paste or drop of images: remove any selected text now, as a paste would, then save
   * the images and put their paths where the caret is once they are saved.
   */
  const attach = async (files: File[], field: HTMLTextAreaElement) => {
    const projectId = s.project?.id
    if (!files.length || !projectId) return
    const key = scopeKey
    const { selectionStart: from, selectionEnd: to } = field
    if (to > from) {
      const draft = ui.draft.slice(0, from) + ui.draft.slice(to)
      patch({ draft, mentions: editedMentions(ui.draft, draft, ui.mentions) })
    }
    let at = from
    setAttaching((n) => n + 1)
    try {
      const paths = await Promise.all(
        files.map(async (f) =>
          saveChatAttachment(projectId, new Uint8Array(await f.arrayBuffer())),
        ),
      )
      // The user may have typed while the images saved: insert at the live caret while this
      // chat is still shown, else at the end of its draft.
      const current = useSimpleUi.getState().worktrees[key] ?? EMPTY_SIMPLE_UI
      const live = shownScope.current === key ? input.current : null
      at = live ? live.selectionStart : current.draft.length
      const next = withImages(current.draft, at, paths)
      useSimpleUi.getState().patch(key, {
        draft: next.draft,
        mentions: editedMentions(current.draft, next.draft, current.mentions),
      })
      if (live) {
        setCaret(next.caret)
        // After React writes the new value, so the textarea's caret and ours agree.
        requestAnimationFrame(() => live.setSelectionRange(next.caret, next.caret))
      }
    } catch (e) {
      setError(`Couldn't attach the image: ${String(e)}`)
    } finally {
      setAttaching((n) => n - 1)
    }
  }
  const submitting = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  // Auto-grow from 1 line to ~40% of the chat panel height, instantly (no transition).
  useLayoutEffect(() => {
    const area = input.current
    if (!area) return
    const syncHeight = () => {
      const panel = area.closest<HTMLElement>('.simple-chat')
      const max = Math.max(88, Math.floor((panel?.clientHeight || window.innerHeight) * 0.4))
      area.style.height = 'auto'
      const next = Math.min(area.scrollHeight, max)
      area.style.height = `${next}px`
      area.style.overflowY = area.scrollHeight > max ? 'auto' : 'hidden'
    }
    syncHeight()
    const panel = area.closest<HTMLElement>('.simple-chat')
    if (!panel) return
    const observer = new ResizeObserver(syncHeight)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [ui.draft, hidden])
  const lifecycle = useRef(0)
  useEffect(
    () => () => {
      lifecycle.current++
    },
    [],
  )
  const recipientRef = useRef(recipient?.id)
  useEffect(() => {
    recipientRef.current = recipient?.id
  }, [recipient?.id, stage])
  const lastSubmit = recipient ? lastSubmission(recipient.id, state?.generation) : undefined
  // Readiness changes through status events, except an unanswered `/compact`, which settles on
  // a clock.
  const compactSettle = compactSettleAt(state, lastSubmit)
  const [, tickCompactSettle] = useState(0)
  useEffect(() => {
    if (compactSettle === undefined) return
    const timer = setTimeout(
      () => tickCompactSettle((n) => n + 1),
      Math.max(0, compactSettle - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [compactSettle])
  const ready = promptReady(state, lastSubmit)
  const running = !!state?.running
  const autoActive = !team && chatAutoActive(s.autoStatus)
  const selectedPreset =
    s.project && !recipient && !autoActive
      ? (team?.lead.preset ??
        defaultChatPreset(s.devices, s.agentRoles, ui.chatPreset ?? s.chatAgent))
      : undefined
  const [presetProvider] = usePresetProviders(selectedPreset ? [selectedPreset] : [])
  // No recipient yet (before Send starts the planner) has no provider, so no usage warning.
  const provider = recipient ? recipientProvider(recipient) : null
  const hookProvider = recipient ? provider : selectedPreset ? presetProvider : undefined
  // A team send always goes to the lead, so the lead must be the recipient checked here.
  const leadSelected = !!team && (!recipient || recipient.id === team.lead.sessionId)
  // Only Claude reports compaction, which `/compact`'s readiness waits on.
  const compactable =
    running &&
    (!team || leadSelected) &&
    (provider === 'claude' || !!provider?.startsWith('claude:'))
  const usage = useUsage((s) => s.usage)
  const usageNow = useClockNow(exhaustedWindows(usage, provider, 0).map((w) => w.window.resetsAtMs))
  const spent = exhaustedWindows(usage, provider, usageNow)
  const spentNow = spent.length > 0
  const usageKnown = usage != null
  useEffect(() => {
    // A reset clears the attempt, so a later exhaustion waits for another send. Missing usage
    // data is no reset.
    if (usageKnown && !spentNow && useSimpleUi.getState().worktrees[scopeKey]?.limitTried)
      useSimpleUi.getState().patch(scopeKey, { limitTried: null })
  }, [usageKnown, spentNow, scopeKey])
  const hooks = useAgentHooksInstalled(hookProvider ? [hookProvider] : [])
  // Installed hooks, not `authoritative`, which lapses on Esc and is unset until the first hook.
  const installed = hookProvider ? hooks[hookProvider] : undefined
  const deliveryStatus = composerStatus({
    pending,
    connected: s.serviceConnected,
    provider: provider === undefined ? undefined : baseProvider(provider),
    installed,
    session: state,
    ready: ready || awaiting,
  })
  const status =
    !recipient || autoActive
      ? idleComposerStatus({
          autoActive,
          hasTeam: !!team,
          hasProject: !!s.project,
          hasPreset: !!(s.project && chatPreset(s.project.id, task)),
          pending,
          connected: s.serviceConnected,
          provider: hookProvider === undefined ? undefined : baseProvider(hookProvider),
          installed,
        })
      : deliveryStatus
  const query = ui.mentions.some((m) => caret > m.start && caret <= m.end)
    ? null
    : ui.draft.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/)
  // `/clear` resets the lead; `/compact` needs a running Claude agent.
  const typedCommands = query
    ? []
    : commandCandidates(ui.draft, caret).filter((c) =>
        c.command === CLEAR_COMMAND
          ? !!clearLead && leadSelected
          : compactable && ready && !team?.reset,
      )
  const mentionListId = useId()
  const queryKey = JSON.stringify([
    scopeKey,
    query?.[1] ?? null,
    typedCommands.length ? ui.draft.slice(0, caret) : null,
  ])
  const [selection, setSelection] = useState({ key: queryKey, index: 0, dismissed: false })
  if (selection.key !== queryKey) setSelection({ key: queryKey, index: 0, dismissed: false })
  // Components first, as they scope the work; then epics, features and stories in board order.
  const candidates: MentionCandidate[] = selection.dismissed
    ? []
    : typedCommands.length
      ? typedCommands.map((c) => ({ id: c.command, label: c.label, command: c.command }))
      : query
        ? [
            ...s.nodes
              .filter((n) =>
                `${n.id} ${n.data.name}`.toLowerCase().includes(query[1].toLowerCase()),
              )
              .slice(0, 8)
              .map((n) => ({ id: n.id, label: n.data.name })),
            ...boardOrder(s.stories)
              .filter((item) =>
                `${item.id} ${item.title}`.toLowerCase().includes(query[1].toLowerCase()),
              )
              .slice(0, 6)
              .map((item) => ({ id: item.id, label: item.title, story: item.kind })),
          ]
        : []
  const selectedIndex = Math.min(selection.index, Math.max(0, candidates.length - 1))
  const mentionList = useRef<HTMLDivElement>(null)
  const optionId = (n: MentionCandidate) =>
    `${mentionListId}-${n.command ? `command-${n.command.slice(1)}` : `${n.story ? 'story-' : ''}${n.id}`}`
  // Hover selects only when the pointer itself moves, not when the list opens or scrolls under it.
  const pointer = useRef({ x: NaN, y: NaN })
  const [placement, setPlacement] = useState<MentionPlacement>()
  const listOpen = candidates.length > 0
  // The popover hugs the `@`, not the moving caret, so it holds still while the query is typed.
  const anchor = query ? caret - query[1].length - 1 : typedCommands.length ? 0 : -1
  const placeMentions = useRef(() => {})
  const placeList = () => {
    const area = input.current,
      list = mentionList.current,
      box = area?.parentElement
    if (!listOpen || !area || !list || !box) return
    const point = caretPoint(area, anchor)
    const rect = box.getBoundingClientRect()
    const clip = clippingAncestor(box).getBoundingClientRect()
    const padding = list.offsetHeight - list.clientHeight
    // A line scrolled out of the textarea anchors at its visible edge instead of over other controls.
    const top = Math.min(Math.max(point.top, 0), Math.max(0, area.clientHeight - point.lineHeight))
    const next = placeMention({
      caret: {
        left: area.offsetLeft + area.clientLeft + point.left,
        top: area.offsetTop + area.clientTop + top,
      },
      lineHeight: point.lineHeight,
      popover: { width: list.offsetWidth, height: list.scrollHeight + padding },
      bounds: {
        width: rect.width,
        top: Math.max(0, clip.top) - rect.top,
        bottom: Math.min(window.innerHeight, clip.bottom) - rect.top,
      },
    })
    setPlacement((current) => (samePlacement(current, next) ? current : next))
  }
  useLayoutEffect(() => {
    placeMentions.current = placeList
  })
  // Observers live as long as the list is open; typing only re-measures.
  useLayoutEffect(() => {
    const area = input.current,
      list = mentionList.current,
      box = area?.parentElement
    if (!listOpen || !area || !list || !box) return
    // Hover waits for the pointer to move over the open list before it selects.
    pointer.current = { x: NaN, y: NaN }
    const remeasure = () => placeMentions.current()
    // The composer also moves when the window or the panel around it changes size.
    const resize = new ResizeObserver(remeasure)
    for (const element of [area, list, box, clippingAncestor(box)]) resize.observe(element)
    area.addEventListener('scroll', remeasure)
    window.addEventListener('resize', remeasure)
    return () => {
      resize.disconnect()
      area.removeEventListener('scroll', remeasure)
      window.removeEventListener('resize', remeasure)
    }
  }, [listOpen])
  useLayoutEffect(() => placeList(), [listOpen, anchor, ui.draft, candidates.length])
  // Scroll only the list: scrollIntoView would also scroll the clipped panels around it.
  useLayoutEffect(() => {
    const list = mentionList.current
    const option = list?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!list || !option) return
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop - 4
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight + 4
  }, [selectedIndex, queryKey, listOpen])
  // The service applies the same provider, turn and approval checks.
  // A control command waits for a ready prompt: a working turn would read it as plain input.
  const canForce =
    !autoActive &&
    !awaiting &&
    running &&
    !ready &&
    s.serviceConnected &&
    forceable(state) &&
    !isControlCommand(composerCommand(ui.draft))
  const asking = running && state?.status?.agent?.state === 'needsInput'
  /** `/clear` resets the lead's context immediately (with History undo); nothing reaches the terminal. */
  const clearLeadContext = () => {
    const blocked = clearLead
      ? clearLead()
      : 'Clear lead context needs a coordinated lead. Your draft was kept.'
    if (blocked) return setCommandError(blocked)
    setError('')
    patch({ draft: '', mentions: [] })
  }
  /** Send the draft, or `typed` in its place: a command just picked, already in the draft. */
  const send = async (force = false, typed?: string) => {
    const command = composerCommand(typed ?? ui.draft)
    if (command === CLEAR_COMMAND) {
      if ((typed ?? ui.draft).trim() !== CLEAR_COMMAND)
        return setCommandError('/clear takes nothing after it. Send /clear on its own.')
      if (clearLead && !leadSelected)
        return setCommandError('/clear clears the lead’s context. Select the lead to use it.')
      return clearLeadContext()
    }
    // An image still saving would land in the next draft instead of this message.
    if (attaching > 0) return
    if (command === COMPACT_COMMAND) {
      if (team && !leadSelected)
        return setCommandError('/compact compacts the lead’s context. Select the lead to use it.')
      if (team?.reset)
        return setCommandError('Send a message to finish the pending chat change before /compact.')
      if (!compactable)
        return setCommandError(
          '/compact needs a running Claude agent; open the terminal to compact this one.',
        )
      // Queued, it would merge with other messages into one prompt.
      if (force || !ready || useSimpleUi.getState().worktrees[scopeKey]?.queued)
        return setCommandError('Wait for the agent’s turn and any queued message before /compact.')
    }
    if (ui.unconfirmed || submitting.current || !(force ? canForce : status.sendable) || !s.project)
      return
    const original = typed ?? ui.draft
    const projectId = s.project.id,
      // A matched control command is sent trimmed, so the provider reads it as one.
      rawDraft = isControlCommand(command) ? original.trim() : original,
      rawMentions = isControlCommand(command) || typed !== undefined ? [] : [...ui.mentions]
    const queued = awaiting ? useSimpleUi.getState().worktrees[scopeKey]?.queued : undefined
    const combined = queued
      ? appendDraft(queued, { draft: rawDraft, mentions: rawMentions })
      : { draft: rawDraft, mentions: rawMentions }
    const draft = combined.draft,
      mentions = combined.mentions,
      // What the draft held at send time, which is cleared only if still unchanged.
      sentDraft = queued ? combined.draft : original,
      sentMentions = queued ? combined.mentions : typed !== undefined ? [] : [...ui.mentions]
    const mountedEpoch = lifecycle.current
    const initialGeneration = state?.generation
    const text = transmittedText(draft, mentions, useStore.getState().stories)
    if (!text.trim()) {
      if (mentions.length) {
        logSimple(projectId, task, {
          kind: 'action',
          action: 'scope',
          stage,
          mentions: componentMentions(mentions),
        })
        patch({ draft: '', mentions: [] })
      }
      return
    }
    setError('')
    if (provider && exhaustedWindows(usage, provider, Date.now()).length)
      patch({ limitTried: provider })
    if (
      !awaiting &&
      recipient &&
      state?.generation !== undefined &&
      (status.action === 'queue' || useSimpleUi.getState().worktrees[scopeKey]?.queued)
    ) {
      try {
        enqueuePrompt(scopeKey, {
          sessionId: recipient.id,
          generation: state.generation,
          text,
          draft,
          mentions,
          stage: recordStage(recipient),
          atMs: Date.now(),
        })
      } catch (error) {
        setError(String(error))
        return
      }
      // Keep the queued message first, including when Send anyway also submits this draft.
      // Sending to a limit-stopped agent is the explicit retry its queue waits for.
      const explicit = force || limitStopped(state)
      if (explicit || ready) await flushQueued(scopeKey, explicit)
      return
    }
    submitting.current = true
    patch({
      pendingAction: true,
      ...(queued ? { queued: undefined, draft: sentDraft, mentions: sentMentions } : {}),
    })
    setError('')
    let cancelled = false
    const unsubscribe = useStore.subscribe((next, prev) => {
      // Moving the focus to another worktree keeps the conversation, so it never cancels.
      if (next.project?.id !== prev.project?.id || next.chatMode !== prev.chatMode) cancelled = true
    })
    const check = () => {
      if (
        lifecycle.current !== mountedEpoch ||
        cancelled ||
        useStore.getState().project?.id !== projectId
      )
        throw new Error(
          useStore.getState().chatMode
            ? 'The project changed. Your draft was kept.'
            : 'You left Chat before the message was sent. Your draft was kept.',
        )
    }
    try {
      let target = recipient
      let resolvedTeam = team
      if (!resolvedTeam) {
        await refreshChatTeams(projectId).catch((error) => {
          if (s.selectedAgent) throw error
        })
        resolvedTeam = teamFor(projectId, task)
      }
      let continued = false
      if (resolvedTeam) {
        check()
        const result = await continueChat(resolvedTeam)
        continued = true
        target = result.session
        // The person's message resumed the lead, as a Sessions panel Resume would.
        if (result.outcome !== 'connected') void warnAfterResume(target.id)
        recipientRef.current = target.id
      } else if (target && !useStore.getState().sessions[target.id]?.running) {
        check()
        const requestId = crypto.randomUUID()
        const recipientId = target.id
        await resumeRecipient(recipientId, requestId, async () => {
          // Claim the resumed run before reconciling, so that pass persists its replies and input
          // waits into this chat. Replies that arrived before the claim were left out: persist now.
          // The claim is logged even if the worktree changed meanwhile, then the send stops.
          await logLaunch(
            projectId,
            task,
            { kind: 'action', action: 'resume', stage, sessionId: recipientId },
            requestId,
          )
          const resumed = useStore.getState().sessions[recipientId]
          if (resumed?.generation !== undefined)
            persistReplies(recipientId, resumed.generation, resumed.replies ?? [])
          check()
          await reconcileFreshSessions()
          await refreshSession(recipientId)
        })
      } else if (!target) {
        check()
        target = await startChatAgent(projectId, task)
      }
      check()
      const sid = target!.id
      let generation = useStore.getState().sessions[sid]?.generation
      if (generation === undefined) {
        await refreshSession(sid)
        generation = useStore.getState().sessions[sid]?.generation
      }
      if (generation === undefined)
        throw new Error('The session has no active process. Open its terminal to continue.')
      const captured = { projectId, task, recipient: sid, generation }
      if (running && !continued && generation !== initialGeneration)
        throw new Error('The process changed. Your draft was kept.')
      const stillCurrent = () => {
        check()
        if (
          simpleOf(useStore.getState(), task)?.selectedAgent !== sid ||
          (!resolvedTeam && chatAutoActive(autoOf(useStore.getState(), task)?.status)) ||
          (recipientRef.current && recipientRef.current !== sid)
        )
          return undefined
        const current = useStore.getState().sessions[sid]
        return { ...captured, generation: current?.generation ?? -1 }
      }
      // New and resumed processes wait for their startup prompt.
      if (!running || continued)
        await waitForPrompt(captured, {
          current: stillCurrent,
          session: () => useStore.getState().sessions[sid],
          provider: target!.metadata.adapter ?? null,
          allowWorking: true,
        })
      if (
        ((!running || continued) && !promptReady(useStore.getState().sessions[sid])) ||
        leadDeliveryPending(projectId, task, sid, generation)
      ) {
        check()
        // Queued, a control command would merge with the next message into one prompt.
        if (isControlCommand(command))
          throw new Error(
            `Wait for the agent’s turn and any pending delivery before ${command}. Your draft was kept.`,
          )
        enqueuePrompt(scopeKey, {
          sessionId: sid,
          generation,
          text,
          draft,
          mentions,
          stage: recordStage(target!),
          atMs: Date.now(),
        })
        return
      }
      await sendToSession({
        projectId,
        task,
        sid,
        generation,
        text,
        mentions: componentMentions(mentions),
        stage: recordStage(target!),
        force,
        current: stillCurrent,
      })
      const latest = useSimpleUi.getState().worktrees[scopeKey]
      if (
        latest?.draft === sentDraft &&
        JSON.stringify(latest.mentions) === JSON.stringify(sentMentions)
      )
        patch({ draft: '', mentions: [] })
    } catch (e) {
      const failure = e as { kind?: ChatFailureKind; message?: string }
      setError(failure.message ?? String(e), failure.kind)
    } finally {
      submitting.current = false
      unsubscribe()
      patch({ pendingAction: false })
    }
  }
  const mention = ({ id, label, story, command }: MentionCandidate, run = true) => {
    if (command) {
      if (!run) {
        // Tab only completes a command, so `/compact` can take summary instructions first.
        const draft = completedCommand(command)
        patch({ draft, mentions: [] })
        setCaret(draft.length)
        input.current?.focus()
        requestAnimationFrame(() => input.current?.setSelectionRange(draft.length, draft.length))
        return
      }
      // Picking a control command runs it, as the providers' own menus do.
      patch({ draft: command, mentions: [] })
      setCaret(command.length)
      if (command === CLEAR_COMMAND || status.sendable) void send(false, command)
      return
    }
    const end = caret,
      start = end - query![1].length - 1,
      token = story ? storyToken({ id, title: label }) : `@${id}`
    const draft = ui.draft.slice(0, start) + token + ui.draft.slice(end)
    patch({
      draft,
      mentions: [
        ...editedMentions(ui.draft, draft, ui.mentions),
        {
          id,
          token,
          start,
          end: start + token.length,
          ...(story ? { kind: 'story' as const } : {}),
        },
      ],
    })
    // Stories travel as text in the message; only components change the work's scope.
    if (!story && !useStore.getState().highlighted.includes(id))
      useStore.getState().toggleHighlight(id)
    setCaret(start + token.length)
    input.current?.focus()
    requestAnimationFrame(() =>
      input.current?.setSelectionRange(start + token.length, start + token.length),
    )
  }
  const activeQuestion = useAgentQuestions((q) =>
    recipient ? pendingQuestion(q.pending, recipient.id, state?.generation) : undefined,
  )
  const canInterrupt =
    !autoActive && !activeQuestion && s.serviceConnected && interruptible(state, ready || awaiting)
  const interrupt = async () => {
    if (!recipient || state?.generation === undefined) return
    setError('')
    try {
      await interruptSession(recipient.id, state.generation)
    } catch (e) {
      setError(String((e as { message?: string })?.message ?? e))
    }
  }
  // The agent's own hook naming the message settles a delivery whose reply was lost.
  const unconfirmedSession = useStore((s) =>
    ui.unconfirmed ? s.sessions[ui.unconfirmed.sessionId] : undefined,
  )
  const confirmed = !!ui.unconfirmed && deliveryConfirmed(ui.unconfirmed, unconfirmedSession)
  const sendRef = useRef<typeof send | undefined>(undefined)
  useEffect(() => {
    sendRef.current = send
    if (actionsRef) {
      actionsRef.current = {
        retrySend: () => void sendRef.current?.(),
        fillPrompt: (text) => {
          const apply = () => {
            useSimpleUi.getState().patch(scopeKey, { draft: text, mentions: [] })
            setCaret(text.length)
            requestAnimationFrame(() => {
              const area = input.current
              if (!area) return
              area.focus()
              area.setSelectionRange(text.length, text.length)
            })
          }
          const existing = useSimpleUi.getState().worktrees[scopeKey]?.draft.trim() ?? ''
          if (!existing || existing === text.trim()) {
            apply()
            return
          }
          void confirmAction({
            title: 'Replace draft?',
            message: 'Using this example replaces the message currently in the composer.',
            confirmLabel: 'Replace draft',
            destructive: false,
          }).then((ok) => {
            if (ok && shownScope.current === scopeKey) apply()
          })
        },
      }
    }
  })
  useEffect(
    () => () => {
      if (actionsRef) actionsRef.current = null
    },
    [actionsRef],
  )
  // A send still in flight settles its own message; look again once it has finished.
  const [settled, setSettled] = useState(0)
  useEffect(() => followDeliveries(() => setSettled((n) => n + 1)), [])
  const unconfirmedId = ui.unconfirmed?.sessionId
  const projectId = s.project?.id ?? ''
  useEffect(() => {
    if (confirmed && unconfirmedId && !isSending(unconfirmedId))
      resolveUnconfirmedSent(scopeKey, projectId, task, false)
  }, [confirmed, unconfirmedId, settled, scopeKey, projectId, task])
  const hasDraft = !!ui.draft.trim()
  const sendAction = composerSendAction({
    hasDraft,
    sendable: status.sendable,
    action: status.action,
    command: composerCommand(ui.draft),
    canInterrupt,
    pending,
    unconfirmed: !!ui.unconfirmed,
    attaching: attaching > 0,
  })
  const forceAvailable =
    !asking && canForce && !pending && hasDraft && attaching === 0 && !ui.unconfirmed
  const forceShortcut = isMac ? '⌥↵' : 'Alt+Enter'
  const sendButtonLabel =
    sendAction.mode === 'stop' ? 'Stop' : sendAction.mode === 'queue' ? 'Queue' : 'Send'
  const sendButtonTitle =
    attaching > 0
      ? 'Attaching image…'
      : sendAction.mode === 'stop'
        ? 'Ends the current turn so you can send; the agent keeps running'
        : sendAction.mode === 'queue'
          ? forceAvailable
            ? `Sends when the turn ends (${forceShortcut} or right-click to send now)`
            : 'Sends when the turn ends'
          : 'Send'
  const activeStatusLabel = ui.connection ?? status.label
  // Normal states stay hidden; problem states render as rows in ChatStatusTray above the card.
  const showStatusText = composerStatusSeverity(activeStatusLabel) === 'info'
  const cancelLongPress = () => {
    clearTimeout(longPressTimer.current)
    longPressTimer.current = undefined
  }
  return (
    <div className="simple-composer" hidden={hidden}>
      <div className="simple-composer-inner">
        <div className="simple-composer-card">
          {ui.mentions.length > 0 && (
            <div className="simple-mentions">
              {ui.mentions.map((m) => (
                <button
                  key={`${m.start}:${m.id}`}
                  type="button"
                  onClick={() => {
                    const draft = ui.draft.slice(0, m.start) + ui.draft.slice(m.end)
                    patch({ draft, mentions: editedMentions(ui.draft, draft, ui.mentions) })
                  }}
                >
                  {m.kind === 'story' ? (
                    <>
                      <i
                        className={`story-dot ${s.stories.find((i) => i.id === m.id)?.kind ?? 'story'}`}
                      />
                      {s.stories.find((i) => i.id === m.id)?.title ?? m.id}
                    </>
                  ) : (
                    (s.nodes.find((n) => n.id === m.id)?.data.name ?? m.id)
                  )}{' '}
                  ×
                </button>
              ))}
            </div>
          )}
          <div className="simple-input">
            <textarea
              ref={input}
              rows={1}
              aria-label="Message agent"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={candidates.length > 0}
              aria-controls={candidates.length > 0 ? mentionListId : undefined}
              aria-activedescendant={
                candidates.length > 0 ? optionId(candidates[selectedIndex]) : undefined
              }
              value={ui.draft}
              placeholder={`Message ${
                recipient && team && recipient.id !== team.lead.sessionId ? 'the agent' : 'the lead'
              } — @ to scope, / for commands`}
              onSelect={(e) => {
                setCaret(e.currentTarget.selectionStart)
              }}
              onChange={(e) => {
                setCaret(e.target.selectionStart)
                patch({
                  draft: e.target.value,
                  mentions: editedMentions(ui.draft, e.target.value, ui.mentions),
                })
              }}
              onPaste={(e) => {
                const files = imageFiles(e.clipboardData.files)
                // Apps that copy text with a picture of it (spreadsheets, documents) paste the text.
                if (!files.length || e.clipboardData.getData('text/plain')) return
                e.preventDefault()
                void attach(files, e.currentTarget)
              }}
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer.items).some((i) => i.type.startsWith('image/')))
                  e.preventDefault()
              }}
              onDrop={(e) => {
                const files = imageFiles(e.dataTransfer.files)
                if (!files.length) return
                e.preventDefault()
                void attach(files, e.currentTarget)
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                const navigation = mentionKey(e.key, selectedIndex, candidates.length)
                if (navigation) {
                  e.preventDefault()
                  setSelection({ key: queryKey, ...navigation })
                  return
                }
                if (
                  e.key === 'Tab' &&
                  candidates.length &&
                  !e.shiftKey &&
                  !e.altKey &&
                  !e.metaKey &&
                  !e.ctrlKey
                ) {
                  e.preventDefault()
                  mention(candidates[selectedIndex], false)
                  return
                }
                if (e.key !== 'Enter') return
                if (forceAvailable && e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault()
                  void send(true)
                  return
                }
                if (candidates.length && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault()
                  mention(candidates[selectedIndex])
                } else if (!e.shiftKey || e.metaKey || e.ctrlKey) {
                  e.preventDefault()
                  if (status.sendable && !attaching) void send()
                }
              }}
            />
            {listOpen && (
              <div
                ref={mentionList}
                id={mentionListId}
                role="listbox"
                aria-label={typedCommands.length ? 'Command' : 'Mention component or story'}
                className="simple-mention-list"
                data-placement={placement?.placement ?? 'above'}
                style={{
                  left: placement?.left ?? 0,
                  top: placement?.top ?? 0,
                  maxHeight: placement?.maxHeight ?? MENTION_MAX_HEIGHT,
                  visibility: placement ? undefined : 'hidden',
                }}
              >
                {candidates.map((n, index) => (
                  <button
                    role="option"
                    tabIndex={-1}
                    id={optionId(n)}
                    aria-selected={index === selectedIndex}
                    aria-label={
                      n.command
                        ? `${n.command}: ${n.label}`
                        : n.story
                          ? `${n.story} ${n.label}`
                          : undefined
                    }
                    className={n.command ? 'command-option' : undefined}
                    key={`${n.command ? 'command' : (n.story ?? 'component')}:${n.id}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={(event) => {
                      const last = pointer.current
                      const moved =
                        !Number.isNaN(last.x) &&
                        (event.clientX !== last.x || event.clientY !== last.y)
                      pointer.current = { x: event.clientX, y: event.clientY }
                      if (moved && index !== selectedIndex)
                        setSelection({ key: queryKey, index, dismissed: false })
                    }}
                    onClick={() => mention(n)}
                  >
                    {n.command ? (
                      <>
                        <span className="mention-command">{n.command}</span>
                        <span className="mention-detail">{n.label}</span>
                      </>
                    ) : (
                      <>
                        {n.story ? (
                          <i className={`story-dot ${n.story}`} />
                        ) : (
                          <i className="mention-glyph" />
                        )}
                        <span className="mention-label">{n.label}</span>
                        {(n.story || n.id !== n.label) && (
                          <span className="mention-detail">{n.story ?? n.id}</span>
                        )}
                      </>
                    )}
                  </button>
                ))}
                {typedCommands.length > 0 && (
                  <div className="mention-footer" aria-hidden="true">
                    Tab to complete · Paste or drop images · Shift+Enter for newline
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="simple-composer-controls">
            <div className="simple-composer-left">
              <ChatAgentPicker key={scopeKey} records={records} task={task} />
              <button
                type="button"
                className={`chat-workflow-chip${workflow ? ' active' : ''}`}
                aria-pressed={workflow}
                title="Workflow mode: the lead proposes stories and runs plan → build → review stages through agents. Off: a regular chat. Applies with your next message."
                onClick={() => {
                  setChatWorkflow(!workflow)
                  input.current?.focus()
                }}
              >
                Workflow
              </button>
              <button
                type="button"
                className="chat-terminal-toggle"
                disabled={!recipient && !open}
                aria-expanded={open}
                aria-label={`${open ? 'Hide' : 'View'} ${terminalIdentity.role} terminal`}
                title={`${open ? 'Hide' : 'View'} ${terminalIdentity.role} terminal`}
                onClick={() => {
                  const record = open ? shown : recipient
                  if (record) openTerminal(record)
                }}
              >
                <RailIcon name="running" size={14} />
              </button>
            </div>
            <div className="simple-composer-right">
              {showStatusText && (
                <span className="chat-recipient" role="status">
                  {activeStatusLabel}
                </span>
              )}
              {canInterrupt && sendAction.mode !== 'stop' && (
                <button
                  type="button"
                  className="chat-send-button stop"
                  disabled={pending}
                  aria-label="Interrupt"
                  title="Ends the current turn so you can send; the agent keeps running"
                  onClick={() => void interrupt()}
                >
                  <SendButtonIcon mode="stop" />
                </button>
              )}
              <button
                type="button"
                className={`chat-send-button${sendAction.mode === 'stop' ? ' stop' : ' primary'}`}
                data-mode={sendAction.mode}
                disabled={sendAction.disabled}
                aria-label={sendButtonLabel}
                title={sendButtonTitle}
                onContextMenu={(e) => {
                  if (!forceAvailable) return
                  e.preventDefault()
                  setSendMenuAt({ x: e.clientX, y: e.clientY })
                }}
                onPointerDown={(e) => {
                  if (!forceAvailable || e.button !== 0) return
                  longPressed.current = false
                  const rect = e.currentTarget.getBoundingClientRect()
                  cancelLongPress()
                  longPressTimer.current = setTimeout(() => {
                    longPressed.current = true
                    setSendMenuAt({ x: rect.left, y: rect.top })
                    // Clear the click-suppression flag once the pointer releases anywhere, so
                    // dragging onto "Send now" never leaves Stop ignoring the next click.
                    const clearOnRelease = () => {
                      window.removeEventListener('pointerup', clearOnRelease, true)
                      window.removeEventListener('pointercancel', clearOnRelease, true)
                      clearTimeout(longPressResetTimer.current)
                      longPressResetTimer.current = setTimeout(() => {
                        longPressed.current = false
                      }, 0)
                    }
                    window.addEventListener('pointerup', clearOnRelease, true)
                    window.addEventListener('pointercancel', clearOnRelease, true)
                  }, 450)
                }}
                onPointerUp={cancelLongPress}
                onPointerLeave={cancelLongPress}
                onPointerCancel={cancelLongPress}
                onClick={() => {
                  if (longPressed.current) {
                    longPressed.current = false
                    return
                  }
                  if (sendAction.mode === 'stop') void interrupt()
                  else void send()
                }}
              >
                <SendButtonIcon key={sendAction.mode} mode={sendAction.mode} />
              </button>
              {forceAvailable && (
                <Menu
                  label=""
                  title="Send options"
                  portal
                  above
                  align="right"
                  caret={false}
                  className="chat-send-menu-anchor"
                  triggerClassName="chat-send-menu-hidden-trigger"
                  contextRequest={sendMenuAt}
                >
                  <MenuItem shortcut={forceShortcut} onClick={() => void send(true)}>
                    Send now
                  </MenuItem>
                </Menu>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function SendButtonIcon({ mode }: { mode: ComposerSendMode }) {
  if (mode === 'stop') {
    return (
      <svg
        className="chat-send-icon"
        aria-hidden="true"
        width={13}
        height={13}
        viewBox="0 0 16 16"
        fill="currentColor"
      >
        <rect x="3" y="3" width="10" height="10" rx="2" />
      </svg>
    )
  }
  if (mode === 'queue') {
    return (
      <svg
        className="chat-send-icon"
        aria-hidden="true"
        width={14}
        height={14}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3 4h10M3 8h6M12 7v6m0-6-2.5 2.5M12 7l2.5 2.5" />
      </svg>
    )
  }
  return (
    <svg
      className="chat-send-icon"
      aria-hidden="true"
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M8 13V3m0 0L4 7m4-4 4 4" />
    </svg>
  )
}
