import { create } from 'zustand'
import { useStore } from '../store'
import type { AutoRun, SessionState } from '../types'
import { autoRun, stopAuto } from './auto'
import { chatRevisions } from './chatRevisions'
import { controlTeam, requestTeam, useChatTeams, type ChatTeam } from './chatTeams'
import { autoJobSessions, autoSessions, LEAD_STAGE_ACTIONS, savedStage } from './leadStageRun'
import { settleLeadStage } from './leadStages'
import { providerRuns } from './orchestration'
import { stopTerminal } from './sessions'
import { recordAutoControl } from './stageRecord'
import type { AgentCard } from './chatAgents'
import { activeJob } from './chatProgress'

/**
 * Non-job sessions the user stopped from the Agents canvas. Keeping their id and stopped
 * generation lets their cards stay visible as "Stopped" until dismissed or restarted.
 */
interface StoppedEntry {
  generation?: number
}

const stoppedKey = (projectId: string, sessionId: string) => `${projectId}\0${sessionId}`

export const useStoppedCards = create<{
  entries: Record<string, StoppedEntry>
  mark: (projectId: string, sessionId: string, generation?: number) => void
  dismiss: (projectId: string, sessionId: string) => void
  prune: (projectId: string, sessions: Record<string, SessionState>) => void
}>((set) => ({
  entries: {},
  mark: (projectId, sessionId, generation) =>
    set((s) => ({
      entries: { ...s.entries, [stoppedKey(projectId, sessionId)]: { generation } },
    })),
  dismiss: (projectId, sessionId) =>
    set((s) => {
      const key = stoppedKey(projectId, sessionId)
      if (!(key in s.entries)) return s
      const entries = { ...s.entries }
      delete entries[key]
      return { entries }
    }),
  prune: (projectId, sessions) =>
    set((s) => {
      const prefix = `${projectId}\0`
      let changed = false
      const entries = { ...s.entries }
      for (const [key, entry] of Object.entries(entries)) {
        if (!key.startsWith(prefix)) continue
        const sid = key.slice(prefix.length)
        const live = sessions[sid]
        if (
          live?.running &&
          (entry.generation === undefined ||
            live.generation === undefined ||
            live.generation !== entry.generation)
        ) {
          delete entries[key]
          changed = true
        }
      }
      return changed ? { entries } : s
    }),
}))

/** Stopped session ids for `projectId` whose sessions are no longer running at that generation. */
export function stoppedSessionMap(
  entries: Record<string, StoppedEntry>,
  projectId: string,
): Map<string, number | undefined> {
  const prefix = `${projectId}\0`
  const result = new Map<string, number | undefined>()
  for (const [key, entry] of Object.entries(entries)) {
    if (key.startsWith(prefix)) result.set(key.slice(prefix.length), entry.generation)
  }
  return result
}

/**
 * Stop an active chat assignment, then refresh the cached runs so the canvas reflects the stopped
 * state immediately instead of waiting for the next background pass.
 */
export async function cancelJob(team: ChatTeam, assignment: string) {
  const { projectId } = team
  const saved = await controlTeam(team, { kind: 'cancel', assignment })
  const runs = await providerRuns(projectId).catch(() => undefined)
  if (runs) {
    chatRevisions.delete(projectId)
    useChatTeams.setState((s) => ({ runs: { ...s.runs, [projectId]: runs } }))
  }
  return saved
}

/** Whether a card represents an active agent that can be stopped from the canvas. */
export function cardStoppable(
  card: Pick<AgentCard, 'job' | 'sessionId' | 'record' | 'row' | 'ended' | 'stopped'>,
  session: SessionState | undefined,
): boolean {
  if (card.row === 'finished' || card.ended || card.stopped) return false
  // Core refuses to stop a result while it is being merged.
  if (card.job) return activeJob(card.job) && card.job.state !== 'integrating'
  if (!card.sessionId) return false
  return session ? !!session.running : !!card.record?.snapshot?.running
}

export interface StopOptions {
  projectId: string
  autoOf?: (task: string | null) => AutoRun | null | undefined
}

const runningLeadStage = (team: ChatTeam | undefined, sessionId: string) =>
  team?.requests?.find(
    (r) =>
      LEAD_STAGE_ACTIONS.includes(r.action) &&
      r.state === 'running' &&
      savedStage(r.result)?.sessionId === sessionId,
  )

/** Stop a single agent card using the control that matches its kind. */
export async function stopCard(
  card: AgentCard,
  team: ChatTeam | undefined,
  { projectId, autoOf }: StopOptions,
) {
  if (card.job && team) {
    await cancelJob(team, card.job.id)
    return
  }
  if (card.row === 'lead') {
    if (card.sessionId) await stopTerminal(card.sessionId)
    return
  }
  const sessions = useStore.getState().sessions
  if (card.auto) {
    const run = autoOf?.(card.worktree) ?? autoRun(projectId, card.worktree)
    const runs = useChatTeams.getState().runs[projectId] ?? []
    const toRemember = new Set<string>([
      ...(card.sessionId ? [card.sessionId] : []),
      ...autoSessions(run),
      ...autoJobSessions(run, runs),
    ])
    // Only agents this stop ends: finished stage and scan sessions stay finished, not "Stopped".
    for (const sid of toRemember) {
      if (sessions[sid]?.running) {
        useStoppedCards.getState().mark(projectId, sid, sessions[sid]?.generation)
      }
    }
    if (run) {
      await stopAuto(projectId, card.worktree, run, { by: 'user' })
      void recordAutoControl(projectId, card.worktree, 'stopAuto', run, 'manual')
    } else {
      stopAuto(projectId, card.worktree)
    }
    return
  }
  if (!card.sessionId) return
  useStoppedCards.getState().mark(projectId, card.sessionId, sessions[card.sessionId]?.generation)
  const stage = runningLeadStage(team, card.sessionId)
  await stopTerminal(card.sessionId)
  if (stage && team) {
    await settleLeadStage(
      requestTeam(team, stage, { started: true }),
      stage,
      'Stopped by you',
    ).catch(() => {})
  }
}

/**
 * Stop every active agent card in a worktree lane, deduplicating Auto stops so a worktree's Auto
 * run is stopped at most once even when multiple stage agents are visible.
 */
export async function stopLane(
  cards: readonly AgentCard[],
  team: ChatTeam | undefined,
  options: StopOptions,
) {
  const sessions = useStore.getState().sessions
  const active = cards.filter((card) =>
    cardStoppable(card, card.sessionId ? sessions[card.sessionId] : undefined),
  )
  const stoppedAuto = new Set<string | null>()
  const failures: unknown[] = []
  for (const card of active) {
    if (card.auto) {
      if (stoppedAuto.has(card.worktree)) {
        if (card.sessionId) {
          useStoppedCards
            .getState()
            .mark(options.projectId, card.sessionId, sessions[card.sessionId]?.generation)
        }
        continue
      }
      stoppedAuto.add(card.worktree)
    }
    // One agent that fails to stop must not leave the rest the user confirmed running.
    try {
      await stopCard(card, team, options)
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) {
    throw new Error(
      `${failures.length} agents could not be stopped: ${failures.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')}`,
    )
  }
}
