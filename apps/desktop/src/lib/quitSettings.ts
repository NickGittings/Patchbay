import { useStore } from '../store'
import { setStopSessionsOnQuitSetting } from './ipc'

/** Machine-local workspace setting: quitting Patchbay stops every session and the
 * terminal service instead of leaving them running. On unless explicitly `false`; the
 * service also stops them if Patchbay exits without quitting (`Request::Owner`). The
 * backend reads the saved value
 * (`STOP_SESSIONS_ON_QUIT_SETTING` in `src-tauri/src/lib.rs`) for quits made while
 * restoring and quits that bypass the main window. */
export const STOP_SESSIONS_ON_QUIT = 'stopSessionsOnQuit'

export const stopSessionsOnQuitEnabled = (settings = useStore.getState().workspaceSettings) =>
  settings[STOP_SESSIONS_ON_QUIT] !== false

export function setStopSessionsOnQuit(enabled: boolean) {
  useStore.setState((s) => ({
    workspaceSettings: { ...s.workspaceSettings, [STOP_SESSIONS_ON_QUIT]: enabled },
  }))
  void setStopSessionsOnQuitSetting(enabled).catch(() => {})
}

/** The setting to quit with, announcing that quitting will stop sessions, which can take
 * a while. While restoring, the store holds the saved value only once restore finishes, so
 * unless the person changed it from `initial` meanwhile this returns undefined and the
 * backend uses the saved value. */
export function quitStopsSessions(initial: unknown): boolean | undefined {
  const state = useStore.getState()
  const current = state.workspaceSettings[STOP_SESSIONS_ON_QUIT]
  if (state.restoring && current === initial) return undefined
  const enabled = current !== false
  if (enabled) state.setMessage('Stopping all sessions before quitting…')
  return enabled
}
