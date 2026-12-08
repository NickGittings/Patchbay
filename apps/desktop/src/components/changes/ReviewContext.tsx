import type { ReactNode } from 'react'
import { shortSha } from '../../lib/commitId'
import CopyButton from '../CopyButton'
import type { Worktree } from '../../types'

/**
 * Which worktree and comparison a change list shows: title and branch on one line, the
 * comparison (with optional totals) beneath. The worktree path is the tooltip of the copy button
 * beside the branch, which shows the path if the clipboard fails, rather than a row of its own. Shared by Review and
 * Chat's Changes. `action` sits at the end of the title line, for a header with no action row.
 */
export default function ReviewContext({
  title,
  source,
  base,
  totals,
  action,
}: {
  title: string | undefined
  source: Worktree | undefined
  base: string | null | undefined
  totals?: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="review-context">
      <div className="review-context-title">
        <strong>{title ?? 'Main worktree'}</strong>
        <span className="review-context-branch">
          <code>
            {source?.branch ?? (source ? `detached ${shortSha(source.head)}` : 'Resolving branch…')}
          </code>
          {source?.path && (
            // The path is the button's tooltip, so screen readers hear it once, as its description.
            <CopyButton
              icon
              revealOnError
              text={source.path}
              label="Copy worktree path"
              hint={source.path}
            />
          )}
        </span>
        {action}
      </div>
      <div className="review-context-meta">
        <span>{base ? `Changes since merge base with ${base}` : 'Uncommitted changes'}</span>
        {totals && <span className="review-totals">{totals}</span>}
      </div>
    </div>
  )
}
