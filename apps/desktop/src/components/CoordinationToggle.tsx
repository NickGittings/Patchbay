import { useStore } from '../store'
import { useRail } from '../lib/rail'
import { RESTART_NOTICE, type ChatTeam } from '../lib/chatTeams'
import { coordinationToggle, teamSelection, type WorkCommand } from '../lib/chatWork'
import {
  pauseCoordinationAfterRestart,
  setPauseCoordinationAfterRestart,
} from '../lib/coordinationSettings'
import Menu, { MenuItem, MenuSeparator } from './Menu'

/**
 * The agent team's power switch in Chat's composer: lit while coordination runs, dim while it is
 * paused or stopped, and off until the lead starts. A click pauses or continues the team (never
 * Auto, which the Auto panel controls); the caret holds Stop work, whether every restart pauses the
 * team, and Agent settings.
 */
export default function CoordinationToggle({
  team,
  disabled,
  onCommand,
  onStop,
}: {
  team: ChatTeam | undefined
  disabled?: boolean
  onCommand: (command: WorkCommand, team: ChatTeam | undefined) => void
  onStop: (team: ChatTeam) => void
}) {
  const pauseAlways = useStore((s) => pauseCoordinationAfterRestart(s.workspaceSettings))
  const toggle = team && coordinationToggle(team, team.error === RESTART_NOTICE)
  const stop = teamSelection('stop', team)
  const label = !team
    ? 'The agent team starts with your first message'
    : (toggle?.label ?? 'Agent team complete')
  return (
    <div className="coordination-toggle" data-switch="team" data-on={toggle?.on || undefined}>
      <button
        type="button"
        className="coordination-power"
        aria-pressed={!!toggle?.on}
        aria-label={label}
        title={label}
        disabled={!!disabled || !toggle}
        onClick={() => toggle && onCommand(toggle.command, teamSelection(toggle.command, team))}
      >
        <svg
          aria-hidden="true"
          width={13}
          height={13}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="M12 3v8" />
          <path d="M6.3 6.8a8 8 0 1 0 11.4 0" />
        </svg>
        <span>
          {!team
            ? 'Team off'
            : team.state === 'running'
              ? 'Team on'
              : team.state === 'stopped'
                ? 'Team stopped'
                : team.state === 'paused'
                  ? 'Team paused'
                  : 'Team done'}
        </span>
      </button>
      <Menu
        label="▾"
        title="Agent team options"
        triggerLabel="Agent team options"
        triggerClassName="coordination-options"
        caret={false}
        align="right"
        above
        portal
      >
        {stop && (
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
        <MenuSeparator />
        <MenuItem onClick={() => useRail.setState({ settings: 'roles' })}>Agent settings</MenuItem>
      </Menu>
    </div>
  )
}
