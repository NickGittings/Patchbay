import { useStore } from '../store'
import type { MergeCleanup, Story } from '../types'

/** Portable workspace setting: automatic cleanup for Auto and Chat lead merges. Off by
 * default, and read when the cleanup happens. Reaches the Chat lead as
 * `team.autoWorktreeCleanup` through the catalog (`syncTeamCatalog`). */
export const AUTO_WORKTREE_CLEANUP = 'autoWorktreeCleanup'

export const autoWorktreeCleanupEnabled = (settings = useStore.getState().workspaceSettings) =>
  settings[AUTO_WORKTREE_CLEANUP] === true

export function setAutoWorktreeCleanup(enabled: boolean) {
  useStore.setState((s) => ({
    workspaceSettings: { ...s.workspaceSettings, [AUTO_WORKTREE_CLEANUP]: enabled },
  }))
}

export interface OpenStory {
  id: string
  title: string
}

/** Unfinished stories linked to worktree `task`, leaving out those of the run named `ownIds`. */
export function openStories(
  stories: readonly Story[],
  task: string | null | undefined,
  ownIds: readonly (string | undefined)[],
): OpenStory[] {
  if (!task) return []
  return stories
    .filter(
      (s) =>
        s.kind === 'story' &&
        s.task === task &&
        s.status !== 'done' &&
        !(s.autoRunId && ownIds.includes(s.autoRunId)),
    )
    .map(({ id, title }) => ({ id, title }))
}

export type CleanupDecision =
  /** `decided`: Patchbay chose because the setting is on, so it never prompts. */
  | { decided?: false; action: 'ask' | 'keep' | 'delete' }
  | { decided: true; action: 'delete' }
  | { decided: true; action: 'keep'; reason: string }

/** Whether a run or a failed delete already settled how `job` is cleaned up. */
export const explicitCleanup = (job: { choice?: MergeCleanup; retry?: boolean }) =>
  !!job.retry || job.choice === 'keep' || job.choice === 'delete'

/**
 * What to do with a confirmed merge's worktree. The checks only Git and the service can make
 * (running agents, uncommitted or unmerged work) happen as the worktree is deleted.
 */
export function decideWorktreeCleanup(
  job: {
    choice?: MergeCleanup
    retry?: boolean
    auto: boolean
    lead?: boolean
    /** The source worktree's task id, null for the project folder. */
    task?: string | null
    request: { source: string; destinationBranch?: string }
    /** Stories unfinished there when the merge started. */
    openStories?: OpenStory[]
    launchBoardUnreadable?: boolean
    /** Whether this merge targets `main` (completing the worktree's story). */
    intoMain?: boolean
  },
  enabled: boolean,
  /** Stories unfinished there now; null when the board couldn't be read. */
  linked: OpenStory[] | null,
  root: string | undefined,
): CleanupDecision {
  if (job.retry) return { action: 'ask' }
  if (job.choice === 'keep' || job.choice === 'delete') return { action: job.choice }
  if (!job.auto && !(enabled && job.lead === true)) return { action: 'ask' }
  // A run that named no choice keeps its worktree while the setting is off.
  if (!enabled) return { action: job.choice === 'ask' ? 'ask' : 'keep' }
  const keep = (reason: string): CleanupDecision => ({ decided: true, action: 'keep', reason })
  if (job.task === null || job.request.source === root)
    return keep('the run worked in the project folder')
  if (job.lead && !job.task) return keep('the source worktree could not be identified')
  if (job.launchBoardUnreadable || (job.lead && !job.openStories))
    return keep('the story board could not be verified at merge launch')
  if (!linked) return keep('the story board couldn’t be read')
  // A Chat lead merge into `main` completes the single story linked to that worktree; keep it
  // only when another unfinished story was linked at launch or remains unfinished now.
  if (job.lead && job.intoMain) {
    if (!linked.length && job.openStories && job.openStories.length > 1) {
      const titles = job.openStories.map((s) => `"${s.title}"`).join(', ')
      return keep(`stories ${titles} were unfinished when the merge started`)
    }
    if (linked[0]) return keep(`story "${linked[0].title}" is still unfinished there`)
    return { decided: true, action: 'delete' }
  }
  const story = job.openStories?.[0] ?? linked[0]
  if (story) return keep(`story "${story.title}" is still unfinished there`)
  return { decided: true, action: 'delete' }
}
