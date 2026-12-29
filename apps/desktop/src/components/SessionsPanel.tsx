import { useChatTeams } from '../lib/chatTeams'
import { isUnknownProtection } from '../lib/sessionProtection'
import { settledSessions } from '../lib/settledSessions'
import { plannerChatTask, MAIN_PLANNING_TASK, PROJECT_DRAFT } from '../types'
import { createPortal } from 'react-dom'
import { useEffect, useMemo, useRef, useState, type KeyboardEventHandler } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { projectStateOf, useStore } from '../store'
import {
  sessionConversation,
  sessionHistory,
  sessionResume,
  terminalStop,
  sessionsStopAll,
  taskList,
} from '../lib/ipc'
import {
  closeSession,
  finishedProtection,
  forgetFinished,
  hydrateSession,
  reconcileSessions,
  startTerminal,
} from '../lib/sessions'
import { ago } from '../lib/review'
import { useChatIdentity } from '../lib/chatIdentity'
import { setStopSessionsOnQuit, stopSessionsOnQuitEnabled } from '../lib/quitSettings'
import { useClockTick } from '../lib/clock'
import {
  DEFAULT_SESSION_LIST_OPTIONS,
  groupByProject,
  groupByWorktree,
  sessionLive,
  sessionRole,
  subject,
  type ProjectSessionChoices,
  type SessionFilter,
  type SessionListOptions,
  type SessionSort,
} from '../lib/sessionList'
import { sessionView, type SessionRecord, type Task } from '../types'
import { revealTerminal } from '../lib/attention'
import { openSession } from '../lib/sessionNavigation'
import Menu, { MenuItem, MenuSeparator } from './Menu'
import TerminalPane from './TerminalPane'
import TerminalControl from './TerminalControl'
import { confirmAction } from '../lib/confirm'
import { launchFailure, warnAfterResume } from '../lib/reservedWorktree'

const EMPTY: Record<SessionFilter, string> = {
  all: 'No sessions',
  running: 'No running sessions',
  closed: 'No closed sessions',
}
/** Worktree counts follow the filter, so they never read as the worktree's whole history. */
const COUNTED: Record<SessionFilter, string> = { all: '', running: 'running ', closed: 'closed ' }

/** A relative time that re-renders on the shared clock only while it is on screen. */
function Ago({ ms }: { ms: number }) {
  useClockTick()
  const date = new Date(ms)
  return (
    <time dateTime={date.toISOString()} title={date.toLocaleString()}>
      {ago(ms)}
    </time>
  )
}

function SessionTitle({ record }: { record: SessionRecord }) {
  const { metadata } = record
  const identity = useChatIdentity(record)
  // A quick task shares the Sub-builder scope; only its job tells them apart.
  const { role, tone } =
    identity.roleKey === 'task'
      ? { role: identity.role, tone: 'task' as const }
      : sessionRole(metadata)
  const label = subject(metadata)
  return (
    <strong className="session-title">
      <span className={`session-role ${tone}`}>{role}</span>{' '}
      <span>
        {label && `${label} · `}
        <span className="session-name">{metadata.name}</span>
        {metadata.model && ` · ${metadata.model}`}
      </span>
    </strong>
  )
}

interface SessionListProps {
  choices: ProjectSessionChoices
  choose: (projectId: string, patch: Partial<SessionListOptions>) => void
  connected: boolean
  busy: boolean
  perform: (action: () => Promise<unknown>) => Promise<void>
  onSelect: (record: SessionRecord, live: boolean) => Promise<void>
  closing: ReadonlySet<string>
  onForgotten: (id: string) => void
  onClose: (record: SessionRecord) => void
  onReveal: (record: SessionRecord) => void
  onConversation: (conversation: { id: string; value: string }) => void
}

/** Mounted only while the panel is open; subscriptions and legacy lookups stop on close. */
function SessionList({
  choices,
  choose,
  connected,
  busy,
  perform,
  onSelect,
  closing,
  onForgotten,
  onClose,
  onReveal,
  onConversation,
}: SessionListProps) {
  useChatTeams()
  useStore((s) => s.drivenElsewhere)
  const activeSession = useStore((s) => s.activeSession)
  const records = useStore((s) => s.sessionRecords)
  const remote = useStore((s) => s.remoteProjects)
  const protections: Record<string, string> = useStore(
    useShallow((s) => {
      const out: Record<string, string> = {}
      for (const r of records) {
        if (sessionLive(r)) continue
        const p = finishedProtection(r, s)
        if (p) out[r.id] = `${p.kind}\0${p.reason}`
      }
      return out
    }),
  )
  const groups = useMemo(() => groupByProject(records), [records])
  const projectTasks: Record<string, Task[] | undefined> = useStore(
    useShallow((s) =>
      Object.fromEntries(
        groups.map(({ projectId }) => [projectId, projectStateOf(projectId, s)?.tasks]),
      ),
    ),
  )
  const [loadedTasks, setLoadedTasks] = useState<Record<string, Task[]>>({})
  // New records carry their own title. Only older records need a read-only Tauri lookup.
  const legacyIds = groups
    .filter(
      ({ projectId, records }) =>
        projectTasks[projectId] !== undefined &&
        records.some(
          ({ metadata }) =>
            metadata.task &&
            metadata.task !== MAIN_PLANNING_TASK &&
            metadata.task !== PROJECT_DRAFT &&
            !metadata.taskTitle &&
            !projectTasks[projectId]?.some((t) => t.id === metadata.task),
        ),
    )
    .map(({ projectId }) => projectId)
    .sort()
    .join('\n')
  useEffect(() => {
    let cancelled = false
    if (legacyIds)
      for (const id of legacyIds.split('\n')) {
        void taskList(id)
          .then((tasks) => {
            if (!cancelled) setLoadedTasks((current) => ({ ...current, [id]: tasks }))
          })
          .catch(() => {})
      }
    return () => {
      cancelled = true
    }
  }, [legacyIds])
  return (
    <>
      {!records.length && <p className="panel-empty">No retained sessions.</p>}
      <div className="panel-section-head">
        {' '}
        <label>
          Show{' '}
          <select
            aria-label={'Filter sessions'}
            value={
              connected
                ? (choices[groups[0]?.projectId] ?? DEFAULT_SESSION_LIST_OPTIONS).filter
                : 'all'
            }
            disabled={!connected}
            onChange={(e) =>
              groups.forEach((g) =>
                choose(g.projectId, { filter: e.target.value as SessionFilter }),
              )
            }
          >
            <option value="all">All</option>
            <option value="running">Running</option>
            <option value="closed">Closed</option>
          </select>
        </label>
        <label>
          Sort{' '}
          <select
            aria-label={'Sort sessions'}
            value={(choices[groups[0]?.projectId] ?? DEFAULT_SESSION_LIST_OPTIONS).sort}
            onChange={(e) =>
              groups.forEach((g) => choose(g.projectId, { sort: e.target.value as SessionSort }))
            }
          >
            <option value="latest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </select>
        </label>
      </div>
      <div className="session-list">
        {groups.map(({ projectId, projectName, records: group }) => {
          const chosen = choices[groups[0]?.projectId] ?? DEFAULT_SESSION_LIST_OPTIONS
          // Running state is unknown while disconnected, so the filter shows everything.
          const options = connected ? chosen : { ...chosen, filter: 'all' as const }
          const visible = groupByWorktree(group, options, [
            ...(loadedTasks[projectId] ?? []),
            ...(projectTasks[projectId] ?? []),
          ])
          return (
            <section key={projectId}>
              <div className="row session-group-heading">
                <h3>{projectName}</h3>
                <span className="spacer" />
              </div>
              {!visible.length && <p className="hint">{EMPTY[options.filter]}</p>}
              {visible.map((worktree) => (
                <section
                  className="session-worktree"
                  key={worktree.task === null ? 'main' : `task:${worktree.task}`}
                >
                  <div className="session-worktree-heading">
                    <div className="session-worktree-label">
                      <div className="row">
                        <h4 title={worktree.path}>{worktree.title}</h4>
                        {worktree.branch && (
                          <span className="session-worktree-branch mono">{worktree.branch}</span>
                        )}
                        <span className="session-worktree-count count">
                          {worktree.rows.length} {COUNTED[options.filter]}
                          {worktree.rows.length === 1 ? 'session' : 'sessions'}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="session-worktree-rows">
                    {worktree.rows.map(({ record: r, time }) => {
                      const live = sessionLive(r)
                      const encoded = live ? undefined : protections[r.id]
                      const split = encoded?.indexOf('\0') ?? -1
                      const protection =
                        encoded && split >= 0
                          ? { kind: encoded.slice(0, split), reason: encoded.slice(split + 1) }
                          : undefined
                      const unknownProtection =
                        protection && isUnknownProtection(protection) ? protection : undefined
                      const reason = unknownProtection ? undefined : protection?.reason
                      // Recorded but not spawned yet: there is no terminal to open.
                      const starting = live && !r.snapshot
                      const review = sessionView(r.metadata.componentId) === 'review'
                      const unavailable = !connected || busy || closing.has(r.id)
                      // Review sessions are reopened in Review rather than started again.
                      const reopen = {
                        label: review ? 'Show in Review' : 'Start new',
                        // Both need the project open: Review reveals in the active project.
                        disabled:
                          unavailable ||
                          (projectTasks[projectId] === undefined && !remote.includes(projectId)),
                        onClick: () =>
                          void perform(async () => {
                            if (remote.includes(projectId)) {
                              await (
                                await import('../lib/projectWindows')
                              ).showRemoteSession(projectId, r.id, true)
                              return
                            }
                            useStore.getState().activateProject(r.metadata.projectId)
                            if (review) {
                              onReveal(r)
                              return
                            }
                            await startTerminal(
                              r.metadata.componentId,
                              r.metadata.terminalId,
                              plannerChatTask(r.metadata.task),
                              r.metadata.projectId,
                            )
                          }),
                      }
                      // The row itself opens the terminal; × ends it, and the menu holds the rest.
                      return (
                        <div
                          className="session-row panel-list-row"
                          data-closing={closing.has(r.id) || undefined}
                          key={r.id}
                          title={r.spec.cwd}
                        >
                          <button
                            className="session-open"
                            aria-current={activeSession === r.id || undefined}
                            title={`${live ? 'Go to terminal' : 'View output'} · ${r.spec.cwd}`}
                            disabled={unavailable || starting}
                            onClick={() => void perform(() => onSelect(r, live))}
                          >
                            <span
                              className={`status-dot health-${live ? 'running' : 'idle'}`}
                              title={
                                !connected
                                  ? 'Disconnected'
                                  : starting
                                    ? 'Starting'
                                    : live
                                      ? 'Running'
                                      : r.interrupted
                                        ? 'Interrupted'
                                        : 'Ended'
                              }
                            />
                            <SessionTitle record={r} />
                            <small>{time !== undefined && <Ago ms={time} />}</small>
                          </button>
                          {live && (
                            <button
                              className="session-close"
                              aria-label={`Close ${r.metadata.name}`}
                              title="Stop and remove this terminal"
                              // Not `busy`: several can be closed in a row while others stop.
                              disabled={!connected || closing.has(r.id)}
                              onClick={() => onClose(r)}
                            >
                              ×
                            </button>
                          )}
                          <Menu
                            label="⋯"
                            title="More session actions"
                            triggerLabel={`More actions for ${r.metadata.name}`}
                            caret={false}
                            portal
                            align="right"
                            className="session-menu"
                            listClassName="session-menu-list"
                          >
                            {live && (
                              <MenuItem
                                disabled={unavailable}
                                onClick={async () => {
                                  if (
                                    await confirmAction({
                                      title: `Stop ${r.metadata.name}`,
                                      message: `Stop ${r.metadata.name}? Its running work ends.`,
                                      detail: 'Its output and history are kept.',
                                      confirmLabel: 'Stop session',
                                    })
                                  )
                                    void perform(() => terminalStop(r.id))
                                }}
                              >
                                Stop
                              </MenuItem>
                            )}
                            {!live && r.metadata.adapter && !r.handedTo && (
                              <MenuItem
                                disabled={unavailable}
                                onClick={() =>
                                  void perform(async () => {
                                    await sessionResume(r.id, undefined, true).catch((e) => {
                                      throw launchFailure(e)
                                    })
                                    void warnAfterResume(r.id)
                                  })
                                }
                              >
                                Resume
                              </MenuItem>
                            )}
                            {!live && (
                              <MenuItem disabled={reopen.disabled} onClick={reopen.onClick}>
                                {reopen.label}
                              </MenuItem>
                            )}
                            {r.metadata.adapter && !r.handedTo && (
                              <MenuItem
                                disabled={unavailable}
                                onClick={() =>
                                  onConversation({
                                    id: r.id,
                                    value: r.metadata.conversationId ?? '',
                                  })
                                }
                              >
                                Set conversation ID…
                              </MenuItem>
                            )}
                            {!live && (
                              <>
                                <MenuSeparator />
                                <MenuItem
                                  disabled={unavailable || !!reason}
                                  title={reason ?? protection?.reason}
                                  onClick={() =>
                                    void perform(async () => {
                                      if (
                                        await confirmAction(
                                          unknownProtection
                                            ? {
                                                title: 'Forget ' + r.metadata.name + '?',
                                                message:
                                                  (unknownProtection.reason.endsWith('.')
                                                    ? unknownProtection.reason
                                                    : unknownProtection.reason + '.') +
                                                  ' Output and the option to resume will be lost.' +
                                                  (review
                                                    ? ' Fix needs the newest review session for this branch.'
                                                    : ''),
                                                detail:
                                                  'If Chat, Auto, or a provider run still references this session, it will no longer be able to resume it.',
                                                confirmLabel: 'Forget anyway',
                                              }
                                            : {
                                                title: 'Forget ' + r.metadata.name + '?',
                                                message:
                                                  'Output and the option to resume will be lost.' +
                                                  (review
                                                    ? ' Fix needs the newest review session for this branch.'
                                                    : ''),
                                                confirmLabel: 'Forget',
                                              },
                                        )
                                      ) {
                                        await forgetFinished(r, {
                                          allowUnknown: !!unknownProtection,
                                        })
                                        onForgotten(r.id)
                                      }
                                    })
                                  }
                                >
                                  Forget
                                  {reason ? ' — ' + reason : unknownProtection ? '…' : ''}
                                </MenuItem>
                              </>
                            )}
                          </Menu>
                        </div>
                      )
                    })}
                  </div>
                </section>
              ))}
            </section>
          )
        })}
      </div>
    </>
  )
}

/** Keep choices and preview selection while the dock is closed; mount its content in the dock. */
export default function SessionsPanel({
  host,
  headerHost,
  onKeyDown,
}: {
  host: HTMLElement | null
  headerHost: HTMLElement | null
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>
}) {
  const open = useStore((s) => s.utilityPanel === 'sessions')
  const connected = useStore((s) => s.utilityPanel === 'sessions' && s.serviceConnected)
  const [choices, setChoices] = useState<ProjectSessionChoices>({})
  const choose = (projectId: string, patch: Partial<SessionListOptions>) =>
    setChoices((current) => ({
      ...current,
      [projectId]: { ...(current[projectId] ?? DEFAULT_SESSION_LIST_OPTIONS), ...patch },
    }))
  const [selected, setSelected] = useState<SessionRecord>()
  const [locationUnavailable, setLocationUnavailable] = useState(false)
  const selectedSession = useStore((s) =>
    selected ? settledSessions(s.sessions)[selected.id] : undefined,
  )
  const selectedProjectOpen = useStore(
    (s) => !!selected && projectStateOf(selected.metadata.projectId, s) !== undefined,
  )
  const [conversation, setConversation] = useState<{ id: string; value: string }>()
  const [historyOutput, setHistoryOutput] = useState('')
  const [history, setHistory] = useState<number | null>(null)
  const preview = useRef<HTMLElement>(null)
  useEffect(() => {
    if (open && selected) preview.current?.scrollIntoView({ block: 'nearest' })
  }, [open, selected, history, host])
  // The run chosen in the select, ahead of its output loading; `history` follows once it has.
  const [requested, setRequested] = useState<number | null>(null)
  // Bumped per choice, so a slower earlier fetch can't replace a later choice's output.
  const historyRequest = useRef(0)
  const [busy, setBusy] = useState(false)
  const [closing, setClosing] = useState<ReadonlySet<string>>(new Set())
  const [confirmStopAll, setConfirmStopAll] = useState(false)
  const stopOnQuit = useStore((s) => stopSessionsOnQuitEnabled(s.workspaceSettings))
  useEffect(
    () =>
      useStore.subscribe((s, previous) => {
        if (previous.utilityPanel === 'sessions' && s.utilityPanel !== 'sessions')
          setConfirmStopAll(false)
      }),
    [],
  )
  const perform = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      await reconcileSessions()
    } catch (e) {
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    } finally {
      setBusy(false)
    }
  }
  // An xterm has one host: a preview left open would take it from the terminal just revealed.
  const hidePreview = (sid: string) =>
    setSelected((current) => (current?.id === sid ? undefined : current))
  const closeRow = async (record: SessionRecord) => {
    setClosing((current) => new Set(current).add(record.id))
    try {
      await closeSession(record)
      hidePreview(record.id)
      setConversation((current) => (current?.id === record.id ? undefined : current))
    } catch (e) {
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    } finally {
      setClosing((current) => new Set([...current].filter((id) => id !== record.id)))
    }
  }
  if (!open || !host) return null
  return createPortal(
    <div className="sessions-content" onKeyDown={onKeyDown}>
      <div
        className="sessions-content"
        role="region"
        aria-label="Workspace sessions"
        onClick={(e) => e.stopPropagation()}
      >
        {headerHost &&
          createPortal(
            <div className="row">
              <span
                className={`status-dot health-${connected ? 'ok' : 'fail'}`}
                title={connected ? 'Connected' : 'Disconnected · reconnecting…'}
              />
              {!connected && <span>Disconnected · reconnecting…</span>}
              <button
                title="Closing tabs leaves work running. Stop work in every project, including sessions hidden by filters."
                disabled={!connected || busy}
                onClick={() => setConfirmStopAll(true)}
              >
                Stop all work
              </button>
            </div>,
            headerHost,
          )}
        {confirmStopAll && (
          <section role="alertdialog" aria-label="Stop all work confirmation">
            <p>
              Stop every process in every project? This includes closed project tabs and sessions
              hidden by filters. In-progress graph actions will be cancelled. Output will be kept.
            </p>
            <div className="row">
              <button disabled={busy} onClick={() => setConfirmStopAll(false)}>
                Cancel
              </button>
              <button
                className="danger"
                disabled={!connected || busy}
                onClick={() => {
                  setConfirmStopAll(false)
                  void perform(sessionsStopAll)
                }}
              >
                Stop every project
              </button>
            </div>
          </section>
        )}
        <label
          className="sessions-quit-setting"
          title="On (default): quitting, or Patchbay closing unexpectedly, stops every session in every project and the terminal service. Output is kept. Off: sessions keep running after Patchbay quits and reconnect when it reopens."
        >
          <input
            type="checkbox"
            checked={stopOnQuit}
            onChange={(e) => setStopSessionsOnQuit(e.target.checked)}
          />
          Stop all sessions when Patchbay quits
        </label>
        <SessionList
          choices={choices}
          choose={choose}
          connected={connected}
          busy={busy}
          perform={perform}
          closing={closing}
          onForgotten={hidePreview}
          onClose={(record) => void closeRow(record)}
          onSelect={async (record, live) => {
            let unavailable = false
            if (live) {
              const result = await openSession(record)
              if (result === 'revealed') {
                hidePreview(record.id)
                return
              }
              unavailable = result === 'unavailable'
            } else await hydrateSession(record.id)
            historyRequest.current++
            setSelected(record)
            setLocationUnavailable(unavailable)
            setHistory(null)
            setRequested(null)
          }}
          onReveal={(r) => {
            revealTerminal({ sid: r.id, componentId: r.metadata.componentId })
            hidePreview(r.id)
          }}
          onConversation={setConversation}
        />
        {conversation && (
          <form
            // Remounts per session, so choosing another row's menu item focuses its input again.
            key={conversation.id}
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              void perform(async () => {
                await sessionConversation(conversation.id, conversation.value)
                setConversation(undefined)
              })
            }}
          >
            <label>
              Exact provider conversation ID{' '}
              <input
                // Opened from a row's menu, possibly far above this form in a scrolling list.
                autoFocus
                value={conversation.value}
                onChange={(e) => setConversation({ ...conversation, value: e.target.value })}
              />
            </label>
            <button disabled={busy}>Save ID</button>
            <button type="button" onClick={() => setConversation(undefined)}>
              Cancel
            </button>
          </form>
        )}
        {selected && (
          <section className="session-preview" ref={preview}>
            {locationUnavailable && (
              <p className="hint">Its project or worktree isn’t open, so it’s shown here.</p>
            )}
            <div className="row">
              <SessionTitle record={selected} />
              {!!selected.history.length && (
                <select
                  aria-label="Run"
                  value={requested ?? ''}
                  onChange={(e) => {
                    const request = ++historyRequest.current
                    if (e.target.value === '') {
                      setRequested(null)
                      setHistory(null)
                      return
                    }
                    const i = Number(e.target.value)
                    const shown = history
                    setRequested(i)
                    // A read only: no `perform`, so row actions stay enabled and nothing reconciles.
                    void sessionHistory(selected.id, i).then(
                      (output) => {
                        if (request !== historyRequest.current) return
                        setHistory(i)
                        setHistoryOutput(
                          output
                            ? new TextDecoder().decode(
                                Uint8Array.from(atob(output.data), (c) => c.charCodeAt(0)),
                              )
                            : 'History unavailable',
                        )
                      },
                      (error: unknown) => {
                        // Show the run still on screen, so choosing the failed one again retries.
                        if (request === historyRequest.current) setRequested(shown)
                        useStore.getState().setMessage(String(error), undefined, undefined, 'error')
                      },
                    )
                  }}
                >
                  <option value="">Current run</option>
                  {selected.history.map((_, i) => (
                    <option key={i} value={i}>
                      Run {i + 1}
                    </option>
                  ))}
                </select>
              )}
              {history === null && (
                <TerminalControl
                  kind={selected.metadata.kind}
                  componentId={selected.metadata.componentId}
                  terminalId={selected.metadata.terminalId}
                  sid={selected.id}
                  session={selectedSession}
                  task={selected.metadata.task ?? null}
                  projectId={selected.metadata.projectId}
                  disabled={
                    !connected || busy || (!selectedSession?.running && !selectedProjectOpen)
                  }
                />
              )}
              <button onClick={() => setSelected(undefined)}>Hide</button>
            </div>
            <p className="hint">
              Launch folder:{' '}
              {history === null
                ? (selected.snapshot?.launchDirectory ?? selected.spec.cwd)
                : (selected.history[history]?.launchDirectory ?? 'Unknown (legacy history)')}
            </p>
            {history === null ? (
              <TerminalPane
                key={selected.id}
                existingSessionId={selected.id}
                release
                componentId={selected.metadata.componentId}
                terminal={{
                  id: selected.metadata.terminalId,
                  name: selected.metadata.name,
                  command: '',
                  kind: selected.metadata.kind,
                }}
              />
            ) : (
              <pre>{historyOutput}</pre>
            )}
          </section>
        )}
      </div>
    </div>,
    host,
  )
}
