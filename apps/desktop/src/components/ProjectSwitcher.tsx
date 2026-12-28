import { isMainWindow, MAIN_WINDOW_LABEL } from '../lib/mainWindow'
import { showProject, PROJECTS_EVENT } from '../lib/projectWindows'
import { windowsProjects, type WindowProject } from '../lib/ipc'
import { listen } from '@tauri-apps/api/event'
import { useState, useEffect, useContext } from 'react'
import { CloseMenu } from './menuContext'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import { closeProjectTab } from '../lib/project'
import { runningInProject } from '../lib/sessionList'
import RunningTag from './RunningTag'

/** Open projects in the footer popover. */
export default function ProjectSwitcher() {
  const close = useContext(CloseMenu)
  const activate = (id: string) => {
    close()
    void showProject(id)
  }
  const [remote, setRemote] = useState<WindowProject[]>([])
  useEffect(() => {
    const refresh = () => void windowsProjects().then(setRemote)
    const stop = listen(PROJECTS_EVENT, refresh)
    refresh()
    return () => void stop.then((f) => f())
  }, [])

  const order = useStore((s) => s.projectOrder)
  const projects = useStore((s) => s.projects)
  const elsewhere = remote.filter((p) => !projects[p.id])
  const activeId = useStore((s) => s.activeProjectId)
  // Counted in the selector, so live session updates re-render only when a count changes.
  const running = useStore(
    useShallow((s) =>
      s.projectOrder.map((id) => runningInProject(s.sessionRecords, s.sessions, id)),
    ),
  )
  return (
    <div className="project-list" aria-label="Open projects">
      {order.map((id, i) => {
        const entry = projects[id]
        if (!entry) return null
        const needsAttention =
          entry.conflict || ['error', 'conflict'].includes(entry.mapSave?.status ?? '')
        return (
          <div
            className={`panel-list-row ${activeId === id ? 'active' : ''}`}
            key={id}
            onClick={(e) => {
              if ((e.target as Element).closest('button, a, input, textarea, select')) return
              if (window.getSelection()?.toString()) return
              activate(id)
            }}
          >
            <button
              className="grow"
              aria-pressed={activeId === id}
              title={entry.root}
              onClick={() => activate(id)}
            >
              <span className="project-name">{entry.name}</span>
              {entry.unavailable && <span className="worktree-tag bad">Unavailable</span>}
            </button>
            {isMainWindow() && !entry.unavailable && (
              <button
                className="panel-row-actions"
                title="Open in new window"
                aria-label={'Open ' + entry.name + ' in new window'}
                onClick={() => {
                  close()
                  void showProject(id, true)
                }}
              >
                ↗
              </button>
            )}
            <button
              className="panel-row-actions"
              aria-label={`Close ${entry.name}`}
              title="Close project"
              onClick={() => void closeProjectTab(id)}
            >
              ×
            </button>
            {(needsAttention || running[i] > 0) && (
              <div className="project-status">
                {needsAttention && (
                  <span
                    className="worktree-tag bad"
                    title={entry.mapSave?.error ?? 'Map needs attention'}
                  >
                    Needs attention
                  </span>
                )}
                <RunningTag count={running[i]} />
              </div>
            )}
          </div>
        )
      })}
      {elsewhere.map((p) => (
        <div key={p.id} className="panel-list-row">
          <button className="grow" title={p.root} onClick={() => activate(p.id)}>
            {p.name} {p.unavailable && <span className="worktree-tag bad">Unavailable</span>}
            <span className="worktree-tag">
              {p.owner === MAIN_WINDOW_LABEL ? 'Main window' : 'Own window'}
            </span>
          </button>
          {p.owner === MAIN_WINDOW_LABEL && !p.unavailable && (
            <button
              className="panel-row-actions"
              title="Open in new window"
              aria-label={'Open ' + p.name + ' in new window'}
              onClick={() => {
                close()
                void showProject(p.id, true)
              }}
            >
              ↗
            </button>
          )}
        </div>
      ))}
      {!elsewhere.length && !order.length && <p className="panel-empty">No open projects.</p>}
    </div>
  )
}
