import { useEffect, useState } from 'react'
import { KIND_COLOR } from '../../lib/display'
import { gitWorktrees } from '../../lib/ipc'
import { attachTask, branchFor, cancelNewTask, createTask } from '../../lib/tasks'
import { useStore } from '../../store'
import type { Worktree } from '../../types'
import CopyButton from '../CopyButton'
import Dialog from '../Dialog'

export default function NewTaskDialog() {
  const seed = useStore((s) => s.newTask)
  const unsaved = useStore((s) => s.unsavedGoal)
  if (seed) return <NewTask seed={seed} />
  return unsaved ? <UnsavedGoal {...unsaved} /> : null
}

/** The goal typed for a worktree that didn't become its plan, so it can still be copied. */
function UnsavedGoal({ title, goal, error }: { title: string; goal: string; error?: string }) {
  const close = () => useStore.getState().setUnsavedGoal(null)
  return (
    <Dialog
      title="Goal not saved"
      subtitle={title}
      onClose={close}
      footer={
        <>
          <CopyButton text={goal} label="Copy goal" revealOnError />
          <button onClick={close}>Close</button>
        </>
      }
    >
      <div className="task-dialog">
        <p>
          {error
            ? `The goal couldn’t be saved as the plan: ${error}. Copy it into the plan or Auto’s Task goal to use it.`
            : 'This worktree already has a newer plan, so it was kept and this goal wasn’t used. Auto’s Task goal shows what it will work on.'}
        </p>
        <label>
          Unsaved goal
          <textarea rows={8} readOnly value={goal} />
        </label>
      </div>
    </Dialog>
  )
}

function NewTask({ seed }: { seed: { components: string[]; title?: string; goal?: string } }) {
  const nodes = useStore((s) => s.nodes)
  const tasks = useStore((s) => s.tasks)
  const projectId = useStore((s) => s.project?.id)
  const close = cancelNewTask
  const [mode, setMode] = useState<'new' | 'attach'>('new')
  const [title, setTitle] = useState(seed.title ?? '')
  const [goal, setGoal] = useState(seed.goal ?? '')
  const [branch, setBranch] = useState(() => branchFor(seed.title ?? ''))
  const [branchEdited, setBranchEdited] = useState(false)
  const [base, setBase] = useState('')
  const [components, setComponents] = useState(seed.components)
  const [worktrees, setWorktrees] = useState<Worktree[]>([])
  const [worktree, setWorktree] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false
    void gitWorktrees()
      .then((list) => {
        if (!disposed) setWorktrees(list)
      })
      .catch((e) => {
        if (!disposed) setError(String(e))
      })
    return () => {
      disposed = true
    }
  }, [projectId])
  const current = worktrees.find((w) => w.current)
  const others = worktrees.filter((w) => !w.current)
  const chosen = mode === 'attach' ? worktree : undefined
  const assigned = tasks.find((t) => t.worktree === chosen)
  const ready = !!title.trim() && (mode === 'new' ? !!branch.trim() && !!current : !!chosen)
  const submit = async () => {
    if (!ready || useStore.getState().project?.id !== projectId) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'new')
        await createTask({ title, branch, base: base || undefined, components }, goal)
      else await attachTask(chosen!, components, title, goal)
      if (useStore.getState().project?.id === projectId) close()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="New worktree" onClose={close} dismissible={!busy}>
      <form
        className="task-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          if (!busy) void submit()
        }}
      >
        <label>
          Name
          <input
            autoFocus
            value={title}
            placeholder="Fix login"
            onChange={(e) => {
              setTitle(e.target.value)
              if (!branchEdited) setBranch(branchFor(e.target.value))
            }}
          />
        </label>
        <label>
          Goal (optional)
          <textarea
            rows={4}
            value={goal}
            placeholder="What this worktree should accomplish. Saved as its plan."
            onChange={(e) => setGoal(e.target.value)}
          />
        </label>
        <div className="view-tabs" role="group" aria-label="Worktree checkout">
          <button
            type="button"
            className={mode === 'new' ? 'active' : ''}
            onClick={() => setMode('new')}
          >
            New branch
          </button>
          <button
            type="button"
            className={mode === 'attach' ? 'active' : ''}
            disabled={!others.length}
            onClick={() => {
              setMode('attach')
              setWorktree(worktree || others[0]?.path || '')
            }}
          >
            Existing worktree
          </button>
        </div>
        {mode === 'new' ? (
          <>
            <div className="row">
              <label className="grow">
                Branch
                <input
                  value={branch}
                  onChange={(e) => {
                    setBranch(e.target.value)
                    setBranchEdited(true)
                  }}
                />
              </label>
              <label className="grow">
                From
                <input
                  value={base}
                  placeholder={current?.branch ?? 'HEAD'}
                  onChange={(e) => setBase(e.target.value)}
                />
              </label>
            </div>
            <p className="hint">
              Creates the checkout before planning. Start the stopped root shell to set up this
              worktree.
            </p>
          </>
        ) : (
          <label>
            Worktree
            <select value={worktree} onChange={(e) => setWorktree(e.target.value)}>
              {others.map((w) => (
                <option key={w.path} value={w.path}>
                  {tasks.find((t) => t.worktree === w.path)?.title ?? w.branch ?? 'Detached'} ·{' '}
                  {w.path}
                </option>
              ))}
            </select>
          </label>
        )}
        {assigned && (
          <p className="hint">
            This checkout belongs to “{assigned.title}”. Creating activates that worktree.
          </p>
        )}
        <div className="section-title">Components in scope (optional)</div>
        <p className="hint">Leave empty to let the planner decide; the whole map stays in scope.</p>
        <div className="scope-chips">
          {nodes.map((n) => (
            <button
              key={n.id}
              type="button"
              className={`chip ${components.includes(n.id) ? 'active' : ''}`}
              aria-pressed={components.includes(n.id)}
              onClick={() =>
                setComponents(
                  components.includes(n.id)
                    ? components.filter((id) => id !== n.id)
                    : [...components, n.id],
                )
              }
            >
              <span className="kind-dot" style={{ background: KIND_COLOR[n.data.kind] }} />
              {n.data.name}
            </button>
          ))}
        </div>
        {error && <div className="hint file-tree-error">{error}</div>}
        <div className="row">
          <span className="spacer" />
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={!ready || busy}>
            {busy ? 'Creating…' : assigned ? 'Activate worktree' : 'Create worktree'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
