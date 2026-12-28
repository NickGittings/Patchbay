import { limitedAgents, limitOffer } from '../lib/limitSwitch'
import { useLimits } from '../lib/limitState'
import { usageResumeOf, chooseLimitResume, wakeChoice, cancelLimitWake } from '../lib/usageResume'
import { retryWake, useWake } from '../lib/autoWake'
import { wakePreference } from '../lib/autoState'
import { sessionView } from '../types'
import { useUsage } from '../lib/usage'

import { savedBackups } from '../lib/agentBackups'
import { continueStage } from '../lib/limitSwitch'
import {
  backupLabel,
  switchAutomatically,
  useOtherLimits,
  useLimitedWork,
  type LimitNoticeState,
} from '../lib/useLimitedWork'
import { useStore } from '../store'
import Menu, { MenuItem } from './Menu'

/** The notice keeps a failed switch's reason, so the click itself has nothing more to report. */
const start = (...args: Parameters<typeof continueStage>) =>
  void continueStage(...args).catch(() => {})

/** The best backup, one click away. */
export function LimitPrimary({ state }: { state: LimitNoticeState }) {
  const [first] = state.backups
  if (!first) return null
  return (
    <button type="button" disabled={state.busy} onClick={() => start(state.work, first)}>
      {state.busy ? 'Switching…' : `Continue with ${backupLabel(first, state.work.role)}`}
    </button>
  )
}

/** The other backups, and switching without asking from now on. */
export function LimitMenuItems({ state }: { state: LimitNoticeState }) {
  return (
    <>
      {state.backups.slice(1).map((preset) => (
        <MenuItem key={preset.id} disabled={state.busy} onClick={() => start(state.work, preset)}>
          Continue with {backupLabel(preset, state.work.role)}
        </MenuItem>
      ))}
      <AlwaysSwitchItem />
    </>
  )
}

/** Turns on automatic switching, while Patchbay still asks. */
export function AlwaysSwitchItem() {
  if (savedBackups().mode !== 'ask') return null
  return (
    <MenuItem
      onClick={() =>
        void switchAutomatically().catch((e) =>
          useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
        )
      }
    >
      Always switch automatically
    </MenuItem>
  )
}

/** Agents stopped at their limit in the worktree on screen, above the regular views' work. */
export default function LimitNotice({ stages }: { stages?: string[] }) {
  const task = useStore((s) => s.activeTask)
  const notices = useLimitedWork(task).filter((n) => !stages || stages.includes(n.work.stage))
  const others = useOtherLimits().filter(
    (a) =>
      (a.kind === 'lead' || a.task === task) &&
      (!stages || stages.includes(sessionView(a.record.metadata.componentId) ?? 'build')),
  )
  return (
    <>
      {others.map((a) => (
        <div key={a.key} className="auto-callout limit-notice" role="status">
          {a.kind === 'lead' ? 'Chat lead' : a.record.metadata.name} stopped at its usage limit.
          <LimitResume limit={a.key} />
        </div>
      ))}
      {notices.map((state) => (
        <div
          key={state.work.key}
          className="auto-callout limit-notice"
          data-tone="attention"
          role="status"
        >
          <p>{state.text}</p>
          <LimitResume limit={state.work.key} />
          {state.error && <p role="alert">{state.error}</p>}
          {state.backups.length > 0 && (
            <div className="auto-wake-actions">
              <LimitPrimary state={state} />
              <Menu label="•••" triggerLabel="More backup options" title="More backup options">
                <LimitMenuItems state={state} />
              </Menu>
            </div>
          )}
        </div>
      ))}
    </>
  )
}

export function LimitResume({ limit }: { limit: string }) {
  const id = useStore((s) => s.project?.id)
  const settings = useStore((s) => s.workspaceSettings)
  const { registered, errors } = useWake()
  const busy = useLimits((s) => s.busy[limit])
  useUsage((s) => s.usage)
  const agent = id && limitedAgents(id).find((a) => a.key === limit)
  if (!agent || busy) return null
  const saved = usageResumeOf(limit)
  const offer = saved
    ? { ...saved, key: limit, owner: agent.record.metadata.name }
    : limitOffer(agent)
  if (!offer) return null
  const choice = saved?.choice
  const wake = typeof choice === 'object' ? choice.wakeId : undefined
  return (
    <span className="auto-wake-actions">
      {!choice && <>Usage resets {new Date(offer.atMs).toLocaleString()}. </>}
      {choice === 'stay' && (
        <span className="auto-hint">Staying paused after this usage limit.</span>
      )}
      {choice && choice !== 'stay' && (
        <>Resume scheduled for {new Date(offer.atMs).toLocaleString()}. </>
      )}
      {wake ? (
        <>
          {errors[wake]
            ? 'Wake unavailable. ' + errors[wake]
            : registered[wake] === offer.atMs
              ? 'Computer wake scheduled. Keep Patchbay open.'
              : 'Scheduling computer wake…'}
          {errors[wake] && (
            <button type="button" onClick={() => void retryWake()}>
              Retry wake
            </button>
          )}
          <button type="button" onClick={() => cancelLimitWake(wake)}>
            Cancel wake
          </button>
        </>
      ) : (
        (!choice || choice === 'stay') && (
          <>
            {wakePreference(settings) !== 'never' && (
              <button
                type="button"
                onClick={() => {
                  chooseLimitResume(offer, wakeChoice())
                  void retryWake()
                }}
              >
                Wake and resume
              </button>
            )}
            <button type="button" onClick={() => chooseLimitResume(offer, 'resume')}>
              Resume without waking
            </button>
          </>
        )
      )}
      {choice !== 'stay' && (
        <button type="button" onClick={() => chooseLimitResume(offer, 'stay')}>
          Stay paused
        </button>
      )}
    </span>
  )
}
