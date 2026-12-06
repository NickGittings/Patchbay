import { mentionKey } from '../lib/chatMentions'
import type { ChatFailureKind } from '../lib/chatTeams'
import { useChatIdentity } from '../lib/chatIdentity'
import { chatRecipient, chatAutoActive, limitStopped, recipientProvider } from '../lib/chat'
import { useClockNow } from '../lib/clock'
import {
  exhaustedWindows,
  providerName,
  resetLabel,
  resetsIn,
  useUsage,
  windowName,
} from '../lib/usage'
import { chatPreset, startChatAgent } from '../lib/chatAgent'
import {
  continueChat,
  leadDeliveryPending,
  refreshChatTeams,
  settleLeadNotes,
  teamFor,
  useChatTeams,
} from '../lib/chatTeams'
import { selectPanel, useRail } from '../lib/rail'
import { persistReplies } from '../lib/simpleReplies'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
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
import { useSimpleUi, EMPTY_SIMPLE_UI } from '../lib/simpleUi'
import {
  CLEAR_COMMAND,
  COMPACT_COMMAND,
  QUICK_COMMAND,
  commandCandidates,
  compactSettleAt,
  composerCommand,
  isControlCommand,
  quickTaskText,
  composerStatus,
  resumeRecipient,
  type ComposerCommand,
  sendToSession,
  lastSubmission,
  clearUnconfirmedSubmission,
  componentMentions,
  editedMentions,
  sentFromDraft,
  storyToken,
  forceable,
  imageFiles,
  interruptible,
  interruptSession,
  deliveryConfirmed,
  followDeliveries,
  isSending,
  promptReady,
  transmittedText,
  waitForPrompt,
  withImages,
} from '../lib/simpleComposer'
import { saveChatAttachment } from '../lib/ipc'
import { logLaunch, logSimple } from '../lib/simpleActions'
import {
  cancelQueued,
  enqueuePrompt,
  flushQueued,
  sendableNow,
  sendNowOffered,
} from '../lib/simpleQueue'
import { refreshSession, reconcileFreshSessions, restartTerminal } from '../lib/sessions'
import { openIntegrations, useAgentHooksInstalled } from '../lib/agentHooks'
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
  const identity = useChatIdentity(recipient)
  const terminalIdentity = useChatIdentity(shown)
  const pending =
    !!ui.pendingAction || (!!ui.coordinationReset && team?.reset?.clearHistory !== false)
  const [errorResult, setErrorResult] = useState<{
    key: string
    text: string
    kind?: ChatFailureKind
    /** A composer command's own refusal: no connection or settings to fix, so no actions. */
    command?: boolean
  }>({ key: '', text: '' })
  const error = errorResult.key === scopeKey ? errorResult.text : ''
  const setError = (text: string, kind?: ChatFailureKind) =>
    setErrorResult({ key: scopeKey, text, kind })
  const setCommandError = (text: string) => setErrorResult({ key: scopeKey, text, command: true })
  const [caret, setCaret] = useState(0)
  const [attaching, setAttaching] = useState(0)
  const [quickMode, setQuickMode] = useState(false)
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
  // No recipient yet (before Send starts the planner) has no provider, so no usage warning.
  const provider = recipient ? recipientProvider(recipient) : null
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
  // The provider a send was tried on while its usage was spent. The usage rail and notifications
  // report a spent window; Chat names one only once the person actually sends to that agent.
  const [limitTried, setLimitTried] = useState<string | null>(null)
  const spentNow = spent.length > 0
  const usageKnown = usage != null
  useEffect(() => {
    // A reset clears the attempt, so a later exhaustion waits for another send. Missing usage
    // data is no reset.
    if (usageKnown && !spentNow) setLimitTried(null)
  }, [usageKnown, spentNow])
  // A limit-stopped recipient has its own notice with the reset time and recovery actions.
  const exhausted = limitTried === provider && !limitStopped(state) ? spent : []
  const hooks = useAgentHooksInstalled(provider ? [provider] : [])
  // Installed hooks, not `authoritative`, which lapses on Esc and is unset until the first hook.
  const installed = provider ? hooks[provider] : undefined
  const deliveryStatus = composerStatus({
    pending,
    connected: s.serviceConnected,
    provider: provider === undefined ? undefined : baseProvider(provider),
    installed,
    session: state,
    ready,
  })
  const autoActive = !team && chatAutoActive(s.autoStatus)
  const status =
    !recipient || autoActive
      ? {
          label: autoActive
            ? 'Pause work from the ••• menu to resume manual coding'
            : team
              ? 'Send to reconnect'
              : s.project && chatPreset(s.project.id, task)
                ? 'Ready to start chat'
                : 'Choose an available Chat agent in Settings',
          sendable:
            !autoActive &&
            !pending &&
            !!s.project &&
            s.serviceConnected &&
            (!!team || !!chatPreset(s.project.id, task)),
          action: 'none' as const,
          notice: undefined,
        }
      : deliveryStatus
  const drafted = !pending && !!ui.draft.trim()
  const query = ui.mentions.some((m) => caret > m.start && caret <= m.end)
    ? null
    : ui.draft.slice(0, caret).match(/(?:^|\s)@([^\s@]*)$/)
  // `/clear` resets the lead; `/compact` needs a running Claude agent; `/quick` runs a quick task.
  const typedCommands = query
    ? []
    : commandCandidates(ui.draft, caret).filter((c) =>
        c.command === QUICK_COMMAND
          ? true
          : c.command === CLEAR_COMMAND
            ? !!clearLead && leadSelected
            : compactable && ready,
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
    running &&
    !ready &&
    s.serviceConnected &&
    forceable(state) &&
    !isControlCommand(composerCommand(ui.draft))
  const asking = running && state?.status?.agent?.state === 'needsInput'
  /** `/clear` is the lead's context reset, which confirms first; nothing reaches the terminal. */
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
      if (!compactable)
        return setCommandError(
          '/compact needs a running Claude agent; open the terminal to compact this one.',
        )
      // Queued, it would merge with other messages into one prompt.
      if (force || !ready || useSimpleUi.getState().worktrees[scopeKey]?.queued)
        return setCommandError('Wait for the agent’s turn and any queued message before /compact.')
    }
    const isQuick = !isControlCommand(command) && (quickMode || command === QUICK_COMMAND)
    if (command === QUICK_COMMAND && !quickTaskText(typed ?? ui.draft)) {
      return setCommandError('/quick needs a task after it, for example /quick take a screenshot.')
    }
    if (ui.unconfirmed || submitting.current || !(force ? canForce : status.sendable) || !s.project)
      return
    const original = typed ?? ui.draft
    const projectId = s.project.id,
      // A matched control command is sent trimmed, so the provider reads it as one.
      draft = isControlCommand(command) ? original.trim() : original,
      mentions = isControlCommand(command) || typed !== undefined ? [] : [...ui.mentions],
      // What the draft held at send time, which is cleared only if still unchanged.
      originalMentions = typed !== undefined ? [] : [...ui.mentions]
    const mountedEpoch = lifecycle.current
    const initialGeneration = state?.generation
    const rawText = transmittedText(draft, mentions, useStore.getState().stories)
    const text = isQuick ? quickTaskText(rawText) : rawText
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
    if (provider && exhaustedWindows(usage, provider, Date.now()).length) setLimitTried(provider)
    if (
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
          ...(isQuick ? { quick: true } : {}),
        })
        if (quickMode) setQuickMode(false)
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
    patch({ pendingAction: true })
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
          ...(isQuick ? { quick: true } : {}),
        })
        if (quickMode) setQuickMode(false)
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
        quick: isQuick,
        force,
        current: stillCurrent,
      })
      if (quickMode) setQuickMode(false)
      const latest = useSimpleUi.getState().worktrees[scopeKey]
      if (
        latest?.draft === original &&
        JSON.stringify(latest.mentions) === JSON.stringify(originalMentions)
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
  const mention = ({ id, label, story, command }: MentionCandidate) => {
    if (command) {
      if (command === QUICK_COMMAND) {
        const next = `${QUICK_COMMAND} `
        patch({ draft: next, mentions: [] })
        setCaret(next.length)
        input.current?.focus()
        requestAnimationFrame(() => input.current?.setSelectionRange(next.length, next.length))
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
  const canInterrupt = !autoActive && s.serviceConnected && interruptible(state, ready)
  const interrupt = async () => {
    if (!recipient || state?.generation === undefined) return
    setError('')
    try {
      await interruptSession(recipient.id, state.generation)
    } catch (e) {
      setError(String((e as { message?: string })?.message ?? e))
    }
  }
  const markSent = (manual = false) => {
    const message = useSimpleUi.getState().worktrees[scopeKey]?.unconfirmed
    if (!message || !s.project || isSending(message.sessionId)) return
    logSimple(s.project.id, task, {
      kind: 'prompt',
      sessionId: message.sessionId,
      generation: message.generation,
      text: message.text,
      stage: message.stage,
      mentions: message.mentions,
      atMs: message.atMs,
      ...(message.quick ? { quick: true } : {}),
    })
    // The lead read the notes that message carried.
    void settleLeadNotes(s.project.id, task, message.noteIds ?? [])
    const latest = useSimpleUi.getState().worktrees[scopeKey]
    const matches =
      !!latest &&
      sentFromDraft(
        message.text,
        latest.draft,
        latest.mentions,
        useStore.getState().stories,
        message.quick,
      )
    if (manual) {
      clearUnconfirmedSubmission(message)
      setError('')
    }
    patch({ unconfirmed: undefined, ...(matches ? { draft: '', mentions: [] } : {}) })
  }
  const retryDelivery = () => {
    const message = useSimpleUi.getState().worktrees[scopeKey]?.unconfirmed
    if (!message || isSending(message.sessionId)) return
    clearUnconfirmedSubmission(message)
    setError('')
    patch({ unconfirmed: undefined })
  }
  // The agent's own hook naming the message settles a delivery whose reply was lost.
  const unconfirmedSession = useStore((s) =>
    ui.unconfirmed ? s.sessions[ui.unconfirmed.sessionId] : undefined,
  )
  const confirmed = !!ui.unconfirmed && deliveryConfirmed(ui.unconfirmed, unconfirmedSession)
  const markSentRef = useRef(markSent)
  useEffect(() => {
    markSentRef.current = markSent
  })
  // A send still in flight settles its own message; look again once it has finished.
  const [settled, setSettled] = useState(0)
  useEffect(() => followDeliveries(() => setSettled((n) => n + 1)), [])
  const unconfirmedId = ui.unconfirmed?.sessionId
  const deliveryPending = !!unconfirmedId && isSending(unconfirmedId)
  useEffect(() => {
    if (confirmed && unconfirmedId && !isSending(unconfirmedId)) markSentRef.current()
  }, [confirmed, unconfirmedId, settled])
  const queuedSession = useStore((s) => (ui.queued ? s.sessions[ui.queued.sessionId] : undefined))
  return (
    <div className="simple-composer" hidden={hidden}>
      {exhausted.map(({ provider, key, window }) => (
        <p className="simple-usage-warning" role="status" key={`${provider}:${key}`}>
          {providerName(provider)} {windowName(key)} usage exhausted (
          {Math.round(window.usedPercent)}%). Resets {resetLabel(window.resetsAtMs, usageNow)} · in{' '}
          {resetsIn(window.resetsAtMs, usageNow)}.
        </p>
      ))}
      {ui.queued && (
        <div className="simple-queued" role="status">
          <span>
            {limitStopped(queuedSession)
              ? 'Queued — this agent stopped at its usage limit. Send now once it resets; switching agents returns this as a draft'
              : queuedSession?.status?.agent?.state === 'needsInput'
                ? 'Queued — sends once you answer in the terminal and the agent finishes its turn'
                : queuedSession?.status?.agent?.authoritative
                  ? 'Queued — sends when the agent finishes its turn'
                  : 'Queued — the agent isn’t confirmed working, so this may not send; continue in its terminal or cancel'}
          </span>
          {sendNowOffered(queuedSession) && (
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
        </div>
      )}
      <div className="simple-mentions">
        {ui.mentions.map((m) => (
          <button
            key={`${m.start}:${m.id}`}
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
      <div className="simple-input">
        <textarea
          ref={input}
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
          }… @component to scope, @story to reference · / for commands · paste images · Shift+Enter for a newline`}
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
            if (e.key !== 'Enter') return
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
                    !Number.isNaN(last.x) && (event.clientX !== last.x || event.clientY !== last.y)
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
          </div>
        )}
      </div>
      <div className="simple-composer-controls">
        <span className="chat-recipient" role="status">
          {recipient
            ? `${identity.title} · ${ui.connection ?? status.label}`
            : (ui.connection ?? status.label)}
        </span>
        <button
          type="button"
          className={`chat-quick-chip${quickMode ? ' active' : ''}`}
          aria-pressed={quickMode}
          title="Send as a quick one-off task (skips planning and stages; shows produced files inline)"
          onClick={() => {
            setQuickMode((on) => !on)
            input.current?.focus()
          }}
        >
          Quick
        </button>
        {canInterrupt && (
          <button
            disabled={pending}
            title="Ends the current turn so you can send; the agent keeps running"
            onClick={() => void interrupt()}
          >
            Interrupt
          </button>
        )}
        <button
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
          Terminal
        </button>
        {!asking && canForce && (
          <button
            disabled={pending || !ui.draft.trim() || attaching > 0}
            title="Types into the agent now, even mid-turn"
            onClick={() => void send(true)}
          >
            Send anyway
          </button>
        )}
        <button
          className="primary"
          disabled={!!ui.unconfirmed || !status.sendable || !ui.draft.trim() || attaching > 0}
          title={attaching ? 'Attaching image…' : undefined}
          onClick={() => void send()}
        >
          {/* Control commands never queue: they wait for a ready prompt. */}
          {status.action === 'queue' && !isControlCommand(composerCommand(ui.draft))
            ? 'Queue'
            : 'Send'}
        </button>
      </div>
      {drafted && provider && (status.notice === 'missing' || status.notice === 'failed') && (
        <p className="simple-hook-notice">
          {status.notice === 'missing'
            ? 'Chat can message an agent only with Agent status integration.'
            : 'Agent status integration couldn’t be checked; Chat can message an agent only once its hooks report.'}{' '}
          <button onClick={() => openIntegrations(provider)}>Set up…</button>
        </p>
      )}
      {drafted && status.notice === 'unsupported' && (
        <p className="simple-hook-notice">
          This agent does not report a ready prompt. Continue in its terminal.
        </p>
      )}
      {ui.unconfirmed && (
        <p role="alert">
          Message delivery was not confirmed. Chat marks it sent once the agent reports it;
          otherwise inspect the terminal before retrying.{' '}
          <button
            onClick={() => {
              const record = records.find((r) => r.id === ui.unconfirmed?.sessionId)
              if (record) openTerminal(record)
            }}
          >
            Inspect terminal
          </button>
          <button disabled={deliveryPending} onClick={() => markSent(true)}>
            Mark sent
          </button>
          <button disabled={deliveryPending} onClick={retryDelivery}>
            Retry delivery
          </button>
        </p>
      )}
      {error && errorResult.command && <p role="alert">{error}</p>}
      {error && !errorResult.command && (
        <p role="alert">
          {error}{' '}
          {errorResult.kind === 'access' ? (
            <button onClick={() => selectPanel('project')}>Folder access</button>
          ) : (
            errorResult.kind !== 'authentication' && (
              <button onClick={() => useRail.setState({ settings: 'roles' })}>
                Agent settings
              </button>
            )
          )}
          <button disabled={!!ui.unconfirmed} onClick={() => void send()}>
            {errorResult.kind === 'authentication' ? 'Sign in and retry' : 'Retry connection'}
          </button>
          {!errorResult.kind && recipient && running && !autoActive && (
            <button
              disabled={pending || !!ui.unconfirmed}
              title="Stops this agent’s process and starts it again; its conversation resumes"
              onClick={() => {
                setError('')
                void restartTerminal(
                  recipient.metadata.componentId,
                  recipient.metadata.terminalId,
                  recipient.metadata.task ?? null,
                )
              }}
            >
              Restart agent
            </button>
          )}
        </p>
      )}
    </div>
  )
}
