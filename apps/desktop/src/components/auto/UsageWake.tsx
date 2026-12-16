import { useState, useEffect, useRef } from 'react'
import type { AutoRun } from '../../types'
import { chooseUsageResume } from '../../lib/auto'
import { offersUsageWake } from '../../lib/autoState'
import { retryWake, useWake, wakeHelper, type WakeHelperStatus } from '../../lib/autoWake'
import { useClockNow } from '../../lib/clock'
import { resetsIn } from '../../lib/usage'
import { SettingsFeedback, SettingsSection } from '../SettingsDialog'

export function UsageWake({
  projectId,
  task,
  run,
  disabled,
}: {
  projectId: string
  task: string | null
  run: AutoRun
  disabled: boolean
}) {
  const { registered, errors } = useWake()
  const at = run.usageWait?.atMs
  const now = useClockNow(at ? [at] : [])
  const choice = run.usageChoice
  if (!at)
    return (
      <p className="auto-hint">
        Reset time unknown. Scheduling will be available when the provider reports a reset.
      </p>
    )
  if (at <= now) return null
  if (typeof choice === 'object' && run.resumeTrigger?.kind === 'usage') {
    const error = errors[choice.wakeId]
    return (
      <div className="auto-callout" role="status">
        {error ? (
          <>
            Wake unavailable. Auto will resume when the computer is awake after reset. {error}{' '}
            <button type="button" disabled={disabled} onClick={() => retryWake()}>
              Retry wake
            </button>
          </>
        ) : registered[choice.wakeId] === at ? (
          'Computer wake scheduled. Keep Patchbay open.'
        ) : (
          'Scheduling computer wake…'
        )}
      </div>
    )
  }
  if (!offersUsageWake(run, now)) return null
  const choose = (value: 'wake' | 'resume' | 'stay') => {
    if (chooseUsageResume(projectId, task, run, value) && value === 'wake') retryWake()
  }
  return (
    <div className="auto-callout" data-tone="attention">
      <strong>
        {run.resumeTrigger
          ? 'Also wake this computer for the scheduled resume?'
          : 'Wake this computer and resume Auto?'}
      </strong>
      <p>
        Usage resets {new Date(at).toLocaleString(undefined, { timeZoneName: 'short' })} · in{' '}
        {resetsIn(at, now)}.
      </p>
      <p>
        Keep Patchbay open and this worktree active or enable background work. Wake may require
        system approval.
      </p>
      <div className="auto-wake-actions">
        <button
          type="button"
          className="primary"
          disabled={disabled}
          onClick={() => choose('wake')}
        >
          Wake and resume
        </button>
        <button type="button" disabled={disabled} onClick={() => choose('resume')}>
          Resume without waking
        </button>
        <button type="button" disabled={disabled} onClick={() => choose('stay')}>
          Stay paused
        </button>
      </div>
    </div>
  )
}

const HELPER_STATUS_TEXT: Record<Exclude<WakeHelperStatus, 'native'>, string> = {
  ready: 'Ready.',
  approval: 'Allow Patchbay in System Settings → Login Items.',
  absent: 'Setup starts on your first wake request.',
  unsupported: 'Requires the signed Patchbay app on macOS 13 or later.',
}

export function WakeSettings() {
  const [status, setStatus] = useState<WakeHelperStatus>()
  const [helperError, setHelperError] = useState('')
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  const { registered, errors } = useWake()
  const syncErrors = [...new Set(Object.values(errors))]
  const failed = syncErrors.length > 0
  const check = (remove = false) => {
    if (remove) setBusy(true)
    setHelperError('')
    void wakeHelper(remove)
      .then((next) => {
        if (mounted.current) setStatus(next)
      })
      .catch((e) => {
        if (mounted.current) setHelperError(String(e))
      })
      .finally(() => {
        if (mounted.current && remove) setBusy(false)
      })
  }
  useEffect(() => {
    mounted.current = true
    void wakeHelper(false).then(
      (next) => {
        if (mounted.current) setStatus(next)
      },
      (e) => {
        if (mounted.current) setHelperError(String(e))
      },
    )
    return () => {
      mounted.current = false
    }
  }, [])
  if ((!status && !helperError) || (status === 'native' && !failed && !helperError)) return null
  const hasWakes = Object.keys(registered).length > 0 || failed
  const canRemove = status === 'ready' || status === 'approval'
  return (
    <SettingsSection title="Scheduled wakes">
      {status && status !== 'native' && (
        <p className="settings-feedback">Wake helper — {HELPER_STATUS_TEXT[status]}</p>
      )}
      {helperError && <SettingsFeedback error>{helperError}</SettingsFeedback>}
      {failed && <SettingsFeedback error>{syncErrors.join(' ')}</SettingsFeedback>}
      {(canRemove || failed) && (
        <div className="settings-actions">
          {canRemove && (
            <button type="button" disabled={busy || hasWakes} onClick={() => check(true)}>
              {busy ? 'Removing…' : 'Remove wake helper now'}
            </button>
          )}
          {failed && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                retryWake()
                check()
              }}
            >
              Retry wake synchronization
            </button>
          )}
        </div>
      )}
    </SettingsSection>
  )
}
