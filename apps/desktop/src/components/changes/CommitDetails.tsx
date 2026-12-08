import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { markCommitShown } from '../../lib/gitSync'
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

/** How long the hash shows "Copied" (or "Copy failed") after a click. */
const COPIED_MS = 1500

/** Escape from these belongs to them, not to closing the commit. */
const OWN_ESCAPE = '.xterm, input, textarea, select, [contenteditable="true"], [role="menu"]'

/** Scroll `row` into view within `list` only, leaving the panes around it where they are. */
function revealRow(list: HTMLElement, row: HTMLElement) {
  const top = row.offsetTop
  const bottom = top + row.offsetHeight
  if (top < list.scrollTop) list.scrollTop = top
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
}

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
  const [clamped, setClamped] = useState(false)
  // The hash a copy finished for, so a late reply never labels another commit.
  const [copy, setCopy] = useState<{ hash: string; ok: boolean }>()
  const key = JSON.stringify([selection.repo, selection.commit.hash, worktree])
  const [shownKey, setShownKey] = useState(key)
  if (shownKey !== key) {
    setShownKey(key)
    setExpanded(false)
  }
  // Lets the Git panel tell whether a click on the chosen commit closes it or brings it back.
  useEffect(() => markCommitShown(), [])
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
  // Each copy restarts the timer.
  useEffect(() => {
    if (!copy) return
    const timer = setTimeout(() => setCopy(undefined), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copy])
  const hash = selection.commit.hash
  const copyState = copy?.hash === hash ? (copy.ok ? 'Copied' : 'Copy failed') : null
  const files = loaded?.key === key ? loaded.files : undefined
  const shownPath = selection.path ?? path
  const index = files?.findIndex((f) => f.path === shownPath) ?? -1
  const { subject, body } = commitText(selection.commit.message)
  // "Show more" appears whenever the clamped body actually hides lines, at any pane width.
  const bodyText = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    const el = bodyText.current
    if (!el || expanded) return
    const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [body, expanded])
  const root = useRef<HTMLDivElement>(null)
  // Closing unmounts the focused control; hand focus to the current changes' list.
  const close = () => {
    let host = root.current?.parentElement ?? null
    while (host && !host.querySelector('.review-list')) host = host.parentElement
    onClose?.()
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return
      host
        ?.querySelector<HTMLElement>(
          '.review-list [role="option"][aria-selected="true"], .review-list [role="option"], .review-refresh',
        )
        ?.focus()
    })
  }
  const when = selection.commit.timestamp * 1000
  const choose = (at: number) => {
    if (!files?.length) return
    onSelect({ ...selection, path: files[Math.max(0, Math.min(files.length - 1, at))].path })
  }
  const list = useRef<HTMLDivElement>(null)
  // Keep the chosen file in view as arrows or the diff's stepper move it, and keep focus on it
  // when the keyboard moved from another row.
  useEffect(() => {
    const el = list.current
    const row = el?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!el || !row) return
    revealRow(el, row)
    const focused = document.activeElement
    if (focused !== row && focused?.parentElement === el) row.focus({ preventScroll: true })
  }, [shownPath, files])
  return (
    <div
      ref={root}
      className="commit-details"
      onKeyDown={(e) => {
        if (
          e.key === 'Escape' &&
          onClose &&
          !e.defaultPrevented &&
          !(e.target as Element).closest(OWN_ESCAPE)
        ) {
          e.preventDefault()
          close()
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
              onClick={close}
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
              data-failed={copy?.hash === hash && !copy.ok ? true : undefined}
              title={`${hash}\nCopy the full hash`}
              aria-label={copyState ?? 'Copy the commit hash'}
              onClick={() => {
                const done = (ok: boolean) => setCopy({ hash, ok })
                navigator.clipboard.writeText(hash).then(
                  () => done(true),
                  () => done(false),
                )
              }}
            >
              {copyState ?? shortSha(hash)}
            </button>
          </span>
          {selection.commit.parents.length > 1 && <span>Merge · vs first parent</span>}
        </div>
        {body && (
          <div className="commit-details-body" data-expanded={expanded || undefined}>
            <p ref={bodyText}>{body}</p>
            {(clamped || expanded) && (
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
