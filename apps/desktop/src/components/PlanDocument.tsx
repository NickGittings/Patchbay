import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Markdown from './findings/Markdown'
import './plan.css'

/**
 * Pure presentation for a saved or proposed Markdown plan: renders Markdown by default, with an
 * optional Edit toggle that swaps in an auto-sized monospace editor and action footer.
 */
export default function PlanDocument({
  value,
  onChange,
  editable = false,
  editing: controlledEditing,
  onEditingChange,
  busy = false,
  readOnly = false,
  edited = false,
  overwrite = false,
  hint,
  title,
  subtitle,
  emptyText = 'No plan yet. Ask the planner, or write one.',
  placeholder = 'Write a plan in Markdown…',
  onClear,
  onReload,
  onSave,
  fitRef,
}: {
  value: string
  onChange?: (text: string) => void
  /** Allow switching between rendered Markdown and the editor. */
  editable?: boolean
  editing?: boolean
  onEditingChange?: (editing: boolean) => void
  busy?: boolean
  /** True when the file is truncated (> 64 KiB) or otherwise non-writable. */
  readOnly?: boolean
  edited?: boolean
  overwrite?: boolean
  hint?: string
  title?: string
  subtitle?: string
  emptyText?: string
  placeholder?: string
  onClear?: () => void
  onReload?: () => void
  onSave?: () => void
  /** The editor grows to at most half this element's height (default: the window's). */
  fitRef?: RefObject<HTMLElement | null>
}) {
  const [localEditing, setLocalEditing] = useState(false)
  const editing = editable && (controlledEditing ?? localEditing)
  const setEditing = (next: boolean) => {
    if (onEditingChange) onEditingChange(next)
    else setLocalEditing(next)
  }

  const areaRef = useRef<HTMLTextAreaElement>(null)
  // Auto-size the textarea to fit its content, up to half the `fitRef` (or window) height.
  const syncHeight = () => {
    const area = areaRef.current
    if (!area) return
    const host = fitRef?.current
    const max = Math.max(200, Math.floor((host?.clientHeight || window.innerHeight) * 0.5))
    area.style.height = 'auto'
    const next = Math.min(Math.max(area.scrollHeight, 132), max)
    area.style.height = `${next}px`
    area.style.overflowY = area.scrollHeight > max ? 'auto' : 'hidden'
  }
  const syncRef = useRef(syncHeight)
  useLayoutEffect(() => {
    syncRef.current = syncHeight
    if (editing) syncHeight()
  })
  // One observer per editing session, not per keystroke.
  useEffect(() => {
    const host = fitRef?.current
    if (!editing || !host) return
    const observer = new ResizeObserver(() => syncRef.current())
    observer.observe(host)
    return () => observer.disconnect()
  }, [editing, fitRef])

  const hasContent = value.trim().length > 0
  const canSave = !busy && !readOnly && (edited || overwrite)
  const showHeader = Boolean(title || editable)
  // Hint and Save stay reachable in preview, including when the edited plan is empty.
  const previewFooter = editable && (hint || (canSave && onSave)) && (
    <footer className="plan-doc-footer">
      {hint && (
        <p className="plan-doc-hint" data-tone={overwrite ? 'warning' : undefined}>
          {hint}
        </p>
      )}
      {canSave && onSave && (
        <div className="plan-doc-actions">
          <button type="button" className="primary" onClick={onSave}>
            Save
          </button>
        </div>
      )}
    </footer>
  )

  return (
    <div className="plan-doc">
      {showHeader && (
        <header className="plan-doc-header">
          <div className="plan-doc-title-group">
            {title && <h3 className="plan-section-heading">{title}</h3>}
            {editable && (edited || overwrite) && (
              <span className="plan-doc-badge" data-tone={overwrite ? 'warning' : undefined}>
                {overwrite ? 'Conflict' : 'Unsaved'}
              </span>
            )}
          </div>
          {editable && (
            <div className="plan-doc-header-actions">
              {!editing && onReload && (
                <button type="button" className="plan-text-btn" disabled={busy} onClick={onReload}>
                  Reload
                </button>
              )}
              <button
                type="button"
                className="plan-doc-toggle"
                aria-pressed={editing}
                disabled={busy && !editing && !hasContent}
                onClick={() => setEditing(!editing)}
              >
                {editing ? 'Preview' : 'Edit'}
              </button>
            </div>
          )}
        </header>
      )}
      {subtitle && <p className="plan-doc-subtitle">{subtitle}</p>}

      {editing ? (
        <div key="edit" className="plan-doc-pane plan-doc-edit">
          <textarea
            ref={areaRef}
            className="plan-doc-textarea"
            aria-label={title ?? 'Plan document'}
            spellCheck={false}
            placeholder={placeholder}
            value={value}
            disabled={busy}
            readOnly={readOnly}
            onChange={(e) => onChange?.(e.target.value)}
          />
          <footer className="plan-doc-footer">
            {hint && (
              <p className="plan-doc-hint" data-tone={overwrite ? 'warning' : undefined}>
                {hint}
              </p>
            )}
            <div className="plan-doc-actions">
              {onClear && (
                <button
                  type="button"
                  disabled={busy || readOnly || !value}
                  title="Empty the plan, so agents started afterwards get none"
                  onClick={onClear}
                >
                  Clear
                </button>
              )}
              {onReload && (
                <button type="button" disabled={busy} onClick={onReload}>
                  Reload
                </button>
              )}
              {onSave && (
                <button
                  type="button"
                  className={canSave ? 'primary' : undefined}
                  disabled={!canSave}
                  onClick={onSave}
                >
                  Save
                </button>
              )}
            </div>
          </footer>
        </div>
      ) : busy && !hasContent ? (
        <div key="loading" className="plan-doc-pane plan-doc-empty">
          <p>Loading plan…</p>
        </div>
      ) : hasContent ? (
        <div key="preview" className="plan-doc-pane plan-doc-body">
          <Markdown text={value} />
          {previewFooter}
        </div>
      ) : (
        <div key="empty" className="plan-doc-pane plan-doc-empty">
          <p>{emptyText}</p>
          {editable && !readOnly && (
            <button
              type="button"
              className="plan-text-btn plan-doc-write"
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              Write plan
            </button>
          )}
          {previewFooter}
        </div>
      )}
    </div>
  )
}
