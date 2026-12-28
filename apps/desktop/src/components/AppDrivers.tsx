import { isMainWindow } from '../lib/mainWindow'
import { MergeCleanupDriver } from './MergeCleanupDialog'
import { trackDriverSet } from '../lib/crashProbe'
import { useEffect } from 'react'
import { simpleKey, useSimpleUi } from '../lib/simpleUi'
import { followAutoWake } from '../lib/autoWake'
import { followAutoPower } from '../lib/autoPower'
import { watchProviderRuns } from '../lib/orchestration'
import { watchTeamAutoResume } from '../lib/teamAutoResume'
import { storyProgressPoll } from '../lib/storyProgress'
import { followNotifications } from '../lib/notifications'
import { followLimits } from '../lib/limitSwitch'
import { followUsage } from '../lib/usage'
import { followUpdates } from '../lib/updates'
import { initializeWorkspace } from '../lib/workspace'
import { initializeDependencyDetection } from '../lib/dependencies'
import { initializeStackProposals } from '../lib/stackAgent'
import { initializeValidationProposals } from '../lib/validationAgent'
import { startMaintenanceChecks } from '../lib/maintenance'
import { startExtensionHost, refreshExtensions } from '../extensions/host'
import { listen } from '@tauri-apps/api/event'
import { syncAgentProject, BRANCHES_CHANGED_EVENT, GIT_DIRTY_EVENT } from '../lib/ipc'
import { invalidateGitRefresh, requestGitRefresh } from '../lib/git'
import { recordGitChange } from '../lib/projectWrites'
import { cancelBranchRefreshes, scheduleBranchRefresh } from '../lib/mainWorktree'
import { watchMainBranch } from '../lib/mainBranchReset'
import { syncCurrentRoots } from '../lib/access'
import { listenForTerminals } from '../lib/sessions'
import { followAuto } from '../lib/auto'
import { followQueuedPrompts } from '../lib/simpleQueue'
import { followActiveTask, refreshTasks } from '../lib/tasks'
import { followRecentPlaces } from '../lib/recentPlaces'
import { syncComponentWindows } from '../lib/windows'
import { projectOf, projectStateOf, useStore } from '../store'
/** Refresh on project changes, file mutations and focus in any app window. */
function useGitRefresh() {
  useEffect(() => {
    let stopped = false
    // Watchers name their project; window focus sends no payload (null): refresh the active one.
    const unlisten = listen<string | null>(GIT_DIRTY_EVENT, (event) => {
      recordGitChange(event.payload)
      if (!stopped) void requestGitRefresh(event.payload ?? undefined)
    })
    // Branches change outside the app too (an agent's `git switch` rewrites `HEAD`). The watcher
    // signals those separately, so file saves and focus never re-read worktrees; each burst
    // settles to one read per project, and closing the project cancels a pending one.
    const unlistenBranches = listen<string>(BRANCHES_CHANGED_EVENT, (event) => {
      if (stopped || !projectStateOf(event.payload)?.project) return
      scheduleBranchRefresh(event.payload, (id) => void refreshTasks(id, { quiet: true }))
    })
    // Returning the main checkout to main resets its Chat for the next piece of work.
    const unwatchMainBranch = watchMainBranch()
    const report = (e: unknown) =>
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    void unlisten.catch(report)
    void unlistenBranches.catch(report)
    return () => {
      stopped = true
      unwatchMainBranch()
      cancelBranchRefreshes()
      invalidateGitRefresh()
      for (const stop of [unlisten, unlistenBranches])
        void stop.then((off) => off()).catch(() => {})
    }
  }, [])
}

/** Keep the backend's readable folders in step with the component folders on the map. */
function useRootSync() {
  useEffect(() => {
    let last: string[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = useStore.subscribe((s, prev) => {
      if (!s.project || (s.nodes === prev.nodes && s.project === prev.project)) return
      // A drag replaces nodes every frame but keeps their paths: compare without allocating.
      if (
        s.project === prev.project &&
        s.nodes.length === last.length &&
        s.nodes.every((n, i) => n.data.path === last[i])
      )
        return
      last = s.nodes.map((n) => n.data.path)
      clearTimeout(timer)
      timer = setTimeout(() => void syncCurrentRoots(false).catch(() => {}), 150)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [])
}

export default function AppDrivers() {
  const projectId = useStore((s) => s.project?.id)
  useEffect(() => {
    if (import.meta.env.DEV) return trackDriverSet()
  }, [])
  useEffect(() => watchProviderRuns(), [])
  useEffect(() => watchTeamAutoResume(), [])
  useEffect(
    () =>
      useStore.subscribe((s, previous) => {
        // Each worktree keeps its tab when it is left, but its diff selection is cleared, even
        // when React batches a switch away and back; Changes reopens on the newest write.
        const left = previous.project?.id
        if (!left || (s.project?.id === left && s.activeTask === previous.activeTask)) return
        const key = simpleKey(left, previous.activeTask)
        const ui = useSimpleUi.getState()
        if (ui.worktrees[key]?.diff) ui.patch(key, { diff: null })
      }),
    [],
  )
  useEffect(() => {
    void initializeWorkspace()
    const stopHost = startExtensionHost()
    const stopMaintenance = startMaintenanceChecks()
    void refreshExtensions().catch((e) =>
      useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
    )
    void listenForTerminals().catch((e) =>
      useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
    )
    const stopWindows = syncComponentWindows()
    const stopTasks = followActiveTask()
    const stopPlaces = followRecentPlaces()
    const stopAuto = followAuto()
    const stopPower = followAutoPower()
    const stopWake = followAutoWake()
    const stopQueues = followQueuedPrompts()
    const stopNotifications = followNotifications()
    const stopUsage = followUsage()
    const stopUpdates = isMainWindow() ? followUpdates() : () => {}
    const stopLimits = followLimits()
    const stopDependencies = initializeDependencyDetection()
    const stopValidation = initializeValidationProposals()
    const stopStack = initializeStackProposals()
    return () => {
      stopHost()
      stopMaintenance()
      stopWindows()
      stopTasks()
      stopPlaces()
      stopAuto()
      stopPower()
      stopWake()
      stopQueues()
      stopNotifications()
      stopUsage()
      stopUpdates()
      stopLimits()
      stopDependencies()
      stopStack()
      stopValidation()
    }
  }, [])
  useEffect(() => {
    const signatures = new Map<string, string>()
    const pending = new Set<string>()
    let timer: ReturnType<typeof setTimeout> | undefined
    const sync = () => {
      timer = undefined
      for (const id of pending) {
        const project = projectOf(id)
        if (!project) continue
        const signature = JSON.stringify({
          ...project,
          components: project.components.map(({ position: _position, ...component }) => component),
        })
        if (signatures.get(id) === signature) continue
        signatures.set(id, signature)
        void syncAgentProject(project).catch((e) => {
          if (signatures.get(id) === signature) signatures.delete(id)
          if (useStore.getState().project?.id === project.projectId)
            useStore.getState().setMessage(String(e), undefined, undefined, 'error')
        })
      }
      pending.clear()
    }
    const schedule = (id: string | undefined, delay: number) => {
      if (!id) return
      pending.add(id)
      clearTimeout(timer)
      timer = setTimeout(sync, delay)
    }
    for (const id of Object.keys(useStore.getState().captureProjects())) schedule(id, 0)
    // Edits arrive per keystroke and drag frame, so agents get the map once they settle.
    const unsubscribe = useStore.subscribe((s, prev) => {
      if (s.projects !== prev.projects || (prev.restoring && !s.restoring))
        for (const id of Object.keys(s.captureProjects())) schedule(id, 0)
      if (s.project !== prev.project) {
        schedule(prev.project?.id, 0)
        schedule(s.project?.id, 0)
      } else if (s.nodes !== prev.nodes || s.edges !== prev.edges || s.groups !== prev.groups)
        schedule(s.project?.id, 250)
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [])
  // Tasks belong to the repo, so each project loads its own when its tab opens.
  useEffect(() => {
    if (projectId) {
      void refreshTasks()
      // Completion must be saved even while the board is closed (for example during Merge).
      const progress = storyProgressPoll(projectId)
      void progress.poll()
      const timer = setInterval(() => void progress.poll(), 5000)
      return () => {
        progress.dispose()
        clearInterval(timer)
      }
    }
  }, [projectId])
  useGitRefresh()
  useRootSync()
  return <MergeCleanupDriver />
}
