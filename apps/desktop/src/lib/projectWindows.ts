import { emitTo, listen } from '@tauri-apps/api/event'
import { getCurrentWindow, getAllWindows } from '@tauri-apps/api/window'
import { useStore } from '../store'
import { windowsProjects, projectWindowOpen, workspaceWindowShow } from './ipc'
import {
  MAIN_WINDOW_LABEL,
  PROJECT_PREFIX,
  isMainWindow,
  ownProjectId,
  transferring,
} from './mainWindow'
import { guardEditorClose } from './fileEditor'
import { flushMapSaves } from './mapSave'
import { forgetMainWorktree } from './mainWorktree'
import { flushWorkspace } from './workspace'

export const PROJECTS_EVENT = 'patchbay://projects-changed'
const MOVE_EVENT = 'patchbay://move-project'
const OPEN_EVENT = 'patchbay://open-folder'
export const requestOpen = async () => {
  await workspaceWindowShow(MAIN_WINDOW_LABEL)
  await emitTo(MAIN_WINDOW_LABEL, OPEN_EVENT)
}
export const followOpen = (open: () => unknown) =>
  listen(OPEN_EVENT, () => {
    open()
  })
const fail = (e: unknown) => useStore.getState().setMessage(String(e), false, undefined, 'error')
export async function quiesceProject(id: string) {
  const [{ drivingProject }, { launchingProject }, { pollingProject }] = await Promise.all([
    import('./auto'),
    import('./sessions'),
    import('./orchestration'),
  ])
  const end = Date.now() + 15000
  while (drivingProject(id) || launchingProject(id) || pollingProject(id)) {
    if (Date.now() >= end)
      throw Error(
        'An agent is still starting or running a check. Try moving the project again shortly.',
      )
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
export async function releaseProject(id: string) {
  if (transferring.has(id) || !useStore.getState().projects[id]) return
  transferring.add(id)
  try {
    if (!(await guardEditorClose())) return
    await quiesceProject(id)
    if (!(await flushMapSaves(id))) throw Error('Save the map before moving this project.')
    await flushWorkspace(true)
    if (!isMainWindow()) {
      await getCurrentWindow().destroy()
      return
    }
    // Keep the quiescent tab until the native window exists so a build failure needs no reload.
    await projectWindowOpen(id)
    useStore.getState().closeProject(id)
    forgetMainWorktree(id)
    useStore.setState((s) => ({
      workspaceSettings: {
        ...s.workspaceSettings,
        mergeCleanupJobs: (
          s.workspaceSettings.mergeCleanupJobs as { projectId: string }[] | undefined
        )?.filter((j) => j.projectId !== id),
      },
    }))
  } catch (e) {
    fail(e)
  } finally {
    transferring.delete(id)
  }
}
export async function showProject(id: string, separate = false) {
  try {
    const s = useStore.getState()
    if (s.projects[id]) {
      if (separate && isMainWindow()) await releaseProject(id)
      else s.activateProject(id)
      return
    }
    const other = (await windowsProjects()).find((p) => p.id === id)
    if (!other) return
    if (other.owner !== MAIN_WINDOW_LABEL || (!separate && other.active))
      await workspaceWindowShow(other.owner)
    else await emitTo(MAIN_WINDOW_LABEL, MOVE_EVENT, id)
  } catch (e) {
    fail(e)
  }
}
export function followMoves() {
  return listen<string>(MOVE_EVENT, ({ payload }) => void showProject(payload, true))
}
export async function closeWorkspaceWindow() {
  const own = ownProjectId()
  const windows = await getAllWindows()
  const main = windows.find((w) => w.label === MAIN_WINDOW_LABEL)
  const others = windows.some(
    (w) => w.label.startsWith(PROJECT_PREFIX) && w.label !== getCurrentWindow().label,
  )
  if (own) {
    if (!others && main && !(await main.isVisible()))
      await emitTo(MAIN_WINDOW_LABEL, 'patchbay://quit-request')
    else await releaseProject(own)
    return true
  }
  if (others) {
    await getCurrentWindow().hide()
    return true
  }
  return false
}

const SESSION_EVENT = 'patchbay://show-session'
export async function showRemoteSession(projectId: string, sid: string, reopen = false) {
  await showProject(projectId)
  await emitTo(PROJECT_PREFIX + projectId, SESSION_EVENT, { sid, reopen })
}
export async function followProjectWindows() {
  if (isMainWindow()) {
    const refresh = async () => {
      const projects = await windowsProjects()
      useStore.setState({
        remoteProjects: projects.filter((p) => p.owner !== MAIN_WINDOW_LABEL).map((p) => p.id),
      })
    }
    await listen(PROJECTS_EVENT, () => void refresh())
    await refresh()
    return
  }
  await listen<{ sid: string; reopen: boolean }>(SESSION_EVENT, async ({ payload }) => {
    const record = useStore.getState().sessionRecords.find((r) => r.id === payload.sid)
    if (!record || record.metadata.projectId !== ownProjectId()) return
    const { componentId, terminalId, task, projectId } = record.metadata
    try {
      if (!payload.reopen) await (await import('./sessionNavigation')).openSession(record)
      else if ((await import('../types')).isReviewAgentScope(componentId))
        (await import('./attention')).revealTerminal({ sid: record.id, componentId })
      else
        await (
          await import('./sessions')
        ).startTerminal(
          componentId,
          terminalId,
          (await import('../types')).plannerChatTask(task),
          projectId,
        )
    } catch (e) {
      fail(e)
    }
  })
}
