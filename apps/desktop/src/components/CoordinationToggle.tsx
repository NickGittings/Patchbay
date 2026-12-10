import type { ReactNode } from 'react'
import { useStore } from '../store'
import type { AutoRun } from '../types'
import { RESTART_NOTICE, type ChatTeam } from '../lib/chatTeams'
import {
  autoSelection,
  autoToggle,
  coordinationToggle,
  teamSelection,
  type TeamSelection,
  type WorkCommand,
} from '../lib/chatWork'
import {
  pauseCoordinationAfterRestart,
  setPauseCoordinationAfterRestart,
} from '../lib/coordinationSettings'
import Menu, { MenuItem, MenuSeparator } from './Menu'

/** A power switch and its options caret: lit while what it controls runs. */
function PowerSwitch({
  kind,
  on,
  text,
  label,
  disabled,
  onClick,
  optionsLabel,
  options,
}: {
  /** Which work it controls, for tests and styling. */
  kind: 'team' | 'auto'
  on: boolean
  text: string
  label: string
  disabled: boolean
  onClick: () => void
  optionsLabel: string
  options: ReactNode
}) {
  return (
    <div className="coordination-toggle" data-switch={kind} data-on={on || undefined}>
      <button
        type="button"
        className="coordination-power"
        aria-pressed={on}
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={onClick}
      >
        <svg
          aria-hidden="true"
          width={14}
          height={14}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M12 3v8" />
          <path d="M6.3 6.8a8 8 0 1 0 11.4 0" />
        </svg>
        <span>{text}</span>
      </button>
      <Menu
        label="▾"
        triggerLabel={optionsLabel}
        triggerClassName="coordination-options"
        caret={false}
        align="right"
        portal
      >
        {options}
      </Menu>
    </div>
  )
}

/**
 * The agent team's power switch, in sight wherever its team is: lit while coordination runs, dim
 * while it is paused or stopped. A click pauses or continues the team (never Auto, which has its
 * own switch); the caret holds Stop work and whether every restart pauses the team.
 */
export default function CoordinationToggle({
  team,
  disabled,
  onCommand,
  onStop,
}: {
  team: ChatTeam
  disabled?: boolean
  onCommand: (command: WorkCommand, selection: TeamSelection) => void
  /** Asks to stop the team; without it, the caret offers no Stop. */
  onStop?: (selection: TeamSelection) => void
}) {
  const pauseAlways = useStore((s) => pauseCoordinationAfterRestart(s.workspaceSettings))
  const toggle = coordinationToggle(team, team.error === RESTART_NOTICE)
  const stop = teamSelection('stop', team)
  return (
    <PowerSwitch
      kind="team"
      on={!!toggle?.on}
      text={
        team.state === 'running'
          ? 'Team on'
          : team.state === 'stopped'
            ? 'Team stopped'
            : team.state === 'paused'
              ? 'Team paused'
              : 'Team done'
      }
      label={toggle?.label ?? 'Agent team complete'}
      disabled={!!disabled || !toggle}
      onClick={() => toggle && onCommand(toggle.command, teamSelection(toggle.command, team))}
      optionsLabel="Agent team options"
      options={
        <>
          {onStop && stop.team && (
            <>
              <MenuItem disabled={disabled} onClick={() => onStop(stop)}>
                Stop work…
              </MenuItem>
              <MenuSeparator />
            </>
          )}
          <MenuItem
            checked={pauseAlways}
            title="Off: a restart pauses the team only when it interrupted work in progress."
            onClick={() => setPauseCoordinationAfterRestart(!pauseAlways)}
          >
            Pause after every restart
          </MenuItem>
        </>
      }
    />
  )
}

/**
 * The focused worktree's Auto switch: lit while its run works or waits on the user. A click pauses
 * or continues the run (never the team), or with no run to control hands off to Auto; the caret
 * holds Stop Auto and the handoff.
 */
export function AutoToggle({
  auto,
  disabled,
  onCommand,
  onStop,
  onHandoff,
}: {
  auto: AutoRun | null | undefined
  disabled?: boolean
  onCommand: (command: WorkCommand, selection: ReturnType<typeof autoSelection>) => void
  onStop: (selection: ReturnType<typeof autoSelection>) => void
  onHandoff: () => void
}) {
  const toggle = autoToggle(auto)
  const stop = autoSelection('stop', auto)
  return (
    <PowerSwitch
      kind="auto"
      on={toggle.on}
      text={toggle.text}
      label={toggle.label}
      disabled={!!disabled && toggle.command !== 'handoff'}
      onClick={() =>
        toggle.command === 'handoff'
          ? onHandoff()
          : onCommand(toggle.command, autoSelection(toggle.command, auto))
      }
      optionsLabel="Auto options"
      options={
        <>
          {stop.auto && (
            <>
              <MenuItem disabled={disabled} onClick={() => onStop(stop)}>
                Stop Auto…
              </MenuItem>
              <MenuSeparator />
            </>
          )}
          <MenuItem onClick={onHandoff}>Hand off to Auto…</MenuItem>
        </>
      }
    />
  )
}
