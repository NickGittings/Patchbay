import { useState } from 'react'
import { useStore } from '../store'
import type { thread } from './simple'
import { chatAutoHandoff } from './chatAutoHandoff'
import { cancelQueued } from './simpleQueue'
import { interruptSession } from './simpleComposer'
import {
  controlWork,
  unavailableWork,
  workSelection,
  type WorkCommand,
  type WorkOutcome,
} from './chatWork'
import { openWorktreeAuto, workError, worktreeIdentity } from './workBlocker'
import type { useSimpleData } from './useSimpleData'
import { simpleKey, useSimpleUi } from './simpleUi'
import { simpleOf } from './chatHome'
import { autoRun } from './auto'
import { openSavedChat, resetLead, type ChatTeam } from './chatTeams'
import type { SavedChat } from './chatHistory'
import { awaitsMessage, chatRecipient, chatHandoff } from './chat'
import { unfinished } from './autoSettings'
import { autoDrafts, autoDraftKey, emptyAutoDraft } from './autoDrafts'

type Store = ReturnType<typeof useStore.getState>
type Reader = ReturnType<typeof useSimpleData>
interface WorkflowContext {
  key: string
  projectId: string
  task: Store['activeTask']
  source: Reader['source']
  auto: Store['auto']
  simple: Store['simple']
  changed: Reader['files']
  /** The focused worktree's team, whose work Pause, Continue and Stop control. */
  team: ChatTeam | undefined
  /**
   * The conversation: Chat's lead lives in the project folder whichever worktree is in focus.
   * Clear lead context and the Auto handoff's composer checks act on it.
   */
  chat: {
    key: string
    task: string | null
    team: ChatTeam | undefined
    model: ReturnType<typeof thread>
    simple: Store['simple']
  }
  focusComposer: () => void
}

/** How long a successful work command's confirmation stays above the composer. */
const WORK_OUTCOME_MS = 6000
/** A target that did what was asked; `unavailableWork` text names nothing to act on, so it stays. */
const workSucceeded = ({ target, result }: WorkOutcome) => !!target && typeof result === 'string'

// Shared across mounts so a second chat cannot launch work for the same scope concurrently.
const pendingActions = new Set<string>()

/**
 * Run a worktree's work control under its scope's lock: a second control for the scope while one
 * is pending is refused (resolves false), and the scope's `pendingWorkflow` disables the controls
 * meanwhile.
 */
async function withWorkLock(scope: string, fn: () => Promise<void>) {
  if (pendingActions.has(scope)) return false
  pendingActions.add(scope)
  useSimpleUi.getState().patch(scope, { pendingWorkflow: true })
  try {
    await fn()
    return true
  } finally {
    pendingActions.delete(scope)
    useSimpleUi.getState().patch(scope, { pendingWorkflow: false })
  }
}
export function useChatModeWorkflow({
  key,
  projectId,
  task,
  source,
  auto,
  simple,
  changed,
  team,
  chat,
  focusComposer,
}: WorkflowContext) {
  const [pendingResult, setPendingResult] = useState({ key: '', action: '' })
  // The focused worktree's work and the conversation's reset each report here.
  const pending =
    pendingResult.key === key || pendingResult.key === chat.key ? pendingResult.action : ''
  const [failureResult, setFailureResult] = useState<{ key: string; error?: Error }>()
  const failure =
    failureResult?.key === key || failureResult?.key === chat.key ? failureResult.error : undefined
  const setFailure = (error?: unknown, scope = key) =>
    setFailureResult({ key: scope, error: error === undefined ? undefined : workError(error) })
  const [workResult, setWorkResult] = useState<{ key: string; outcomes: WorkOutcome[] }>()
  const [autoPrompt, setAutoPrompt] = useState<string>()
  const targetWorktree = { projectId, task }
  const tree = worktreeIdentity(targetWorktree)
  const selected = (command: WorkCommand) => workSelection(command, team, auto)
  const currentScope = () => {
    const state = useStore.getState()
    return (
      !!tree &&
      state.project?.id === projectId &&
      state.activeTask === task &&
      worktreeIdentity(targetWorktree) === tree
    )
  }
  // Keep each scope's controls serialized even if Chat remounts: the focused worktree's work, or
  // the conversation (`chat.key`) for its lead's reset, which its composer and menu then wait on.
  const run = async (action: string, fn: () => Promise<void>, scope = key) => {
    if (pendingActions.has(scope)) return false
    setPendingResult({ key: scope, action })
    setFailure(undefined, scope)
    try {
      return await withWorkLock(scope, fn)
    } catch (e) {
      setFailure(e, scope)
      return false
    } finally {
      setPendingResult((current) => (current.key === scope ? { key: scope, action: '' } : current))
    }
  }
  const work = (command: WorkCommand, selection = selected(command), confirmedTree = tree) =>
    run(command, async () => {
      if (!selection.team && !selection.auto) {
        setWorkResult({
          key,
          outcomes: [{ target: '', result: unavailableWork(command, targetWorktree) }],
        })
        return
      }
      setWorkResult({ key, outcomes: [] })
      const outcomes = await controlWork(command, targetWorktree, confirmedTree, selection)
      setWorkResult({ key, outcomes })
      // A command that succeeded everywhere confirms itself briefly; failures stay until dismissed.
      if (outcomes.length && outcomes.every(workSucceeded))
        setTimeout(
          () => setWorkResult((current) => (current?.outcomes === outcomes ? undefined : current)),
          WORK_OUTCOME_MS,
        )
    })
  const canConfirm = (confirmationKey: string | undefined) => {
    const current = useStore.getState()
    return (
      simpleKey(current.project?.id, chat.task) === confirmationKey &&
      confirmationKey === chat.key &&
      !pendingActions.has(key) &&
      !pendingActions.has(chat.key) &&
      !useSimpleUi.getState().worktrees[chat.key]?.pendingAction
    )
  }
  const canChangeChat = () => !!chat.team && canConfirm(chat.key)
  /** Save this chat and start a new one: Clear lead context, without its confirmation. */
  const newChat = () => {
    const lead = chat.team
    if (!lead || !canConfirm(chat.key)) return Promise.resolve(false)
    return run(
      'reset',
      async () => {
        await resetLead(lead)
      },
      chat.key,
    )
  }
  /** Save this chat and reopen a saved one. */
  const openChat = (saved: SavedChat) => {
    const lead = chat.team
    if (!lead || !canConfirm(chat.key)) return Promise.resolve(false)
    return run(
      'reset',
      async () => {
        await openSavedChat(lead, saved)
      },
      chat.key,
    )
  }
  const handoffAgent = () => {
    const state = useStore.getState()
    const selected = chatRecipient(chat.model.records, simpleOf(state, chat.task)?.selectedAgent)
    const lead =
      chat.team && state.sessionRecords.find((record) => record.id === chat.team!.lead.sessionId)
    const record = selected ?? lead
    if (!record) return
    return { id: record.id, name: record.metadata.name, session: state.sessions[record.id] }
  }
  /** The conversation's agent works elsewhere and its chat doesn't seed this worktree's goal. */
  const elsewhere = (agent: ReturnType<typeof handoffAgent>) => {
    if (!agent || chat.task === task) return false
    const record = useStore.getState().sessionRecords.find((r) => r.id === agent.id)
    return (record?.metadata.task ?? null) !== task
  }
  const handoffBlock = (duringInterrupt = false) => {
    const ui = useSimpleUi.getState().worktrees[chat.key]
    const agent = handoffAgent()
    return chatAutoHandoff(
      duringInterrupt ? { ...ui, pendingWorkflow: false } : (ui ?? {}),
      agent,
      useStore.getState().serviceConnected,
      elsewhere(agent),
      awaitsMessage(chat.team, useStore.getState().sessionRecords, useStore.getState().sessions),
    )
  }
  const closeAutoPrompt = () => setAutoPrompt(undefined)
  const openAuto = () => {
    if (!currentScope()) return
    const current = autoRun(projectId, task)
    if (current && ['running', 'waitingOnYou', 'paused', 'failed'].includes(current.status)) {
      closeAutoPrompt()
      openWorktreeAuto(targetWorktree)
      return
    }
    if (handoffBlock()) {
      setAutoPrompt(key)
      return
    }
    const draftKey = autoDraftKey(projectId, task)
    const existing = autoDrafts.get(draftKey)
    // Keep a goal the user typed or a replacement run's goal; refresh one Chat wrote earlier.
    const kept =
      existing?.goal !== undefined && existing.goal !== existing.chatGoal
        ? existing.goal
        : undefined
    // Only the focused worktree's own conversation seeds its goal: the lead's project-folder chat
    // may be about other worktrees. Without one the dialog infers the goal from the worktree's
    // plan, as the regular views' Auto does.
    const chatGoal = kept
      ? existing?.chatGoal
      : chatHandoff(
          chat.task === task ? (chat.simple ?? simple) : simple,
          source?.branch ?? 'Project folder',
          changed.map((f) => f.path),
        )
    const { goal: _goal, chatGoal: _chatGoal, ...rest } = existing ?? emptyAutoDraft()
    autoDrafts.set(draftKey, {
      ...rest,
      ...(kept !== undefined ? { goal: kept } : chatGoal !== undefined ? { goal: chatGoal } : {}),
      ...(chatGoal !== undefined ? { chatGoal } : {}),
      autonomous: existing?.autonomous ?? true,
    })
    useStore.setState((s) => ({ autoDraftVersion: s.autoDraftVersion + 1 }))
    closeAutoPrompt()
    openWorktreeAuto(targetWorktree)
  }
  const cancelAutoQueue = () => {
    if (!currentScope() || !handoffBlock()?.queued) return
    cancelQueued(chat.key)
    closeAutoPrompt()
    requestAnimationFrame(focusComposer)
  }
  const interruptAutoHandoff = (
    expected: NonNullable<ReturnType<typeof handoffBlock>>['interrupt'],
  ) =>
    run('interrupt', async () => {
      const checkTurn = () => {
        const auto = autoRun(projectId, task)
        const live = currentScope() && !unfinished(auto?.status) && handoffBlock(true)?.interrupt
        if (
          !expected ||
          !live ||
          expected.id !== live.id ||
          expected.generation !== live.generation ||
          expected.turn !== live.turn ||
          expected.since !== live.since
        )
          throw new Error('The agent’s turn changed. Check its current state before interrupting.')
        return live
      }
      const live = checkTurn()
      await interruptSession(live.id, live.generation, checkTurn)
    })
  return {
    pending,
    failure,
    work,
    selected,
    tree,
    workOutcomes: workResult?.key === key ? workResult.outcomes : [],
    clearWorkOutcomes: () => setWorkResult(undefined),
    autoPrompt: autoPrompt === key,
    closeAutoPrompt,
    handoffBlock: handoffBlock(),
    handoffAgent: handoffAgent(),
    cancelAutoQueue,
    interruptAutoHandoff,
    canChangeChat,
    newChat,
    openChat,
    openAuto,
  }
}
