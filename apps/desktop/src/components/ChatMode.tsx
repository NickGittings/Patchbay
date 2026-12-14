import { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import type { SessionRecord } from '../types'
import { LEAD_HOME_TASK, useChatTeams } from '../lib/chatTeams'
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
import { workSelection } from '../lib/chatWork'
import { worktreeLabel } from '../lib/workBlocker'
import WorkFeedback from './WorkFeedback'
import { useChatModeWorkflow } from '../lib/useChatModeWorkflow'
import { useChatIdentity } from '../lib/chatIdentity'
import { stopTerminal } from '../lib/sessions'
import { reviewPrune } from '../lib/ipc'
import { focusTerminal } from '../lib/terminals'
import { TILES_TRANSITIONING, transitionPanels } from '../lib/panelTransition'
import { useRail } from '../lib/rail'
import ChatModeTimeline from './ChatModeTimeline'
import CoordinationToggle, { AutoToggle } from './CoordinationToggle'
import ChatStatusTray, { type ComposerRetryHandle, type TrayRow } from './ChatStatusTray'
import SimpleComposer from './SimpleComposer'
import ChatTerminalPanel from './ChatTerminalPanel'
import Dialog from './Dialog'
import Menu, { MenuItem, MenuSeparator } from './Menu'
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
      sessions: s.sessions,
      simple: s.simple,
      auto: s.auto,
      taskWorkspaces: s.taskWorkspaces,
      devices: s.devices,
      agentRoles: s.agentRoles,
      revealed: s.revealed,
    })),
  )
  const { source, files: changed, error } = reader
  const stage = useStageModel(reader)!
  const { key, team, ui, model } = stage
  const [confirm, setConfirm] = useState<{
    kind: 'stop'
    key: string
    selection: ReturnType<typeof workSelection>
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
  // only moves the focus, which Changes, Auto and work controls follow.
  const chatTask = LEAD_HOME_TASK
  const chatKey = simpleKey(projectId, chatTask)
  const focused = task !== chatTask
  const chatTeam = useChatTeams((state) => state.teams[projectId]?.find((t) => t.task === chatTask))
  const allTeams = useChatTeams((state) => state.teams[projectId])
  const allRuns = useChatTeams((state) => state.runs[projectId])
  const chatUi = useSimpleUi((u) => u.worktrees[chatKey] ?? EMPTY_SIMPLE_UI)
  const chatSimple = useStore((state) => simpleOf(state, chatTask))
  const savedChats = useChatHistory((state) => state.chats[projectId])
  const chatAuto = useStore((state) => autoOf(state, chatTask))
  const chatModel = focused
    ? thread(
        {
          records: s.sessionRecords,
          sessions: s.sessions,
          simple: chatSimple,
          auto: chatAuto,
          lead: chatTeam?.lead.sessionId,
        },
        { projectId, task: chatTask, path: s.project?.root ?? '' },
      )
    : model
  if (confirm && confirm.key !== key) setConfirm(undefined)
  if (clearedUndo && clearedUndo.key !== chatKey) setClearedUndo(undefined)
  const closeConfirm = () => setConfirm(undefined)
  const chatRef = useRef<HTMLDivElement>(null)
  const composerActionsRef = useRef<ComposerRetryHandle | null>(null)
  // Pause, Continue and Stop work control the lead's team only in the project folder; in another
  // worktree they control its Auto run, never the lead's other work. A worktree's own lead from
  // before one lead per project stays controllable there until it retires.
  const workTeam = !focused || team?.task === task ? team : undefined
  const workflow = useChatModeWorkflow({
    key,
    projectId,
    task,
    source,
    auto: s.auto,
    simple: s.simple,
    changed,
    team: workTeam,
    chat: { key: chatKey, task: chatTask, team: chatTeam, model: chatModel, simple: chatSimple },
    focusComposer: () =>
      chatRef.current?.querySelector<HTMLTextAreaElement>('.simple-composer textarea')?.focus(),
  })
  const { pending, failure } = workflow
  const blockedHandoff = workflow.handoffBlock
  const workTarget = { projectId, task }
  const askStop = (selection: ReturnType<typeof workSelection>) =>
    setConfirm({ kind: 'stop', key, selection, tree: workflow.tree, branch: source?.branch })
  // What the stop confirmation stops, in its title, button and question.
  const stopName = !confirm?.selection.team ? 'Stop Auto' : 'Stop work'
  const workBlocked = !!pending || !!ui.pendingWorkflow || !!ui.pendingAction
  const recipient = chatRecipient(chatModel.records, chatSimple?.selectedAgent)
  const identity = useChatIdentity(recipient)
  const { state } = stage
  const mergeGateError =
    stage.autoCurrent && s.auto?.stage === 'mergeGate' && s.auto.status === 'waitingOnYou'
      ? s.auto.gateError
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
  const roleProviders = usePresetProviders(chatRolePresets(s.devices, s.agentRoles))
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
  // The project folder is the worktree the project is open in, which may be a linked one.
  const projectBranch = reader.worktrees.find((w) => w.current)?.branch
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
    saved: savedItems(openChat),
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
      chatRef.current?.querySelector<HTMLTextAreaElement>('.simple-composer textarea')?.focus(),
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
          <Menu label="•••" triggerLabel="Chat menu" caret={false} align="right" portal>
            <MenuItem onClick={workflow.openAuto}>Hand off to Auto…</MenuItem>
            <MenuSeparator />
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
            {recipient &&
              s.sessions[recipient.id]?.running &&
              (chatTeam || !chatAutoActive(chatAuto?.status)) && (
                <MenuItem
                  disabled={!!chatUi.pendingAction}
                  title="Ends this agent’s process. Send a message to start it again."
                  onClick={() => void stopTerminal(recipient.id)}
                >
                  Stop {identity.role}
                </MenuItem>
              )}
            <MenuItem onClick={() => useRail.setState({ settings: 'roles' })}>
              Agent settings
            </MenuItem>
          </Menu>
        </div>
      </header>
      {confirm?.kind === 'stop' && (
        <Dialog
          title={stopName}
          className="centered confirm-dialog"
          onClose={closeConfirm}
          footer={
            <>
              <button autoFocus onClick={closeConfirm}>
                Cancel
              </button>
              <button
                className="danger"
                disabled={workBlocked || source?.branch !== confirm.branch}
                onClick={() => {
                  closeConfirm()
                  void workflow.work('stop', confirm.selection, confirm.tree)
                }}
              >
                {stopName}
              </button>
            </>
          }
        >
          <p>
            {stopName} in {worktreeLabel(workTarget)}?
          </p>
          <ul>
            {confirm.selection.team && <li>Chat coordination and its Sub-builder sessions</li>}
            {confirm.selection.auto && (
              <li>Auto run “{confirm.selection.auto.goal}” and agents it launched</li>
            )}
          </ul>
          {source?.branch !== confirm.branch && (
            <p role="alert">
              The branch changed. Close this confirmation and choose {stopName} again.
            </p>
          )}
        </Dialog>
      )}
      {workflow.autoPrompt && (
        <Dialog
          title="Hand off to Auto"
          subtitle={worktreeLabel(workTarget)}
          className="centered confirm-dialog"
          onClose={workflow.closeAutoPrompt}
          footer={
            <>
              <button autoFocus onClick={workflow.closeAutoPrompt}>
                Close
              </button>
              {blockedHandoff?.queued && (
                <button className="primary" onClick={workflow.cancelAutoQueue}>
                  Cancel queued message
                </button>
              )}
              {blockedHandoff?.terminal && (
                <button
                  className="primary"
                  onClick={() => {
                    const record = s.sessionRecords.find((r) => r.id === workflow.handoffAgent?.id)
                    if (record) {
                      workflow.closeAutoPrompt()
                      openWorkerTerminal(record)
                    }
                  }}
                >
                  Open terminal
                </button>
              )}
              {blockedHandoff?.composer && (
                <button
                  onClick={() => {
                    workflow.closeAutoPrompt()
                    requestAnimationFrame(() =>
                      chatRef.current
                        ?.querySelector<HTMLTextAreaElement>('.simple-composer textarea')
                        ?.focus(),
                    )
                  }}
                >
                  Go to composer
                </button>
              )}
              {blockedHandoff?.interrupt && (
                <button
                  onClick={() => void workflow.interruptAutoHandoff(blockedHandoff.interrupt)}
                >
                  Interrupt turn
                </button>
              )}
              {(!blockedHandoff ||
                (s.auto && s.auto.status !== 'done' && s.auto.status !== 'stopped')) && (
                <button className="primary" onClick={workflow.openAuto}>
                  Open Auto
                </button>
              )}
            </>
          }
        >
          <p role="status">
            {blockedHandoff?.message ?? 'Chat is ready. Open Auto to review the setup.'}
          </p>
          {failure && <WorkFeedback error={failure} />}
        </Dialog>
      )}
      <ChatModeTimeline
        scopeKey={chatKey}
        model={chatModel}
        items={items}
        leads={leads}
        questionLabel={questionLabel}
        busyAgent={
          // The focused worktree's flow doesn't know the lead, which runs in the project folder.
          focused &&
          recipient &&
          s.sessions[recipient.id]?.running &&
          s.sessions[recipient.id]?.status?.agent?.state === 'working'
            ? recipient.id
            : undefined
        }
        state={state}
        questions={questions}
        askers={askers}
        simple={chatSimple}
        revealed={s.revealed}
        terminal={chatUi.terminal}
        failure={workflow.autoPrompt ? undefined : failure}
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
        extraRows={undoRows}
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
        controls={
          <>
            <AutoToggle
              auto={s.auto}
              disabled={workBlocked}
              onCommand={(command, selection) => void workflow.work(command, selection)}
              onStop={askStop}
              onHandoff={workflow.openAuto}
            />
            {workTeam && (
              <CoordinationToggle
                team={workTeam}
                disabled={workBlocked}
                onCommand={(command, selection) => void workflow.work(command, selection)}
                onStop={askStop}
              />
            )}
          </>
        }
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
