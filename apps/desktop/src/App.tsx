import { isMainWindow } from './lib/mainWindow'
import { useShallow } from 'zustand/react/shallow'
import ErrorBoundary from './components/ErrorBoundary'
import { closeDependencies } from './lib/dependencies'
import { closeMapReview } from './lib/maintenance'
import { cancelNewTask } from './lib/tasks'
import WorktreeSetupStatus from './components/tasks/WorktreeSetupStatus'
import StoryBoard from './components/stories/StoryBoard'
import {
  SimpleChangesContext,
  SimpleWorktreeContext,
  type SimpleChanges as Changes,
} from './components/stories/simpleChanges'
import { newestWrite } from './lib/activity'
import { relatedSession } from './lib/simple'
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
import PersistedGroup from './components/PersistedGroup'
import NavigationDialogs from './components/NavigationDialogs'
import TutorialDialog from './components/TutorialDialog'
import HintBubble from './components/HintBubble'
import FileEditor from './components/FileEditor'
import MapMaintenanceReview from './components/MapMaintenanceReview'
import DependencyDialog from './components/DependencyDialog'
import ExtensionsPanel from './components/ExtensionsPanel'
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
import UpdateNotice from './components/UpdateNotice'
import { useWorkspaceActions } from './lib/workspaceActions'
import { useNativeMenus } from './lib/nativeMenus'
import { useStore } from './store'
import type { SessionRecord } from './types'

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
  // newestWrite returns the listed file itself, so unchanged writes compare by reference.
  const bySession = useShallow((changes: Changes) => changes.bySession)(value)
  const newest = value.newest
  const stable = useMemo(() => ({ files, newest, bySession }), [files, newest, bySession])
  return <SimpleChangesContext value={stable}>{children}</SimpleChangesContext>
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
                    <ErrorBoundary name="Canvas" resetKey={scopeKey}>
                      <Canvas covered={covered} />
                    </ErrorBoundary>
                  </div>
                  {storyBoard && !changes && !agents && (
                    <ErrorBoundary name="Story board" resetKey={scopeKey}>
                      <StoryBoard />
                    </ErrorBoundary>
                  )}
                  {agents && (
                    <ErrorBoundary name="Agents" resetKey={scopeKey}>
                      <AgentCanvas key={scopeKey} onOpenTerminal={openAgentTerminal} />
                    </ErrorBoundary>
                  )}
                  {changes && (
                    <ErrorBoundary name="Changes" resetKey={scopeKey}>
                      <SimpleDiff scopeKey={scopeKey} selection={diff} reader={reader} />
                    </ErrorBoundary>
                  )}
                </div>
              </Panel>
              <Separator
                className={`separator horizontal ${dock ? '' : 'hidden'}`}
                disabled={!dock}
              />
              <Panel id="App-pane-4" defaultSize="42" minSize="10" {...dockPanel.props}>
                {/* Mounted while collapsed too: it glides shut with its contents, and reopening
                    keeps its tab and views. */}
                {dock && (
                  <ErrorBoundary name="Extension dock" resetKey={scopeKey}>
                    <ExtensionDock />
                  </ErrorBoundary>
                )}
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
              <ErrorBoundary name="Chat" resetKey={scopeKey}>
                <ChatMode key={chatKey} reader={reader} />
              </ErrorBoundary>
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
  const view = useStore((s) => s.view)
  const simple = useStore((s) => s.chatMode)
  const setupScope = useStore((s) => `${s.project?.id}/${s.activeTask}`)
  const projectId = useStore((s) => s.project?.id)
  const restoring = useStore((s) => s.restoring)
  const inspector = useStore(showsInspector)
  // One set of actions serves the search, the rail and the native menus.
  const actions = useWorkspaceActions()
  useNativeMenus(actions)

  return (
    <div className="app">
      <Toolbar actions={actions} />
      <ErrorBoundary name="Navigation dialogs" variant="floating" resetKey={setupScope}>
        <NavigationDialogs />
      </ErrorBoundary>
      <ErrorBoundary
        name="Map maintenance"
        variant="floating"
        onClose={closeMapReview}
        resetKey={setupScope}
      >
        <MapMaintenanceReview />
      </ErrorBoundary>
      <ErrorBoundary
        name="Dependencies"
        variant="floating"
        onClose={() => {
          if (projectId) closeDependencies(projectId)
        }}
        resetKey={setupScope}
      >
        <DependencyDialog />
      </ErrorBoundary>
      <ErrorBoundary
        name="Extensions"
        variant="floating"
        onClose={() => useStore.getState().setExtensionsPanelOpen(false)}
        resetKey={setupScope}
      >
        <ExtensionsPanel />
      </ErrorBoundary>
      <ErrorBoundary
        name="New task"
        variant="floating"
        onClose={cancelNewTask}
        resetKey={setupScope}
      >
        <NewTaskDialog />
      </ErrorBoundary>
      <div className="workspace-body">
        <ErrorBoundary name="Workspace rail" resetKey={setupScope}>
          <WorkspaceRail />
        </ErrorBoundary>
        <main className="workspace-main">
          <ErrorBoundary name="File editor" resetKey={setupScope}>
            <FileEditor
              sidebar={{
                content: (
                  <ErrorBoundary name="Inspector" resetKey={setupScope}>
                    <Inspector />
                  </ErrorBoundary>
                ),
                shown: !restoring && (simple || view === 'navigation') && inspector,
                onClose: closeInspector,
              }}
            >
              <ErrorBoundary name="Recovery" variant="floating" resetKey={setupScope}>
                <RecoveryBanners />
              </ErrorBoundary>
              {!restoring && (
                <ErrorBoundary name="Worktree setup" variant="floating" resetKey={setupScope}>
                  <WorktreeSetupStatus key={setupScope} notice />
                </ErrorBoundary>
              )}
              {!restoring && (simple || view === 'navigation') && (
                <div className="navigation-shell">
                  <ErrorBoundary name="Navigation" resetKey={setupScope}>
                    <NavigationView key={projectId} />
                  </ErrorBoundary>
                </div>
              )}
              {restoring ? (
                <div className="hint">Restoring workspace…</div>
              ) : !simple && view === 'plan' ? (
                <ErrorBoundary key={view} name="Plan" resetKey={setupScope}>
                  <PlanView key={projectId} />
                </ErrorBoundary>
              ) : !simple && view === 'implementation' ? (
                <ErrorBoundary key={view} name="Build" resetKey={setupScope}>
                  <ImplementationView key={projectId} />
                </ErrorBoundary>
              ) : !simple && view === 'review' ? (
                <ErrorBoundary key={view} name="Review" resetKey={setupScope}>
                  <ReviewView key={projectId} />
                </ErrorBoundary>
              ) : null}
            </FileEditor>
          </ErrorBoundary>
        </main>
      </div>
      <footer className="workspace-footer">
        <ErrorBoundary name="Workspace context" resetKey={setupScope}>
          <WorkspaceContext actions={actions} />
        </ErrorBoundary>
        <ErrorBoundary name="Updates" resetKey={setupScope}>
          {isMainWindow() && <UpdateNotice />}
        </ErrorBoundary>
        <ErrorBoundary name="Notifications" resetKey={setupScope}>
          <NotificationCenter />
        </ErrorBoundary>
      </footer>
      <ErrorBoundary name="Tutorial" variant="floating" resetKey={setupScope}>
        <TutorialDialog />
      </ErrorBoundary>
      <ErrorBoundary name="Hints" variant="floating" resetKey={setupScope}>
        <HintBubble />
      </ErrorBoundary>
    </div>
  )
}

export default function App() {
  return (
    <ReactFlowProvider>
      <WorktreeReader>
        <AppWorkspace />
      </WorktreeReader>
    </ReactFlowProvider>
  )
}
