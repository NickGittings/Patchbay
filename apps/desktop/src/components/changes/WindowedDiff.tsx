import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { diffGutterSize, type ParsedDiff } from '../../lib/diff'
import {
  diffRows,
  diffTextWidth,
  firstDiffRow,
  lineCommentTarget,
  type DiffCommentTarget,
} from '../../lib/diffWindow'
import type { DiffComment } from '../../types'

export interface WindowedDiffComments {
  comments: DiffComment[]
  draft: string
  onDraft: (text: string) => void
  composer: DiffCommentTarget | null
  onOpenComposer: (target: DiffCommentTarget) => void
  onCancelComposer: () => void
  onSubmitComment: (target: DiffCommentTarget, text: string) => void
  onDeleteComment: (id: string) => void
}

function InlineCommentCard({
  comment,
  onEdit,
  onDelete,
}: {
  comment: DiffComment
  onEdit: () => void
  onDelete: () => void
}) {
  return (
    <div className="diff-comment-card">
      <div className="diff-comment-meta">
        <span>
          Line {comment.line} ({comment.side})
        </span>
        <span className="spacer" />
        <button type="button" onClick={onEdit}>
          Edit
        </button>
        <button type="button" onClick={onDelete}>
          Delete
        </button>
      </div>
      <div className="diff-comment-body">{comment.text}</div>
    </div>
  )
}

function InlineCommentComposer({
  text,
  setText,
  target,
  onCancel,
  onSubmit,
}: {
  text: string
  setText: (text: string) => void
  target: DiffCommentTarget
  onCancel: () => void
  onSubmit: (text: string) => void
}) {
  const submit = () => {
    const trimmed = text.trim()
    if (!trimmed) return
    onSubmit(trimmed)
  }
  return (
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
  )
}

/** Render a bounded range of the received patch, including overscan. */
export default function WindowedDiff({
  parsed,
  lineFocus,
  commenting,
}: {
  parsed: ParsedDiff
  lineFocus?: number
  commenting?: WindowedDiffComments
}) {
  const host = useRef<HTMLDivElement>(null)
  const rows = useMemo(
    () => diffRows(parsed, commenting?.comments ?? [], commenting?.composer ?? null),
    [parsed, commenting?.comments, commenting?.composer],
  )
  const gutter = useMemo(() => diffGutterSize(parsed), [parsed])
  const scrolled = useRef<{ parsed: ParsedDiff; line: number } | undefined>(undefined)
  const focused = useRef<{ parsed: ParsedDiff; line: number } | undefined>(undefined)
  const [viewport, setViewport] = useState({ top: 0, height: 600 })
  const width = useMemo(() => {
    const context = document.createElement('canvas').getContext('2d')
    if (!context) return 1000
    const style = getComputedStyle(document.documentElement)
    const mono = style.getPropertyValue('--mono')
    const sans = style.getPropertyValue('--sans')
    return (
      Math.ceil(
        rows.reduce((max, row) => {
          if (row.kind !== 'line' && row.kind !== 'hunk') return max
          context.font =
            row.kind === 'line'
              ? `${row.line.kind === 'note' ? 'italic ' : ''}12px ${mono}`
              : `11px ${sans}`
          const measure = (text: string) => context.measureText(text).width
          return Math.max(
            max,
            diffTextWidth(row.kind === 'line' ? row.line.text : row.label, measure),
          )
        }, 0),
      ) + 52 // Code padding and hunk padding, in addition to the grid columns below.
    )
  }, [rows])
  useEffect(() => {
    const element = host.current!
    const scroll = element.closest<HTMLElement>('.diff-view')!
    const measure = () => {
      setViewport({
        top: scroll.getBoundingClientRect().top - element.getBoundingClientRect().top,
        height: scroll.clientHeight,
      })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(scroll)
    scroll.addEventListener('scroll', measure, { passive: true })
    measure()
    return () => {
      observer.disconnect()
      scroll.removeEventListener('scroll', measure)
    }
  }, [])
  useEffect(() => {
    if (
      lineFocus === undefined ||
      (scrolled.current?.parsed === parsed && scrolled.current.line === lineFocus)
    )
      return
    const row =
      rows.find((r) => r.kind === 'line' && r.line.new === lineFocus) ??
      rows.find((r) => r.kind === 'line' && r.line.old === lineFocus)
    const element = host.current
    const scroll = element?.closest<HTMLElement>('.diff-view')
    if (!row || !element || !scroll) return
    scroll.scrollTop +=
      element.getBoundingClientRect().top -
      scroll.getBoundingClientRect().top +
      row.offset -
      scroll.clientHeight / 2
    scrolled.current = { parsed, line: lineFocus }
    setViewport({ top: row.offset - scroll.clientHeight / 2, height: scroll.clientHeight })
  }, [lineFocus, parsed, rows])
  useEffect(() => {
    if (
      lineFocus === undefined ||
      (focused.current?.parsed === parsed && focused.current.line === lineFocus)
    )
      return
    const element = host.current
    const target =
      element?.querySelector<HTMLElement>(`[data-new-line="${lineFocus}"]`) ??
      element?.querySelector<HTMLElement>(`[data-old-line="${lineFocus}"]`)
    if (target) {
      target.focus({ preventScroll: true })
      focused.current = { parsed, line: lineFocus }
    }
  }, [lineFocus, parsed, rows, viewport])
  const first = Math.max(0, firstDiffRow(rows, viewport.top) - 20)
  let end = first
  while (end < rows.length && rows[end].offset < viewport.top + viewport.height) end++
  end = Math.min(rows.length, end + 20)
  const total = rows.at(-1)!.offset + rows.at(-1)!.height
  return (
    <div
      ref={host}
      className="diff windowed-diff"
      role="table"
      aria-label="File changes"
      aria-rowcount={rows.length}
      style={
        {
          '--gutter': `${gutter}ch`,
          minWidth: `calc(${width}px + ${2 * gutter + 2}ch)`,
          tabSize: 8,
        } as CSSProperties
      }
    >
      <div aria-hidden="true" style={{ height: rows[first]?.offset ?? 0 }} />
      {rows.slice(first, end).map((row, i) => {
        if (row.kind === 'line') {
          const target = commenting ? lineCommentTarget(row.line) : null
          return (
            <div
              key={first + i}
              role="row"
              tabIndex={-1}
              aria-rowindex={first + i + 1}
              className={`diff-row ${row.line.kind}${commenting ? ' commentable' : ''}`}
              style={{ height: row.height }}
              data-new-line={row.line.new}
              data-old-line={row.line.old}
            >
              <span role="cell" className="diff-num old">
                {row.line.old ?? ''}
              </span>
              <span role="cell" className="diff-num new">
                {target && commenting && (
                  <button
                    type="button"
                    className="diff-comment-add"
                    aria-label={`Comment on line ${target.line} (${target.side})`}
                    title={`Add comment on line ${target.line} (${target.side})`}
                    onClick={(e) => {
                      e.stopPropagation()
                      commenting.onOpenComposer({
                        side: target.side,
                        line: target.line,
                        code: row.line.text,
                      })
                    }}
                  >
                    +
                  </button>
                )}
                {row.line.new ?? ''}
              </span>
              <span role="cell" className="diff-sign">
                {row.line.kind === 'add' ? '+' : row.line.kind === 'del' ? '−' : ''}
              </span>
              <span role="cell" className="diff-code">
                {row.line.text || ' '}
              </span>
            </div>
          )
        }
        if (row.kind === 'comment' && commenting) {
          return (
            <div
              key={`c-${row.comment.id}`}
              role="row"
              aria-rowindex={first + i + 1}
              className="diff-comment-row"
              style={{ height: row.height, overflow: 'auto' }}
            >
              <InlineCommentCard
                comment={row.comment}
                onEdit={() =>
                  commenting.onOpenComposer({
                    side: row.comment.side,
                    line: row.comment.line,
                    code: row.comment.code,
                    editing: row.comment,
                  })
                }
                onDelete={() => commenting.onDeleteComment(row.comment.id)}
              />
            </div>
          )
        }
        if (row.kind === 'composer' && commenting) {
          return (
            <div
              key={`e-${row.target.side}-${row.target.line}-${row.target.editing?.id ?? 'new'}`}
              role="row"
              aria-rowindex={first + i + 1}
              className="diff-comment-row"
              style={{ height: row.height, overflow: 'auto' }}
            >
              <InlineCommentComposer
                text={commenting.draft}
                setText={commenting.onDraft}
                target={row.target}
                onCancel={commenting.onCancelComposer}
                onSubmit={(text) => commenting.onSubmitComment(row.target, text)}
              />
            </div>
          )
        }
        return (
          <div
            key={first + i}
            role="row"
            tabIndex={-1}
            aria-rowindex={first + i + 1}
            className="diff-hunk"
            style={{ height: row.height, marginTop: 0, boxSizing: 'border-box' }}
          >
            <span role="cell">{row.label}</span>
          </div>
        )
      })}
      <div aria-hidden="true" style={{ height: total - (rows[end]?.offset ?? total) }} />
    </div>
  )
}
