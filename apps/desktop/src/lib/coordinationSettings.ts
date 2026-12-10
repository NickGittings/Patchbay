import { useStore } from '../store'

/** Workspace setting: every restart pauses running Chat coordination until the user continues
 * it. Off by default: a restart then pauses only a team whose work it interrupted, and an idle
 * team keeps running. The backend reads the saved value when it first reconciles a project
 * (`PAUSE_COORDINATION_AFTER_RESTART_SETTING` in `src-tauri/src/lib.rs`). */
export const PAUSE_COORDINATION_AFTER_RESTART = 'pauseCoordinationAfterRestart'

export const pauseCoordinationAfterRestart = (settings = useStore.getState().workspaceSettings) =>
  settings[PAUSE_COORDINATION_AFTER_RESTART] === true

export function setPauseCoordinationAfterRestart(enabled: boolean) {
  useStore.setState((s) => ({
    workspaceSettings: { ...s.workspaceSettings, [PAUSE_COORDINATION_AFTER_RESTART]: enabled },
  }))
}
