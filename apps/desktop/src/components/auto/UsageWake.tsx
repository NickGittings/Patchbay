import { useStore } from '../../store'
import type { AutoRun } from '../../types'
import { chooseUsageResume, cancelAutoResume } from '../../lib/auto'
import { offersUsageWake, wakePreference } from '../../lib/autoState'
import { retryWake, useWake } from '../../lib/autoWake'
import { useClockNow } from '../../lib/clock'
import { resetsIn } from '../../lib/usage'

export function WakePreferenceHint() {
  const preference = useStore((s) => wakePreference(s.workspaceSettings))
  return preference === 'always' ? (
    <p className="auto-hint">
      Settings → Auto requests a wake and resumes at usage resets even with this switch off. Choose
      Stay paused to skip a reset.
    </p>
  ) : null
}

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
  const preference = useStore((s) => wakePreference(s.workspaceSettings))
  const choice = run.usageChoice
  if (run.stopPending) return null
  if (choice === 'stay') return <p className="auto-hint">Staying paused after this usage limit.</p>
  if (!at)
    return (
      <p className="auto-hint">
        Reset time unknown.{' '}
        {preference === 'always'
          ? 'Auto will request a wake and resume when the provider reports a reset time.'
          : 'Scheduling will be available when the provider reports a reset.'}
        {(preference === 'always' || run.resumeOnUsageReset) && (
          <>
            {' '}
            <button
              type="button"
              disabled={disabled}
              onClick={() => cancelAutoResume(projectId, task)}
            >
              Stay paused
            </button>
          </>
        )}
      </p>
    )
  if (at <= now) return null
  if (typeof choice === 'object' && run.resumeTrigger?.kind === 'usage') {
    const error = errors[choice.wakeId]
    return (
      <div className="auto-callout" role="status">
        {error
          ? `Wake unavailable. Auto will resume when the computer is awake after reset. ${error}`
          : registered[choice.wakeId] === at
            ? 'Computer wake scheduled. Keep Patchbay open.'
            : 'Scheduling computer wake…'}
        <div className="auto-wake-actions">
          {error && (
            <button type="button" disabled={disabled} onClick={() => void retryWake()}>
              Retry wake
            </button>
          )}
          <button
            type="button"
            disabled={disabled}
            onClick={() => cancelAutoResume(projectId, task)}
          >
            Stay paused
          </button>
        </div>
      </div>
    )
  }
  if (!offersUsageWake(run, now, preference)) return null
  const choose = (value: 'wake' | 'resume' | 'stay') => {
    if (chooseUsageResume(projectId, task, run, value) && value === 'wake') void retryWake()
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
