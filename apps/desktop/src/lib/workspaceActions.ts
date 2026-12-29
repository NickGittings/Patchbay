import { isMainWindow } from './mainWindow'
import { useEffect } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useReactFlow } from '@xyflow/react'
import { useStore } from '../store'
import {
  closeProjectTab,
  saveCurrentProject,
  useAddFolder,
  useOpenProject,
  useRescanProject,
} from './project'
import { configureEditor, showFileSearch, showNavigationCanvas } from './navigation'
import { mapEditsBlocked } from './mapSave'
import { offerDependencies } from './dependencies'
import { arrangeNow } from './arrange'
import { exportSettings, importSettings } from './settingsBackup'
import { railViews, selectPanel, selectRailView, useRail } from './rail'
import { goToPreviousPlace, PLACE_SWITCH_SHORTCUT } from './recentPlaces'
import { openTutorial } from './onboarding'

export interface WorkspaceAction {
  id: string
  title: string
  group: 'project' | 'settings' | 'workspace'
  enabled: boolean
  run: () => unknown
}
export function useWorkspaceActions(): WorkspaceAction[] {
  const s = useStore(
    useShallow((state) => ({
      project: state.project,
      hasProjects: state.projectOrder.length > 0 || state.remoteProjects.length > 0,
      chatMode: state.chatMode,
      view: state.view,
      nodeCount: state.nodes.length,
      entry: state.projects[state.activeProjectId ?? ''],
    })),
  )
  const open = useOpenProject()
  useEffect(() => {
    if (!isMainWindow()) return
    const stop = import('./projectWindows').then((m) => m.followOpen(open))
    return () => void stop.then((f) => f())
  }, [open])
  const rescan = useRescanProject()
  const add = useAddFolder()
  const flow = useReactFlow()
  const entry = s.entry
  const available = !!s.project && !entry?.unavailable
  const editable = available && !mapEditsBlocked(entry)
  const setting = (settings: string) => () => useRail.setState({ settings })
  return [
    { id: 'open', title: 'Open folder…', group: 'project', enabled: true, run: open },
    {
      id: 'open-window',
      title: 'Open project in new window',
      group: 'project',
      enabled: available && isMainWindow(),
      run: async () =>
        s.project && (await import('./projectWindows')).showProject(s.project.id, true),
    },
    {
      id: 'save',
      title:
        entry?.fingerprint === 'absent' ? 'Create map configuration' : 'Save map configuration now',
      group: 'project',
      // Saving again mid-write waits for it, then flushes newer edits.
      enabled: editable,
      run: saveCurrentProject,
    },
    { id: 'rescan', title: 'Rescan project', group: 'project', enabled: available, run: rescan },
    {
      id: 'detect-dependencies',
      title: 'Detect dependencies…',
      group: 'project',
      enabled: editable,
      run: () => {
        if (s.project) offerDependencies(s.project.id)
      },
    },
    {
      id: 'arrange-map',
      title: 'Arrange map',
      group: 'project',
      enabled: editable && s.nodeCount > 1,
      run: () => {
        if (s.project) arrangeNow(s.project.id)
      },
    },
    { id: 'add-folder', title: 'Add repo…', group: 'project', enabled: editable, run: add },
    {
      id: 'new-component',
      title: 'New component',
      group: 'project',
      enabled: editable && s.view === 'navigation' && !s.chatMode,
      run: () =>
        useStore
          .getState()
          .addComponent(
            flow.screenToFlowPosition({ x: window.innerWidth / 2.5, y: window.innerHeight / 3 }),
          ),
    },
    {
      id: 'close',
      title: 'Close project',
      group: 'project',
      enabled: !!s.project,
      run: () => s.project && closeProjectTab(s.project.id),
    },
    {
      id: 'editor',
      title: 'Preferred editor…',
      group: 'settings',
      enabled: true,
      run: () => configureEditor(),
    },
    {
      id: 'extensions',
      title: 'Extensions',
      group: 'settings',
      enabled: true,
      run: () => useStore.getState().setExtensionsPanelOpen(true),
    },
    {
      id: 'integrations',
      title: 'Agent providers',
      group: 'settings',
      enabled: true,
      run: setting('integrations'),
    },
    {
      id: 'profiles',
      title: 'Agent profiles…',
      group: 'settings',
      enabled: true,
      run: setting('profiles'),
    },
    {
      id: 'local-models',
      title: 'Local models and presets…',
      group: 'settings',
      enabled: true,
      run: setting('local-models'),
    },
    {
      id: 'roles',
      title: 'Agent roles',
      group: 'settings',
      enabled: true,
      run: setting('roles'),
    },
    {
      id: 'appearance',
      title: 'Appearance and theme…',
      group: 'settings',
      enabled: true,
      run: setting('appearance'),
    },
    {
      id: 'auto',
      title: 'Auto',
      group: 'settings',
      enabled: true,
      run: setting('auto'),
    },
    {
      id: 'notifications',
      title: 'Notifications',
      group: 'settings',
      enabled: true,
      run: setting('notifications'),
    },
    {
      id: 'history',
      title: 'Chat and run history…',
      group: 'settings',
      enabled: true,
      run: setting('history'),
    },
    {
      id: 'updates',
      title: 'Updates…',
      group: 'settings',
      enabled: true,
      run: setting('updates'),
    },
    {
      id: 'tutorial',
      title: 'Tutorial and shortcuts…',
      group: 'settings',
      enabled: true,
      run: () => openTutorial(),
    },
    {
      id: 'settings-export',
      title: 'Export settings…',
      group: 'settings',
      enabled: true,
      run: exportSettings,
    },
    {
      id: 'settings-import',
      title: 'Import settings…',
      group: 'settings',
      enabled: true,
      run: importSettings,
    },
    {
      id: 'story-board',
      title: 'Toggle story board',
      group: 'workspace',
      enabled: available,
      run: () => showNavigationCanvas(!useStore.getState().storyBoard),
    },
    { id: 'files', title: 'Search files…', group: 'workspace', enabled: true, run: showFileSearch },
    {
      id: 'previous-place',
      title: `Switch to previous project or worktree (${PLACE_SWITCH_SHORTCUT})`,
      group: 'workspace',
      enabled: s.hasProjects,
      run: goToPreviousPlace,
    },
    ...railViews.map((v): WorkspaceAction => ({
      id: v.id,
      title: `View: ${v.label}`,
      group: 'workspace',
      enabled: available,
      run: () => selectRailView(v.id),
    })),
    {
      id: 'chat',
      title: 'Toggle Chat mode',
      group: 'workspace',
      enabled: available,
      run: () => useStore.getState().setChatMode(!useStore.getState().chatMode),
    },
    ...(['project', 'worktree', 'git', 'auto', 'stack', 'sessions', 'usage'] as const).map(
      (panel): WorkspaceAction => ({
        id: `panel-${panel}`,
        title: `Open ${panel === 'auto' ? 'Auto mode' : panel === 'git' ? 'Git' : panel} panel`,
        group: 'workspace',
        enabled: available || panel === 'project' || panel === 'sessions' || panel === 'usage',
        run: () => selectPanel(panel),
      }),
    ),
  ]
}
export function runWorkspaceAction(action: WorkspaceAction | undefined) {
  if (action?.enabled)
    void Promise.resolve()
      .then(action.run)
      .catch((e) => useStore.getState().setMessage(String(e), undefined, undefined, 'error'))
}
