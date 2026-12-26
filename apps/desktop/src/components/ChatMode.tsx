import { settledSessions } from '../lib/settledSessions'
import { CHAT_EDITOR_CLASS } from '../lib/chatMentions'
import { useLayoutEffect, useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import type { SessionRecord } from '../types'
import { LEAD_HOME_TASK, RECOVERY_NOTICE, useChatTeams, type ChatTeam } from '../lib/chatTeams'
import { mergeApprovalPrompt } from '../lib/autoSettings'
import { autoOf, simpleOf } from '../lib/chatHome'
import { leadThread } from '../lib/leadThread'
import { recordWorktree } from '../lib/attention'
import { worktreeChip } from '../lib/worktreeLabel'
import { chatIdentity } from '../lib/chatIdentity'
import { thread } from '../lib/simple'
import { profileHookProvider } from '../lib/agentProfiles'
import { autoSessions, leadLaunches, leadStageSessions } from '../lib/leadStageRun'
import { useStageModel } from '../lib/useStageModel'
import type { useSimpleData } from '../lib/useSimpleData'
import {
  EMPTY_SIMPLE_UI,
  openChatHistory,
  pinChatTerminal,
  simpleKey,
  useSimpleUi,
  type SimpleDiff,
  type SimpleUi,
} from '../lib/simpleUi'
import { chatRolePresets } from '../lib/agentRoles'
import { defaultChatPreset } from '../lib/chatAgent'
import { sessionReportedHooks, usePresetProviders } from '../lib/agentHooks'
import {
  awaitsMessage,
  chatRecipient,
  chatAutoActive,
  chatInputRequests,
  withOfferedQuestions,
} from '../lib/chat'
import { listenAgentQuestions, useAgentQuestions, watchQuestions } from '../lib/agentQuestions'
import { teamJobs, workerSession, workerStatus } from '../lib/chatProgress'
import { worktreeIdentity, worktreeLabel } from '../lib/workBlocker'
import { useChatModeWorkflow } from '../lib/useChatModeWorkflow'
import { useChatIdentity } from '../lib/chatIdentity'
import { resumedSummary, useTeamAutoResume } from '../lib/teamAutoResume'
import { stopTerminal } from '../lib/sessions'
import { reviewPrune } from '../lib/ipc'
import { focusTerminal } from '../lib/terminals'
import { TILES_TRANSITIONING, transitionPanels } from '../lib/panelTransition'
import ChatModeTimeline from './ChatModeTimeline'
import ChatStatusTray, { type ComposerRetryHandle, type TrayRow } from './ChatStatusTray'
import SimpleComposer from './SimpleComposer'
import ChatTerminalPanel from './ChatTerminalPanel'
import Menu, { MenuItem } from './Menu'
import StopTeamDialog from './StopTeamDialog'
import ChatHistoryPanel, { ChatHistoryButton } from './ChatHistory'
import { chatTitle, liveEntries, savedItems, savedLeads, useChatHistory } from '../lib/chatHistory'
import './auto/auto.css'
import './simple.css'

/** Matches `--dur-exit`, the length of the drawer's and History's closing animations. */
const LEAVE_MS = 160

export default function ChatMode({ reader }: { reader: ReturnType<typeof useSimpleData> }) {
  const s = useStore(
    useShallow((s) => ({
      project: s.project,
      activeTask: s.activeTask,
      tasks: s.tasks,
      sessionRecords: s.sessionRecords,
      sessions: settledSessions(s.sessions),
      simple: s.simple,
      auto: s.auto,
      taskWorkspaces: s.taskWorkspaces,
      devices: s.devices,
      agentRoles: s.agentRoles,
      chatAgent: s.workspaceSettings.chatAgent,
      revealed: s.revealed,
    })),
  )
  const { error } = reader
  const stage = useStageModel(reader)!
  const { key } = stage
  const [knownProjectBranch, setKnownProjectBranch] = useState<{
    projectId: string
    branch: string
  }>()
  const [confirm, setConfirm] = useState<{
    kind: 'stop'
    key: string
    team: ChatTeam
    tree?: string
    branch?: string | null
  }>()
  const [clearedUndo, setClearedUndo] = useState<{
    key: string
    previousChatId?: string
    beforeHandoffId?: string
    resolvedHandoffId?: string
  }>()
  const [closingTerminal, setClosingTerminal] = useState(false)
  const [closingHistory, setClosingHistory] = useState(false)
  const closeTerminalTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const closeHistoryTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(
    () => () => {
      clearTimeout(closeTerminalTimer.current)
      clearTimeout(closeHistoryTimer.current)
    },
    [],
  )
  const projectId = s.project?.id ?? '',
    task = s.activeTask
  // One conversation per project: the lead lives in the project folder, and the worktree picker
  // only moves the focus, which Changes and Auto follow.
  const chatTask = LEAD_HOME_TASK
  const chatKey = simpleKey(projectId, chatTask)
  const focused = task !== chatTask
  const chatTeam = useChatTeams((state) => state.teams[projectId]?.find((t) => t.task === chatTask))
  const allTeams = useChatTeams((state) => state.teams[projectId])
  const allRuns = useChatTeams((state) => state.runs[projectId])
  const restartState = useTeamAutoResume((state) => state.notices[projectId])
  const chatUi = useSimpleUi((u) => u.worktrees[chatKey] ?? EMPTY_SIMPLE_UI)
  const chatSimple = useStore((state) => simpleOf(state, chatTask))
  const savedChats = useChatHistory((state) => state.chats[projectId])
  const chatAuto = useStore((state) => autoOf(state, chatTask))
  // Built the same way whichever worktree is in focus, so moving the focus never changes Chat.
  const chatModel = thread(
    {
      records: s.sessionRecords,
      sessions: s.sessions,
      simple: chatSimple,
      auto: chatAuto,
      lead: chatTeam?.lead.sessionId,
    },
    { projectId, task: chatTask, path: s.project?.root ?? '' },
  )
  if (confirm && confirm.key !== chatKey) setConfirm(undefined)
  if (clearedUndo && clearedUndo.key !== chatKey) setClearedUndo(undefined)
  const closeConfirm = () => setConfirm(undefined)
  const chatRef = useRef<HTMLDivElement>(null)
  // A project switch remounts existing entries. Only later arrivals should enter.
  useLayoutEffect(() => {
    for (const animation of chatRef.current?.getAnimations({ subtree: true }) ?? []) {
      if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish()
    }
  }, [])
  const composerActionsRef = useRef<ComposerRetryHandle | null>(null)
  // The conversation's workflow controls belong to the lead's team in the project folder whichever
  // worktree is in focus.
  const workflow = useChatModeWorkflow({
    projectId,
    chat: { key: chatKey, task: chatTask, team: chatTeam },
  })
  const { pending, failure } = workflow
  const workTarget = { projectId, task: chatTask }
  const workBlocked = !!pending || !!chatUi.pendingWorkflow || !!chatUi.pendingAction
  const recipient = chatRecipient(chatModel.records, chatSimple?.selectedAgent)
  const identity = useChatIdentity(recipient)
  const stoppable =
    !!recipient &&
    !!s.sessions[recipient.id]?.running &&
    (!!chatTeam || !chatAutoActive(chatAuto?.status))
  const mergeGateError =
    stage.autoCurrent &&
    s.auto?.stage === 'mergeGate' &&
    s.auto.status === 'waitingOnYou' &&
    s.auto.gateError
      ? mergeApprovalPrompt(s.auto, s.auto.gateError)
      : undefined
  const runs = allRuns
  const offered = useAgentQuestions((q) => q.pending)
  // The lead, and the workers it is running: their approvals and questions are answered here too.
  const conversation = chatModel.records.filter(
    (r) => !chatModel.foreign.has(r.id) && (!chatTeam || r.id === chatTeam.lead.sessionId),
  )
  const workers = chatTeam
    ? teamJobs(runs ?? [], chatTeam.id).flatMap((job) => {
        const record =
          workerStatus(job, s.sessions) === 'complete'
            ? undefined
            : workerSession(job, s.sessionRecords, chatTeam.projectId)
        return record && !conversation.includes(record) ? [record] : []
      })
    : []
  // Agents of the lead's stages ask here too, in whichever worktree: the user only talks to Chat.
  const stageAgents = leadStageSessions(chatTeam).flatMap((id) => {
    const record = s.sessionRecords.find((r) => r.id === id)
    return record && !conversation.includes(record) && !workers.includes(record) ? [record] : []
  })
  // Auto's agents ask here too: the focused worktree's run, the project folder's, and every run the
  // lead started or follows, since in Chat the user answers only here.
  const autoOfTask = (t: string | null) =>
    t === s.activeTask ? s.auto : s.taskWorkspaces[t ?? '']?.auto
  const autoTasks = new Set([task, chatTask, ...leadLaunches(chatTeam, autoOfTask).tasks])
  const autoAgents = [...autoTasks]
    .flatMap((t) => autoSessions(t === chatTask ? chatAuto : autoOfTask(t)))
    .flatMap((id) => {
      const record = s.sessionRecords.find((r) => r.id === id)
      return record &&
        !conversation.includes(record) &&
        !workers.includes(record) &&
        !stageAgents.includes(record)
        ? [record]
        : []
    })
    .filter((r, i, all) => all.indexOf(r) === i)
  // A worktree's lead from before one lead per project, finishing its work: Chat stays the
  // project's conversation, but that lead's questions are answered here.
  const earlierTeam = focused ? allTeams?.find((t) => t.task === task) : undefined
  const earlierLeads = new Set(
    [earlierTeam?.lead.sessionId, focused ? s.simple?.selectedAgent : undefined].filter(
      (id): id is string => !!id && id !== chatTeam?.lead.sessionId,
    ),
  )
  const earlierAskers = s.sessionRecords.filter(
    (r) =>
      earlierTeam?.state !== 'stopped' &&
      earlierLeads.has(r.id) &&
      ![...conversation, ...workers, ...stageAgents, ...autoAgents].includes(r),
  )
  const askers = [...conversation, ...workers, ...stageAgents, ...autoAgents, ...earlierAskers]
  const waits = chatInputRequests(askers, s.sessions, chatUi.inputRequests)
  const inputKey = JSON.stringify(waits)
  const questions = withOfferedQuestions(waits, offered, askers, s.sessions)
  // Chat answers the questions of the agents it shows; others ask in their terminals.
  const askerKey = JSON.stringify(askers.map((r) => r.id).sort())
  useEffect(() => {
    void listenAgentQuestions()
  }, [])
  // Findings of deleted or renamed branches are dropped once per visit, as Review does.
  useEffect(() => {
    if (projectId) reviewPrune(projectId).catch(() => {})
  }, [projectId])
  useEffect(() => watchQuestions(JSON.parse(askerKey)), [askerKey])
  useEffect(() => () => watchQuestions(null), [])
  useEffect(() => {
    const previous = useSimpleUi.getState().worktrees[chatKey]?.inputRequests ?? []
    if (JSON.stringify(previous) !== inputKey)
      useSimpleUi.getState().patch(chatKey, { inputRequests: JSON.parse(inputKey) })
  }, [chatKey, inputKey])
  // The drawer belongs to the conversation, so it stays put while the focus moves.
  const drawerRecord = chatUi.terminalSession
    ? s.sessionRecords.find((r) => r.id === chatUi.terminalSession?.id)
    : recipient
  const drawerShown = chatUi.terminal !== 'closed' && !!drawerRecord
  const selectedPreset = defaultChatPreset(
    s.devices,
    s.agentRoles,
    chatUi.chatPreset ?? s.chatAgent,
  )
  const rolePresets = selectedPreset
    ? [...new Set([...chatRolePresets(s.devices, s.agentRoles), selectedPreset])]
    : chatRolePresets(s.devices, s.agentRoles)
  const roleProviders = usePresetProviders(rolePresets)
  const running = chatModel.records.filter((r) => s.sessions[r.id]?.running)
  const hookProviders = [
    ...running.map((r) => profileHookProvider(r.spec.command) ?? r.metadata.adapter),
    ...roleProviders,
  ].flatMap((p) => p ?? [])
  const reporting = new Set(
    running.flatMap((r) =>
      sessionReportedHooks(s.sessions[r.id])
        ? (profileHookProvider(r.spec.command) ?? r.metadata.adapter ?? [])
        : [],
    ),
  )
  useEffect(() => {
    const current = useStore.getState()
    if (current.project && !current.simple)
      current.patchTask(current.project.id, current.activeTask, {
        simple: { startedMs: Date.now(), log: [] },
      })
    if (current.project && !simpleOf(current, chatTask))
      current.patchTask(current.project.id, chatTask, {
        simple: { startedMs: Date.now(), log: [] },
      })
  }, [s.project, s.activeTask, s.simple, chatSimple, chatTask])
  const [switcherRequest, setSwitcherRequest] = useState(0)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return
      if (e.key.toLowerCase() !== 'k') return
      if (e.target instanceof Element && e.target.closest('.xterm')) return
      if (
        document.querySelector(
          'dialog[open], [role="dialog"]:not([aria-hidden="true"]):not([hidden]), [role="alertdialog"]:not([aria-hidden="true"]):not([hidden]), .extension-overlay',
        )
      )
        return
      e.preventDefault()
      e.stopPropagation()
      clearTimeout(closeHistoryTimer.current)
      setClosingHistory(false)
      const ui = useSimpleUi.getState()
      const current = ui.worktrees[chatKey]?.history
      if (!current) openChatHistory(chatKey)
      else if (current.preview) ui.patch(chatKey, { history: {} })
      setSwitcherRequest((n) => n + 1)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [chatKey])
  if (!s.project) return null
  const openDiff = (diff: SimpleDiff) =>
    useSimpleUi.getState().patch(key, { changes: true, agents: false, diff })
  // The project folder is the worktree the project is open in, which may be a linked one. Keep the
  // last loaded branch for this project while `reader.worktrees` reloads on a worktree focus switch.
  const loadedProjectBranch = reader.worktrees.find((w) => w.current)?.branch
  if (
    loadedProjectBranch !== undefined &&
    (knownProjectBranch?.projectId !== projectId ||
      knownProjectBranch.branch !== loadedProjectBranch)
  )
    setKnownProjectBranch({ projectId, branch: loadedProjectBranch })
  const projectBranch =
    loadedProjectBranch !== undefined
      ? loadedProjectBranch
      : knownProjectBranch?.projectId === projectId
        ? knownProjectBranch.branch
        : undefined
  const teamBranch = (team: ChatTeam) =>
    team.task === chatTask ? projectBranch : s.tasks.find((t) => t.id === team.task)?.branch
  const askStop = (team: ChatTeam) =>
    setConfirm({
      kind: 'stop',
      key: chatKey,
      team,
      tree: worktreeIdentity({ projectId, task: team.task }),
      branch: teamBranch(team),
    })
  const confirmBranch = confirm ? teamBranch(confirm.team) : undefined
  const confirmBranchChanged =
    !!confirm && confirm.branch !== undefined && confirmBranch !== confirm.branch
  // Every agent that has been this conversation's lead, so a Switch agent or a cleared context
  // keeps the history before it.
  const leads = new Set(
    [
      chatTeam?.lead.sessionId,
      chatSimple?.selectedAgent,
      ...(chatSimple?.agentRuns ?? []).map((r) => r.sessionId),
    ].filter((id): id is string => !!id),
  )
  // A reopened chat's saved messages come first; its live conversation continues below them.
  const openChat = savedChats?.find((c) => c.id === chatSimple?.chatId)
  for (const id of savedLeads(openChat)) leads.add(id)
  // Only the user and the lead talk, plus structured task files.
  const items = leadThread({
    conversation: chatModel.items,
    leads,
    saved: savedItems(openChat, allRuns),
    team: chatTeam,
    runs: allRuns,
    simple: chatSimple,
    openChatId: chatSimple?.chatId,
  })
  const chatChangeBlocked = !chatTeam
    ? 'Chat history opens once the lead has started.'
    : chatTeam.reset
      ? awaitsMessage(chatTeam, s.sessionRecords, s.sessions)
        ? 'Send a message to restore the lead first.'
        : 'Switching chats…'
      : chatUi.pendingAction || chatUi.pendingWorkflow
        ? 'Wait for the current action to finish.'
        : undefined
  const questionLabel = (record: SessionRecord) =>
    leads.has(record.id)
      ? undefined
      : `${chatIdentity(record, allTeams, allRuns).role} · ${
          worktreeChip(
            s.tasks,
            recordWorktree(record, s.tasks, reader.worktrees),
            projectBranch,
            reader.worktrees,
          ).label
        }`
  const cancelCloseTerminal = () => {
    clearTimeout(closeTerminalTimer.current)
    setClosingTerminal(false)
  }
  const cancelCloseHistory = () => {
    clearTimeout(closeHistoryTimer.current)
    setClosingHistory(false)
  }
  const openWorkerTerminal = (record: SessionRecord) => {
    cancelCloseTerminal()
    cancelCloseHistory()
    pinChatTerminal(chatKey, record.id, s.sessions[record.id]?.generation)
    focusTerminal(record.id)
  }
  const focusComposer = () =>
    requestAnimationFrame(() =>
      chatRef.current
        ?.querySelector<HTMLElement>(`.simple-composer .${CHAT_EDITOR_CLASS}`)
        ?.focus(),
    )
  const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const finishCloseTerminal = (expected?: {
    key: string
    session: SimpleUi['terminalSession']
  }) => {
    clearTimeout(closeTerminalTimer.current)
    setClosingTerminal(false)
    if (expected) {
      const live = useSimpleUi.getState().worktrees[expected.key]
      // Another action pinned or opened a terminal while the exit animation was running: keep it.
      if (!live || live.terminal === 'closed' || live.terminalSession !== expected.session) return
    }
    useSimpleUi
      .getState()
      .patch(chatKey, { terminal: 'closed', terminalSession: undefined, terminalMaximized: false })
    if (!useSimpleUi.getState().worktrees[chatKey]?.history) focusComposer()
  }
  const closeTerminal = (immediate = false) => {
    if (immediate || reducedMotion()) return finishCloseTerminal()
    const snapshot = {
      key: chatKey,
      session: useSimpleUi.getState().worktrees[chatKey]?.terminalSession,
    }
    setClosingTerminal(true)
    clearTimeout(closeTerminalTimer.current)
    closeTerminalTimer.current = setTimeout(() => finishCloseTerminal(snapshot), LEAVE_MS)
  }
  // History takes Chat's place as a maximized terminal does, and the two never show together.
  const history = chatUi.history
  const terminalShown = drawerShown && !history
  const finishCloseHistory = (expected?: { key: string; history: SimpleUi['history'] }) => {
    clearTimeout(closeHistoryTimer.current)
    setClosingHistory(false)
    const live = useSimpleUi.getState().worktrees[expected?.key ?? chatKey]
    if (expected && (!live || live.history !== expected.history)) return
    useSimpleUi.getState().patch(chatKey, { history: undefined })
    const next = useSimpleUi.getState().worktrees[chatKey]
    if (next?.terminal === 'input' && drawerRecord) focusTerminal(drawerRecord.id)
    else if (!next || next.terminal === 'closed') focusComposer()
  }
  const closeHistory = (immediate = false) => {
    if (immediate || reducedMotion()) return finishCloseHistory()
    const snapshot = {
      key: chatKey,
      history: useSimpleUi.getState().worktrees[chatKey]?.history,
    }
    setClosingHistory(true)
    clearTimeout(closeHistoryTimer.current)
    closeHistoryTimer.current = setTimeout(() => finishCloseHistory(snapshot), LEAVE_MS)
  }
  const toggleHistory = () => {
    if (history && !closingHistory) closeHistory()
    else {
      cancelCloseHistory()
      openChatHistory(chatKey)
    }
  }
  /** Clear lead context immediately (recoverable via History) and offer an undo tray row. */
  const clearLeadNow = () => {
    if (!chatTeam) return
    if (
      chatTeam.reset ||
      pending ||
      chatUi.pendingAction ||
      chatUi.pendingWorkflow ||
      !workflow.canChangeChat()
    )
      return 'Wait for the current action to finish before clearing the lead’s context.'
    const hadContent = items.length > 0 || !!openChat
    const undo = hadContent
      ? {
          key: chatKey,
          previousChatId: chatSimple?.chatId,
          beforeHandoffId: chatSimple?.coordinationHandoff,
        }
      : undefined
    if (history) closeHistory(true)
    useSimpleUi.getState().patch(chatKey, { composerError: undefined })
    setClearedUndo(undo)
    void workflow.newChat().then((ok) => {
      if (!ok && undo) setClearedUndo((cur) => (cur === undo ? undefined : cur))
    })
    return undefined
  }
  const hasNewPromptAfterClear =
    !!clearedUndo?.resolvedHandoffId &&
    items.some((i) => i.kind === 'agent' && i.entries.some((e) => e.kind === 'prompt'))
  if (clearedUndo) {
    const currentHandoff = chatSimple?.coordinationHandoff
    if (
      !clearedUndo.resolvedHandoffId &&
      currentHandoff &&
      currentHandoff !== clearedUndo.beforeHandoffId
    ) {
      setClearedUndo({ ...clearedUndo, resolvedHandoffId: currentHandoff })
    } else if (
      clearedUndo.resolvedHandoffId &&
      (currentHandoff !== clearedUndo.resolvedHandoffId || hasNewPromptAfterClear)
    ) {
      setClearedUndo(undefined)
    }
  }
  const resolvedHandoffId =
    clearedUndo && clearedUndo.key === chatKey
      ? (clearedUndo.resolvedHandoffId ??
        (chatSimple?.coordinationHandoff &&
        chatSimple.coordinationHandoff !== clearedUndo.beforeHandoffId
          ? chatSimple.coordinationHandoff
          : undefined))
      : undefined
  const archivedPreviousChat =
    clearedUndo && resolvedHandoffId && !hasNewPromptAfterClear
      ? savedChats?.find(
          (c) => c.id === (clearedUndo.previousChatId ?? `chat-${resolvedHandoffId}`),
        )
      : undefined
  const undoRows: TrayRow[] = archivedPreviousChat
    ? [
        {
          id: 'context-cleared-undo',
          priority: 70,
          tone: 'info',
          role: 'status',
          content: 'Context cleared',
          actions: (
            <>
              <button
                type="button"
                disabled={!!chatChangeBlocked}
                onClick={() => {
                  setClearedUndo(undefined)
                  void workflow.openChat(archivedPreviousChat)
                }}
              >
                Reopen previous chat
              </button>
              <button
                type="button"
                aria-label="Dismiss"
                title="Dismiss"
                onClick={() => setClearedUndo(undefined)}
              >
                ×
              </button>
            </>
          ),
        },
      ]
    : []
  const restartNotice =
    restartState && restartState.teamId === chatTeam?.id && !restartState.dismissed
      ? restartState
      : undefined
  const restartRows: TrayRow[] =
    restartNotice && chatTeam
      ? restartNotice.kind === 'resumed'
        ? [
            {
              id: 'team-resumed-after-restart',
              priority: 65,
              tone: 'info',
              role: 'status',
              content: resumedSummary(restartNotice.activeCount),
              actions: (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      useSimpleUi.getState().patch(key, { agents: true, changes: false })
                    }
                  >
                    Show agents
                  </button>
                  <button
                    type="button"
                    onClick={() => useTeamAutoResume.getState().dismiss(projectId)}
                  >
                    Dismiss
                  </button>
                </>
              ),
            },
          ]
        : chatTeam.state === 'paused'
          ? [
              {
                id: 'team-resume-refused',
                priority: 26,
                tone: 'warning',
                role: 'alert',
                content: restartNotice.reason ?? 'Agent team paused after restart.',
                actions: (
                  <>
                    <button
                      type="button"
                      disabled={workBlocked}
                      onClick={() => void workflow.work('continue', chatTeam)}
                    >
                      Continue
                    </button>
                    <button type="button" disabled={workBlocked} onClick={() => askStop(chatTeam)}>
                      Stop team…
                    </button>
                  </>
                ),
              },
            ]
          : []
      : []
  const recoveredRows: TrayRow[] =
    chatTeam?.state === 'paused' && chatTeam.error === RECOVERY_NOTICE
      ? [
          {
            id: 'team-recovered',
            priority: 24,
            tone: 'warning',
            role: 'alert',
            content: RECOVERY_NOTICE,
            actions: (
              <>
                <button
                  type="button"
                  disabled={workBlocked}
                  onClick={() => void workflow.work('continue', chatTeam)}
                >
                  Continue
                </button>
                <button type="button" disabled={workBlocked} onClick={() => askStop(chatTeam)}>
                  Stop team…
                </button>
              </>
            ),
          },
        ]
      : []
  // A stopped team holds new work (WORK_HELD) until it continues; the Agents canvas offers the same.
  const stoppedTeamRows: TrayRow[] =
    chatTeam?.state === 'stopped'
      ? [
          {
            id: 'team-stopped',
            priority: 27,
            tone: 'info',
            role: 'status',
            content: 'Agent team stopped. Continue it to give the lead new work.',
            actions: (
              <button
                type="button"
                disabled={workBlocked}
                onClick={() => void workflow.work('continue', chatTeam)}
              >
                Continue
              </button>
            ),
          },
        ]
      : []
  // Per-worktree leads from before one lead per project retire once their work settles; while one
  // is still running or paused, keep Pause/Continue/Stop controls reachable in the tray.
  const earlierTeamRows: TrayRow[] = (allTeams ?? [])
    .filter((t) => t.task !== chatTask && (t.state === 'running' || t.state === 'paused'))
    .map((t) => {
      const label = worktreeLabel({ projectId, task: t.task })
      const active = t.state === 'running'
      return {
        id: `earlier-team-${t.id}`,
        priority: 45,
        tone: 'info',
        role: 'status',
        content: active
          ? `Earlier agent team in ${label} is still running until its work settles.`
          : `Earlier agent team in ${label} is paused.`,
        actions: (
          <>
            <button
              type="button"
              disabled={workBlocked}
              onClick={() => void workflow.work(active ? 'pause' : 'continue', t)}
            >
              {active ? 'Pause' : 'Continue'}
            </button>
            <button type="button" disabled={workBlocked} onClick={() => askStop(t)}>
              Stop work…
            </button>
          </>
        ),
      }
    })
  const waitingAgents = history
    ? [
        ...new Set([
          ...questions.map(
            (q) => askers.find((r) => r.id === q.sessionId)?.metadata.name ?? 'Agent',
          ),
          ...(chatUi.terminal === 'input' && drawerRecord ? [drawerRecord.metadata.name] : []),
        ]),
      ]
    : []
  const currentTitle = chatTitle({
    title: openChat?.title,
    entries: [
      ...(openChat?.entries ?? []),
      ...liveEntries(chatSimple, s.sessions, leads, chatTeam, allRuns),
    ],
  })
  return (
    <div
      className="simple-chat"
      data-terminal-maximized={(terminalShown && chatUi.terminalMaximized) || undefined}
      data-history-open={!!history || undefined}
      ref={chatRef}
    >
      <header className="chat-header">
        <ChatHistoryButton
          projectId={projectId}
          activeId={chatSimple?.chatId}
          title={currentTitle}
          shown={!!history}
          toggle={toggleHistory}
        />
        <div className="chat-header-actions">
          <button
            type="button"
            className="chat-header-icon"
            disabled={!!chatChangeBlocked}
            aria-label="New chat"
            title={chatChangeBlocked ?? 'New chat'}
            onClick={() => {
              if (history) closeHistory(true)
              setClearedUndo(undefined)
              useSimpleUi.getState().patch(chatKey, { composerError: undefined })
              void workflow.newChat()
            }}
          >
            <svg
              aria-hidden="true"
              width={15}
              height={15}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          {(chatTeam || stoppable) && (
            <Menu label="•••" triggerLabel="Chat menu" caret={false} align="right" portal>
              {chatTeam && (
                <MenuItem
                  disabled={
                    !!chatTeam.reset ||
                    !!pending ||
                    !!chatUi.pendingAction ||
                    !!chatUi.pendingWorkflow
                  }
                  title="Reset the lead’s provider context. Sub-builders and a concise work handoff are retained."
                  onClick={() => {
                    void clearLeadNow()
                  }}
                >
                  Clear lead context
                </MenuItem>
              )}
              {stoppable && (
                <MenuItem
                  disabled={!!chatUi.pendingAction}
                  title="Ends this agent’s process. Send a message to start it again."
                  onClick={() => void stopTerminal(recipient.id)}
                >
                  Stop {identity.role}
                </MenuItem>
              )}
            </Menu>
          )}
        </div>
      </header>
      {confirm?.kind === 'stop' && (
        <StopTeamDialog
          projectId={projectId}
          team={confirm.team}
          disabled={workBlocked}
          branchChanged={confirmBranchChanged}
          onCancel={closeConfirm}
          onConfirm={() => void workflow.work('stop', confirm.team, confirm.tree)}
        />
      )}
      <ChatModeTimeline
        scopeKey={chatKey}
        model={chatModel}
        items={items}
        leads={leads}
        questionLabel={questionLabel}
        busyAgent={
          // The lead's own status, whichever worktree's flow is in focus.
          recipient &&
          s.sessions[recipient.id]?.running &&
          s.sessions[recipient.id]?.status?.agent?.state === 'working'
            ? recipient.id
            : undefined
        }
        questions={questions}
        askers={askers}
        simple={chatSimple}
        revealed={s.revealed}
        terminal={chatUi.terminal}
        failure={failure}
        openDiff={openDiff}
        onPickExample={(prompt) => {
          composerActionsRef.current?.fillPrompt(prompt)
        }}
      />
      {history && waitingAgents.length > 0 && (
        <div className="chat-history-attention" role="status">
          <span>
            {waitingAgents.length === 1
              ? `${waitingAgents[0]} needs your input.`
              : `${waitingAgents.join(', ')} need your input.`}
          </span>
          <button className="primary" onClick={() => closeHistory()}>
            Answer in chat
          </button>
        </div>
      )}
      {history && (
        <ChatHistoryPanel
          key={projectId}
          projectId={projectId}
          activeId={chatSimple?.chatId}
          current={() => liveEntries(chatSimple, s.sessions, leads, chatTeam, allRuns)}
          blocked={chatChangeBlocked}
          focusRequest={switcherRequest}
          preview={history.preview}
          closing={closingHistory}
          setPreview={(preview) =>
            useSimpleUi.getState().patch(chatKey, { history: preview ? { preview } : {} })
          }
          openDiff={openDiff}
          newChat={() => {
            setClearedUndo(undefined)
            useSimpleUi.getState().patch(chatKey, { composerError: undefined })
            void workflow.newChat()
          }}
          open={(chat) => {
            setClearedUndo(undefined)
            useSimpleUi.getState().patch(chatKey, { composerError: undefined })
            closeHistory(true)
            void workflow.openChat(chat)
          }}
          close={() => closeHistory()}
        />
      )}
      <ChatStatusTray
        scopeKey={chatKey}
        conversationScope={`${chatTeam?.id ?? ''}:${chatSimple?.chatId ?? ''}:${chatSimple?.coordinationHandoff ?? ''}`}
        task={chatTask}
        workTarget={workTarget}
        records={chatModel.records}
        team={chatTeam}
        projectBranch={projectBranch}
        hookProviders={hookProviders}
        reporting={reporting}
        pendingWork={pending}
        workOutcomes={workflow.workOutcomes}
        dismissWorkOutcomes={workflow.clearWorkOutcomes}
        mergeGateError={mergeGateError}
        readerError={error}
        extraRows={[
          ...restartRows,
          ...recoveredRows,
          ...stoppedTeamRows,
          ...undoRows,
          ...earlierTeamRows,
        ]}
        hidden={!!history || (terminalShown && !!chatUi.terminalMaximized)}
        openTerminal={openWorkerTerminal}
        composerActionsRef={composerActionsRef}
      />
      {terminalShown && drawerRecord && (
        <ChatTerminalPanel
          record={drawerRecord}
          maximized={!!chatUi.terminalMaximized}
          closing={closingTerminal}
          // Grows and shrinks back like Build's terminal tiles.
          toggleMaximized={() =>
            transitionPanels(
              () =>
                useSimpleUi
                  .getState()
                  .patch(chatKey, { terminalMaximized: !chatUi.terminalMaximized }),
              TILES_TRANSITIONING,
            )
          }
          close={() => closeTerminal()}
        />
      )}
      <SimpleComposer
        scopeKey={chatKey}
        task={chatTask}
        stage={chatModel.stage}
        records={chatModel.records}
        terminalRecord={drawerRecord}
        hidden={drawerShown || !!history}
        actionsRef={composerActionsRef}
        clearLead={chatTeam ? clearLeadNow : undefined}
        openTerminal={(record: SessionRecord) => {
          // A drawer whose session is gone shows nothing, so the toggle opens it in one click.
          const closing = drawerShown && drawerRecord?.id === record.id && !closingTerminal
          if (closing) return closeTerminal()
          cancelCloseTerminal()
          cancelCloseHistory()
          useSimpleUi.getState().patch(chatKey, {
            history: undefined,
            terminal: 'user',
            terminalSession: {
              id: record.id,
              generation: s.sessions[record.id]?.generation,
              pinned: true,
            },
          })
          focusTerminal(record.id)
        }}
      />
    </div>
  )
}
