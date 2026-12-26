import { settledSessions } from '../lib/settledSessions'
import { useEffect, useRef, type KeyboardEvent } from 'react'
import { BUILD_PANEL_ID, BUILD_TABS, buildTabId } from '../lib/buildTabs'
import { useClockTick } from '../lib/clock'
import { foldedStatus, statusTitle, terminalStatus } from '../lib/display'
import { useStore } from '../store'
import type { TabbedTerminal } from './TaskTerminals'
import AddTaskTerminal from './tasks/AddTaskTerminal'
import { StackActions, ValidateActions } from './tasks/TaskActivityPanel'

/** Build's top row: a tab per group of terminals, + to add one, and the open tab's actions. */
export default function BuildTabs({ entries }: { entries: TabbedTerminal[] }) {
  const sessions = useStore((s) => settledSessions(s.sessions))
  const tab = useStore((s) => s.buildTab)
  const list = useRef<HTMLDivElement>(null)
  useClockTick()
  // A reveal can open a tab scrolled out of a narrow strip.
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [tab])
  const onKeyDown = (e: KeyboardEvent) => {
    const at = BUILD_TABS.findIndex((t) => t.id === tab)
    const last = BUILD_TABS.length - 1
    const next = {
      ArrowLeft: at === 0 ? last : at - 1,
      ArrowRight: at === last ? 0 : at + 1,
      Home: 0,
      End: last,
    }[e.key]
    if (next === undefined || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    e.preventDefault()
    useStore.getState().setBuildTab(BUILD_TABS[next].id)
    list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }
  return (
    <div className="build-tabs">
      <div
        className="build-tab-list"
        role="tablist"
        aria-label="Terminals"
        ref={list}
        onKeyDown={onKeyDown}
      >
        {BUILD_TABS.map(({ id, label }) => {
          const own = id === 'all' ? entries : entries.filter((e) => e.tab === id)
          // All would only repeat the other tabs' dots.
          const status =
            id === 'all'
              ? undefined
              : foldedStatus(own.map((e) => terminalStatus(e.terminal.kind, sessions[e.sid])))
          return (
            <button
              type="button"
              key={id}
              id={buildTabId(id)}
              className={`build-tab ${status ? `health-${status.health}` : ''}`}
              data-tab={id}
              role="tab"
              aria-selected={tab === id}
              aria-controls={BUILD_PANEL_ID}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => useStore.getState().setBuildTab(id)}
            >
              {label}
              {own.length > 0 && <span className="build-tab-count">{own.length}</span>}
              {status && (
                <span
                  className="status-dot"
                  role="img"
                  aria-label={status.label}
                  title={statusTitle(status)}
                />
              )}
            </button>
          )
        })}
      </div>
      <AddTaskTerminal />
      <span className="spacer" />
      <div className="build-tab-actions">
        {tab === 'stack' && <StackActions />}
        {tab === 'tests' && <ValidateActions />}
      </div>
    </div>
  )
}
