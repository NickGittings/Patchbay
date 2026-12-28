/** Tauri label of the main window; pop-outs use `componentLabel` from `windows.ts`. */
export const MAIN_WINDOW_LABEL = 'main'

export const PROJECT_PREFIX = 'project-'
const params = () => new URLSearchParams(globalThis.location?.search)
export const ownProjectId = () => params().get('projectWindow')
export const windowKind = () =>
  ownProjectId() ? 'project' : params().has('component') ? 'component' : 'main'
export const isMainWindow = () => windowKind() === 'main'
export const isWorkspaceWindow = (label?: string) =>
  label === undefined
    ? windowKind() !== 'component'
    : label === MAIN_WINDOW_LABEL || label.startsWith(PROJECT_PREFIX)
export const transferring = new Set<string>()

/** Keep the visible run going after its window returns to a background tab.
 * Reselecting the tab restores normal foreground scheduling. Never persisted. */
export const returnedRuns = new Map<string, string>()
export const continuingRun = (projectId: string, runId: string | undefined) =>
  !!runId && returnedRuns.get(projectId) === runId
