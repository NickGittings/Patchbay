import { useEffect, useRef, useState } from 'react'
import { commitText, historyRequest, type HistorySelection } from '../../lib/history'
import { shortSha } from '../../lib/commitId'
import { stepKey } from '../../lib/changeNav'
import { plural } from '../../lib/display'
import { KIND_LABEL, ago, lineTotals } from '../../lib/review'
import type { ChangedFile } from '../../types'
import ChangeRowLabel from './ChangeRowLabel'
import DiffStat from './DiffStat'
import DiffView from './DiffView'
import PanelStatus from '../PanelStatus'

/** How long the hash shows "Copied" after a click. */
const COPIED_MS = 1500

/**
 * A commit chosen in the Git panel: its message, author and files, and the chosen file's diff.
 * `onClose` (Escape too) goes back to the current changes.
 */
export default function CommitDetails({
  selection,
  worktree,
  onSelect,
  onClose,
}: {
  selection: HistorySelection
  onSelect: (value: HistorySelection) => void
  onClose?: () => void
  worktree?: string
}) {
  const [loaded, setLoaded] = useState<{ key: string; files: ChangedFile[] }>()
  const [failure, setFailure] = useState<{ key: string; text: string }>()
  const [path, setPath] = useState('')
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const key = JSON.stringify([selection.repo, selection.commit.hash, worktree])
  const [shownKey, setShownKey] = useState(key)
  if (shownKey !== key) {
    setShownKey(key)
    setExpanded(false)
    setCopied(false)
  }
  useEffect(() => {
    let alive = true
    void historyRequest<ChangedFile[]>(worktree, selection.repo, undefined, selection.commit.hash)
      .then((files) => {
        if (alive) {
          setLoaded({ key, files })
          setFailure(undefined)
          setPath(files[0]?.path ?? '')
        }
      })
      .catch((e) => {
        if (alive) setFailure({ key, text: String(e) })
      })
    return () => {
      alive = false
    }
  }, [key, worktree, selection.repo, selection.commit.hash, retry])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])
  const files = loaded?.key === key ? loaded.files : undefined
  const shownPath = selection.path ?? path
  const index = files?.findIndex((f) => f.path === shownPath) ?? -1
  const { subject, body } = commitText(selection.commit.message)
  const when = selection.commit.timestamp * 1000
  const choose = (at: number) => {
    if (!files?.length) return
    onSelect({ ...selection, path: files[Math.max(0, Math.min(files.length - 1, at))].path })
  }
  const list = useRef<HTMLDivElement>(null)
  // Keep the chosen file in view as arrows or the diff's stepper move it, and keep focus on it
  // when the keyboard moved from another row.
  useEffect(() => {
    const row = list.current?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!row) return
    row.scrollIntoView({ block: 'nearest' })
    const focused = document.activeElement
    if (focused !== row && focused?.parentElement === list.current) row.focus()
  }, [shownPath, files])
  return (
    <div
      className="commit-details"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && onClose && !e.defaultPrevented) {
          e.preventDefault()
          onClose()
        }
      }}
    >
      <header>
        <div className="commit-details-title">
          {onClose && (
            <button
              className="commit-details-back"
              title="Back to current changes (Esc)"
              aria-label="Back to current changes"
              onClick={onClose}
            >
              ‹ Changes
            </button>
          )}
          <strong title={subject}>{subject}</strong>
        </div>
        <div className="commit-details-meta">
          <span>{selection.commit.author}</span>
          <span title={new Date(when).toLocaleString()}>{ago(when)}</span>
          <span>
            <button
              className="commit-hash"
              title={`${selection.commit.hash}\nCopy the full hash`}
              aria-label={copied ? 'Copied the commit hash' : 'Copy the commit hash'}
              onClick={() =>
                void navigator.clipboard
                  .writeText(selection.commit.hash)
                  .then(() => setCopied(true))
              }
            >
              {copied ? 'Copied' : shortSha(selection.commit.hash)}
            </button>
          </span>
          {selection.commit.parents.length > 1 && <span>Merge · vs first parent</span>}
        </div>
        {body && (
          <div className="commit-details-body" data-expanded={expanded || undefined}>
            <p>{body}</p>
            {(body.includes('\n') || body.length > 240) && (
              <button className="commit-details-more" onClick={() => setExpanded((v) => !v)}>
                {expanded ? 'Show less' : 'Show more'}
              </button>
            )}
          </div>
        )}
      </header>
      <section className="commit-details-files" aria-label="Files in this commit">
        {failure?.key === key ? (
          <div className="hint" role="alert">
            {failure.text} <button onClick={() => setRetry((n) => n + 1)}>Retry</button>
          </div>
        ) : !files ? (
          <PanelStatus compact kind="loading" message="Loading files…" />
        ) : !files.length ? (
          <div className="hint">No changed files.</div>
        ) : (
          <>
            <div className="commit-details-count">
              {plural(files.length, 'file')}
              <DiffStat {...lineTotals(files)} />
            </div>
            <div
              ref={list}
              className="change-list"
              role="listbox"
              aria-label="Commit changed files"
              onKeyDown={(e) => {
                const delta = stepKey(e, 'list')
                if (!delta) return
                e.preventDefault()
                choose(index + delta)
              }}
            >
              {files.map((f) => (
                <button
                  key={f.path}
                  role="option"
                  aria-selected={f.path === shownPath}
                  className={`change-row kind-${f.kind} ${f.path === shownPath ? 'active' : ''}`}
                  title={`${KIND_LABEL[f.kind]}: ${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}`}
                  onClick={(e) => {
                    e.currentTarget.focus()
                    onSelect({ ...selection, path: f.path })
                  }}
                >
                  <ChangeRowLabel file={f} />
                </button>
              ))}
            </div>
          </>
        )}
      </section>
      {files && index >= 0 && (
        <DiffView
          componentId=""
          file={files[index]}
          revision={key}
          history={selection}
          worktree={worktree}
          nav={{
            position: index,
            total: files.length,
            step: (delta) => choose(index + delta),
          }}
        />
      )}
    </div>
  )
}
