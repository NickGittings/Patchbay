import WindowedDiff from './WindowedDiff'
import { openInEditor } from '../../lib/navigation'
import { useStore } from '../../store'
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { stepKey } from '../../lib/changeNav'
import { diffGutterSize, hunkRange, parsePatch } from '../../lib/diff'
import { lineCommentTarget, type DiffCommentTarget } from '../../lib/diffWindow'
import { componentPaths } from '../../lib/git'
import { historyRequest, type HistorySelection } from '../../lib/history'
import { gitDiff } from '../../lib/ipc'
import { KIND_LABEL, splitPath } from '../../lib/review'
import type { ChangedFile, DiffComment, FileDiff } from '../../types'
import DiffStat from './DiffStat'
import CopyButton from '../CopyButton'
import PanelStatus from '../PanelStatus'

/** Rendering more lines than this makes scrolling sluggish; the rest is summarized. */
const MAX_LINES = 5000

/** Where the shown file sits among the listed changes, and how to move to a neighbour. */
export interface DiffNav {
  /** Zero-based; -1 when the shown file isn't listed. */
  position: number
  total: number
  step: (delta: -1 | 1) => void
}

function NavButtons({ nav }: { nav: DiffNav }) {
  const { position, total, step } = nav
  return (
    <span className="diff-nav" role="group" aria-label="Changed files">
      <button
        title="Previous changed file (←)"
        aria-label="Previous changed file"
        disabled={position === 0 || total === 0}
        onClick={(e) => {
          step(-1)
          e.currentTarget.closest<HTMLElement>('.diff-view')?.focus()
        }}
      >
        ‹
      </button>
      <span className="diff-nav-count">
        {position < 0 ? '–' : position + 1} / {total}
      </span>
      <button
        title="Next changed file (→)"
        aria-label="Next changed file"
        disabled={position === total - 1 || total === 0}
        onClick={(e) => {
          step(1)
          e.currentTarget.closest<HTMLElement>('.diff-view')?.focus()
        }}
      >
        ›
      </button>
    </span>
  )
}

function FileHeader({
  file,
  added,
  removed,
  nav,
  actions,
}: {
  file: ChangedFile
  added?: number
  removed?: number
  nav?: DiffNav
  /** Patch actions, in the header so the code starts right under it. */
  actions?: ReactNode
}) {
  const [dir, name] = splitPath(file.path)
  return (
    <div className="diff-file-header">
      <span className={`kind-pill kind-${file.kind}`}>{KIND_LABEL[file.kind]}</span>
      <span className="diff-file-path" title={file.path}>
        {file.oldPath && <span className="change-old">{file.oldPath} → </span>}
        <span className="path-dir">{dir}</span>
        <span className="path-name">{name}</span>
      </span>
      <DiffStat added={added ?? file.added} removed={removed ?? file.removed} bar />
      {actions}
      {nav && nav.total > 1 && <NavButtons nav={nav} />}
    </div>
  )
}

/** Inline diff line commenting tied to one reviewed commit. */
export interface DiffCommenting {
  commit: string
  comments: DiffComment[]
  onSave: (comment: DiffComment) => void
  onDelete: (id: string) => void
}

/**
 * The diff of one changed file against the comparison base, with old and new line numbers. `revision` changes
 * on every Git refresh, so an edit that leaves the file list unchanged still reloads the diff.
 */
export default function DiffView({
  history,
  base,
  componentId,
  file,
  revision,
  worktree,
  lineFocus,
  nav,
  commenting,
}: {
  base?: string
  history?: HistorySelection
  lineFocus?: number
  /** Previous/next buttons in the header, and ←/→ while the diff has focus. */
  nav?: DiffNav
  componentId: string
  file: ChangedFile | null
  revision: unknown
  /** A worktree path from `gitWorktrees`; omitted for the open one. */
  worktree?: string
  /** Optional inline commenting controls for branch diffs (never historical commits). */
  commenting?: DiffCommenting
}) {
  const focusHost = useRef<HTMLDivElement>(null)
  const path = file?.path
  const oldPath = file?.oldPath
  const [diff, setDiff] = useState<{ key: string; diff: FileDiff } | null>(null)
  // Keyed like the diff, so one file's error never shows under another's header.
  const [failure, setFailure] = useState<{ key: string; error: string } | null>(null)
  const [composerState, setComposerState] = useState<{
    key: string
    target: DiffCommentTarget
    draft?: string
  } | null>(null)
  const projectId = useStore((s) => s.project?.id)
  const key = `${projectId}\0${componentId}\0${base ?? ''}\0${history?.repo ?? ''}\0${history?.commit.hash ?? ''}\0${worktree ?? ''}\0${path ?? ''}`
  const activeCommenting = !history && commenting ? commenting : undefined
  const normalizedPath = path?.replace(/\\/g, '/').replace(/^\.\//, '') ?? ''
  const fileComments = useMemo(
    () =>
      activeCommenting ? activeCommenting.comments.filter((c) => c.path === normalizedPath) : [],
    [activeCommenting, normalizedPath],
  )
  const composer = composerState?.key === key && activeCommenting ? composerState.target : null
  const submitComment = (target: DiffCommentTarget, text: string) => {
    if (!activeCommenting || !normalizedPath) return
    activeCommenting.onSave({
      id: target.editing?.id ?? crypto.randomUUID(),
      path: normalizedPath,
      side: target.side,
      line: target.line,
      text,
      ...(target.code !== undefined ? { code: target.code } : {}),
    })
    setComposerState(null)
  }
  useEffect(() => {
    if (!path) return
    let disposed = false
    void (
      history
        ? historyRequest<FileDiff>(worktree, history.repo, undefined, history.commit.hash, path)
        : gitDiff(componentPaths(), componentId, path, oldPath, worktree, base)
    )
      .then((d) => {
        if (!disposed) {
          setDiff({ key, diff: d })
          setFailure(null)
        }
      })
      .catch((e) => {
        if (!disposed) setFailure({ key, error: String(e) })
      })
    return () => {
      disposed = true
    }
  }, [componentId, path, oldPath, worktree, base, key, revision, history])

  const loaded = diff?.key === key ? diff.diff : null
  const error = failure?.key === key ? failure.error : ''
  const parsed = useMemo(
    () => (loaded && !loaded.binary ? parsePatch(loaded.patch) : null),
    [loaded],
  )

  useEffect(() => {
    if (lineFocus !== undefined && loaded) {
      const host = focusHost.current
      const line =
        host?.querySelector(`[data-new-line="${lineFocus}"]`) ??
        host?.querySelector(`[data-old-line="${lineFocus}"]`)
      line?.scrollIntoView({ block: 'center' })
    }
  }, [lineFocus, loaded])
  if (!file) return <div className="diff-view hint">Select a file to see its changes.</div>
  const body = () => {
    if (error) return <div className="hint diff-error">{error}</div>
    // Keep showing the previous diff until the new one arrives only if it is the same file.
    if (!loaded) return <PanelStatus kind="loading" message="Loading diff…" />
    if (loaded.binary) return <div className="hint">Binary file changed.</div>
    if (!parsed?.hunks.length) return <div className="hint">No textual changes.</div>
    // The truncation notice stays above the code; the actions live in the header.
    const controls = loaded.truncated && (
      <div className="diff-actions" role="status">
        Patch exceeds the size limit; only the received portion is shown and copied.
      </div>
    )
    if (parsed.hunks.reduce((count, h) => count + h.lines.length, 0) > MAX_LINES)
      return (
        <>
          {controls}
          <WindowedDiff
            key={key}
            parsed={parsed}
            lineFocus={lineFocus}
            commenting={
              activeCommenting
                ? {
                    comments: fileComments,
                    composer,
                    draft: composerState?.draft ?? composer?.editing?.text ?? '',
                    onDraft: (draft) => setComposerState((prev) => prev && { ...prev, draft }),
                    onOpenComposer: (target) => setComposerState({ key, target }),
                    onCancelComposer: () => setComposerState(null),
                    onSubmitComment: submitComment,
                    onDeleteComment: activeCommenting.onDelete,
                  }
                : undefined
            }
          />
        </>
      )
    let budget = MAX_LINES
    const gutter = { '--gutter': `${diffGutterSize(parsed)}ch` } as CSSProperties
    const cut = loaded.truncated || parsed.hunks.reduce((n, h) => n + h.lines.length, 0) > MAX_LINES
    const commentsFor = (side: 'old' | 'new', line: number | undefined) =>
      line === undefined ? [] : fileComments.filter((c) => c.side === side && c.line === line)
    return (
      <>
        {controls}
        <div className="diff" style={gutter} role="table">
          {parsed.hunks.map((h, i) => {
            if (budget <= 0) return null
            const lines = h.lines.slice(0, budget)
            budget -= lines.length
            return (
              <Fragment key={i}>
                <div className="diff-hunk" role="row">
                  <span className="diff-hunk-range">{hunkRange(h)}</span>
                  {h.context && <span className="diff-hunk-context">{h.context}</span>}
                </div>
                {lines.map((l, j) => {
                  const target = activeCommenting ? lineCommentTarget(l) : null
                  const lineComments = activeCommenting
                    ? [
                        ...(l.old !== undefined && l.new === undefined
                          ? commentsFor('old', l.old)
                          : [...commentsFor('old', l.old), ...commentsFor('new', l.new)]),
                      ]
                    : []
                  const showComposer =
                    !!composer &&
                    ((composer.side === 'old' && composer.line === l.old && l.new === undefined) ||
                      (composer.side === 'new' && composer.line === l.new) ||
                      (composer.side === 'old' && composer.line === l.old && l.new !== undefined))
                  return (
                    <Fragment key={j}>
                      <div
                        className={`diff-row ${l.kind}${activeCommenting ? ' commentable' : ''}`}
                        role="row"
                        data-new-line={l.new}
                        data-old-line={l.old}
                      >
                        <span className="diff-num old">{l.old ?? ''}</span>
                        <span className="diff-num new">
                          {target && activeCommenting && (
                            <button
                              type="button"
                              className="diff-comment-add"
                              aria-label={`Comment on line ${target.line} (${target.side})`}
                              title={`Add comment on line ${target.line} (${target.side})`}
                              onClick={(e) => {
                                e.stopPropagation()
                                setComposerState({
                                  key,
                                  target: { side: target.side, line: target.line, code: l.text },
                                })
                              }}
                            >
                              +
                            </button>
                          )}
                          {l.new ?? ''}
                        </span>
                        <span className="diff-sign">
                          {l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ''}
                        </span>
                        <span className="diff-code">{l.text || ' '}</span>
                      </div>
                      {activeCommenting &&
                        lineComments
                          .filter((c) => composer?.editing?.id !== c.id)
                          .map((c) => (
                            <div key={c.id} className="diff-comment-row" role="row">
                              <div className="diff-comment-card">
                                <div className="diff-comment-meta">
                                  <span>
                                    Line {c.line} ({c.side})
                                  </span>
                                  <span className="spacer" />
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setComposerState({
                                        key,
                                        target: {
                                          side: c.side,
                                          line: c.line,
                                          code: c.code,
                                          editing: c,
                                        },
                                      })
                                    }
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => activeCommenting.onDelete(c.id)}
                                  >
                                    Delete
                                  </button>
                                </div>
                                <div className="diff-comment-body">{c.text}</div>
                              </div>
                            </div>
                          ))}
                      {showComposer && composer && (
                        <InlineDiffCommentEditor
                          key={`${composer.side}:${composer.line}:${composer.editing?.id ?? 'new'}`}
                          target={composer}
                          onCancel={() => setComposerState(null)}
                          onSubmit={(text) => submitComment(composer, text)}
                        />
                      )}
                    </Fragment>
                  )
                })}
              </Fragment>
            )
          })}
        </div>
        {cut && <div className="hint">Only the available patch is shown.</div>}
      </>
    )
  }
  // A truncated patch undercounts, so prefer the file list's counts then.
  const counts = parsed && !loaded?.truncated ? parsed : undefined
  // Shown, disabled, while a diff loads so stepping files doesn't reflow the header.
  const actions = !error && (!loaded || parsed?.hunks.length) && (
    <div className="diff-header-actions">
      <CopyButton
        text={loaded?.patch ?? ''}
        label={loaded?.truncated ? 'Copy available patch' : 'Copy patch'}
        disabled={!loaded}
      />
      {!history && file.kind !== 'deleted' && projectId && (
        <button
          onClick={() =>
            void openInEditor(
              { path: file.path },
              { projectId, task: useStore.getState().activeTask, worktree },
            )
          }
        >
          Open in editor
        </button>
      )}
    </div>
  )
  return (
    // Focusable (not a tab stop) so a click into the diff lets ←/→ switch files,
    // once long lines can't scroll further that way.
    <div
      ref={focusHost}
      className={`diff-view ${loaded || error ? '' : 'diff-loading'}`}
      tabIndex={nav ? -1 : undefined}
      onKeyDown={(e) => {
        const delta = nav && stepKey(e, 'diff')
        if (!delta) return
        const { scrollLeft, scrollWidth, clientWidth } = e.currentTarget
        if (delta < 0 ? scrollLeft > 0 : scrollLeft + clientWidth < scrollWidth - 1) return
        e.preventDefault()
        nav.step(delta)
      }}
    >
      <FileHeader
        file={file}
        added={counts?.added}
        removed={counts?.removed}
        nav={nav}
        actions={actions || undefined}
      />
      {body()}
    </div>
  )
}

function InlineDiffCommentEditor({
  target,
  onCancel,
  onSubmit,
}: {
  target: DiffCommentTarget
  onCancel: () => void
  onSubmit: (text: string) => void
}) {
  const [text, setText] = useState(target.editing?.text ?? '')
  const submit = () => {
    const trimmed = text.trim()
    if (!trimmed) return
    onSubmit(trimmed)
  }
  return (
    <div className="diff-comment-row" role="row">
      <div className="diff-comment-editor">
        <textarea
          rows={2}
          autoFocus
          aria-label={`Comment on line ${target.line} (${target.side})`}
          placeholder={`Comment on line ${target.line} (${target.side}) for Fix…`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              onCancel()
            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="diff-comment-actions">
          <span className="hint">Included in Fix for this reviewed commit</span>
          <span className="spacer" />
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={!text.trim()} onClick={submit}>
            {target.editing ? 'Update comment' : 'Save comment'}
          </button>
        </div>
      </div>
    </div>
  )
}
