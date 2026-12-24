import { confirmAction } from './confirm'
import { guardEditorClose } from './fileEditor'
import { flushMapSaves } from './mapSave'
import { flushWorkspace } from './workspace'

/** Give the editor unlimited decision time, then bound the entire save. */
export async function prepareCrashReload(mainWindow: boolean) {
  if (!(await guardEditorClose())) return false
  if (!mainWindow) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // The workspace draft must reflect the fingerprint from the completed map save.
    const saved = await Promise.race([
      flushMapSaves().finally(() => flushWorkspace(true)),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 3000)
      }),
    ]).catch(() => false)
    return (
      saved ||
      confirmAction({
        title: 'Reload anyway?',
        message:
          'Patchbay could not confirm that all changes were saved. Reloading may lose map edits or workspace changes.',
        confirmLabel: 'Reload anyway',
      })
    )
  } finally {
    clearTimeout(timer)
  }
}
