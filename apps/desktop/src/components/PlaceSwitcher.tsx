import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  currentPlaceRows,
  goToPlace,
  initialPlaceIndex,
  stepPlace,
  type PlaceRow,
} from '../lib/recentPlaces'
import { isMac } from '../lib/platform'

const CTRL = isMac ? '⌃' : 'Ctrl'
const OPEN_DIALOG_SELECTOR =
  'dialog[open], [role="dialog"]:not([aria-hidden="true"]):not([hidden]), [role="alertdialog"]:not([aria-hidden="true"]):not([hidden]), .extension-overlay'

/** Swallow the context menu WebKit fires right after a ⌃+click on macOS. */
function swallowContextMenu() {
  const stop = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
  }
  window.addEventListener('contextmenu', stop, true)
  setTimeout(() => window.removeEventListener('contextmenu', stop, true), 0)
}

/**
 * ⌃Tab cycles recent projects and worktrees, like an app switcher: a quick tap returns to the
 * previous place, holding ⌃ and pressing Tab again walks further back (⇧ walks forward), and
 * releasing ⌃ goes there. Esc, another key or the window losing focus cancels.
 */
export default function PlaceSwitcher() {
  const [rows, setRows] = useState<PlaceRow[] | null>(null)
  const [selected, setSelected] = useState(0)
  // Read by the key listeners, which are registered once.
  const state = useRef<{ rows: PlaceRow[] | null; selected: number }>({ rows: null, selected: 0 })
  useEffect(() => {
    const show = (next: PlaceRow[] | null, index = 0) => {
      state.current = { rows: next, selected: index }
      setRows(next)
      setSelected(index)
    }
    const commit = () => {
      const { rows: open, selected: index } = state.current
      show(null)
      const row = open?.[index]
      if (row && !row.current) goToPlace(row)
    }
    const down = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') {
        const open = state.current.rows
        if (!open && (e.defaultPrevented || document.querySelector(OPEN_DIALOG_SELECTOR))) return
        // Taken even from a terminal: Ctrl+Tab sends nothing a shell or TUI relies on.
        e.preventDefault()
        e.stopPropagation()
        const by = e.shiftKey ? -1 : 1
        if (open) show(open, stepPlace(state.current.selected, by, open.length))
        else {
          const next = currentPlaceRows()
          if (!next.some((row) => !row.current)) return
          show(next, initialPlaceIndex(next, by))
        }
        return
      }
      if (!state.current.rows) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        show(null)
      } else if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        commit()
      } else if (!['Control', 'Shift'].includes(e.key)) show(null)
    }
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Control' && state.current.rows) commit()
    }
    const cancel = () => {
      if (state.current.rows) show(null)
    }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', cancel)
    }
  }, [])
  useEffect(() => {
    if (rows)
      document.getElementById(`place-switch-${selected}`)?.scrollIntoView({ block: 'nearest' })
  }, [rows, selected])
  if (!rows) return null
  return createPortal(
    <div
      className="place-switcher"
      role="dialog"
      aria-label="Switch project or worktree"
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        className="place-switcher-list"
        role="listbox"
        aria-label="Recent projects and worktrees"
        aria-activedescendant={`place-switch-${selected}`}
      >
        {rows.map((row, i) => (
          <div
            key={row.key}
            id={`place-switch-${i}`}
            role="option"
            aria-selected={i === selected}
            className={`place-switcher-row${i === selected ? ' active' : ''}`}
            onMouseDown={(e) => {
              // Commit on mousedown: while ⌃ is held on macOS, a primary click fires contextmenu
              // rather than click.
              if (e.button !== 0) return
              e.preventDefault()
              if (e.ctrlKey) swallowContextMenu()
              state.current = { rows: null, selected: 0 }
              setRows(null)
              setSelected(0)
              if (!row.current) goToPlace(row)
            }}
          >
            <span className="place-switcher-project">{row.project}</span>
            <span className="place-switcher-worktree">
              {row.worktree}
              {row.current && <span className="worktree-tag">Current</span>}
            </span>
            {row.branch && <small title={row.branch}>{row.branch}</small>}
          </div>
        ))}
      </div>
      <p className="place-switcher-hint">
        Hold {CTRL} and press Tab to move · release to switch · Esc to cancel
      </p>
    </div>,
    document.body,
  )
}
