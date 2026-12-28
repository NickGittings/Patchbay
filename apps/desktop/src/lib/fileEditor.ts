import { recordProjectWrite } from './projectWrites'
import { invoke } from '@tauri-apps/api/core'
import type { EditorTarget } from '../types'

export interface FileScope {
  projectId: string
  task: string | null
  worktree?: string
}
export interface TextFile {
  path: string
  text: string
  fingerprint: string
}
export interface FileRequest extends FileScope {
  target: EditorTarget
}
export const FILE_EDITOR_EVENT = 'patchbay:file-editor'
export const EDITOR_CLOSE_REQUEST_EVENT = 'patchbay://editor-close-request'

export const readTextFile = (scope: FileScope, path: string) =>
  invoke<TextFile>('text_file_read', { ...scope, path })
export const saveTextFile = (scope: FileScope, file: TextFile, text: string) =>
  invoke<TextFile>('text_file_save', {
    ...scope,
    path: file.path,
    text,
    expected: file.fingerprint,
  }).then((saved) => {
    if (!scope.task) recordProjectWrite(scope.projectId)
    return saved
  })

let closeGuard: () => Promise<boolean> = async () => true
export function registerEditorGuard(guard: () => Promise<boolean>) {
  closeGuard = guard
  return () => {
    closeGuard = async () => true
  }
}
export const guardEditorClose = () => closeGuard()

/** Flush maps and workspace before quitting, asking before discarding unsaved state or conflicts. */
export async function confirmQuitFlushes(): Promise<boolean> {
  const mapsSaved = await (await import('./mapSave')).flushMapSaves().catch(() => false)
  const workspace = await import('./workspace')
  let workspaceSaved = true
  if (!workspace.workspaceSaveBlocked()) {
    try {
      await workspace.flushWorkspace(true)
    } catch {
      workspaceSaved = false
    }
  }
  if (mapsSaved && workspaceSaved) return true
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  const current = getCurrentWindow()
  await current.show().catch(() => {})
  await current.unminimize().catch(() => {})
  await current.setFocus().catch(() => {})
  const { confirmAction } = await import('./confirm')
  return confirmAction(
    workspaceSaved
      ? {
          title: 'Map could not be saved',
          message:
            'A map has a conflict or could not be saved to disk. Quit anyway? Your draft is kept in the workspace.',
          confirmLabel: 'Quit anyway',
          destructive: false,
        }
      : {
          title: 'Workspace could not be saved',
          message: 'Some unsaved workspace state or map drafts could not be saved. Quit anyway?',
          confirmLabel: 'Quit anyway',
          destructive: true,
        },
  )
}

/** Keep answering quit requests even when a recovery screen replaces the editor. */
export async function listenForEditorClose() {
  const { emitTo } = await import('@tauri-apps/api/event')
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow')
  return getCurrentWebviewWindow().listen<{ reply: string; requester: string }>(
    EDITOR_CLOSE_REQUEST_EVENT,
    async ({ payload }) => {
      const allowed = await guardEditorClose()
        .then(async (ok) => {
          if (ok && new URLSearchParams(globalThis.location?.search).has('projectWindow'))
            return confirmQuitFlushes()
          return ok
        })
        .catch(() => false)
      await emitTo(payload.requester, payload.reply, allowed)
    },
  )
}

/** Ask every other window to resolve its drafts before quitting the application. */
export async function guardAllEditorWindows() {
  const { getAllWebviewWindows } = await import('@tauri-apps/api/webviewWindow')
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  const { emitTo, listen } = await import('@tauri-apps/api/event')
  for (const window of await getAllWebviewWindows()) {
    if (
      window.label === getCurrentWindow().label ||
      (!window.label.startsWith('component-') && !window.label.startsWith('project-'))
    )
      continue
    const request = crypto.randomUUID()
    const reply = `patchbay://editor-close-${request}`
    let cleanup = () => {}
    const answer = new Promise<boolean>((resolve) => {
      void listen<boolean>(reply, (event) => resolve(event.payload))
        .then((unlisten) => {
          cleanup = unlisten
          void emitTo(window.label, EDITOR_CLOSE_REQUEST_EVENT, {
            reply,
            requester: getCurrentWindow().label,
          }).catch(() => resolve(false))
        })
        .catch(() => resolve(false))
    })
    // The prompt may stay open as long as the user needs to review their drafts.
    const allowed = await answer
    cleanup()
    if (!allowed) return false
  }
  return guardEditorClose()
}
