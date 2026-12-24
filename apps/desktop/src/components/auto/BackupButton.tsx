import { useEffect } from 'react'
import { agentFor } from '../../lib/auto'
import {
  backupContext,
  backupPresets,
  loadBackupModels,
  savedBackups,
} from '../../lib/agentBackups'
import { useModelLists, type ModelRole } from '../../lib/agentModels'
import { useClockNow } from '../../lib/clock'
import { agentDevices } from '../../lib/plan'
import { useUsage } from '../../lib/usage'
import { backupLabel } from '../../lib/useLimitedWork'
import { useStore } from '../../store'
import { AUTO_AGENT_ROLES, type AutoRun } from '../../types'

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
  // Both decide which backup is offered; `backupContext` reads them from their stores.
  useUsage((s) => s.usage)
  useModelLists()
  const now = useClockNow(run.usageWait ? [run.usageWait.atMs] : [])
  useEffect(() => {
    void loadBackupModels(agentDevices(devices))
  }, [devices])
  const role: ModelRole = (AUTO_AGENT_ROLES as string[]).includes(run.stage)
    ? (run.stage as ModelRole)
    : 'implement'
  const own = agentFor(run, role as Parameters<typeof agentFor>[1])
  const stopped = devices.find((d) => d.id === (run.backup?.agents[own]?.device ?? own))
  if (!stopped || savedBackups().mode === 'off') return null
  const [backup] = backupPresets({ role, stopped, exclude: run.backup?.tried }, backupContext(now))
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
