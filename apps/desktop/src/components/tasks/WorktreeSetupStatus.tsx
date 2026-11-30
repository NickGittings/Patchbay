import { useEffect, useState } from 'react'
import { useStore } from '../../store'
import { enableWorktreeSetup, worktreeSetup } from '../../lib/ipc'
import { mapEditsBlocked, saveMapNow } from '../../lib/mapSave'
import { TASK_ROOT_SCOPE, type WorktreeSetup } from '../../types'
import TerminalPane from '../TerminalPane'
import { selectPanel } from '../../lib/rail'
import { SettingsFeedback } from '../SettingsDialog'

/** The active task's worktree setup, polled while it is shown. */
function useWorktreeSetup(projectId: string | undefined, task: string | null) {
  const [setup, setSetup] = useState<WorktreeSetup | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!projectId || !task) return
    let disposed = false
    const refresh = () =>
      void worktreeSetup(projectId, task)
        .then((s) => {
          if (!disposed) setSetup(s)
        })
        .catch((e) => {
          if (!disposed) setError(String(e))
        })
    refresh()
    const timer = setInterval(refresh, 750)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [projectId, task])
  return { setup, setSetup, error, setError }
}

const isRunning = (setup: WorktreeSetup | null) => setup?.status === 'preparing' && !!setup.session

/** The setup's state in plain words. */
function setupStatusText(setup: WorktreeSetup) {
  switch (setup.status) {
    case 'preparing':
      return setup.session
        ? 'Running…'
        : setup.needsApproval
          ? 'Waiting for approval'
          : 'Not run yet'
    case 'ready':
      return 'Done'
    case 'failed':
      return `Failed${setup.exitCode != null ? ` (exit ${setup.exitCode})` : ''}${setup.reason ? `: ${setup.reason}` : ''}`
    case 'stopped':
      return 'Stopped'
    case 'skipped':
      return 'Skipped'
  }
}

/**
 * One hint for the state, saying what happens next. `recorded` is false for a worktree made before
 * the project had a setup command: it's offered, but agents there never wait for it.
 */
function setupHint(setup: WorktreeSetup | null, task: string | null, recorded: boolean) {
  if (!task)
    return 'Runs at the root of each new worktree. Scripts can use PATCHBAY_PROJECT_ROOT and PATCHBAY_WORKTREE_ROOT.'
  if (!setup) return 'No worktree setup command. Add one to prepare new worktrees.'
  if (isRunning(setup)) return 'Agents in this worktree start once it finishes.'
  if (!recorded && setup.status === 'preparing')
    return 'This worktree was made before the setup command. Agents start without waiting; run it to prepare the worktree.'
  if (setup.status === 'failed') return 'Agents start without it, warned that it failed.'
  if (setup.status === 'ready' || setup.status === 'skipped')
    return 'Agents in this worktree start without waiting.'
  if (setup.needsApproval)
    return 'This command came in through git. Approve it to run it here and in new worktrees.'
  return 'Agents in this worktree wait until it runs or you skip it.'
}

/**
 * Worktree setup: the project's command that prepares each new worktree, and how it went in the
 * selected one. With `notice`, only a line that needs attention (shared by Chat and the views).
 */
export default function WorktreeSetupStatus({ notice = false }: { notice?: boolean }) {
  const projectId = useStore((s) => s.project?.id)
  const task = useStore((s) => s.activeTask)
  const { setup, setSetup, error, setError } = useWorktreeSetup(projectId, task)
  // Whether the worktree recorded a setup when it was made (see `setupHint`).
  const recorded = useStore((s) => !!s.tasks.find((t) => t.id === s.activeTask)?.setup)
  const [busy, setBusy] = useState(false)
  const running = isRunning(setup)
  if (notice) {
    if (!task || !setup || running || setup.status === 'ready' || setup.status === 'skipped')
      return null
    // Never shown for a setup that just hasn't been started: only one waiting on the user.
    if (setup.status === 'preparing' && (!setup.needsApproval || !recorded)) return null
    return (
      <section className="worktree-setup" aria-label="Worktree setup needs attention">
        Worktree setup: {setupStatusText(setup)}.
        {setup.status === 'failed' && ' Agents start without it.'}
        <button onClick={() => selectPanel('stack')}>Open Stack</button>
      </section>
    )
  }
  const act = (name: string, approve = false) => {
    if (!projectId || !task) return
    setBusy(true)
    setError('')
    void (async () => {
      if (approve && setup) await enableWorktreeSetup(projectId, setup.command)
      setSetup(await worktreeSetup(projectId, task, name))
    })()
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(false))
  }
  const main =
    !task || !setup
      ? null
      : running
        ? { label: 'Stop', run: () => act('stop') }
        : setup.needsApproval
          ? { label: 'Approve and run', run: () => act('start', true) }
          : setup.status === 'preparing'
            ? { label: 'Run', run: () => act('start') }
            : { label: 'Run again', run: () => act('start') }
  // Nothing to skip where agents don't wait for it.
  const skippable =
    !!setup &&
    !running &&
    setup.status !== 'ready' &&
    setup.status !== 'skipped' &&
    (recorded || setup.status !== 'preparing')
  return (
    <section className="worktree-setup-editor" aria-label="Worktree setup">
      {task && setup && (
        <p className={`hint worktree-setup-status status-${setup.status}`} role="status">
          {setupStatusText(setup)}
        </p>
      )}
      <SetupCommand shown={setup?.command} disabled={busy || running} />
      {main && (
        <div className="row">
          <button className="primary" disabled={busy} onClick={main.run}>
            {main.label}
          </button>
          {skippable && (
            <button disabled={busy} onClick={() => act('skip')}>
              Skip
            </button>
          )}
        </div>
      )}
      <p className="hint">{setupHint(setup, task, recorded)}</p>
      {task && setup?.session && (
        <div style={{ height: 240 }}>
          <TerminalPane
            componentId={TASK_ROOT_SCOPE}
            terminal={{
              id: 'worktree-setup',
              name: 'Worktree setup',
              command: setup.command,
              kind: 'task',
            }}
            task={task}
            existingSessionId={setup.session}
            focus={false}
          />
        </div>
      )}
      {error && <SettingsFeedback error>{error}</SettingsFeedback>}
    </section>
  )
}

/**
 * The project's command, with an Edit link. Saving writes `patchbay.json` and approves the exact
 * command, since the user wrote it; a selected worktree whose setup hasn't succeeded runs it next.
 */
function SetupCommand({ shown, disabled }: { shown?: string; disabled: boolean }) {
  const project = useStore((s) => s.project)
  const blocked = useStore((s) => !!s.project && mapEditsBlocked(s.projects[s.project.id]))
  const saved = project?.worktreeSetup?.command ?? ''
  const [draft, setDraft] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const command = shown ?? saved
  if (draft === null)
    return (
      <p className="worktree-setup-command">
        {command ? <code>{command}</code> : <span className="hint">No command</span>}{' '}
        <button
          disabled={disabled || blocked}
          title={blocked ? 'Resolve the map conflict or project recovery first' : undefined}
          onClick={() => setDraft(saved)}
        >
          {command ? 'Edit' : 'Add command'}
        </button>
      </p>
    )
  const save = () => {
    if (!project) return
    const next = draft.trim() ? draft : ''
    setError('')
    setBusy(true)
    useStore.setState({
      project: { ...project, worktreeSetup: next ? { command: next } : undefined },
      dirty: true,
    })
    void saveMapNow(project.id)
      .then(async (ok) => {
        if (!ok) return setError('The project could not be saved. Check its map saving status.')
        if (next) await enableWorktreeSetup(project.id, next)
        setDraft(null)
      })
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <label className="settings-field">
        Command
        <textarea
          rows={3}
          aria-label="Worktree setup command"
          placeholder="For example: npm ci && cp -n $PATCHBAY_PROJECT_ROOT/.env .env"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      </label>
      <div className="row">
        <button className="primary" disabled={busy || blocked} onClick={save}>
          Save
        </button>
        <button disabled={busy} onClick={() => setDraft(null)}>
          Cancel
        </button>
      </div>
      {error && <SettingsFeedback error>{error}</SettingsFeedback>}
    </>
  )
}
