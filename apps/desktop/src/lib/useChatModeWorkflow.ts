import { useState } from 'react'
import { useStore } from '../store'
import { controlWork, unavailableWork, type WorkCommand, type WorkOutcome } from './chatWork'
import { workError, worktreeIdentity } from './workBlocker'
import { simpleKey, useSimpleUi } from './simpleUi'
import { openSavedChat, resetLead, type ChatTeam } from './chatTeams'
import type { SavedChat } from './chatHistory'

interface WorkflowContext {
  projectId: string
  /**
   * The conversation: Chat's lead lives in the project folder whichever worktree is in focus.
   * The team's work controls and Clear lead context act on it, so a focus change never moves them.
   */
  chat: {
    key: string
    task: string | null
    team: ChatTeam | undefined
  }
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
export async function withWorkLock(scope: string, fn: () => Promise<void>) {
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
export function useChatModeWorkflow({ projectId, chat }: WorkflowContext) {
  const key = chat.key
  const [pendingResult, setPendingResult] = useState({ key: '', action: '' })
  const pending = pendingResult.key === key ? pendingResult.action : ''
  const [failureResult, setFailureResult] = useState<{ key: string; error?: Error }>()
  const failure = failureResult?.key === key ? failureResult.error : undefined
  const setFailure = (error?: unknown) =>
    setFailureResult({ key, error: error === undefined ? undefined : workError(error) })
  const [workResult, setWorkResult] = useState<{ key: string; outcomes: WorkOutcome[] }>()
  const targetWorktree = { projectId, task: chat.task }
  const tree = worktreeIdentity(targetWorktree)
  // Keep the conversation's controls serialized even if Chat remounts: its team's work and its
  // lead's reset, which its composer and menu then wait on.
  const run = async (action: string, fn: () => Promise<void>) => {
    if (pendingActions.has(key)) return false
    setPendingResult({ key, action })
    setFailure(undefined)
    try {
      return await withWorkLock(key, fn)
    } catch (e) {
      setFailure(e)
      return false
    } finally {
      setPendingResult((current) => (current.key === key ? { key, action: '' } : current))
    }
  }
  /** Run an agent team's Pause, Continue or Stop, for the team as the user saw it. */
  const work = (command: WorkCommand, team: ChatTeam | undefined, confirmedTree?: string) =>
    run(command, async () => {
      const target = team ? { projectId, task: team.task } : targetWorktree
      const identity = confirmedTree ?? worktreeIdentity(target)
      if (!team) {
        setWorkResult({
          key,
          outcomes: [{ target: '', result: unavailableWork(command, target) }],
        })
        return
      }
      setWorkResult({ key, outcomes: [] })
      const outcomes = [await controlWork(command, target, identity, team)]
      setWorkResult({ key, outcomes })
      // A command that succeeded confirms itself briefly; a failure stays until dismissed.
      if (outcomes.every(workSucceeded))
        setTimeout(
          () => setWorkResult((current) => (current?.outcomes === outcomes ? undefined : current)),
          WORK_OUTCOME_MS,
        )
    })
  const canConfirm = () => {
    const current = useStore.getState()
    return (
      simpleKey(current.project?.id, chat.task) === key &&
      !pendingActions.has(key) &&
      !useSimpleUi.getState().worktrees[key]?.pendingAction
    )
  }
  const canChangeChat = () => !!chat.team && canConfirm()
  /** Save this chat and start a new one: Clear lead context, without its confirmation. */
  const newChat = () => {
    const lead = chat.team
    if (!lead || !canConfirm()) return Promise.resolve(false)
    return run('reset', async () => {
      await resetLead(lead)
    })
  }
  /** Save this chat and reopen a saved one. */
  const openChat = (saved: SavedChat) => {
    const lead = chat.team
    if (!lead || !canConfirm()) return Promise.resolve(false)
    return run('reset', async () => {
      await openSavedChat(lead, saved)
    })
  }
  return {
    pending,
    failure,
    work,
    tree,
    workOutcomes: workResult?.key === key ? workResult.outcomes : [],
    clearWorkOutcomes: () => setWorkResult(undefined),
    canChangeChat,
    newChat,
    openChat,
  }
}
