import DiscardChange from './DiscardChange'
import { useEffect, useRef } from 'react'
import { stepKey } from '../../lib/changeNav'
import { navigationError, openInEditor, revealLabel } from '../../lib/navigation'
import { revealPath } from '../../lib/ipc'
import { KIND_LABEL, pathWithin, splitPath } from '../../lib/review'
import { useStore } from '../../store'
import type { ChangedFile } from '../../types'
import ChangeRowLabel from './ChangeRowLabel'

/** A component's changed files; `base` is its folder, so paths show relative to it. */
export default function ChangeList({
  files,
  uncommitted,
  refresh,
  base,
  selected,
  onSelect,
  onStep,
  worktree,
  task,
}: {
  uncommitted?: ChangedFile[]
  refresh?: () => void
  files: ChangedFile[]
  base: string
  selected: string | undefined
  onSelect: (path: string) => void
  /** Moves the selection by one file, possibly into another list; arrow keys call it. */
  onStep?: (delta: -1 | 1) => void
  /** Explicit review worktree; task is null when reviewing the open workspace. */
  worktree?: string
  task?: string | null
}) {
  const projectId = useStore((s) => s.project?.id)
  const activeTask = useStore((s) => s.activeTask)
  const originTask = task === undefined ? activeTask : task
  const list = useRef<HTMLDivElement>(null)
  // Keep the selected row in view, and give it focus when the keyboard moved here from a row of
  // any list, so arrows keep stepping across component lists.
  useEffect(() => {
    if (!selected) return
    const row = [...(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find(
      (b) => b.dataset.path === selected,
    )
    if (!row) return
    row.scrollIntoView({ block: 'nearest' })
    const focused = document.activeElement
    if (
      focused !== row &&
      focused?.closest('.change-list') &&
      focused.getAttribute('role') === 'option'
    )
      row.focus()
  }, [selected])
  const pending = new Map(uncommitted?.map((f) => [f.path, f]))
  return (
    <div
      ref={list}
      className="change-list"
      role="listbox"
      onKeyDown={(e) => {
        const delta = onStep && stepKey(e, 'list')
        if (!delta) return
        e.preventDefault()
        onStep(delta)
      }}
    >
      {files.map((f) => {
        const change = pending.get(f.path)
        const name = splitPath(pathWithin(f.path, base))[1]
        return (
          <div className="change-file-row" key={f.path}>
            <button
              role="option"
              aria-selected={f.path === selected}
              data-path={f.path}
              className={`change-row kind-${f.kind} ${f.path === selected ? 'active' : ''}`}
              title={`${KIND_LABEL[f.kind]}: ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`}
              onClick={(e) => {
                e.currentTarget.focus()
                onSelect(f.path)
              }}
              onDoubleClick={() => {
                if (f.kind !== 'deleted' && projectId)
                  void openInEditor({ path: f.path }, { projectId, task: originTask, worktree })
              }}
            >
              <ChangeRowLabel file={f} base={base} />
            </button>
            {refresh &&
              (change && projectId ? (
                <DiscardChange
                  file={change}
                  worktree={worktree}
                  projectId={projectId}
                  refresh={refresh}
                />
              ) : (
                <span className="change-file-action" aria-hidden />
              ))}
            {f.kind !== 'deleted' && projectId && (
              <>
                <button
                  className="change-file-action"
                  title="Open in editor"
                  aria-label={`Open ${name} in editor`}
                  onClick={() =>
                    void openInEditor({ path: f.path }, { projectId, task: originTask, worktree })
                  }
                >
                  ↗
                </button>
                <button
                  className="change-file-action"
                  title={revealLabel}
                  aria-label={`${revealLabel}: ${name}`}
                  onClick={() =>
                    void revealPath(f.path, worktree, projectId, originTask).catch(navigationError)
                  }
                >
                  ⌖
                </button>
              </>
            )}
            {/* Keeps line counts without actions in the column the group header lines up with. */}
            {(f.kind === 'deleted' || !projectId) && (
              <span className="change-file-actions-spacer" aria-hidden />
            )}
          </div>
        )
      })}
    </div>
  )
}
