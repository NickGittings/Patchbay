import { useEffect, useRef, useState } from 'react'
import Dialog from './Dialog'
import { useStore } from '../store'
import { railViews, selectRailView, toggleChatMode } from '../lib/rail'
import {
  SCOPE_LABELS,
  SHORTCUT_IDS,
  SHORTCUTS,
  VIEW_SHORTCUT_IDS,
  shortcutKeys,
  type ShortcutScope,
} from '../lib/shortcuts'
import {
  isTutorialShortcut,
  OPEN_DIALOG_SELECTOR,
  resetHints,
  setHintsEnabled,
  TUTORIAL_EVENT,
  useHints,
  type TutorialTab,
} from '../lib/onboarding'
import type { View } from '../types'

const DIALOG_TITLE = 'Tutorial and shortcuts'

const VIEW_NOTES: Record<View, string> = {
  navigation: 'The map: components, their terminals, agents and health.',
  plan: 'Shape a plan across components with a planner agent.',
  implementation: 'Run component terminals and builders side by side for the active worktree.',
  review: 'Review every change before it merges.',
}

/** The tutorial window: opened from Settings, search, ⌘/ or Welcome, never on its own. */
export default function TutorialDialog() {
  const [tab, setTab] = useState<TutorialTab | null>(null)
  const tabRef = useRef(tab)
  useEffect(() => {
    tabRef.current = tab
  }, [tab])
  useEffect(() => {
    const show = (e: Event) => setTab((e as CustomEvent<TutorialTab>).detail ?? 'flow')
    const key = (e: KeyboardEvent) => {
      if (!isTutorialShortcut(e)) return
      // Ctrl combinations belong to the focused terminal.
      if (e.ctrlKey && !e.metaKey && e.target instanceof Element && e.target.closest('.xterm'))
        return
      const current = tabRef.current
      if (!current) {
        if (document.querySelector(OPEN_DIALOG_SELECTOR)) return
        e.preventDefault()
        e.stopPropagation()
        setTab('shortcuts')
        return
      }
      e.preventDefault()
      e.stopPropagation()
      if (current === 'flow') {
        setTab('shortcuts')
        return
      }
      const closeButton = document.querySelector<HTMLButtonElement>(
        `.tutorial-dialog button[aria-label="Close ${DIALOG_TITLE}"]`,
      )
      if (closeButton) closeButton.click()
      else setTab(null)
    }
    window.addEventListener(TUTORIAL_EVENT, show)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener(TUTORIAL_EVENT, show)
      window.removeEventListener('keydown', key, true)
    }
  }, [])
  if (!tab) return null
  return (
    <Dialog
      title={DIALOG_TITLE}
      subtitle="How work moves through Patchbay, and the keys that get you around"
      className="tutorial-dialog"
      onClose={() => setTab(null)}
      footer={<TipsControls />}
    >
      <div className="tabs" role="tablist">
        {(['flow', 'shortcuts'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={`tab${tab === t ? ' active' : ''}`}
            onClick={() => setTab(t)}
          >
            {t === 'flow' ? 'Flow' : 'Shortcuts'}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="tutorial-body">
        {tab === 'flow' ? <Flow onDone={() => setTab(null)} /> : <ShortcutList />}
      </div>
    </Dialog>
  )
}

function Flow({ onDone }: { onDone: () => void }) {
  const project = useStore((s) => !!s.project)
  const chatMode = useStore((s) => s.chatMode)
  const view = useStore((s) => s.view)
  const showMe = (go: () => void) => () => {
    go()
    onDone()
  }
  return (
    <>
      <ol className="tutorial-steps">
        <li>
          <strong>Map</strong> Open a folder. Patchbay turns its packages and repos into components,
          linked by what they depend on.
        </li>
        <li>
          <strong>Run</strong> Each component has its own terminals and agents, briefed with its
          context.
        </li>
        <li>
          <strong>Ship</strong> Plan across components, build side by side, and review every change
          before it merges.
        </li>
      </ol>
      <p className="hint">
        There are two ways through the same work. Use whichever suits the task; you can switch at
        any time with <kbd>{shortcutKeys(SHORTCUT_IDS.chatMode)}</kbd>.
      </p>
      <div className="tutorial-routes">
        <section>
          <h3>Full views</h3>
          <p className="hint">Each stage gets its own screen, so you can steer every step.</p>
          <ul>
            {railViews.map((v) => (
              <li key={v.id}>
                <span>
                  <strong>{v.label}</strong> <kbd>{shortcutKeys(VIEW_SHORTCUT_IDS[v.id])}</kbd>
                  <br />
                  <span className="hint">{VIEW_NOTES[v.id]}</span>
                </span>
                <button
                  disabled={!project || (!chatMode && view === v.id)}
                  onClick={showMe(() => selectRailView(v.id))}
                >
                  Show me
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section>
          <h3>Chat mode</h3>
          <p className="hint">
            Talk to one lead agent: ask it to plan, build, review, fix or merge. The same stages run
            in one conversation, and quick questions or one-off jobs fit here too. You can also ask
            the lead to queue Auto runs, each covering plan, build, review and merge.
          </p>
          <ul>
            <li>
              <span>
                <strong>Chat mode</strong> <kbd>{shortcutKeys(SHORTCUT_IDS.chatMode)}</kbd>
                <br />
                <span className="hint">
                  Switch chats with {shortcutKeys(SHORTCUT_IDS.chatHistory)}.
                </span>
              </span>
              <button
                disabled={!project || chatMode}
                onClick={showMe(() => {
                  if (!useStore.getState().chatMode) toggleChatMode()
                })}
              >
                Show me
              </button>
            </li>
          </ul>
        </section>
      </div>
      {!project && <p className="hint">Open a project folder to try the “Show me” buttons.</p>}
    </>
  )
}

function ShortcutList() {
  const scopes = [...new Set(SHORTCUTS.map((s) => s.scope))] as ShortcutScope[]
  return (
    <>
      {scopes.map((scope) => (
        <section key={scope} className="tutorial-shortcuts">
          <h3>{SCOPE_LABELS[scope]}</h3>
          <dl>
            {SHORTCUTS.filter((s) => s.scope === scope).map((s) => (
              <div key={s.id}>
                <dt>{s.label}</dt>
                <dd>
                  <kbd>{s.keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </>
  )
}

function TipsControls() {
  const enabled = useHints((s) => s.enabled)
  const seen = useHints((s) => s.seen.length)
  return (
    <>
      <label className="notifications-toggle tutorial-tips-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setHintsEnabled(e.target.checked)}
        />{' '}
        Show tips as I go
      </label>
      <button disabled={!seen && enabled} onClick={resetHints}>
        Show tips again
      </button>
    </>
  )
}
