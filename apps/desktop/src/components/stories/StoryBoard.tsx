import { useContext, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { agentsShown, simpleKey, useSimpleUi } from '../../lib/simpleUi'
import { SimpleChangesContext, SimpleWorktreeContext } from './simpleChanges'
import { useChatAgents } from '../../lib/useChatAgents'
import { showNavigationCanvas } from '../../lib/navigation'
import { teamFlags } from '../../lib/useTeamWork'
import { plural } from '../../lib/display'
import type { ChangeRef } from '../../lib/changeNav'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../../store'
import type { AutoRun, Story, StoryDraft, StoryKind } from '../../types'
import { STAGE_LABELS, STATUS_LABELS, unfinished } from '../../lib/autoSettings'
import {
  ACTIVE_STAGE_FILTERS,
  autoStory,
  boardScope,
  moveStory,
  progressLabel,
  reorder,
  runOfStory,
  searchStories,
  siblings,
  sourceName,
  STORY_BOARD_TABS,
  storyStatuses,
  storyTab,
  tabCounts,
  tabHierarchy,
  tree,
  UNASSIGNED,
  type ActiveStageFilter,
  type StoryBoardTab,
} from '../../lib/stories'
import { shortTitle } from '../../lib/shortTitle'
import StoryEditor from './StoryEditor'
import ExtensionMenu from '../../extensions/ExtensionMenu'
import { leadStories, setAllWork, useAllWorkOn } from '../../lib/workFocus'
import { LEAD_HOME_TASK, useChatTeams } from '../../lib/chatTeams'
import './stories.css'

/** The Agents tab counts the project's agents, in every worktree. */
function AgentsTab({ scopeKey, active }: { scopeKey: string; active: boolean }) {
  const { cards, team, work } = useChatAgents(useContext(SimpleWorktreeContext))
  const count = cards.filter((card) => card.row !== 'finished' && !card.ended).length
  const { flagged, details } = teamFlags(work, team)
  return (
    <button
      className={active ? 'active' : ''}
      aria-pressed={active}
      aria-label={[`Agents, ${count}`, ...details].join(', ')}
      onClick={() => useSimpleUi.getState().patch(scopeKey, { agents: true, changes: false })}
    >
      Agents {count}
      {flagged > 0 && <span className="chat-workers-flag"> · {flagged} flagged</span>}
    </button>
  )
}

export function StoryViewTabs() {
  const shown = useStore((s) => s.storyBoard)
  const simple = useStore((s) => s.chatMode)
  const key = useStore((s) => simpleKey(s.project?.id, s.activeTask))
  const ui = useSimpleUi((s) => s.worktrees[key])
  const changes = simple && !!ui?.changes
  const agents = agentsShown(ui, simple)
  const covered = changes || agents
  const { files, newest } = useContext(SimpleChangesContext)
  const listed = (diff: ChangeRef | null | undefined) =>
    !!diff && files.some((f) => f.componentId === diff.componentId && f.path === diff.path)
  return (
    <div className="view-tabs" role="group" aria-label="Navigation canvas">
      <button
        className={!shown && !covered ? 'active' : ''}
        aria-pressed={!shown && !covered}
        onClick={() => showNavigationCanvas(false)}
      >
        Map
      </button>
      <button
        className={shown && !covered ? 'active' : ''}
        aria-pressed={shown && !covered}
        onClick={() => showNavigationCanvas(true)}
      >
        Stories
      </button>
      {simple && (
        <button
          className={changes ? 'active' : ''}
          aria-pressed={changes}
          onClick={() =>
            useSimpleUi.getState().patch(key, {
              changes: true,
              agents: false,
              // A selection the list no longer shows gives way to the newest listed write.
              diff: (listed(ui?.diff) ? ui?.diff : undefined) ?? newest ?? files[0] ?? null,
            })
          }
        >
          Changes {files.length}
        </button>
      )}
      <AgentsTab scopeKey={key} active={agents} />
      {/* All work is Chat's, and only the Map and Changes show every worktree. */}
      {simple && !agents && (changes || !shown) && <AllWorkToggle />}
    </div>
  )
}

/** One worktree (the focus) or every open worktree, for Chat's Map and Changes. */
function AllWorkToggle() {
  const projectId = useStore((s) => s.project?.id ?? '')
  const on = useAllWorkOn()
  return (
    <button
      className={on ? 'active' : ''}
      aria-pressed={on}
      title="Show every open worktree on the Map and in Changes, not only the focused one"
      onClick={() => setAllWork(projectId, !on)}
    >
      All work
    </button>
  )
}

/** One level of the board's filter: its name opens the item, the ✕ widens the board a level. */
function ScopeToken({
  item,
  onRemove,
  onOpen,
}: {
  item: Story
  onRemove?: () => void
  onOpen: () => void
}) {
  return (
    <span className={onRemove ? 'story-scope-token' : 'story-scope-token context'}>
      <button className="story-scope-name" onClick={onOpen} title={`Open ${item.title}`}>
        <i className={`story-dot ${item.kind}`} />
        <span className="story-scope-title">{item.title}</span>
      </button>
      {onRemove && (
        <button
          className="story-scope-remove"
          aria-label={`Remove ${item.title} filter`}
          title="Remove filter"
          onClick={onRemove}
        >
          ✕
        </button>
      )}
    </span>
  )
}

export default function StoryBoard() {
  const registry = useStore((s) => s.extensions)
  const { project, stories, tasks, taskWorkspaces, activeTask, auto, sessionRecords } = useStore(
    useShallow((s) => ({
      project: s.project,
      stories: s.stories,
      tasks: s.tasks,
      taskWorkspaces: s.taskWorkspaces,
      activeTask: s.activeTask,
      auto: s.auto,
      sessionRecords: s.sessionRecords,
    })),
  )
  const projectId = project?.id
  const [tab, setTab] = useState<StoryBoardTab>('active')
  const [activeStage, setActiveStage] = useState<ActiveStageFilter>('all')
  const [epic, setEpic] = useState<string | null>(null)
  const [feature, setFeature] = useState<string | null>(null)
  const [showEmptyEpics, setShowEmptyEpics] = useState(false)
  const [showEmptyFeatures, setShowEmptyFeatures] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [draft, setDraft] = useState<StoryDraft | null>(null)
  // Bumped when the editor opens on something else, so saving a new item keeps its popup.
  const [editing, setEditing] = useState(0)
  const [query, setQuery] = useState('')
  const searching = !!query.trim()
  const tabRefs = useRef<Partial<Record<StoryBoardTab, HTMLButtonElement | null>>>({})
  // Reset to Active when switching projects without dirtying the map.
  const [checked, setChecked] = useState<string[]>([])
  const [shownProject, setShownProject] = useState(projectId)
  if (shownProject !== projectId) {
    setChecked([])
    setShownProject(projectId)
    setTab('active')
    setActiveStage('all')
    setEpic(null)
    setFeature(null)
  }
  // The card being dragged, and where it would land: before or after another card.
  const [dragging, setDragging] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null)
  const runs = useMemo(() => {
    const runs: Record<string, AutoRun | null> = Object.fromEntries(
      Object.entries(taskWorkspaces).map(([id, w]) => [id, w.auto]),
    )
    if (activeTask) runs[activeTask] = auto
    return runs
  }, [taskWorkspaces, activeTask, auto])
  // Stories the project's lead is running Auto on now, such as a backlog run's.
  const leadRequests = useChatTeams(
    (t) => t.teams[projectId ?? '']?.find((team) => team.task === LEAD_HOME_TASK)?.requests,
  )
  // The project folder's run too, as Chat's `autoOf` finds it.
  const leading = useMemo(
    () =>
      leadStories(leadRequests, (task) =>
        task === activeTask ? auto : taskWorkspaces[task ?? '']?.auto,
      ),
    [leadRequests, activeTask, auto, taskWorkspaces],
  )
  const statuses = useMemo(
    () => storyStatuses(stories, tasks, runs, projectId ?? '', sessionRecords),
    [stories, tasks, runs, projectId, sessionRecords],
  )
  const counts = useMemo(() => tabCounts(stories, statuses), [stories, statuses])
  const hierarchy = useMemo(() => tree(stories), [stories])
  const tabbed = useMemo(
    () => tabHierarchy(hierarchy, statuses, tab, tab === 'active' ? activeStage : 'all'),
    [hierarchy, statuses, tab, activeStage],
  )
  const effectiveFeature = feature === UNASSIGNED && !tabbed.unassigned.length ? null : feature
  const scope = boardScope(tabbed, epic, effectiveFeature)
  const selectedEpic = scope.epic?.id ?? null
  const selectedFeature = scope.unassigned ? UNASSIGNED : (scope.feature?.id ?? null)
  // Keep story-less epics and features reachable without showing empty groups inside tab lists.
  const emptyEpics = useMemo(
    () =>
      hierarchy.epics
        .filter((e) => e.features.every((f) => f.stories.length === 0))
        .map((e) => e.item),
    [hierarchy],
  )
  const emptyFeatures = useMemo(
    () =>
      hierarchy.epics
        .filter((e) => !scope.epic || e.item.id === scope.epic.id)
        .flatMap((e) => e.features)
        .filter((f) => f.stories.length === 0)
        .map((f) => f.item),
    [hierarchy, scope.epic],
  )
  const visibleEpicIds = useMemo(() => new Set(tabbed.epics.map((e) => e.item.id)), [tabbed])
  const visibleFeatureIds = useMemo(
    () => new Set(tabbed.epics.flatMap((e) => e.features.map((f) => f.item.id))),
    [tabbed],
  )
  const visibleGroup = (target: Story) => {
    const allSiblings = siblings(stories, target)
    if (target.kind === 'epic') return allSiblings.filter((s) => visibleEpicIds.has(s.id))
    if (target.kind === 'feature') return allSiblings.filter((s) => visibleFeatureIds.has(s.id))
    return allSiblings.filter((s) => {
      const status = statuses.get(s.id)?.value ?? s.status
      return (
        storyTab(status) === tab &&
        (tab !== 'active' || activeStage === 'all' || status === activeStage)
      )
    })
  }
  const nextFullSibling = (target: Story, afterId: string) => {
    const allSiblings = siblings(stories, target)
    const idx = allSiblings.findIndex((s) => s.id === afterId)
    return idx >= 0 ? (allSiblings[idx + 1]?.id ?? null) : null
  }
  /** Where a drop beside `target` puts the dragged card, or undefined if it can't land there. */
  const landing = (target: Story, after: boolean) => {
    if (!dragging || target.id === dragging) return
    const group = visibleGroup(target)
    if (!group.some((s) => s.id === dragging)) return
    const targetIdx = group.findIndex((s) => s.id === target.id)
    const before = after
      ? (group[targetIdx + 1]?.id ?? nextFullSibling(target, target.id))
      : target.id
    return reorder(stories, dragging, before) ? before : undefined
  }
  const move = (id: string, before: string | null) => {
    if (projectId) void moveStory(projectId, id, before)
  }
  const showAll = () => {
    setEpic(null)
    setFeature(null)
  }
  /**
   * Escape widens the board back out while focus is on it, unless a field, the editor or an open
   * dialog owns the key. Tooltips and menus that take Escape stop it before it reaches the board.
   */
  const escape = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !scope.narrowed) return
    const target = e.target as HTMLElement
    if (target.closest('input, textarea, select, [contenteditable], .story-editor')) return
    if (
      document.querySelector(
        'dialog[open], [role="dialog"]:not([aria-hidden="true"]):not([hidden]), [role="alertdialog"]:not([aria-hidden="true"]):not([hidden]), .extension-overlay',
      )
    )
      return
    showAll()
  }
  const add = (kind: StoryKind) => {
    const parent =
      kind === 'feature'
        ? item?.kind === 'epic'
          ? item.id
          : (selectedEpic ?? hierarchy.epics[0]?.item.id)
        : kind === 'story' && item?.kind === 'feature'
          ? item.id
          : kind === 'story' && selectedFeature !== UNASSIGNED
            ? selectedFeature
            : null
    // The same Add again keeps a draft in progress.
    if (selected || draft?.kind !== kind || draft.parent !== parent) setEditing((n) => n + 1)
    setSelected(null)
    setDraft({ kind, title: '', parent })
  }
  /** Opens an item in the editor without changing what the board shows. */
  const open = (item: Story) => {
    if (draft || selected !== item.id) setEditing((n) => n + 1)
    setDraft(null)
    setSelected(item.id)
  }
  const choose = (item: Story) => {
    open(item)
    if (item.kind === 'epic') {
      setEpic(item.id)
      setFeature(null)
    }
    if (item.kind === 'feature') setFeature(item.id)
  }
  const picked = [
    ...hierarchy.epics.flatMap((e) => e.features.flatMap((f) => f.stories)),
    ...hierarchy.unassigned,
  ].filter((item) => checked.includes(item.id))
  if (picked.length !== checked.length) setChecked(picked.map((item) => item.id))
  const item = stories.find((s) => s.id === selected)
  const emptyHint = (kind: StoryKind, title: string) => {
    if (searching) return `No matches for “${query.trim()}”`
    if (tab === 'active' && activeStage !== 'all') return 'No matches for this stage'
    if (kind === 'story' && tab === 'active') return 'No active stories right now.'
    if (kind === 'story' && tab === 'backlog') return 'No backlog stories yet.'
    if (kind === 'story' && tab === 'completed') return 'No completed stories yet.'
    return `No ${title.toLowerCase()} in ${tab}.`
  }
  const column = (kind: StoryKind, title: string, candidates: Story[], total: Story[]) => {
    const items = searchStories(candidates, query)
    const everything = searchStories(total, query).length
    const emptyGroup = kind === 'epic' ? emptyEpics : kind === 'feature' ? emptyFeatures : []
    const matchedEmpty = searchStories(emptyGroup, query)
    const emptyShown =
      matchedEmpty.length > 0 &&
      ((kind === 'epic' ? showEmptyEpics : showEmptyFeatures) ||
        searching ||
        matchedEmpty.some((e) => e.id === selected))
    const toggleEmpty = () => {
      if (kind === 'epic') setShowEmptyEpics((v) => !v)
      else setShowEmptyFeatures((v) => !v)
    }
    // Sorting is enabled only on Backlog and unfiltered Active (never Completed or stage-filtered Active).
    const sortable =
      !searching && (tab === 'backlog' || (tab === 'active' && activeStage === 'all'))
    return (
      <section className="story-column" aria-label={title}>
        <header>
          <h3>
            {title}{' '}
            <span>
              {items.length < everything ? `${items.length} of ${everything}` : items.length}
            </span>
          </h3>
          {kind === 'story' && tab === 'active' && (
            <select
              className="story-filter"
              aria-label="Filter active stories by stage"
              value={activeStage}
              onChange={(e) => setActiveStage(e.target.value as ActiveStageFilter)}
            >
              {ACTIVE_STAGE_FILTERS.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          )}
          <button
            onClick={() => add(kind)}
            disabled={kind === 'feature' && !hierarchy.epics.length}
            aria-label={`Add ${kind}`}
          >
            + Add
          </button>
        </header>

        <div className="story-cards">
          {items.map((item) => {
            const worktree = tasks.find((t) => t.id === item.task)
            const value = statuses.get(item.id)!.value
            // The worktree's Auto run: this item's own, or whatever still runs there.
            const run = worktree && runs[worktree.id]
            const stage = run && (runOfStory(run, item.autoRunId) || unfinished(run.status)) && run
            return (
              <div key={item.id} className="story-card-row">
                {item.kind === 'story' && (
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.title} for Auto`}
                    checked={checked.includes(item.id)}
                    onChange={(e) =>
                      setChecked(
                        e.target.checked
                          ? [...checked, item.id]
                          : checked.filter((id) => id !== item.id),
                      )
                    }
                  />
                )}
                <button
                  className={[
                    'story-card',
                    selected === item.id && 'selected',
                    (item.id === scope.path?.id || item.id === selectedFeature) && 'scoping',
                    dragging === item.id && 'dragging',
                    dropAt?.id === item.id && (dropAt.after ? 'drop-after' : 'drop-before'),
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  aria-pressed={selected === item.id}
                  aria-keyshortcuts={sortable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
                  title={sortable ? 'Drag, or Alt+↑/↓, to change priority' : undefined}
                  draggable={sortable}
                  onClick={() => choose(item)}
                  onKeyDown={(e) => {
                    if (!sortable || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown'))
                      return
                    e.preventDefault()
                    const group = visibleGroup(item)
                    const at = group.findIndex((s) => s.id === item.id)
                    if (at < 0) return
                    if (e.key === 'ArrowUp') {
                      if (at > 0) move(item.id, group[at - 1].id)
                      return
                    }
                    if (at >= group.length - 1) return
                    const next = group[at + 1]
                    const before = group[at + 2]?.id ?? nextFullSibling(item, next.id)
                    move(item.id, before)
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', item.title)
                    setDragging(item.id)
                  }}
                  onDragEnd={() => {
                    setDragging(null)
                    setDropAt(null)
                  }}
                  onDragOver={(e) => {
                    const box = e.currentTarget.getBoundingClientRect()
                    const after = e.clientY > box.top + box.height / 2
                    if (landing(item, after) === undefined) {
                      if (dropAt?.id === item.id) setDropAt(null)
                      return
                    }
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    if (dropAt?.id !== item.id || dropAt.after !== after)
                      setDropAt({ id: item.id, after })
                  }}
                  onDragLeave={(e) => {
                    // Moving onto the card's own title or chips isn't leaving it.
                    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
                    if (dropAt?.id === item.id) setDropAt(null)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    // From the event, not the last render's marker, which may not have caught up.
                    const box = e.currentTarget.getBoundingClientRect()
                    const before = landing(item, e.clientY > box.top + box.height / 2)
                    if (dragging && before !== undefined) move(dragging, before)
                    setDragging(null)
                    setDropAt(null)
                  }}
                >
                  <span className="story-card-title">
                    <i className={`story-dot ${kind}`} />
                    {item.title}
                  </span>
                  <span className="story-card-meta">
                    <span className={`chip story-status ${value}`}>{progressLabel(value)}</span>
                    {leading.has(item.id) && (
                      <span className="chip story-lead" title="The lead is running this story">
                        Lead
                      </span>
                    )}
                    <span>{plural(item.components.length, 'component')}</span>
                    {item.source && (
                      <span
                        className="chip story-imported"
                        title={`Imported from ${sourceName(item.source, registry)}`}
                      >
                        {/* Tracker ids end in the distinctive part, such as owner/repo#12. */}
                        {item.source.externalId.length > 18
                          ? `…${item.source.externalId.slice(-17)}`
                          : item.source.externalId}
                      </span>
                    )}
                  </span>
                  {worktree && (
                    <span className="story-worktree" title={worktree.worktree}>
                      {shortTitle(worktree.title)}
                      {worktree.branch ? ` · ${worktree.branch}` : ''}
                      {worktree.missing ? ' · missing' : ''}
                    </span>
                  )}
                  {stage && (
                    <span className={`story-stage ${stage.status}`}>
                      {/* The done stage says nothing its status doesn't. */}
                      {stage.stage === 'done'
                        ? STATUS_LABELS[stage.status]
                        : `${STAGE_LABELS[stage.stage]} · ${STATUS_LABELS[stage.status]}`}
                    </span>
                  )}
                </button>
              </div>
            )
          })}
          {!items.length && !emptyShown && (
            <div className="story-empty-hint">
              <p className="story-hint">{emptyHint(kind, title)}</p>
              {kind === 'story' &&
                !searching &&
                tab === 'active' &&
                activeStage === 'all' &&
                counts.backlog > 0 && (
                  <button
                    type="button"
                    className="story-empty-action"
                    onClick={() => setTab('backlog')}
                  >
                    View Backlog ({counts.backlog})
                  </button>
                )}
            </div>
          )}
          {matchedEmpty.length > 0 && (
            <>
              <button
                type="button"
                className={emptyShown ? 'story-all active' : 'story-all'}
                aria-expanded={emptyShown}
                onClick={toggleEmpty}
              >
                Empty {title.toLowerCase()} · {matchedEmpty.length}
              </button>
              {emptyShown &&
                matchedEmpty.map((entry) => {
                  const value = statuses.get(entry.id)!.value
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      className={['story-card', selected === entry.id && 'selected']
                        .filter(Boolean)
                        .join(' ')}
                      aria-pressed={selected === entry.id}
                      onClick={() => open(entry)}
                    >
                      <span className="story-card-title">
                        <i className={`story-dot ${kind}`} />
                        {entry.title}
                      </span>
                      <span className="story-card-meta">
                        <span className={`chip story-status ${value}`}>{progressLabel(value)}</span>
                        <span>{plural(entry.components.length, 'component')}</span>
                      </span>
                    </button>
                  )
                })}
            </>
          )}
        </div>
        {kind === 'feature' && tabbed.unassigned.length > 0 && (
          <button
            className={scope.unassigned ? 'story-all active' : 'story-all'}
            aria-pressed={scope.unassigned}
            onClick={() => {
              setEpic(null)
              setFeature(UNASSIGNED)
            }}
          >
            Unassigned stories · {searchStories(tabbed.unassigned, query).length}
          </button>
        )}
      </section>
    )
  }
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const nextIndex =
      (index + (e.key === 'ArrowRight' ? 1 : -1) + STORY_BOARD_TABS.length) %
      STORY_BOARD_TABS.length
    const next = STORY_BOARD_TABS[nextIndex].id
    setTab(next)
    tabRefs.current[next]?.focus()
  }
  return (
    <div className="story-board" aria-label="Story board" onKeyDown={escape}>
      <header className="story-board-header view-tabs-header">
        <StoryViewTabs />
        {leading.size > 0 && (
          <span className="story-lead-count" role="status">
            Lead running {leading.size} {leading.size === 1 ? 'story' : 'stories'}
          </span>
        )}
        <div className="story-board-actions" role="group" aria-label="Story board actions">
          <input
            type="search"
            className="story-search"
            aria-label="Search stories"
            placeholder="Search…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Clearing the search comes before widening the board.
              if (e.key === 'Escape' && query) {
                e.preventDefault()
                setQuery('')
              }
            }}
          />
          <ExtensionMenu slot="stories/toolbar" />
        </div>
      </header>
      {picked.length > 0 && (
        <div className="story-selection">
          <strong>{picked.length} selected</strong>
          <span>{picked.map((item) => item.title).join(' · ')}</span>
          <button onClick={() => setChecked([])}>Clear</button>
          <button
            className="primary"
            onClick={() => projectId && autoStory(projectId, picked[0], picked)}
          >
            Auto…
          </button>
        </div>
      )}
      <div className="story-tabs" role="tablist" aria-label="Story board tabs">
        {STORY_BOARD_TABS.map(({ id, label }, index) => {
          const active = tab === id
          return (
            <button
              key={id}
              ref={(el) => {
                tabRefs.current[id] = el
              }}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={active ? 'story-tab active' : 'story-tab'}
              onClick={() => setTab(id)}
              onKeyDown={(e) => onTabKeyDown(e, index)}
            >
              <span>{label}</span>
              <span className="story-tab-count">{counts[id]}</span>
            </button>
          )
        })}
      </div>
      <div
        className="story-board-body"
        role="tabpanel"
        aria-label={`${STORY_BOARD_TABS.find((t) => t.id === tab)?.label ?? 'Active'} stories`}
      >
        <div className="story-board-content">
          {scope.narrowed && (
            <nav className="story-scope" aria-label="Board filter">
              <span className="story-scope-label">Showing</span>
              <ol>
                {scope.path && (
                  <li>
                    <ScopeToken
                      item={scope.path}
                      // The feature's epic is context, not a filter of its own.
                      // Removing the epic keeps a chosen feature, which still names it.
                      onRemove={
                        scope.epic
                          ? () => {
                              setEpic(null)
                              // Only the feature on screen survives, not one the epic hid.
                              setFeature(scope.feature?.id ?? null)
                            }
                          : undefined
                      }
                      onOpen={() => open(scope.path!)}
                    />
                  </li>
                )}
                {scope.feature && (
                  <li>
                    <ScopeToken
                      item={scope.feature}
                      onRemove={() => setFeature(null)}
                      onOpen={() => open(scope.feature!)}
                    />
                  </li>
                )}
                {scope.unassigned && (
                  <li>
                    <span className="story-scope-token">
                      <span className="story-scope-name">
                        <i className="story-dot story" />
                        <span className="story-scope-title">Unassigned stories</span>
                      </span>
                      <button
                        className="story-scope-remove"
                        aria-label="Remove unassigned stories filter"
                        title="Remove filter"
                        onClick={() => setFeature(null)}
                      >
                        ✕
                      </button>
                    </span>
                  </li>
                )}
              </ol>
              <button className="story-scope-all" onClick={showAll} aria-keyshortcuts="Escape">
                Show all
              </button>
            </nav>
          )}
          <div className="story-columns">
            {column(
              'epic',
              'Epics',
              tabbed.epics.map((e) => e.item),
              tabbed.epics.map((e) => e.item),
            )}
            {column(
              'feature',
              'Features',
              scope.features,
              tabbed.epics.flatMap((e) => e.features.map((f) => f.item)),
            )}
            {column(
              'story',
              'Stories',
              scope.stories,
              tabbed.epics
                .flatMap((e) => e.features.flatMap((f) => f.stories))
                .concat(tabbed.unassigned),
            )}
          </div>
        </div>
        {projectId && (item || draft) && (
          <StoryEditor
            key={`${projectId}/${editing}`}
            projectId={projectId}
            item={item}
            progress={item ? statuses.get(item.id) : undefined}
            draft={draft ?? undefined}
            onClose={() => {
              setSelected(null)
              setDraft(null)
            }}
            onSaved={(saved) => {
              const wasNew = !!draft
              setDraft(null)
              setSelected(saved.id)
              if (wasNew && saved.kind === 'story') setTab(storyTab(saved.status))
            }}
          />
        )}
      </div>
    </div>
  )
}
