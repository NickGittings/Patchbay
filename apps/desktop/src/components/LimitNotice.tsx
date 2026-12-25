import { savedBackups } from '../lib/agentBackups'
import { continueStage } from '../lib/limitSwitch'
import {
  backupLabel,
  switchAutomatically,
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
  return notices.map((state) => (
    <div
      key={state.work.key}
      className="auto-callout limit-notice"
      data-tone="attention"
      role="status"
    >
      <p>{state.text}</p>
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
  ))
}
