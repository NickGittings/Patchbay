import { useState } from 'react'
import { useStore } from '../store'
import type { ChatTeam } from '../lib/chatTeams'
import { discardHeld, heldRequests, resumeHeld } from '../lib/chatWork'
import { workError } from '../lib/workBlocker'
import { worktreeChip } from '../lib/worktreeLabel'
import type { WorkflowAction } from '../types'
import type { CoordinationTrayRow } from './ChatCoordination'
import { MenuItem } from './Menu'

const ACTIONS: Record<WorkflowAction, string> = {
  startAgent: 'Sub-builder',
  startTask: 'Quick task',
  startPlan: 'Plan',
  startBuild: 'Build',
  startReview: 'Review',
  startFix: 'Fix',
  startMerge: 'Merge',
  startCouncilReview: 'Council review',
  startAuto: 'Auto run',
  pauseAuto: 'Pause Auto',
  resumeAuto: 'Resume Auto',
  stopAuto: 'Stop Auto',
  setAutoStage: 'Change Auto stage',
  skipAutoStage: 'Skip Auto stage',
  retryAuto: 'Retry Auto',
  scheduleAutoResume: 'Schedule resume',
  cancelAutoResume: 'Cancel resume',
  setAutoUsageResume: 'Change usage reset',
  createWorktree: 'Create worktree',
  closeAgent: 'Close agent',
  setWorktreeCleanup: 'Set worktree cleanup',
  unknown: 'Request',
}

type Held = ReturnType<typeof heldRequests>[number]

/** What a held request would do, in words: its action, goal or story, and where. */
function heldSummary(
  request: Held,
  team: Pick<ChatTeam, 'task'>,
  tasks: Parameters<typeof worktreeChip>[0],
  projectBranch?: string,
) {
  const { goal, story, worktree, newWorktree } = request.settings
  const what =
    typeof goal === 'string' && goal.trim()
      ? goal.trim()
      : typeof story === 'string'
        ? `story ${story}`
        : ''
  const where = newWorktree
    ? 'a new worktree'
    : worktreeChip(tasks, typeof worktree === 'string' ? worktree : team.task, projectBranch).label
  return {
    action: ACTIONS[request.action] ?? 'Request',
    what: what.length > 160 ? `${what.slice(0, 159)}…` : what,
    where,
  }
}

/**
 * Lead requests that hadn't started when work paused, stopped or Patchbay restarted, formatted as
 * status-tray rows. Nothing runs them until the user chooses.
 */
export function useLeftoverTrayRows(
  team: ChatTeam | undefined,
  projectBranch?: string,
  conversationScope?: string,
): CoordinationTrayRow[] {
  const tasks = useStore((s) => s.tasks)
  const [busy, setBusy] = useState(false)
  const errorScope = `${team?.id ?? ''}:${conversationScope ?? ''}`
  const [errorState, setErrorState] = useState<{ scope: string; error?: Error }>({ scope: '' })
  const error = errorState.scope === errorScope ? errorState.error : undefined
  const held = team ? heldRequests(team) : []
  if (!team || !held.length) return []
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setErrorState({ scope: errorScope })
    try {
      await action()
    } catch (e) {
      setErrorState({ scope: errorScope, error: workError(e) })
    } finally {
      setBusy(false)
    }
  }
  const ids = held.map((r) => r.id)
  const rows: CoordinationTrayRow[] = held.map((request, index) => {
    const { action, what, where } = heldSummary(request, team, tasks, projectBranch)
    return {
      id: `leftover:${request.id}`,
      priority: 55,
      tone: 'warning',
      role: 'status',
      className: 'chat-leftover',
      content: (
        <>
          Leftover work: {action}
          {what && <> · {what}</>} · <span className="chat-leftover-where">{where}</span>
        </>
      ),
      actions: (
        <>
          <button disabled={busy} onClick={() => void act(() => resumeHeld(team, [request.id]))}>
            Resume
          </button>
          <button disabled={busy} onClick={() => void act(() => discardHeld(team, [request.id]))}>
            Discard
          </button>
        </>
      ),
      overflowLabel: 'More leftover work options',
      overflow:
        held.length > 1 && index === 0 ? (
          <>
            <MenuItem disabled={busy} onClick={() => void act(() => resumeHeld(team, ids))}>
              Resume all ({held.length})
            </MenuItem>
            <MenuItem disabled={busy} onClick={() => void act(() => discardHeld(team, ids))}>
              Discard all
            </MenuItem>
          </>
        ) : undefined,
    }
  })
  if (error) {
    rows.push({
      id: 'leftover-error',
      priority: 27,
      tone: 'error',
      role: 'alert',
      content: error.message,
    })
  }
  return rows
}
