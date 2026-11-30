import { create } from 'zustand'
import { useStore } from '../store'
import type { AutoRun, Task } from '../types'
import { followedAutoRuns } from './leadStageRun'
import { UNSETTLED_REQUESTS, type ChatTeam } from './chatTeams'
import { simpleKey, useSimpleUi } from './simpleUi'

/**
 * Which work the side views show: one worktree (the focus, the store's `activeTask`) or All work,
 * every open worktree at once. The project's one lead works in all of them, so the Map, Stories,
 * and Changes can show the whole picture. Per project and in memory, like other view state. Only
 * Chat shows it: Navigation's views keep to the focused worktree, whatever the flag says.
 */
export const useAllWork = create<{ projects: Record<string, boolean> }>(() => ({ projects: {} }))

export function setAllWork(projectId: string, on: boolean) {
  useAllWork.setState((s) => ({ projects: { ...s.projects, [projectId]: on } }))
}

/** `useAllWorkOn` outside React. */
export function allWorkOn(s: ReturnType<typeof useStore.getState>) {
  return s.chatMode && !!s.project && !!useAllWork.getState().projects[s.project.id]
}

/** Whether the current project shows All work: only ever in Chat. */
export function useAllWorkOn() {
  const projectId = useStore((s) => s.project?.id ?? '')
  const chat = useStore((s) => s.chatMode)
  const on = useAllWork((s) => !!s.projects[projectId])
  return chat && on
}

/**
 * Focus one worktree from anywhere (a story, a map badge): leaves All work, unless the choice was
 * made from All work's own list, which stays to pick the next one.
 */
export function focusWork(task: string | null, { keepAllWork = false } = {}) {
  const s = useStore.getState()
  if (!s.project) return
  if (task && s.tasks.find((t) => t.id === task)?.missing) return
  if (!keepAllWork) setAllWork(s.project.id, false)
  // Exactly this worktree: the project folder never resolves to the checkout's current task.
  if (s.activeTask !== task) s.setActiveTask(task, true)
}

/**
 * Focus a worktree from Changes' All work list. In Chat, Changes then stays open on it: leaving a
 * worktree closes its Changes, and the click picks the next one to look at, not another view.
 */
export function focusWorkChanges(task: string | null) {
  focusWork(task, { keepAllWork: true })
  const s = useStore.getState()
  if (s.chatMode && s.project && s.activeTask === task)
    useSimpleUi.getState().patch(simpleKey(s.project.id, task), { changes: true, agents: false })
}

/** The open worktrees whose scope includes `component`, for the map's All work badges. */
export function worktreesOf(tasks: readonly Task[], component: string) {
  return tasks.filter((t) => !t.missing && t.components.includes(component))
}

/**
 * Stories whose lead `startAuto` request is still under way, such as a backlog run's, or whose run
 * the lead still follows after it paused for the user (`followedAutoRuns`, given `runOf`).
 */
export function leadStories(
  requests: ChatTeam['requests'],
  runOf?: (task: string | null) => AutoRun | null | undefined,
) {
  return new Set([
    ...(requests ?? []).flatMap((r) =>
      r.action === 'startAuto' &&
      typeof r.settings.story === 'string' &&
      UNSETTLED_REQUESTS.includes(r.state)
        ? [r.settings.story]
        : [],
    ),
    ...(runOf ? followedAutoRuns(requests, runOf) : []).flatMap((f) => (f.story ? [f.story] : [])),
  ])
}
