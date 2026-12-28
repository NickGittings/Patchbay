import { settledSessions } from '../../lib/settledSessions'
import { useEffect } from 'react'
import { stoppedPreset } from '../../lib/auto'
import {
  backupContext,
  backupPresets,
  loadBackupModels,
  savedBackups,
} from '../../lib/agentBackups'
import { useModelLists } from '../../lib/agentModels'
import { useChatTeams } from '../../lib/chatTeams'
import { useClockNow } from '../../lib/clock'
import { agentDevices } from '../../lib/plan'
import { useUsage } from '../../lib/usage'
import { backupLabel } from '../../lib/useLimitedWork'
import { useStore } from '../../store'
import type { AutoRun } from '../../types'

/** The best backup for a paused run's stage, one click away. */
export default function BackupButton({
  run,
  disabled,
  onChoose,
}: {
  run: AutoRun
  disabled: boolean
  onChoose: (device: string) => void
}) {
  const devices = useStore((s) => s.devices)
  const projectId = useStore((s) => s.project?.id)
  const runs = useChatTeams((s) => s.runs[projectId ?? '']) ?? []
  // `stoppedPreset` finds the agent that stopped through these.
  useStore((s) => settledSessions(s.sessions))
  useStore((s) => s.sessionRecords)
  // These decide which backup is offered; `backupContext` reads them from their stores.
  useUsage((s) => s.usage)
  useStore((s) => s.usageSettings)
  useStore((s) => s.workspaceSettings)
  useModelLists()
  const now = useClockNow(run.usageWait ? [run.usageWait.atMs] : [])
  useEffect(() => {
    void loadBackupModels(agentDevices(devices))
  }, [devices])
  const { preset, role, model, beside } = stoppedPreset(run, runs)
  if (!preset || savedBackups().mode === 'off') return null
  const [backup] = backupPresets(
    { role, stopped: preset, model, exclude: [...(run.backup?.tried ?? []), ...beside] },
    backupContext(now),
  )
  if (!backup) return null
  return (
    <button
      type="button"
      className="primary"
      disabled={disabled}
      onClick={() => onChoose(backup.id)}
    >
      Continue with {backupLabel(backup, role)}
    </button>
  )
}
