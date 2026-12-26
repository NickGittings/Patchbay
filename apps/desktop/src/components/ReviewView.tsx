import WorkFeedback from './WorkFeedback'
import { autoBlocker } from '../lib/workBlocker'
import { reviewBase } from '../lib/reviewAgents'
import PanelStatus from './PanelStatus'
import LimitNotice from './LimitNotice'
import EmptyState from './EmptyState'
import CommitDetails from './changes/CommitDetails'
import { setChosenCommit as setHistory, useChosenCommit } from '../lib/gitSync'
import { useStepKeys } from './changes/useStepKeys'
import { changeGroups } from '../lib/changeGroups'
import { changePosition, changeRefs, stepChange } from '../lib/changeNav'
import PersistedGroup from './PersistedGroup'
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Panel, Separator } from 'react-resizable-panels'
import { KIND_COLOR, plural } from '../lib/display'
import { gitReview, gitBranches, gitWorktrees, reviewPrune } from '../lib/ipc'
import { ago, changedFileRef, latestChangeOf, lineTotals } from '../lib/review'
import { useCollapsed } from '../lib/useCollapsed'
import { activeWorktree } from '../lib/tasks'
import {
  currentReviewAgentRecord,
  mergeDestinations,
  reviewAgentRecords,
  reviewState,
  reviewWorktreeBusy,
} from '../lib/reviewAgents'
import MergeAgentDialog from './MergeAgentDialog'
import ReviewAgentDialog from './ReviewAgentDialog'
import { useReviewFindings, type LoadedFindings } from '../lib/useReviewFindings'
import { commentableCommit, useFixSelection } from '../lib/fixSelection'
import { useClockTick } from '../lib/clock'
import ReviewAgentPanel from './ReviewAgentPanel'
import { useStore } from '../store'
import { REVIEW_SCOPE, type Review, type Worktree } from '../types'
import { reviewRecordForFix, verdictLabel } from '../lib/reviewGate'
import ChangeList from './changes/ChangeList'
import ChangeGroupCard from './changes/ChangeGroupCard'
import DiffStat from './changes/DiffStat'
import ReviewContext from './changes/ReviewContext'
import DiffView from './changes/DiffView'
import ValidationChips from './changes/ValidationChips'
import FindingsPanel, { SeverityCounts, VerdictBadge } from './findings/FindingsPanel'
import { useRunningReviewLanes } from '../lib/reviewAgents'
import FixFindingsButton from './findings/FixFindingsButton'
import { useStageModel } from '../lib/useStageModel'
import type { FileRef } from '../lib/findings'

/** Worktree branches and HEADs are polled while shown; the watcher covers their diffs. */
const WORKTREE_POLL_MS = 5000

/**
 * Every uncommitted change on the map, grouped by component (plus project files no component
 * contains), with the components that depend on changed ones and whether each one's task
 * terminals ran since the change. Chips filter the components; the toolbar's worktree picker
 * chooses which worktree of the repo is reviewed.
 */
export default function ReviewView() {
  // The Git panel chooses a commit; it opens here, in place of a change's diff.
  const chosen = useChosenCommit()
  const history = chosen?.selection ?? null
  const revision = useStore((s) => s.gitChanges)
  const nodes = useStore((s) => s.nodes)
  // Selecting or dragging replaces nodes and edges; refetch only when folders or links change.
  const pathsKey = useStore((s) => s.nodes.map((n) => `${n.id}\0${n.data.path}`).join('\n'))
  const linksKey = useStore((s) => s.edges.map((e) => `${e.source}>${e.target}`).join('\n'))
  const select = useStore((s) => s.select)
  const [loaded, setLoaded] = useState<{ scope: string; review: Review }>()
  const [failed, setFailed] = useState<{ scope: string; message: string }>()
  const [selected, setSelected] = useState<{ componentId: string; path: string } | null>(null)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  // "Open in Review" (outside Review, so this mounts afterwards) asks to start with one component.
  const reviewFocus = useStore((s) => s.reviewFocus)
  const [filter, setFilter] = useState<string[]>(reviewFocus ? [reviewFocus] : [])
  useEffect(() => {
    if (reviewFocus) useStore.setState({ reviewFocus: null })
  }, [reviewFocus])
  // The right pane shows findings in place of a diff; a diff opened from a finding offers a way back.
  const findingsFocus = useStore((s) => s.reviewFindingsFocus)
  const [pane, setPane] = useState<'diff' | 'findings' | 'fromFindings'>(
    findingsFocus ? 'findings' : 'diff',
  )
  useEffect(() => {
    if (findingsFocus) useStore.setState({ reviewFindingsFocus: false })
  }, [findingsFocus])
  const [branches, setBranches] = useState<string[]>([])
  const [worktrees, setWorktrees] = useState<Worktree[]>([])
  const tasks = useStore((s) => s.tasks)
  const activeTask = useStore((s) => s.activeTask)
  // Review follows the toolbar's worktree picker; switching worktree drops the previous one's
  // selection, loaded review and a diff opened from its findings.
  const worktree = useStore(activeWorktree)
  if (findingsFocus && pane !== 'findings') setPane('findings')
  const [shownWorktree, setShownWorktree] = useState(worktree)
  if (shownWorktree !== worktree) {
    setShownWorktree(worktree)
    setSelected(null)
    setLoaded(undefined)
    if (pane === 'fromFindings') setPane('diff')
  }
  const [shownCommit, setShownCommit] = useState(history)
  if (shownCommit !== history) {
    setShownCommit(history)
    if (history && pane !== 'diff') setPane('diff')
  }
  const [refresh, setRefresh] = useState(0)
  const [worktreeRefresh, setWorktreeRefresh] = useState(0)
  const [reviewDialogScope, setReviewDialogScope] = useState<string | null>(null)
  const [mergeDialogScope, setMergeDialogScope] = useState<string | null>(null)
  const other = worktrees.find((w) => w.path === worktree && !w.current)
  // `undefined` reviews the open worktree, which the watcher keeps current.
  const target = other?.path
  const projectId = useStore((s) => s.project?.id)
  const source = other ?? worktrees.find((w) => w.current)
  const agentSelection = useStore((s) => s.reviewAgents[s.project?.id ?? ''])
  // The shown worktree's reviewers and merges, wherever they were started.
  // An explicit selection of this worktree's agent (one just launched, even merging another
  // source into it) shows first; otherwise its running reviewer or merge, wherever started.
  const currentAgent = useStore((s) => {
    const records = reviewAgentRecords(s.sessionRecords, s.project?.id)
    const selected = s.reviewAgents[s.project?.id ?? '']?.sid
    // A selection belongs to the shown worktree when it reviews it or merges from or into it.
    const ofShown = (r: (typeof records)[number]) =>
      !source ||
      (r.metadata.componentId === REVIEW_SCOPE
        ? r.spec.cwd === source.path
        : r.spec.merge_source === source.path || r.spec.cwd === source.path)
    return (
      records.find((r) => r.id === selected && ofShown(r)) ??
      currentReviewAgentRecord(
        records.filter(
          (r) =>
            !source ||
            (r.metadata.componentId === REVIEW_SCOPE
              ? r.spec.cwd === source.path
              : r.spec.merge_source === source.path),
        ),
        s.sessions,
        undefined,
      )
    )
  })
  // What comes next for the worktree, as Chat and the Auto panel see it, picks the primary action.
  const stage = useStageModel()
  // Its first action is the one Chat and the stage strip lead with; later ones are alternatives,
  // such as Merge after a fix, where the strip asks for a re-review first.
  const next = stage?.state.prompt?.actions[0]?.action
  // The Auto panel handles approval for Auto's merge gate.
  const nextMerge = next === 'checkMerge' || next === 'merge'
  const nextFix = next === 'fix'
  // Hiding the dock sticks, also for the shown worktree's own agent when the hidden selection was
  // another worktree's; Show agents (or a launch here) brings it back.
  const agentsHidden = !!currentAgent && !!agentSelection?.hidden
  const showAgents = !!currentAgent && !agentsHidden
  const hideAgents = () => {
    if (currentAgent) useStore.getState().hideReviewAgent(currentAgent.id)
  }
  const agentPanel = useCollapsed(
    'ReviewView-merge-terminal',
    showAgents,
    currentAgent?.id,
    hideAgents,
    'ReviewView-open',
  )
  // Refresh worktree branches and HEADs independently of the diff watcher.
  const worktreesKey = tasks
    .map((t) => `${t.id}\0${t.worktree}\0${t.branch}\0${t.missing}`)
    .join('\n')
  const dialogScope = JSON.stringify([projectId, source?.path, source?.branch, activeTask])
  const reviewDialog = reviewDialogScope === dialogScope
  if (reviewDialogScope && !reviewDialog) setReviewDialogScope(null)
  const mergeDialog = mergeDialogScope === dialogScope
  if (mergeDialogScope && !mergeDialog) setMergeDialogScope(null)
  const [jobError, setJobError] = useState<{
    scope: string
    stage: 'review' | 'merge'
    error: Error
  }>()
  const blockedMessage = useStore(() => autoBlocker(projectId, activeTask)?.message)
  const autoHold = blockedMessage ? autoBlocker(projectId, activeTask) : undefined
  const canMerge = !!source?.branch && mergeDestinations(source, worktrees, branches).length > 0
  const findings = useReviewFindings(projectId, source?.branch)
  const selectionCommit = findings?.findings?.reviewedHead ?? null
  const selectionRound = selectionCommit ? (findings?.findings?.round ?? '') : ''
  const fixSelection = useFixSelection(projectId, source?.branch, selectionCommit, selectionRound)
  const reviewing = useStore(
    (s) => !!source && reviewWorktreeBusy(s.sessionRecords, s.sessions, source.path),
  )
  const commentCommit = commentableCommit(findings?.findings, source, reviewing)
  const diffCommenting =
    !history && source?.branch && commentCommit && fixSelection.loaded
      ? {
          commit: commentCommit,
          comments: fixSelection.selection?.comments ?? [],
          onSave: (comment: Parameters<typeof fixSelection.saveComment>[0]) => {
            void fixSelection.saveComment(comment)
          },
          onDelete: (id: string) => {
            void fixSelection.deleteComment(id)
          },
        }
      : undefined
  const findingsSelectionControls =
    source?.branch && selectionCommit && fixSelection.loaded
      ? {
          selection: fixSelection.selection,
          onChangeChoice: (
            index: number,
            patch: Parameters<typeof fixSelection.setFindingChoice>[1],
          ) => {
            void fixSelection.setFindingChoice(index, patch)
          },
          onDeleteComment: (id: string) => {
            void fixSelection.deleteComment(id)
          },
          onReset: () => {
            void fixSelection.resetSelection()
          },
        }
      : undefined
  const base =
    reviewBase(source, tasks, worktrees, branches, { saved: findings?.findings?.base }) || undefined
  const reviewScope = JSON.stringify([
    projectId,
    target,
    source?.head,
    base,
    worktrees.find((w) => w.branch === base)?.head,
  ])
  const [findingRef, setFindingRef] = useState<FileRef | null>(null)

  const review = loaded?.scope === reviewScope ? loaded.review : null
  const error = failed?.scope === reviewScope ? failed.message : ''
  const reviewLanes = useRunningReviewLanes(source?.branch)
  const status = reviewState(findings?.findings, source, reviewing)
  // The review session a fix hands off, the same one Chat, the lead and Auto fix.
  const reviewRecord = useStore((s) => reviewRecordForFix(s.sessionRecords, projectId, source))
  // Match validators to the worktree actually being reviewed. Until another worktree resolves,
  // the diff falls back to the project folder; only its current task can supply validators.
  const reviewTask = tasks.find(
    (t) => !t.missing && (other ? t.worktree === other.path : t.current),
  )
  const validationTask = reviewTask?.id ?? null

  // Findings of deleted branches are dropped once per visit, off the polling path.
  useEffect(() => {
    if (projectId) reviewPrune(projectId).catch(() => {})
  }, [projectId])

  useEffect(() => {
    let disposed = false
    void gitWorktrees(projectId)
      .then(async (list) => [list, list.length ? await gitBranches(projectId) : []] as const)
      .then(([list, names]) => {
        if (!disposed) setBranches(names)
        if (!disposed)
          setWorktrees((previous) =>
            JSON.stringify(previous) === JSON.stringify(list) ? previous : list,
          )
      })
      .catch(() => {})
    return () => {
      disposed = true
    }
  }, [projectId, worktreesKey, activeTask, worktreeRefresh])

  // Poll branch metadata independently of the diff watcher.
  useEffect(() => {
    const bump = () => setWorktreeRefresh((n) => n + 1)
    const timer = window.setInterval(bump, WORKTREE_POLL_MS)
    window.addEventListener('focus', bump)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', bump)
    }
  }, [])

  useEffect(() => {
    let disposed = false
    void gitReview(useStore.getState().toProject(), target, base)
      .then((r) => {
        if (!disposed) {
          setLoaded({ scope: reviewScope, review: r })
          setFailed(undefined)
        }
      })
      .catch((e) => {
        if (!disposed) {
          setLoaded(undefined)
          setFailed({ scope: reviewScope, message: String(e) })
        }
      })
    return () => {
      disposed = true
    }
  }, [revision, pathsKey, linksKey, refresh, reviewScope, target, base])

  const groups = changeGroups(nodes, review)
  const active = filter.filter((id) => groups.some((g) => g.id === id))
  const shown = active.length ? groups.filter((g) => active.includes(g.id)) : groups
  const shownFiles = shown.flatMap((g) => g.files)
  const totals = lineTotals(shownFiles)
  const affected = (review?.affected ?? []).filter(
    (a) => !active.length || a.via.some((id) => active.includes(id)),
  )

  const nameOf = (id: string) => nodes.find((n) => n.id === id)?.data.name ?? id
  const current =
    (selected &&
      shown.some(
        (g) => g.id === selected.componentId && g.files.some((f) => f.path === selected.path),
      ) &&
      selected) ||
    (shown[0] && { componentId: shown[0].id, path: shown[0].files[0].path })
  const currentFile = current
    ? (review?.changes[current.componentId]?.find((f) => f.path === current.path) ?? null)
    : null

  // Arrows step through the files of expanded groups, in the order the list shows them.
  const order = changeRefs(shown.filter((g) => !collapsed[g.id]))
  const step = (delta: -1 | 1) => {
    if (history) return
    const next = stepChange(order, current, delta)
    if (!next) return
    setSelected(next)
    setFindingRef(null)
    if (pane === 'findings') setPane('diff')
  }
  // Findings text keeps its arrow keys for scrolling: only the list and a diff step files.
  const listPane = useRef<HTMLDivElement>(null)
  const diffPane = useRef<HTMLDivElement>(null)
  useStepKeys(step, [listPane, diffPane])
  const nav = { position: changePosition(order, current), total: order.length, step }

  // Reviewers name paths relative to their worktree, which is usually the project root too.
  // An exact path wins; otherwise the ref must match one changed file by suffix, so a bare
  // `index.ts:12` among several changed index.ts files opens none rather than a guess.
  const changedFile = (path: string) => {
    const files = groups.flatMap((g) => g.files.map((f) => ({ componentId: g.id, path: f.path })))
    return changedFileRef(files, path, source?.path)
  }
  const openRef = (ref: FileRef) => {
    const file = changedFile(ref.path)
    setFindingRef(ref)
    setPane('fromFindings')
    if (!file) return
    if (active.length && !active.includes(file.componentId)) setFilter([])
    setCollapsed({ ...collapsed, [file.componentId]: false })
    setSelected(file)
  }

  // Click shows one component; Cmd/Ctrl/Shift-click adds or removes it.
  const toggleFilter = (id: string, e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey)
      setFilter(active.includes(id) ? active.filter((x) => x !== id) : [...active, id])
    else setFilter(active.length === 1 && active[0] === id ? [] : [id])
  }

  return (
    <div className="workspace review-view">
      {fixSelection.error && (
        <div role="alert">
          Fix selection error — {fixSelection.error}{' '}
          <button onClick={fixSelection.retry}>Retry</button>
        </div>
      )}
      {reviewDialog && source?.branch && (
        <ReviewAgentDialog
          key={`${projectId}/${source.path}/${source.branch}`}
          source={source}
          worktrees={worktrees}
          close={() => setReviewDialogScope(null)}
          onError={(error) => setJobError({ scope: dialogScope, stage: 'review', error })}
          launched={(sid) => {
            setJobError((current) =>
              current?.scope === dialogScope && current.stage === 'review' ? undefined : current,
            )
            if (useStore.getState().project?.id === projectId)
              useStore.getState().setActiveSession(sid)
            setReviewDialogScope(null)
          }}
        />
      )}
      {mergeDialog && source?.branch && (
        <MergeAgentDialog
          key={`${projectId}/${source.path}/${source.branch}`}
          source={source}
          worktrees={worktrees}
          branches={branches}
          close={() => setMergeDialogScope(null)}
          onError={(error) => setJobError({ scope: dialogScope, stage: 'merge', error })}
          launched={(sid) => {
            setJobError((current) =>
              current?.scope === dialogScope && current.stage === 'merge' ? undefined : current,
            )
            if (useStore.getState().project?.id === projectId)
              useStore.getState().setActiveSession(sid)
            setMergeDialogScope(null)
          }}
        />
      )}
      <PersistedGroup layoutId="ReviewView-merge" orientation="vertical">
        <Panel id="ReviewView-changes" defaultSize="65" minSize="25">
          <PersistedGroup layoutId="ReviewView-1" orientation="horizontal">
            <Panel id="ReviewView-pane-1" defaultSize="38" minSize="20">
              <div className="review-list" ref={listPane}>
                <div className="review-header">
                  <ReviewContext
                    title={reviewTask?.title}
                    source={source}
                    base={base}
                    totals={
                      review &&
                      shownFiles.length > 0 && (
                        <>
                          {plural(shownFiles.length, 'file')}
                          <DiffStat {...totals} />
                        </>
                      )
                    }
                  />
                  {autoHold && <WorkFeedback error={autoHold} />}
                  {!reviewDialog &&
                    !mergeDialog &&
                    jobError?.scope === dialogScope &&
                    jobError.error.message !== autoHold?.message && (
                      <WorkFeedback error={jobError.error} />
                    )}
                  {source && !source.branch && (
                    <p className="hint">Check out a branch before reviewing or merging.</p>
                  )}
                  {source?.branch && branches.length > 0 && !canMerge && (
                    <p className="hint">Create another local branch before merging.</p>
                  )}
                  <div className="review-title-row">
                    <button
                      className={`review-agent-button${nextMerge || nextFix ? '' : ' primary'}`}
                      disabled={!source?.branch || !!autoHold}
                      onClick={() => setReviewDialogScope(dialogScope)}
                    >
                      Review branch…
                    </button>
                    <button
                      className={`review-merge-button${nextMerge ? ' primary' : ''}`}
                      disabled={!canMerge || !!autoHold}
                      title={
                        canMerge
                          ? 'Merge the reviewed branch into another local branch'
                          : 'Merging requires another local branch'
                      }
                      onClick={() => setMergeDialogScope(dialogScope)}
                    >
                      Merge into…
                    </button>
                    {agentsHidden && currentAgent && (
                      <button onClick={() => useStore.getState().setActiveSession(currentAgent.id)}>
                        Show agents
                      </button>
                    )}
                    <div className="review-status-row">
                      {source?.branch && (
                        <button
                          className={`review-findings-button ${pane === 'findings' ? 'on' : ''}`}
                          aria-pressed={pane === 'findings'}
                          title="Show the review agents' findings for this branch"
                          onClick={() => setPane(pane === 'findings' ? 'diff' : 'findings')}
                        >
                          Findings
                          {findings?.findings && (
                            <>
                              <VerdictBadge findings={findings.findings} running={reviewLanes} />
                              <SeverityCounts findings={findings.findings} />
                            </>
                          )}
                        </button>
                      )}
                      <ReviewStatus branch={source?.branch} findings={findings} status={status} />
                    </div>
                    <button
                      className="review-refresh"
                      title="Refresh review"
                      aria-label="Refresh review"
                      onClick={() => {
                        setRefresh((n) => n + 1)
                        setWorktreeRefresh((n) => n + 1)
                      }}
                    >
                      ↻
                    </button>
                  </div>
                  {groups.length > 1 && (
                    <div className="review-filter" role="toolbar" aria-label="Filter components">
                      <button
                        className={`filter-chip ${active.length ? '' : 'on'}`}
                        aria-pressed={!active.length}
                        onClick={() => setFilter([])}
                      >
                        All
                      </button>
                      {groups.map((g) => (
                        <button
                          key={g.id}
                          className={`filter-chip ${active.includes(g.id) ? 'on' : ''}`}
                          aria-pressed={active.includes(g.id)}
                          title={`Show only ${g.name} (⌘/⇧-click to add)`}
                          onClick={(e) => toggleFilter(g.id, e)}
                        >
                          <span
                            className={`kind-dot ${g.color ? '' : 'project'}`}
                            style={g.color ? { background: g.color } : undefined}
                          />
                          {g.name}
                          <span className="filter-count">{g.files.length}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <LimitNotice stages={['review', 'merge']} />
                {error && (
                  <PanelStatus
                    kind="error"
                    message="Could not load changes."
                    details={error}
                    onRetry={() => {
                      setRefresh((n) => n + 1)
                      setWorktreeRefresh((n) => n + 1)
                    }}
                  />
                )}
                {!review && !error && <PanelStatus kind="loading" message="Loading changes…" />}
                {review && !groups.length && (
                  <EmptyState compact tone="ok" icon="✓" title="Nothing to review">
                    {base ? `No changes since merge base with ${base}.` : 'No uncommitted changes.'}
                  </EmptyState>
                )}
                {shown.map((g) => {
                  const open = !collapsed[g.id]
                  return (
                    <ChangeGroupCard
                      key={g.id}
                      group={g}
                      open={open}
                      onToggle={() => setCollapsed({ ...collapsed, [g.id]: open })}
                      onSelectComponent={() => select(g.id)}
                      task={validationTask}
                    >
                      <ChangeList
                        uncommitted={review?.uncommitted?.[g.id]}
                        refresh={() => setRefresh((n) => n + 1)}
                        files={g.files}
                        base={g.base}
                        selected={
                          !history && pane !== 'findings' && current?.componentId === g.id
                            ? current.path
                            : undefined
                        }
                        onSelect={(path) => {
                          setHistory(null)
                          setSelected({ componentId: g.id, path })
                          setPane('diff')
                        }}
                        onStep={step}
                        task={null}
                        worktree={target}
                      />
                    </ChangeGroupCard>
                  )
                })}
                {review && affected.length > 0 && (
                  <>
                    <div className="panel-title review-affected-title">May be affected</div>
                    {affected.map((a) => {
                      const node = nodes.find((n) => n.id === a.id)
                      if (!node) return null
                      return (
                        <section key={a.id} className="review-group affected">
                          <header className="review-group-header">
                            <span
                              className="kind-dot"
                              style={{ background: KIND_COLOR[node.data.kind] }}
                            />
                            <button className="review-name" onClick={() => select(a.id)}>
                              {node.data.name}
                            </button>
                            <span className="review-via">via {a.via.map(nameOf).join(', ')}</span>
                          </header>
                          <ValidationChips
                            componentId={a.id}
                            changedAt={latestChangeOf(review.changes, a.via)}
                            task={validationTask}
                          />
                        </section>
                      )
                    })}
                  </>
                )}
              </div>
            </Panel>
            <Separator className="separator" />
            <Panel id="ReviewView-pane-2" defaultSize="62" minSize="30">
              <div ref={pane === 'findings' ? undefined : diffPane} className="review-pane">
                {history && pane === 'diff' ? (
                  <CommitDetails
                    onSelect={setHistory}
                    onClose={() => setHistory(null)}
                    selection={history}
                    worktree={chosen?.worktree}
                  />
                ) : pane === 'findings' ? (
                  <FindingsPanel
                    loaded={findings}
                    status={status}
                    branch={source?.branch}
                    onOpenFile={openRef}
                    canOpen={() => true}
                    selectionControls={findingsSelectionControls}
                    actions={
                      reviewRecord && (
                        <FixFindingsButton
                          record={reviewRecord}
                          findings={findings?.findings}
                          primary={nextFix}
                        />
                      )
                    }
                  />
                ) : pane === 'fromFindings' ? (
                  <div className="review-diff-pane">
                    <div className="review-diff-back">
                      <button onClick={() => setPane('findings')}>← Findings</button>
                    </div>
                    {findingRef && !changedFile(findingRef.path) ? (
                      <div className="hint">
                        Diff unavailable: {findingRef.path} is no longer changed in this comparison.
                      </div>
                    ) : (
                      current && (
                        <DiffView
                          base={base}
                          lineFocus={findingRef?.line}
                          componentId={current.componentId}
                          file={currentFile}
                          revision={review}
                          worktree={target}
                          nav={nav}
                          commenting={diffCommenting}
                        />
                      )
                    )}
                  </div>
                ) : current ? (
                  <DiffView
                    base={base}
                    componentId={current.componentId}
                    file={currentFile}
                    revision={review}
                    worktree={target}
                    nav={nav}
                    commenting={diffCommenting}
                  />
                ) : (
                  <div className="diff-view">
                    {review && !error && (
                      <div className="review-empty">
                        {base
                          ? `No changes since merge base with ${base}.`
                          : 'No uncommitted changes.'}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </Panel>
          </PersistedGroup>
        </Panel>
        <Separator className="separator horizontal" />
        <Panel id="ReviewView-merge-terminal" defaultSize="35" minSize="15" {...agentPanel.props}>
          {currentAgent && !agentPanel.collapsed && (
            <ReviewAgentPanel
              selected={currentAgent}
              select={(sid) => useStore.getState().setActiveSession(sid)}
              hide={hideAgents}
              sourceBranch={source?.branch}
              sourceFindings={findings}
              sourceStatus={status}
              openFindings={() => setPane('findings')}
            />
          )}
        </Panel>
      </PersistedGroup>
    </div>
  )
}

/** Its own component, so the relative time ticks without re-rendering all of Review. */
function ReviewStatus({
  branch,
  findings,
  status,
}: {
  branch: string | null | undefined
  findings: LoadedFindings | undefined
  status: ReturnType<typeof reviewState>
}) {
  useClockTick()
  return (
    <div className="review-status" role="status">
      {findings?.error
        ? findings.error
        : !branch
          ? 'Not reviewed'
          : !findings
            ? 'Loading review status…'
            : status === 'writing'
              ? 'Reviewer still writing…'
              : status === 'none' || !findings.findings
                ? 'Not reviewed'
                : status === 'stale'
                  ? 'Changed since review'
                  : `Reviewed ${ago(findings.findings.modifiedMs)} · ${verdictLabel(findings.findings.verdict)}`}
    </div>
  )
}
