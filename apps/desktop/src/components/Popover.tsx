import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

import { createPortal } from 'react-dom'

import { CloseMenu, MenuOpens } from './menuContext'

export type PopoverProps = {
  label: ReactNode
  title?: string
  /** The trigger's accessible name, when `title` alone doesn't say which item it acts on. */
  triggerLabel?: string
  align?: 'left' | 'right'
  className?: string
  triggerClassName?: string
  listClassName?: string
  caret?: boolean
  keepMounted?: boolean
  /**
   * Render outside scrollable panels, positioning the list beside its trigger. Inside a modal
   * dialog the list stays in that dialog, so assistive tech doesn't treat it as inert.
   */
  portal?: boolean
  /** With `portal`, open above the trigger (for controls along the window's bottom edge). */
  above?: boolean
  /** Open the same popup at a context-menu pointer position whenever this object changes. */
  contextRequest?: { x: number; y: number }
  disabled?: boolean
  children: ReactNode
}

/**
 * A trigger button and a popup. While open the popup holds focus, so keys never reach a terminal
 * underneath. Escape, the trigger or the window losing focus closes it and hands focus back to
 * whatever had it before (the trigger, when opened from the keyboard); a press elsewhere or focus
 * moving away just closes it. With `keepMounted` the popup stays rendered (hidden) while closed,
 * so content that loads state is ready when it opens. `Menu` adds list keyboard handling on top.
 */
/**
 * The enclosing modal dialog, so assistive tech doesn't treat the popup as inert behind it, unless
 * that dialog is the containing block for fixed elements: its overflow would then clip the popup.
 */
function portalTarget(from: HTMLElement | null): HTMLElement {
  const modal = from?.closest<HTMLElement>('[aria-modal="true"]')
  if (!modal) return document.body
  const style = getComputedStyle(modal)
  const contains =
    style.transform !== 'none' ||
    style.filter !== 'none' ||
    style.backdropFilter !== 'none' ||
    style.perspective !== 'none' ||
    /paint|layout|strict|content/.test(style.contain) ||
    /transform|filter|perspective/.test(style.willChange)
  return contains ? document.body : modal
}

export default function Popover({
  label,
  title,
  triggerLabel,
  align = 'left',
  className = '',
  triggerClassName = '',
  listClassName = '',
  caret = true,
  keepMounted = false,
  portal = false,
  above = false,
  disabled = false,
  contextRequest,
  role = 'dialog',
  initialFocus,
  onOpenKeyDown,
  openRequest = 0,
  children,
}: PopoverProps & {
  role?: 'menu' | 'dialog'
  /** What takes focus on open, instead of the popup itself. */
  initialFocus?: (list: HTMLElement, keyboard: boolean) => HTMLElement | undefined
  /** Opens the popup whenever it changes to another nonzero value; an open popup stays open. */
  openRequest?: number
  /** Keys pressed while open, other than Escape. */
  onOpenKeyDown?: (
    e: KeyboardEvent<HTMLDivElement>,
    popover: { close: (restore: boolean) => void; list: HTMLElement | null },
  ) => void
}) {
  // `keyboard`: opened with Enter/Space/ArrowDown.
  const [open, setOpen] = useState<false | { keyboard: boolean; at?: { x: number; y: number } }>(
    false,
  )
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  // Where focus was when the popup opened. The trigger never takes focus on a mouse press, so
  // this is read once at open time.
  const previous = useRef<HTMLElement | null>(null)
  if (disabled && open) setOpen(false)
  const [opens, setOpens] = useState(0)
  // Where a portalled popup renders, resolved before first paint (undefined until then) so a
  // `keepMounted` popup mounts once, in place.
  const [container, setContainer] = useState<HTMLElement>()
  const [position, setPosition] = useState({ left: 0, top: 0, origin: '' })
  const contains = (active: Node | null) =>
    !!active && (!!root.current?.contains(active) || !!list.current?.contains(active))

  useLayoutEffect(() => {
    if (portal) setContainer(portalTarget(root.current))
  }, [portal])

  const openPopup = (keyboard: boolean) => {
    const active = document.activeElement
    previous.current = keyboard
      ? trigger.current
      : active instanceof HTMLElement && active !== document.body && !active.closest('.menu-list')
        ? active
        : null
    setOpen({ keyboard })
    setOpens((n) => n + 1)
  }

  const [handledContext, setHandledContext] = useState(contextRequest)
  if (contextRequest !== handledContext) {
    setHandledContext(contextRequest)
    if (contextRequest) {
      setOpen({ keyboard: false, at: contextRequest })
      setOpens((n) => n + 1)
    }
  }
  useLayoutEffect(() => {
    if (!open || !open.at || previous.current) return
    const active = document.activeElement
    previous.current =
      active instanceof HTMLElement && active !== document.body && !contains(active)
        ? active
        : trigger.current
  }, [open])

  /** Close, handing focus back if it is still inside the popup (or nowhere). */
  const close = (restore: boolean) => {
    const active = document.activeElement
    if (!active || active === document.body || contains(active)) {
      const back = restore && previous.current?.isConnected ? previous.current : null
      if (back) back.focus()
      else if (active instanceof HTMLElement && contains(active)) active.blur()
    }
    previous.current = null
    setOpen(false)
  }
  // Only a new request opens it, never a re-render while closed.
  const [handled, setHandled] = useState(openRequest)
  if (openRequest !== handled) {
    setHandled(openRequest)
    if (!open) {
      setOpen({ keyboard: false })
      setOpens((n) => n + 1)
    }
  }
  const latest = useRef({ close, initialFocus })
  useEffect(() => {
    latest.current = { close, initialFocus }
  })

  // Follows the trigger every frame while open, since any reflow (not only a scroll or resize)
  // can move it; `setPosition` skips unchanged positions, so a still layout doesn't re-render.
  useLayoutEffect(() => {
    if (!open || !portal) return
    let frame = 0
    const place = () => {
      // A portalled popup lives in document.body, so hiding an ancestor (e.g. Chat's composer
      // under the terminal drawer or History) leaves it orphaned unless we close it here.
      if (root.current?.closest('[hidden]')) {
        latest.current.close(false)
        return
      }
      const anchor = trigger.current?.getBoundingClientRect()
      const el = list.current
      const popup = el?.getBoundingClientRect()
      if (anchor && el && popup) {
        // Mid-entrance the popup is scaled about its transform origin, which shifts and shrinks its
        // rect; undo that so placement uses its laid-out box and it doesn't slide as it grows.
        const width = el.offsetWidth
        const height = el.offsetHeight
        const scale = width ? popup.width / width : 1
        const [ox = 0, oy = 0] = getComputedStyle(el).transformOrigin.split(' ').map(parseFloat)
        const boxLeft = popup.left - ox * (1 - scale)
        const boxTop = popup.top - oy * (1 - scale)
        // A filtered or transformed ancestor (a dialog's overlay) offsets fixed positioning.
        const originX = boxLeft - (parseFloat(el.style.left) || 0)
        const originY = boxTop - (parseFloat(el.style.top) || 0)
        const viewLeft = Math.max(
          8,
          Math.min(
            open.at ? open.at.x : align === 'right' ? anchor.right - width : anchor.left,
            window.innerWidth - width - 8,
          ),
        )
        const viewTop = Math.max(
          8,
          Math.min(
            open.at ? open.at.y : above ? anchor.top - height - 4 : anchor.bottom + 4,
            window.innerHeight - height - 8,
          ),
        )
        const left = viewLeft - originX
        const top = viewTop - originY
        // Grow from the point that opened it (the trigger's corner or the pointer), even after
        // the popup was pushed back inside the window.
        const pointX = open.at ? open.at.x : align === 'right' ? anchor.right : anchor.left
        const pointY = open.at ? open.at.y : above ? anchor.top : anchor.bottom
        const origin = `${Math.round(pointX - viewLeft)}px ${Math.round(pointY - viewTop)}px`
        setPosition((old) =>
          old.left === left && old.top === top && old.origin === origin
            ? old
            : { left, top, origin },
        )
      }
      frame = requestAnimationFrame(place)
    }
    place()
    return () => cancelAnimationFrame(frame)
  }, [open, portal, align, above])

  useEffect(() => {
    if (!open) return
    const listEl = list.current
    if (listEl) (latest.current.initialFocus?.(listEl, open.keyboard) ?? listEl).focus()
    // A press outside closes the popup without swallowing it, so the next control still gets it;
    // presses in frames or other windows blur this one. Pressing another popup's trigger hands
    // focus back first, so that one can return it to the same place.
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Element
      if (contains(target)) return
      latest.current.close(!!target.closest?.('.menu-trigger'))
    }
    const onBlur = () => latest.current.close(true)
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [open])

  // If the focused element went away (an attention item resolved), focus fell to <body>; take it
  // back so the popup keeps hearing keys.
  useEffect(() => {
    if (open && document.activeElement === document.body) list.current?.focus()
  })

  // Unmounted while open and focused (the attention list emptied): focus has fallen to <body>,
  // so hand it back to where it was.
  useEffect(() => {
    const saved = previous
    return () => {
      const back = saved.current
      if (back?.isConnected && document.activeElement === document.body) back.focus()
    }
  }, [])

  const popup = (
    <div
      ref={list}
      className={`menu-list ${align}${portal && above ? ' above' : ''} ${listClassName}`}
      role={role}
      aria-label={title}
      style={
        portal
          ? {
              position: 'fixed',
              left: position.left,
              top: position.top,
              right: 'auto',
              transformOrigin: position.origin || undefined,
            }
          : undefined
      }
      tabIndex={-1}
      hidden={!open}
    >
      <MenuOpens.Provider value={opens}>
        <CloseMenu.Provider value={() => close(true)}>{children}</CloseMenu.Provider>
      </MenuOpens.Provider>
    </div>
  )

  return (
    <div
      className={`menu ${className}`}
      ref={root}
      onKeyDown={(e) => {
        if (!open) {
          if (e.key === 'ArrowDown' && e.target === trigger.current) {
            e.preventDefault()
            openPopup(true)
          }
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close(true)
          return
        }
        onOpenKeyDown?.(e, { close, list: list.current })
      }}
      onBlur={(e) => {
        // Focus moved to another control (the command palette opening, say).
        if (open && e.relatedTarget && !contains(e.relatedTarget)) close(false)
      }}
    >
      <button
        ref={trigger}
        // Never a form's submit button: a menu inside a form only opens.
        type="button"
        className={`menu-trigger ${triggerClassName}`}
        aria-haspopup={role}
        aria-expanded={!!open}
        aria-label={triggerLabel}
        title={title}
        disabled={disabled}
        // Keep focus where it is (a terminal, say) so it can be handed back on close.
        onMouseDown={(e) => e.preventDefault()}
        // `detail` is 0 when the click came from Enter or Space.
        onClick={(e) => (open ? close(true) : openPopup(e.detail === 0))}
      >
        {label}
        {caret && (
          <span className="menu-caret" aria-hidden>
            ▾
          </span>
        )}
      </button>
      {(open || keepMounted) && (portal ? container && createPortal(popup, container) : popup)}
    </div>
  )
}
