import { isMac } from './platform'
import { editorOpen, editorPreferences, editorResolveTarget, terminalOpenReference } from './ipc'
import { FILE_EDITOR_EVENT, type FileRequest } from './fileEditor'
import { useStore } from '../store'
import { sessionMetadata, type EditorTarget } from '../types'
import { simpleKey, useSimpleUi } from './simpleUi'

export const EDITOR_SETTINGS_EVENT = 'patchbay:editor-settings'
export const FILE_SEARCH_EVENT = 'patchbay:file-search'
export const revealLabel = isMac
  ? 'Reveal in Finder'
  : /win/i.test(navigator.userAgent)
    ? 'Reveal in Explorer'
    : 'Reveal in file manager'

export function configureEditor(explanation = '') {
  window.dispatchEvent(new CustomEvent(EDITOR_SETTINGS_EVENT, { detail: explanation }))
}
export function showFileSearch() {
  window.dispatchEvent(new Event(FILE_SEARCH_EVENT))
}
export const FOCUS_COMPONENT_EVENT = 'patchbay:focus-component'
let pendingFocus: string | null = null
/** Select the map or story board from a tab or a workspace action. */
export function showNavigationCanvas(stories: boolean) {
  const s = useStore.getState()
  const key = simpleKey(s.project?.id, s.activeTask)
  const ui = useSimpleUi.getState()
  // An unset Agents flag means Chat's default Agents tab, so choosing a canvas sets it.
  if (ui.worktrees[key]?.changes || ui.worktrees[key]?.agents !== false)
    ui.patch(key, { changes: false, agents: false })
  s.setStoryBoard(stories)
}

/** Shows a component on the map, opening Navigation unless Chat's map is already shown. */
export function focusComponent(id: string) {
  const s = useStore.getState()
  showNavigationCanvas(false)
  if (!s.chatMode) {
    if (s.view !== 'navigation') s.setView('navigation')
    s.select(id)
  }
  pendingFocus = id
  window.dispatchEvent(new Event(FOCUS_COMPONENT_EVENT))
}
/** The component waiting to be centered, once: a canvas mounted by the view switch takes it. */
export function takeFocusRequest() {
  const id = pendingFocus
  pendingFocus = null
  return id
}
export function navigationError(error: unknown) {
  const message = String(error)
  if (message.includes('Editor unavailable:')) configureEditor(message)
  else useStore.getState().setMessage(message)
}
/** Capture originating workspace identity before an asynchronous editor request. */
export async function openInEditor(
  target: EditorTarget,
  scope?: { projectId: string; task: string | null; worktree?: string },
) {
  const s = useStore.getState()
  const projectId = scope?.projectId ?? s.project?.id
  if (!projectId) return
  const task = scope ? scope.task : s.activeTask
  try {
    const prefs = await editorPreferences()
    const resolved = await editorResolveTarget(target.path, projectId, task, scope?.worktree)
    if (prefs.fileOpenMode !== 'external' && !resolved.isDir) {
      target = { ...target, path: resolved.path }
      window.dispatchEvent(
        new CustomEvent<FileRequest>(FILE_EDITOR_EVENT, {
          detail: { target, projectId, task, worktree: scope?.worktree },
        }),
      )
    } else await editorOpen(target, projectId, task, scope?.worktree)
  } catch (e) {
    if (useStore.getState().project?.id === projectId && useStore.getState().activeTask === task)
      navigationError(e)
  }
}
export async function openTerminalReference(sid: string, reference: string, generation?: number) {
  if (generation === undefined) return
  const origin = sessionMetadata.get(sid)
  const projectId = origin?.projectId ?? useStore.getState().project?.id
  const task = origin?.task ?? null
  try {
    const prefs = await editorPreferences()
    if (prefs.fileOpenMode !== 'external') {
      const resolved = await terminalOpenReference(sid, generation, reference, true)
      if (resolved.isDir) return await terminalOpenReference(sid, generation, reference)
      window.dispatchEvent(new CustomEvent(FILE_EDITOR_EVENT, { detail: resolved }))
    } else await terminalOpenReference(sid, generation, reference)
  } catch (e) {
    const current = useStore.getState()
    if (current.project?.id === projectId && current.activeTask === task) navigationError(e)
  }
}
/** Compiler locations, including quoted filenames with spaces and Windows drive prefixes. */
export function terminalReferences(text: string) {
  const pattern =
    /(?:"[^"\r\n]+"|'[^'\r\n]+'|(?:[A-Za-z]:)?[^\s:"'<>()[\]]+)(?::\d+(?::\d+)?|\(\d+,\d+\))/g
  return [...text.matchAll(pattern)].filter((m) => {
    const preceding = text.slice(Math.max(0, (m.index ?? 0) - 8), m.index)
    return !preceding.includes('://') && !m[0].includes('://')
  })
}
