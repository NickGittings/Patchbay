import { useTaskRuns } from './chatTeams'
import { useContext, useEffect, useMemo } from 'react'
import { useStore } from '../store'
import { WorktreeReaderContext } from './useStageModel'
import { recordWorktree } from './attention'
import { chatAgentCards } from './chatAgents'
import { LEAD_HOME_TASK, useChatTeams } from './chatTeams'
import type { SimpleWorktree } from './simple'
import { stoppedSessionMap, useStoppedCards } from './stopAgents'
import { useTeamWork, useWorkSessions } from './useTeamWork'
import { worktreeChip } from './worktreeLabel'

/**
 * The project's agents and the lead's assignments for the Agents tab. The project has one lead,
 * which works in every worktree, so the canvas shows all of them, each worktree's agents in a lane
 * labelled with where they work. `worktree` is the focus: its agents stand out.
 */
export function useChatAgents(worktree: SimpleWorktree | undefined) {
  const records = useStore((s) => s.sessionRecords)
  const sessions = useWorkSessions()
  const simple = useStore((s) => s.simple)
  const tasks = useStore((s) => s.tasks)
  const activeTask = useStore((s) => s.activeTask)
  const auto = useStore((s) => s.auto)
  const workspaces = useStore((s) => s.taskWorkspaces)
  // The Auto run each worktree has, so runs the lead follows after a pause for the user stay its.
  const autoOf = (task: string | null) =>
    task === activeTask ? auto : workspaces[task ?? '']?.auto
  // Every worktree's chat; the active one's copy in `workspaces` is stale while it is open.
  const simples = useMemo(
    () => [
      simple,
      ...Object.entries(workspaces).flatMap(([task, w]) =>
        task === (activeTask ?? '') ? [] : [w.simple],
      ),
    ],
    [simple, workspaces, activeTask],
  )
  const teams = useChatTeams((s) => (worktree ? s.teams[worktree.projectId] : undefined))
  const identityRuns = useTaskRuns(worktree?.projectId ?? '')
  const runs = useChatTeams((s) => (worktree ? s.runs[worktree.projectId] : undefined))
  const team = teams?.find((t) => t.task === LEAD_HOME_TASK)
  const work = useTeamWork(team)
  const stoppedEntries = useStoppedCards((s) => s.entries)
  const projectId = worktree?.projectId
  useEffect(() => {
    if (projectId) useStoppedCards.getState().prune(projectId, sessions)
  }, [projectId, sessions])
  const stoppedSessions = useMemo(
    () => (projectId ? stoppedSessionMap(stoppedEntries, projectId) : undefined),
    [stoppedEntries, projectId],
  )
  const worktrees = useContext(WorktreeReaderContext)?.worktrees ?? []
  // The project folder is the worktree the project is open in, which may be a linked one.
  const projectBranch = worktrees.find((w) => w.current)?.branch
  const focus = worktree?.task ?? null
  const cards = worktree
    ? chatAgentCards({
        records,
        sessions,
        simple,
        worktree,
        team,
        teams,
        runs,
        identityRuns,
        jobs: work.jobs,
        allJobs: work.allJobs,
        project: true,
        autoOf,
        simples,
        stoppedSessions,
        worktreeOf: (record) => recordWorktree(record, tasks, worktrees),
        placeOf: (task) => worktreeChip(tasks, task, projectBranch, worktrees).label,
      }).map((card) => ({ ...card, focused: card.worktree === focus }))
    : []
  return { cards, team, work, autoOf, projectBranch }
}
