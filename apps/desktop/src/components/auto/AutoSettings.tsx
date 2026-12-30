import { cancelLimitWake } from '../../lib/usageResume'
import { useEffect, useId, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../../store'
import { cancelUsageWake } from '../../lib/auto'
import { AUTO_WAKE, wakePreference, type WakePreference } from '../../lib/autoState'
import {
  needsWakeResync,
  pendingWakes,
  retryWake,
  useWake,
  wakeHelper,
  type WakeHelperStatus,
} from '../../lib/autoWake'
import { useClockNow } from '../../lib/clock'
import { saveAutoSettings } from '../../lib/workspace'
import {
  AUTO_EFFORTS,
  EFFORT,
  EFFORT_LABELS,
  MAX_ROUNDS,
  formatEffectiveDefaults,
  chatAutoMergeEnabled,
  readAutoDefaults,
  resolveAutoDefaults,
  sameAutoDefaults,
  AUTO_DEFAULTS,
  type AutoDefaults,
} from '../../lib/autoSettings'
import { SEVERITIES, type AutoRun, type Severity } from '../../types'
import SettingsDialog, { SettingsFeedback, SettingsSection } from '../SettingsDialog'

const options = [
  ['ask', 'Ask every time', 'Choose whether to wake and resume for each pause.'],
  [
    'always',
    'Always wake and resume',
    'Resume agents and Auto runs at reset, even when the run’s resume option is off. If waking fails, work can resume once the computer is awake.',
  ],
  [
    'never',
    'Never wake',
    'Skip wake prompts. Agents can still resume without waking. Auto follows each run’s resume setting. Saving cancels pending computer wakes and keeps existing resume schedules.',
  ],
] as const

export default function AutoSettings({ onClose }: { onClose: () => void }) {
  const [original] = useState(() => useStore.getState().workspaceSettings)
  const [merge, setMerge] = useState(chatAutoMergeEnabled(original))
  const initialDefaults = readAutoDefaults(original)
  const [preference, select] = useState<WakePreference>(wakePreference(original))
  const [awake, toggle] = useState(original.autoKeepAwake === true)
  const [defaults, setDefaults] = useState<AutoDefaults>(initialDefaults)
  const wakeLabelId = useId()
  const previewSettings = { [AUTO_DEFAULTS]: defaults }
  const fullResolved = resolveAutoDefaults(previewSettings, false)
  const chatResolved = resolveAutoDefaults(previewSettings, true)
  const effortChoice = defaults.effort
  const roundsHint = effortChoice
    ? `From effort (${EFFORT[effortChoice].maxRounds})`
    : `From effort (${EFFORT.light.maxRounds} in Chat, ${EFFORT.standard.maxRounds} in Full)`
  const severityHint = effortChoice
    ? `From effort (${EFFORT[effortChoice].severityFloor})`
    : `From effort (${EFFORT.light.severityFloor} in Chat, ${EFFORT.standard.severityFloor} in Full)`
  const validateHint = effortChoice
    ? `From effort (${EFFORT[effortChoice].validate ? 'On' : 'Off'})`
    : `From effort (${EFFORT.light.validate ? 'On' : 'Off'} in Chat, ${EFFORT.standard.validate ? 'On' : 'Off'} in Full)`
  const patchDefaults = (patch: Partial<AutoDefaults>) =>
    setDefaults((prev) => ({ ...prev, ...patch }))
  return (
    <SettingsDialog
      title="Auto"
      subtitle="Defaults, scheduling and power across all projects"
      behavior="Keep Patchbay open and the worktree active or allow background work. Helper changes and wake cancellations take effect immediately."
      dirty={
        preference !== wakePreference(original) ||
        awake !== (original.autoKeepAwake === true) ||
        merge !== chatAutoMergeEnabled(original) ||
        !sameAutoDefaults(defaults, initialDefaults)
      }
      onClose={onClose}
      onSave={() => saveAutoSettings(preference, awake, defaults, merge)}
    >
      <SettingsSection title="Defaults for new runs">
        <div className="auto-defaults-grid">
          <label>
            Effort
            <select
              value={defaults.effort ?? ''}
              onChange={(e) =>
                patchDefaults({
                  effort: (e.target.value || undefined) as AutoRun['effort'] | undefined,
                })
              }
            >
              <option value="">Mode default (Light in Chat, Standard in Full views)</option>
              {AUTO_EFFORTS.map((value) => (
                <option key={value} value={value}>
                  {EFFORT_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Fix rounds
            <input
              type="number"
              min={0}
              max={MAX_ROUNDS}
              placeholder={roundsHint}
              value={defaults.maxRounds ?? ''}
              onChange={(e) => {
                if (e.target.value === '') {
                  patchDefaults({ maxRounds: undefined })
                  return
                }
                const parsed = e.target.valueAsNumber
                if (!Number.isFinite(parsed)) return
                patchDefaults({
                  maxRounds: Math.max(0, Math.min(MAX_ROUNDS, Math.round(parsed))),
                })
              }}
            />
          </label>
          <label>
            Lowest severity to fix
            <select
              value={defaults.severityFloor ?? ''}
              onChange={(e) =>
                patchDefaults({
                  severityFloor: (e.target.value || undefined) as Severity | undefined,
                })
              }
            >
              <option value="">{severityHint}</option>
              {SEVERITIES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label>
            Validation
            <select
              value={defaults.validate === undefined ? '' : defaults.validate ? 'on' : 'off'}
              onChange={(e) =>
                patchDefaults({
                  validate: e.target.value === '' ? undefined : e.target.value === 'on',
                })
              }
            >
              <option value="">{validateHint}</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          </label>
        </div>
        <label className="settings-toggle">
          <input type="checkbox" checked={merge} onChange={(e) => setMerge(e.target.checked)} />
          Automatically merge Auto runs started from Chat after review
        </label>
        <p className="hint">
          Applies to new branch runs started by the Chat lead across all projects. With High as the
          lowest severity to fix, medium and low findings can pass review.
        </p>
        <div className="auto-defaults-summary" role="status">
          {effortChoice ? (
            <p>
              <strong>New runs:</strong>{' '}
              {formatEffectiveDefaults(fullResolved.effort, fullResolved.effective)}
            </p>
          ) : (
            <>
              <p>
                <strong>Full views:</strong>{' '}
                {formatEffectiveDefaults(fullResolved.effort, fullResolved.effective)}
              </p>
              <p>
                <strong>Chat &amp; lead:</strong>{' '}
                {formatEffectiveDefaults(chatResolved.effort, chatResolved.effective)}
              </p>
            </>
          )}
        </div>
        <p className="hint">
          Used by new Auto runs in every project. Runs already in progress keep their settings.
        </p>
      </SettingsSection>
      <SettingsSection title="Scheduling">
        <strong id={wakeLabelId}>When a usage limit is reached</strong>
        <div role="radiogroup" aria-labelledby={wakeLabelId} className="settings-radiogroup">
          {options.map(([value, label, detail]) => (
            <div key={value} className="settings-choice">
              <label>
                <input
                  type="radio"
                  name={AUTO_WAKE}
                  checked={preference === value}
                  onChange={() => select(value)}
                />
                <span>{label}</span>
              </label>
              <p className="hint">{detail}</p>
            </div>
          ))}
        </div>
      </SettingsSection>
      <SettingsSection title="Power management">
        <label className="settings-toggle">
          <input type="checkbox" checked={awake} onChange={(e) => toggle(e.target.checked)} /> Keep
          awake while plugged in
        </label>
        <p className="hint">Prevent idle sleep during Auto work and eligible scheduled waits.</p>
        <WakeSettings />
        <PendingWakes />
      </SettingsSection>
    </SettingsDialog>
  )
}

function useWakeDeadlines() {
  return useStore(useShallow((state) => pendingWakes(state, 0).map(({ atMs }) => atMs)))
}

function PendingWakes() {
  const now = useClockNow(useWakeDeadlines())
  const ids = useStore(
    useShallow((state) =>
      pendingWakes(state, now)
        .sort((a, b) => a.atMs - b.atMs)
        .map(({ id }) => id),
    ),
  )
  return (
    <>
      <strong>Pending wakes</strong>
      {!ids.length && <p className="hint">No upcoming wakes.</p>}
      {ids.map((id) => (
        <PendingWake key={id} id={id} now={now} />
      ))}
      {ids.length > 0 && <p className="hint">Cancelling a wake keeps the scheduled resume.</p>}
    </>
  )
}

function PendingWake({ id, now }: { id: string; now: number }) {
  const { registered, errors } = useWake()
  const request = useStore(useShallow((state) => pendingWakes(state, now).find((r) => r.id === id)))
  if (!request) return null
  const { projectId, projectName, worktree, task, atMs } = request
  return (
    <div className="settings-wake-item">
      <div>
        <p>
          {projectName} · {worktree}
        </p>
        <p className="hint">
          {new Date(atMs).toLocaleString(undefined, { timeZoneName: 'short' })} ·{' '}
          {errors[id] ? 'Wake failed' : registered[id] === atMs ? 'Scheduled' : 'Scheduling…'}
        </p>
      </div>
      <button
        type="button"
        onClick={() => (request.run ? cancelUsageWake(projectId, task, id) : cancelLimitWake(id))}
      >
        Cancel wake
      </button>
    </div>
  )
}

const HELPER_STATUS_TEXT: Record<Exclude<WakeHelperStatus, 'native'>, string> = {
  ready: 'Ready.',
  approval: 'Allow Patchbay in System Settings → Login Items.',
  absent: 'Set up the helper before scheduling unattended wakes.',
  unsupported: 'Requires the signed Patchbay app on macOS 13 or later.',
}

function WakeSettings() {
  const [status, setStatus] = useState<WakeHelperStatus>()
  const [helperError, setHelperError] = useState('')
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  const requestId = useRef(0)
  const now = useClockNow(useWakeDeadlines())
  const pendingCount = useStore((state) => pendingWakes(state, now).length)
  const { registered, errors } = useWake()
  const syncErrors = [...new Set(Object.values(errors))]
  const failed = syncErrors.length > 0
  const check = (remove = false, setup = false, resync = !remove) => {
    const id = ++requestId.current
    setBusy(true)
    setHelperError('')
    void wakeHelper(remove, setup)
      .then((next) => {
        if (!mounted.current || requestId.current !== id) return
        setStatus(next)
        if (resync && needsWakeResync(next)) void retryWake(false)
      })
      .catch((e) => {
        if (!mounted.current || requestId.current !== id) return
        if (!remove && !setup) setStatus(undefined)
        setHelperError(String(e))
      })
      .finally(() => {
        if (mounted.current && requestId.current === id) setBusy(false)
      })
  }
  const retrySync = () => {
    const id = ++requestId.current
    setBusy(true)
    setHelperError('')
    const resync = !failed
    void (failed ? retryWake() : Promise.resolve()).then(() => {
      if (mounted.current && requestId.current === id) check(false, false, resync)
    })
  }
  useEffect(() => {
    mounted.current = true
    const id = ++requestId.current
    void wakeHelper(false).then(
      (next) => {
        if (mounted.current && requestId.current === id) setStatus(next)
      },
      (e) => {
        if (mounted.current && requestId.current === id) {
          setStatus(undefined)
          setHelperError(String(e))
        }
      },
    )
    return () => {
      mounted.current = false
    }
  }, [])
  const hasWakes = Object.keys(registered).length > 0 || failed || pendingCount > 0
  const canRemove = status === 'ready' || status === 'approval'
  return (
    <>
      <strong>Scheduled wakes</strong>
      {!status && !helperError && <SettingsFeedback>Checking wake service…</SettingsFeedback>}
      {status === 'native' && (
        <SettingsFeedback>
          System wake scheduler available. System permission may be required.
        </SettingsFeedback>
      )}
      {status && status !== 'native' && (
        <SettingsFeedback>Wake helper — {HELPER_STATUS_TEXT[status]}</SettingsFeedback>
      )}
      {helperError && <SettingsFeedback error>{helperError}</SettingsFeedback>}
      {failed && <SettingsFeedback error>{syncErrors.join(' ')}</SettingsFeedback>}
      {(canRemove || failed || helperError || status === 'absent') && (
        <div className="settings-actions">
          {status === 'absent' && (
            <button type="button" disabled={busy} onClick={() => check(false, true)}>
              Set up wake helper
            </button>
          )}
          {status === 'approval' && (
            <button type="button" disabled={busy} onClick={() => check()}>
              Check approval
            </button>
          )}
          {canRemove && (
            <button type="button" disabled={busy || hasWakes} onClick={() => check(true)}>
              Remove wake helper now
            </button>
          )}
          {(failed || helperError) && (
            <button type="button" disabled={busy} onClick={retrySync}>
              Retry wake synchronization
            </button>
          )}
        </div>
      )}
    </>
  )
}
