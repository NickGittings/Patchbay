import { useLayoutEffect, useRef } from 'react'
import { ExtensionView } from '../extensions/views'
import { useExtensionViews } from '../extensions/useExtensionViews'

/**
 * Navigation's dock: the views extensions contribute to it. Terminals never show here; they tile
 * in Build, Plan or Review, and Chat's own drawer holds its agents.
 */
export default function ExtensionDock() {
  const extensionViews = useExtensionViews('dock')
  const view = extensionViews.selected ?? extensionViews.views[0]?.id ?? null
  const strip = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = strip.current
    if (!element) return
    const reveal = () =>
      element.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(element)
    return () => observer.disconnect()
  }, [view])
  return (
    <div className="panel extension-dock">
      <div className="dock-header">
        <div className="tabs dock-tabs" ref={strip} aria-label="Dock tabs">
          {extensionViews.views.map((v) => (
            <button
              key={v.id}
              className={`tab ${v.id === view ? 'active' : ''}`}
              data-extension-view-tab={v.id}
              title={v.title}
              aria-pressed={v.id === view}
              onClick={() => extensionViews.setSelected(v.id)}
            >
              <span className="dock-tab-label">{v.title}</span>
            </button>
          ))}
        </div>
      </div>
      {view ? <ExtensionView id={view} /> : <div className="terminal-area" />}
    </div>
  )
}
