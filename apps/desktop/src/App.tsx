import MergeCleanupDialog from './components/MergeCleanupDialog'
import { followAutoWake } from './lib/autoWake'
import { followAutoPower } from './lib/autoPower'
import WorktreeSetupStatus from './components/tasks/WorktreeSetupStatus'
import { watchProviderRuns } from './lib/orchestration'
import { watchTeamAutoResume } from './lib/teamAutoResume'
import StoryBoard from './components/stories/StoryBoard'
import {
  SimpleChangesContext,
  SimpleWorktreeContext,
  type SimpleChanges as Changes,
} from './components/stories/simpleChanges'
import { newestWrite } from './lib/activity'
import { relatedSession } from './lib/simple'
import { storyProgressPoll } from './lib/storyProgress'
import WorkspaceRail from './components/WorkspaceRail'
import RecoveryBanners from './components/RecoveryBanners'
import { useMapActivityFeedback } from './lib/mapActivity'
import SimpleDiff from './components/SimpleDiff'
import AgentCanvas from './components/AgentCanvas'
import { useSimpleData } from './lib/useSimpleData'
import { useChatReading, WorktreeReaderContext } from './lib/useStageModel'
import { agentsShown, pinChatTerminal, simpleKey, useSimpleUi } from './lib/simpleUi'
import { LEAD_HOME_TASK } from './lib/chatHome'
import ChatMode from './components/ChatMode'
import { followNotifications } from './lib/notifications'
import { followLimits } from './lib/limitSwitch'
import { followUsage } from './lib/usage'
import PersistedGroup from './components/PersistedGroup'
import { initializeWorkspace } from './lib/workspace'
import NavigationDialogs from './components/NavigationDialogs'
import TutorialDialog from './components/TutorialDialog'
import HintBubble from './components/HintBubble'
import FileEditor from './components/FileEditor'
import MapMaintenanceReview from './components/MapMaintenanceReview'
import DependencyDialog from './components/DependencyDialog'
import { initializeDependencyDetection } from './lib/dependencies'
import { initializeStackProposals } from './lib/stackAgent'
import { initializeValidationProposals } from './lib/validationAgent'
import { startMaintenanceChecks } from './lib/maintenance'
import ExtensionsPanel from './components/ExtensionsPanel'
import { startExtensionHost, refreshExtensions } from './extensions/host'
import { ReactFlowProvider } from '@xyflow/react'
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useCollapsed } from './lib/useCollapsed'
import {
  CHAT_LAYOUT,
  CHAT_OPEN_SIZES,
  CHAT_PANEL,
  CANVAS_PANEL,
  CHAT_DEFAULT_SIZE,
  CHAT_MAX_WIDTH,
  CHAT_MIN_WIDTH,
  NAVIGATION_LAYOUT,
} from './lib/panelLayout'
import { listen } from '@tauri-apps/api/event'
import { Panel, Separator, useGroupRef } from 'react-resizable-panels'
import Canvas from './components/Canvas'
import Inspector from './components/Inspector'
import ImplementationView from './components/ImplementationView'
import PlanView from './components/PlanView'
import ReviewView from './components/ReviewView'
import NewTaskDialog from './components/tasks/NewTaskDialog'
import ExtensionDock from './components/ExtensionDock'
import { closeInspector, showsInspector } from './lib/panels'
import { revealTerminal } from './lib/attention'
import { useExtensionViews } from './extensions/useExtensionViews'
import Toolbar from './components/Toolbar'
import WorkspaceContext from './components/WorkspaceContext'
import NotificationCenter from './components/NotificationCenter'
import { useWorkspaceActions } from './lib/workspaceActions'
import { useNativeMenus } from './lib/nativeMenus'
import { syncAgentProject, BRANCHES_CHANGED_EVENT, GIT_DIRTY_EVENT } from './lib/ipc'
import { invalidateGitRefresh, requestGitRefresh } from './lib/git'
import { cancelBranchRefreshes, scheduleBranchRefresh } from './lib/mainWorktree'
import { watchMainBranch } from './lib/mainBranchReset'
import { syncCurrentRoots } from './lib/access'
import { listenForTerminals } from './lib/sessions'
import { followAuto } from './lib/auto'
import { followQueuedPrompts } from './lib/simpleQueue'
import { followActiveTask, refreshTasks } from './lib/tasks'
import { followRecentPlaces } from './lib/recentPlaces'
import { syncComponentWindows } from './lib/windows'
import { projectOf, projectStateOf, useStore } from './store'
import type { SessionRecord } from './types'

/** Refresh on project changes, file mutations and focus in any app window. */
function useGitRefresh() {
  useEffect(() => {
    let stopped = false
    // Watchers name their project; window focus sends no payload (null): refresh the active one.
    const unlisten = listen<string | null>(GIT_DIRTY_EVENT, (event) => {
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

const NO_CHANGES: Changes = { files: [], bySession: new Map() }

/**
 * Chat's Changes tab count and default file. Outside Chat it subscribes to nothing that changes,
 * so the canvas around it never re-renders for sessions or edits; it stays mounted either way, so
 * toggling Chat never remounts the canvas.
 */
function SimpleChanges({
  simple,
  reader,
  children,
}: {
  simple: boolean
  reader: ReturnType<typeof useSimpleData>
  children: ReactNode
}) {
  const nodes = useStore((s) => (simple ? s.nodes : undefined))
  const records = useStore((s) => (simple ? s.sessionRecords : undefined))
  const sessions = useStore((s) => (simple ? s.sessions : undefined))
  const conversation = useStore((s) => (simple ? s.simple : undefined))
  const { files, scope: worktree } = reader
  const value = useMemo(() => {
    // A hidden Chat keeps its last count without continuing to read or follow sessions.
    if (!nodes || !records || !sessions) return files.length ? { ...NO_CHANGES, files } : NO_CHANGES
    const components = nodes.map((n) => ({ id: n.id, path: n.data.path }))
    // Only a file the tab lists: a write since committed or reverted has no diff to show.
    const writes = records
      .filter((r) =>
        relatedSession(r, worktree, (sessions[r.id] ?? r.snapshot)?.generation, conversation),
      )
      .flatMap((r) => {
        const write = newestWrite(r, sessions[r.id], components, worktree.path, files)
        return write ? [{ ...write, sessionId: r.id }] : []
      })
      .sort((a, b) => b.atMs - a.atMs)
    return {
      files,
      newest: writes[0]?.file,
      bySession: new Map(writes.map((w) => [w.sessionId, w.file])),
    }
  }, [nodes, records, sessions, files, worktree, conversation])
  return <SimpleChangesContext value={value}>{children}</SimpleChangesContext>
}

/**
 * The canvas, chat and dock while terminals run. Hidden panels collapse rather than unmount,
 * so the canvas stays put and their tabs keep their state.
 */
function NavigationView() {
  const group = useGroupRef()
  const simple = useStore((s) => s.chatMode)
  const scopeKey = useStore((s) => simpleKey(s.project?.id, s.activeTask))
  const chatKey = useStore((s) => simpleKey(s.project?.id, LEAD_HOME_TASK))
  const diff = useSimpleUi((s) => s.worktrees[scopeKey]?.diff)
  const changes = useSimpleUi((s) => simple && !!s.worktrees[scopeKey]?.changes)
  const agents = useSimpleUi((s) => agentsShown(s.worktrees[scopeKey], simple))
  useMapActivityFeedback()
  const chatReveal = useStore((s) =>
    s.chatReveal?.projectId === s.project?.id && s.chatReveal?.task === s.activeTask
      ? s.chatReveal
      : null,
  )
  const clearChatReveal = useStore((s) => s.clearChatReveal)
  // Chat can't be hidden in Chat mode: it opens with the mode, and a drag (or a restored layout)
  // that shuts it opens it again.
  const reopenChat = useRef(() => {})
  const chatPanel = useCollapsed(
    CHAT_PANEL,
    simple,
    chatReveal,
    () => reopenChat.current(),
    CHAT_OPEN_SIZES,
    {
      group,
      panel: CANVAS_PANEL,
      defaultSize: CHAT_DEFAULT_SIZE,
      minSize: CHAT_MIN_WIDTH,
      maxSize: CHAT_MAX_WIDTH,
    },
    { onReveal: clearChatReveal, glide: true },
  )
  // A drag that shuts Chat reopens it once the pointer is released, so it never fights the drag,
  // and Chat stays mounted meanwhile so its open dialogs and menus survive.
  const pointerDown = useRef(false)
  const awaitingRelease = useRef(false)
  const [heldShut, setHeldShut] = useState(false)
  useEffect(() => {
    const down = () => (pointerDown.current = true)
    const up = () => (pointerDown.current = false)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    window.addEventListener('pointercancel', up, true)
    return () => {
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      window.removeEventListener('pointercancel', up, true)
    }
  }, [])
  useEffect(() => {
    reopenChat.current = () => {
      // Leaving Chat mode while the pointer was held shuts the panel for good.
      if (!simple) return
      if (!pointerDown.current) return chatPanel.expand()
      if (awaitingRelease.current) return
      awaitingRelease.current = true
      setHeldShut(true)
      const release = () => {
        window.removeEventListener('pointerup', release)
        window.removeEventListener('pointercancel', release)
        awaitingRelease.current = false
        setHeldShut(false)
        reopenChat.current()
      }
      window.addEventListener('pointerup', release)
      window.addEventListener('pointercancel', release)
    }
  })
  // Chat, Changes and Agents need the shared reader while visible.
  const reading = simple && (!chatPanel.collapsed || changes || agents)
  useEffect(() => {
    useChatReading.setState({ reading })
    return () => useChatReading.setState({ reading: false })
  }, [reading])
  const reader = useContext(WorktreeReaderContext)!
  const storyBoard = useStore((s) => s.storyBoard)
  const covered = storyBoard || changes || agents
  const openAgentTerminal = (record: SessionRecord) => {
    const s = useStore.getState()
    if (simple) {
      // Chat's drawer belongs to the project's one conversation, wherever the focus is.
      pinChatTerminal(
        simpleKey(s.project?.id, LEAD_HOME_TASK),
        record.id,
        s.sessions[record.id]?.generation,
      )
      if (chatPanel.collapsed) chatPanel.expand()
      return
    }
    // Navigation shows no terminals: the agent opens in its role's view.
    revealTerminal({ sid: record.id, componentId: record.metadata.componentId })
  }
  // The dock holds extension views only, in Navigation and Chat alike.
  const dock = useExtensionViews('dock').views.length > 0
  const dockPanel = useCollapsed('App-pane-4', dock, undefined, undefined, undefined, undefined, {
    glide: true,
  })
  return (
    <SimpleChanges simple={reading} reader={reader}>
      <SimpleWorktreeContext value={reader.scope}>
        <PersistedGroup
          layoutId={simple ? CHAT_LAYOUT : NAVIGATION_LAYOUT}
          group={group}
          orientation="horizontal"
          className="workspace"
        >
          <Panel id={CANVAS_PANEL} defaultSize={simple ? '65%' : '100%'}>
            <PersistedGroup layoutId="App-2" orientation="vertical">
              <Panel id="App-pane-3" defaultSize="58" minSize="20">
                <div className="simple-canvas">
                  <div
                    className={`navigation-map ${covered ? 'story-map-hidden' : ''}`}
                    aria-hidden={covered}
                    inert={covered}
                  >
                    <Canvas covered={covered} />
                  </div>
                  {storyBoard && !changes && !agents && <StoryBoard />}
                  {agents && <AgentCanvas key={scopeKey} onOpenTerminal={openAgentTerminal} />}
                  {changes && <SimpleDiff scopeKey={scopeKey} selection={diff} reader={reader} />}
                </div>
              </Panel>
              <Separator
                className={`separator horizontal ${dock ? '' : 'hidden'}`}
                disabled={!dock}
              />
              <Panel id="App-pane-4" defaultSize="42" minSize="10" {...dockPanel.props}>
                {/* Mounted while collapsed too: it glides shut with its contents, and reopening
                    keeps its tab and views. */}
                {dock && <ExtensionDock />}
              </Panel>
            </PersistedGroup>
          </Panel>
          <Separator className={`separator ${simple ? '' : 'hidden'}`} disabled={!simple} />
          <Panel
            id={CHAT_PANEL}
            defaultSize={`${CHAT_DEFAULT_SIZE}%`}
            minSize={CHAT_MIN_WIDTH}
            maxSize={CHAT_MAX_WIDTH}
            {...chatPanel.props}
          >
            {simple && (!chatPanel.collapsed || heldShut) && (
              // One conversation per project: moving the worktree focus never remounts it.
              <ChatMode key={chatKey} reader={reader} />
            )}
          </Panel>
        </PersistedGroup>
      </SimpleWorktreeContext>
    </SimpleChanges>
  )
}

/**
 * Reads the active worktree's artifacts once, while Chat, the Plan or Review view or the Auto
 * panel shows them, for all of them (`useStageModel`).
 */
function WorktreeReader({ children }: { children: ReactNode }) {
  const chat = useChatReading((s) => s.reading)
  const views = useStore(
    (s) => (!s.chatMode && (s.view === 'plan' || s.view === 'review')) || s.utilityPanel === 'auto',
  )
  // Only Chat lists changes; the views need the stage artifacts alone.
  const reader = useSimpleData(chat || views, chat)
  return <WorktreeReaderContext value={reader}>{children}</WorktreeReaderContext>
}

function AppWorkspace() {
  useEffect(() => watchProviderRuns(), [])
  useEffect(() => watchTeamAutoResume(), [])
  const view = useStore((s) => s.view)
  const simple = useStore((s) => s.chatMode)
  const setupScope = useStore((s) => `${s.project?.id}/${s.activeTask}`)
  const projectId = useStore((s) => s.project?.id)
  const restoring = useStore((s) => s.restoring)
  const inspector = useStore(showsInspector)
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
      stopLimits()
      stopPower()
      stopWake()
      stopQueues()
      stopNotifications()
      stopUsage()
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
  // One set of actions serves the search, the rail and the native menus.
  const actions = useWorkspaceActions()
  useNativeMenus(actions)

  return (
    <div className="app">
      <Toolbar actions={actions} />
      <NavigationDialogs settingsOnly />
      <MapMaintenanceReview />
      <DependencyDialog />
      <ExtensionsPanel />
      <NewTaskDialog />
      <div className="workspace-body">
        <WorkspaceRail />
        <main className="workspace-main">
          <FileEditor
            sidebar={{
              content: <Inspector />,
              shown: !restoring && (simple || view === 'navigation') && inspector,
              onClose: closeInspector,
            }}
          >
            <RecoveryBanners />
            {!restoring && <WorktreeSetupStatus key={setupScope} notice />}
            {!restoring && (simple || view === 'navigation') && (
              <div className="navigation-shell">
                <NavigationView key={projectId} />
              </div>
            )}
            {restoring ? (
              <div className="hint">Restoring workspace…</div>
            ) : !simple && view === 'plan' ? (
              <PlanView key={projectId} />
            ) : !simple && view === 'implementation' ? (
              <ImplementationView key={projectId} />
            ) : !simple && view === 'review' ? (
              <ReviewView key={projectId} />
            ) : null}
          </FileEditor>
        </main>
      </div>
      <footer className="workspace-footer">
        <WorkspaceContext actions={actions} />
        <NotificationCenter />
      </footer>
      <TutorialDialog />
      <HintBubble />
    </div>
  )
}

export default function App() {
  return (
    <ReactFlowProvider>
      <WorktreeReader>
        <AppWorkspace />
      </WorktreeReader>
      <MergeCleanupDialog />
    </ReactFlowProvider>
  )
}
