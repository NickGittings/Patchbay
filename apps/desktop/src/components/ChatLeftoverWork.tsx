import { useState } from 'react'
import { useStore } from '../store'
import type { ChatTeam } from '../lib/chatTeams'
import { discardHeld, heldRequests, resumeHeld } from '../lib/chatWork'
import { workError } from '../lib/workBlocker'
import { worktreeChip } from '../lib/worktreeLabel'
import type { WorkflowAction } from '../types'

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
 * Lead requests that hadn't started when work paused, stopped or Patchbay restarted. Nothing runs
 * them until the user chooses: Resume queues them again (continuing work first), Discard drops
 * them and tells the lead with its next message.
 */
export function ChatLeftoverWork({
  team,
  projectBranch,
}: {
  team: ChatTeam
  projectBranch?: string
}) {
  const tasks = useStore((s) => s.tasks)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error>()
  const held = heldRequests(team)
  if (!held.length) return null
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (e) {
      setError(workError(e))
    } finally {
      setBusy(false)
    }
  }
  const ids = held.map((r) => r.id)
  return (
    <div className="chat-coordination chat-leftover" aria-label="Leftover work">
      <p role="status">
        <strong>Leftover work</strong>{' '}
        {team.state === 'running'
          ? 'held from when work paused or stopped'
          : `waiting from before work ${team.state === 'stopped' ? 'stopped' : 'paused'}`}
        . Nothing runs until you choose.
      </p>
      <ul>
        {held.map((request) => {
          const { action, what, where } = heldSummary(request, team, tasks, projectBranch)
          return (
            <li key={request.id}>
              <span>
                {action}
                {what && <> · {what}</>} · <span className="chat-leftover-where">{where}</span>
              </span>
              <button
                disabled={busy}
                onClick={() => void act(() => resumeHeld(team, [request.id]))}
              >
                Resume
              </button>
              <button
                disabled={busy}
                onClick={() => void act(() => discardHeld(team, [request.id]))}
              >
                Discard
              </button>
            </li>
          )
        })}
      </ul>
      {held.length > 1 && (
        <p>
          <button disabled={busy} onClick={() => void act(() => resumeHeld(team, ids))}>
            Resume all
          </button>
          <button disabled={busy} onClick={() => void act(() => discardHeld(team, ids))}>
            Discard all
          </button>
        </p>
      )}
      {error && <p role="alert">{error.message}</p>}
    </div>
  )
}
