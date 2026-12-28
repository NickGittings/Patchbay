import { usageResumeOf } from './usageResume'
import { settledSessions } from './settledSessions'
import { useEffect, useMemo } from 'react'
import { useStore } from '../store'
import type { DeviceManifest } from '../types'
import { useModelLists, withModel, type ModelRole } from './agentModels'
import { loadBackupModels, presetResetMs, recordPreset, savedBackups } from './agentBackups'
import { AGENT_BACKUPS } from './backupSettings'
import { useChatTeams } from './chatTeams'
import { useClockNow } from './clock'
import { useLimits } from './limitState'
import { limitedAgents, limitOffer, backupsFor, limitedWork, type LimitedWork } from './limitSwitch'
import { agentDevices } from './plan'
import { worktreeName } from './worktreeLabel'
import { exhaustedWindows, resetLabel, resetsIn, USAGE_PROVIDERS, useUsage } from './usage'
import { saveWorkspaceSettings } from './workspace'

export function useOtherLimits() {
  const id = useStore((s) => s.project?.id)
  useStore((s) => settledSessions(s.sessions))
  useStore((s) => s.sessionRecords)
  useStore((s) => s.devices)
  useStore((s) => s.simple)
  useStore((s) => s.auto)
  useStore((s) => s.taskWorkspaces)
  useStore((s) => s.usageSettings)
  useStore((s) => s.workspaceSettings)
  useStore((s) => s.usageOffers)
  useChatTeams((s) => s.runs[id ?? ''])
  useChatTeams((s) => s.teams[id ?? ''])
  useLimits()
  useUsage((s) => s.usage)
  return id
    ? limitedAgents(id).filter((a) => a.kind !== 'work' && (usageResumeOf(a.key) || limitOffer(a)))
    : []
}

export interface LimitNoticeState {
  work: LimitedWork
  text: string
  /** Backups on offer, best first; none while Patchbay is handling the stop or offers are off. */
  backups: DeviceManifest[]
  busy: boolean
  error?: string
}

/** What a backup's button says: the agent, and its model when one is named. */
export function backupLabel(preset: DeviceManifest, role: ModelRole) {
  const { model } = withModel(preset, role)
  return model ? `${preset.name} · ${model}` : preset.name
}

/**
 * Every agent that stopped at its limit in `task`'s worktree, for the regular views, or in any of
 * the project's worktrees, for Chat.
 */
export function useLimitedWork(
  task?: string | null,
  /** Also the jobs the user stopped or discarded, for a retry they ask for. */
  { dismissed = false } = {},
): LimitNoticeState[] {
  const projectId = useStore((s) => s.project?.id)
  const sessions = useStore((s) => settledSessions(s.sessions))
  const records = useStore((s) => s.sessionRecords)
  const devices = useStore((s) => s.devices)
  const simple = useStore((s) => s.simple)
  const auto = useStore((s) => s.auto)
  const taskWorkspaces = useStore((s) => s.taskWorkspaces)
  const tasks = useStore((s) => s.tasks)
  const usageSettings = useStore((s) => s.usageSettings)
  const setting = useStore((s) => s.workspaceSettings[AGENT_BACKUPS])
  const runs = useChatTeams((s) => s.runs[projectId ?? ''])
  const teams = useChatTeams((s) => s.teams[projectId ?? ''])
  const usage = useUsage((s) => s.usage)
  const lists = useModelLists()
  const { busy, waits, failed, done, reserved } = useLimits()
  const now = useClockNow([
    ...USAGE_PROVIDERS.flatMap((p) => exhaustedWindows(usage, p, 0)).map(
      (w) => w.window.resetsAtMs,
    ),
    ...Object.values(waits),
  ])
  const work = useMemo(
    () =>
      projectId
        ? limitedWork(projectId, { dismissed }).filter((w) => task === undefined || w.task === task)
        : [],
    // `limitedWork` reads these from the stores.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      projectId,
      task,
      dismissed,
      sessions,
      records,
      devices,
      simple,
      auto,
      taskWorkspaces,
      runs,
      teams,
      done,
      reserved,
    ],
  )
  const any = work.length > 0
  useEffect(() => {
    if (any) void loadBackupModels(agentDevices(devices))
  }, [any, devices])
  return useMemo(() => {
    const { mode } = savedBackups()
    return work.map((w) => {
      const name = recordPreset(w.record).name
      const waitMs = waits[w.key]
      const where =
        task === undefined && w.task !== null
          ? ` in ${worktreeName(tasks.find((t) => t.id === w.task))}`
          : ''
      const resetMs = presetResetMs(w.preset, { usage, usageSettings, now })
      const reset = resetMs
        ? ` Resets ${resetLabel(resetMs, now)} · in ${resetsIn(resetMs, now)}.`
        : ''
      return {
        work: w,
        text:
          `${name} stopped at its usage limit during ${w.label}${where}.${reset}` +
          (waitMs ? ' Patchbay continues it after the reset.' : ''),
        backups: mode === 'off' ? [] : backupsFor(w, now),
        busy: !!busy[w.key],
        error: failed[w.key],
      }
    })
    // `setting` and `lists` are read through the stores.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [work, task, tasks, usage, usageSettings, now, busy, waits, failed, setting, lists])
}

/** Turn on automatic switching from a notice. */
export const switchAutomatically = () =>
  saveWorkspaceSettings(() =>
    useStore.setState((s) => ({
      workspaceSettings: {
        ...s.workspaceSettings,
        [AGENT_BACKUPS]: { ...savedBackups(), mode: 'auto' },
      },
    })),
  )
