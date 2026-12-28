import { useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import {
  agentSearchInputs,
  agentSearchResults,
  liveAgentIds,
  openAgentResult,
} from '../lib/agentSearch'
import { useChatTeams } from '../lib/chatTeams'
import { fileSearch } from '../lib/ipc'
import { FILE_SEARCH_EVENT, focusComponent, openInEditor } from '../lib/navigation'
import { matchesComponent } from '../lib/hierarchy'
import { defaultSelection } from '../lib/search'
import { focusTerminal } from '../lib/terminals'
import { commandVisible, useWhenContext } from '../extensions/whenContext'
import { executeExtensionCommand } from '../extensions/host'
import { runWorkspaceAction, type WorkspaceAction } from '../lib/workspaceActions'
import type { FileSearchResult } from '../types'
import { SHORTCUT_IDS, shortcutKeys } from '../lib/shortcuts'

interface SearchItem {
  id: string
  title: string
  detail: string
  group: string
  run: () => unknown
  preferred?: boolean
  sessionId?: string
}

const NO_AGENTS: string[] = []
const NO_INPUTS: unknown[] = []

export default function UnifiedSearch({
  actions = [],
  filesOnly = false,
}: {
  actions?: WorkspaceAction[]
  filesOnly?: boolean
}) {
  const projectId = useStore((s) => s.project?.id)
  const task = useStore((s) => s.activeTask)
  const worktree = useStore((s) => s.tasks.find((t) => t.id === s.activeTask)?.worktree)
  const commands = useStore((s) => s.commands)
  const nodes = useStore((s) => s.nodes)
  const [open, setOpen] = useState(false)
  const [priority, setPriority] = useState<'Files' | 'Commands'>('Files')
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState({ scope: '', id: '' })
  const input = useRef<HTMLInputElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const context = useWhenContext(undefined, open)
  // Only what `fileSearch` reads, so switching priority keeps its results.
  const scope = JSON.stringify([projectId, task, query])
  const searchesAgents = open && !filesOnly && !!query.trim()
  // Ids only, so terminal output doesn't re-render search.
  const agentIds = useStore(useShallow((s) => (searchesAgents ? liveAgentIds(s) : NO_AGENTS)))
  const agentInputs = useStore(
    useShallow((s) => (searchesAgents ? agentSearchInputs(s) : NO_INPUTS)),
  )
  const chatTeams = useChatTeams((s) => s.teams)
  const chatRuns = useChatTeams((s) => s.runs)
  const archivedTasks = useChatTeams((s) => s.archivedTasks)
  // Recomputed only when something a row shows changes, not on every key or file response.
  const agents = useMemo(
    () => (searchesAgents ? agentSearchResults(useStore.getState(), query, agentIds) : []),
    // The extra dependencies are what agentSearchResults reads through getState.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
    [searchesAgents, query, agentIds, agentInputs, chatTeams, chatRuns, archivedTasks],
  )
  const [response, setResponse] = useState<{
    scope: string
    items: FileSearchResult[]
    error?: string
  }>()
  const close = (restore = false) => {
    setOpen(false)
    const store = useStore.getState()
    if (store.paletteOpen) store.setPaletteOpen(false)
    if (restore) previousFocus.current?.focus()
  }
  useEffect(() => {
    const show = (group: 'Files' | 'Commands') => {
      if (document.activeElement !== input.current)
        previousFocus.current = document.activeElement as HTMLElement
      setPriority(group)
      setQuery('')
      setSelection({ scope: '', id: '' })
      setOpen(true)
      input.current?.focus()
    }
    const files = () => show('Files')
    const key = (e: KeyboardEvent) => {
      // Pop-outs have no command search, so Shift variants reach the terminal.
      if (filesOnly && e.shiftKey) return
      const terminal = e.target instanceof Element && !!e.target.closest('.xterm')
      if ((e.metaKey || (e.ctrlKey && (!terminal || e.shiftKey))) && e.key.toLowerCase() === 'p') {
        e.preventDefault()
        e.stopPropagation()
        show(e.shiftKey && !filesOnly ? 'Commands' : 'Files')
      }
    }
    window.addEventListener(FILE_SEARCH_EVENT, files)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener(FILE_SEARCH_EVENT, files)
      window.removeEventListener('keydown', key, true)
    }
  }, [filesOnly])
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) {
        setOpen(false)
        const store = useStore.getState()
        if (store.paletteOpen) store.setPaletteOpen(false)
      }
    }
    window.addEventListener('pointerdown', outside)
    return () => window.removeEventListener('pointerdown', outside)
  }, [open])
  useEffect(() => {
    if (filesOnly) return
    const sync = () => {
      if (useStore.getState().paletteOpen) {
        setPriority('Commands')
        setQuery('')
        setSelection({ scope: '', id: '' })
        setOpen(true)
        if (document.activeElement !== input.current)
          previousFocus.current = document.activeElement as HTMLElement
        input.current?.focus()
      } else setOpen(false)
    }
    sync()
    return useStore.subscribe((s, previous) => {
      if (s.paletteOpen !== previous.paletteOpen) sync()
    })
  }, [filesOnly])
  useEffect(() => {
    if (!open || !projectId) return
    let disposed = false
    const timer = setTimeout(() => {
      void fileSearch(query, projectId, task).then(
        (items) => {
          if (!disposed) setResponse({ scope, items })
        },
        (error: unknown) => {
          if (!disposed) setResponse({ scope, items: [], error: String(error) })
        },
      )
    }, 120)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [open, projectId, task, query, scope])
  const current = response?.scope === scope ? response : undefined
  const agentItems: SearchItem[] = agents.map((agent) => ({
    id: `agent:${agent.record.id}`,
    title: agent.title,
    detail: agent.detail,
    group: 'Agents',
    preferred: agent.named,
    sessionId: agent.record.id,
    run: async () => {
      const focused = document.activeElement
      const opened = await openAgentResult(agent.record)
      // Focus that moved during the wait is the user's, such as search opened again.
      if (opened && document.activeElement === focused) focusTerminal(agent.record.id)
    },
  }))
  const fileItems: SearchItem[] = (current?.items ?? []).map((file) => ({
    id: `file:${file.path}`,
    title: file.name,
    detail: file.path,
    group: 'Files',
    run: () => {
      if (projectId) void openInEditor({ path: file.path }, { projectId, task, worktree })
    },
  }))
  const commandItems = filesOnly
    ? []
    : [
        ...actions
          .filter((a) => a.enabled)
          .map((a) => ({ id: a.id, title: a.title, run: () => runWorkspaceAction(a) })),
        ...commands
          .filter((c) => commandVisible(c, context))
          .map((c) => ({
            id: c.id,
            title: c.title,
            run: () =>
              executeExtensionCommand(c.id, [], context.component?.id, undefined, undefined, {
                announce: true,
              }),
          })),
      ]
        .filter((c) => `${c.title} ${c.id}`.toLowerCase().includes(query.toLowerCase()))
        .map((c) => ({ ...c, detail: c.id, group: 'Commands' }))
  // Typed for, never listed whole, so opening search doesn't push files down.
  const componentItems =
    filesOnly || !query.trim()
      ? []
      : nodes
          .filter((n) => matchesComponent(n, query))
          .sort((a, b) => a.data.name.localeCompare(b.data.name))
          .map((n) => ({
            id: `component:${n.id}`,
            title: n.data.name,
            detail: n.data.path === '.' ? 'repo root' : n.data.path,
            group: 'Components',
            run: () => focusComponent(n.id),
          }))
  const groups =
    priority === 'Files'
      ? ['Agents', 'Files', 'Components', 'Commands']
      : ['Commands', 'Agents', 'Components', 'Files']
  const byGroup: Record<string, SearchItem[]> = {
    Agents: agentItems,
    Files: fileItems,
    Components: componentItems,
    Commands: commandItems,
  }
  const items = groups.flatMap((g) => byGroup[g])
  // Remember explicit selections by identity so late file results cannot change the action.
  const explicit = selection.scope === scope ? items.findIndex((i) => i.id === selection.id) : -1
  const pending = priority === 'Files' && !!projectId && !current
  const selected = explicit >= 0 ? explicit : defaultSelection(items, priority, query, pending)
  useEffect(() => {
    if (open)
      document.getElementById(`search-result-${selected}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, selected])
  const execute = (item: (typeof items)[number]) => {
    close()
    input.current?.blur()
    void Promise.resolve()
      .then(item.run)
      .catch((e) => useStore.getState().setMessage(String(e), undefined, undefined, 'error'))
  }
  return (
    <div className="unified-search" ref={root}>
      <input
        ref={input}
        role="combobox"
        aria-label={filesOnly ? 'Search files' : 'Search files, agents and commands'}
        aria-expanded={open}
        aria-controls="search-results"
        aria-autocomplete="list"
        aria-activedescendant={open && items[selected] ? `search-result-${selected}` : undefined}
        placeholder={
          filesOnly
            ? `Search files…  ${shortcutKeys(SHORTCUT_IDS.files)}`
            : `Search files, agents and commands…  ${shortcutKeys(SHORTCUT_IDS.files)} / ${shortcutKeys(SHORTCUT_IDS.commands)}`
        }
        value={query}
        onPointerDown={() => {
          if (document.activeElement !== input.current)
            previousFocus.current = document.activeElement as HTMLElement
        }}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setOpen(true)
          setQuery(e.target.value)
          setSelection({ scope: '', id: '' })
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            close(true)
            input.current?.blur()
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            const next =
              selected < 0
                ? e.key === 'ArrowDown'
                  ? 0
                  : items.length - 1
                : Math.max(
                    0,
                    Math.min(items.length - 1, selected + (e.key === 'ArrowDown' ? 1 : -1)),
                  )
            setSelection({ scope, id: items[next]?.id ?? '' })
          }
          if (e.key === 'Enter' && open) {
            e.preventDefault()
            if (items[selected]) execute(items[selected])
          }
          if (e.key === 'Tab') close()
        }}
      />
      {open && (
        <div
          className="search-results"
          id="search-results"
          role="listbox"
          aria-label={filesOnly ? 'Files' : 'Files, Agents and Commands'}
        >
          {groups
            .filter((g) =>
              filesOnly
                ? g === 'Files'
                : (g !== 'Components' || componentItems.length) &&
                  (g !== 'Agents' || agentItems.length),
            )
            .map((group) => (
              <div role="group" aria-label={group} key={group}>
                <h3>{group}</h3>
                {items.map(
                  (item, i) =>
                    item.group === group && (
                      <button
                        key={item.id}
                        id={`search-result-${i}`}
                        role="option"
                        tabIndex={-1}
                        aria-selected={i === selected}
                        className={i === selected ? 'active' : ''}
                        data-command-id={group === 'Commands' ? item.id : undefined}
                        data-session-id={item.sessionId}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => execute(item)}
                      >
                        {item.title}
                        <small>{item.detail}</small>
                      </button>
                    ),
                )}
                {group === 'Files' &&
                  (!projectId ? (
                    <p>Open a project to search files.</p>
                  ) : current?.error ? (
                    <p role="alert">{current.error}</p>
                  ) : !current ? (
                    <p role="status">Searching…</p>
                  ) : (
                    !fileItems.length && <p>No matching files.</p>
                  ))}
                {group === 'Commands' && !commandItems.length && <p>No matching commands.</p>}
              </div>
            ))}
        </div>
      )}
    </div>
  )
}
