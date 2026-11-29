import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../../store'
import type { Task } from '../../types'
import { STAGE_LABELS, STATUS_LABELS } from '../../lib/autoSettings'
import { autoOf } from '../../lib/chatHome'
import { focusWorkChanges, useAllWorkOn } from '../../lib/workFocus'

type Row = Pick<Task, 'title' | 'branch'> & { id: string | null }

/**
 * All work in Chat's Changes: one row per open worktree, named once, with its Auto stage, so the
 * changes of any of the lead's worktrees are a click away. The list below shows the focused one.
 */
export default function AllWorkChanges() {
  const on = useAllWorkOn()
  const tasks = useStore(useShallow((s) => s.tasks.filter((t) => !t.missing)))
  if (!on) return null
  const rows: Row[] = [{ id: null, title: 'Project folder', branch: undefined }, ...tasks]
  const names = rows.map(rowName)
  return (
    <nav className="all-work-changes" aria-label="All work">
      {rows.map((row, i) => (
        <WorkRow
          key={row.id ?? ''}
          row={row}
          // Worktrees named alike still read apart by their branch.
          shared={names.indexOf(names[i]) !== names.lastIndexOf(names[i])}
        />
      ))}
    </nav>
  )
}

const rowName = (row: Row) => row.title || row.branch || ''

function WorkRow({ row, shared }: { row: Row; shared: boolean }) {
  const current = useStore((s) => s.activeTask === row.id)
  const story = useStore((s) =>
    row.id ? s.stories.find((item) => item.task === row.id) : undefined,
  )
  const run = useStore((s) => autoOf(s, row.id))
  // One name identifies the row; the branch and story, which usually repeat it, are its tooltip.
  const name = rowName(row)
  const branch = shared && row.branch !== name ? row.branch : undefined
  const details = [row.branch, story?.title].filter((d) => d && d !== name && d !== branch)
  return (
    <button
      className={current ? 'active' : ''}
      aria-current={current || undefined}
      title={details.length ? details.join(' · ') : undefined}
      onClick={() => focusWorkChanges(row.id)}
    >
      <strong>{name}</strong>
      {branch && <span className="all-work-branch">{branch}</span>}
      {run && (
        <span className={`story-stage ${run.status}`}>
          {run.stage === 'done'
            ? STATUS_LABELS[run.status]
            : `${STAGE_LABELS[run.stage]} · ${STATUS_LABELS[run.status]}`}
        </span>
      )}
    </button>
  )
}
