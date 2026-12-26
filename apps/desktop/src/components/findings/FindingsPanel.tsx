import { useRef, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useClockTick } from '../../lib/clock'
import { parseFindings, severityCounts, type FileRef } from '../../lib/findings'
import { findingChoiceMap } from '../../lib/fixSelection'
import { ago } from '../../lib/review'
import { isCommitId, shortSha } from '../../lib/commitId'
import { laneRunning, useBusyReviewLanes, useRunningReviewLanes } from '../../lib/reviewAgents'
import { reviewRoundOpen } from '../../lib/council'
import { useChatTeams } from '../../lib/chatTeams'
import { noVerdictReason } from '../../lib/reviewGate'
import type { LoadedFindings } from '../../lib/useReviewFindings'
import {
  SEVERITIES,
  type FindingChoice,
  type FixSelection,
  type ReviewFindings,
  type Severity,
} from '../../types'
import Markdown from './Markdown'
import './findings.css'
import PanelStatus from '../PanelStatus'
import EmptyState from '../EmptyState'

export type FindingsStatus = import('../../lib/reviewGate').ReviewFreshness

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
}

function refLabel(ref: FileRef) {
  const name = ref.path.split('/').pop() ?? ref.path
  return ref.line === undefined
    ? name
    : `${name}:${ref.line}${ref.endLine ? `–${ref.endLine}` : ''}`
}

/**
 * The verdict pill: clean, issues, or still pending when no reviewer's verdict reads yet. A
 * reviewer counts as writing only while its session runs (`running`, from
 * `useRunningReviewLanes`), so one that exited without findings reads as no verdict.
 */
export function VerdictBadge({
  findings,
  running,
}: {
  findings: ReviewFindings | null | undefined
  running: string
}) {
  const verdict = findings?.verdict
  const writing = !!findings?.reviewers.some(
    (r) => !r.finished && !r.error && laneRunning(running, r.lane),
  )
  const kind = !verdict ? (writing ? 'writing' : 'unknown') : verdict.clean ? 'clean' : 'issues'
  const label = {
    writing: 'Reviewing…',
    unknown: 'No verdict',
    clean: 'Clean',
    issues: 'Issues',
  }[kind]
  const why =
    kind === 'unknown' ? noVerdictReason(findings, (lane) => laneRunning(running, lane)) : undefined
  return (
    <span className={`verdict-badge verdict-${kind}`} title={why}>
      {label}
    </span>
  )
}

/** Nonzero severity counts as compact pills; nothing for a clean or unread verdict. */
export function SeverityCounts({ findings }: { findings: ReviewFindings | null | undefined }) {
  const counts = findings?.verdict?.counts
  if (!counts) return null
  // Several reviewers often report the same finding, so the verdict counts the most any one of
  // them reported per severity, while the filter chips count every reviewer's cards.
  const combined = (findings?.reviewers.length ?? 0) > 1
  return (
    <span className="severity-counts">
      {SEVERITIES.filter((s) => counts[s] > 0).map((s) => (
        <span
          key={s}
          className={`severity-pill severity-${s}`}
          title={
            combined
              ? `${SEVERITY_LABEL[s]}: the most any one reviewer reported`
              : SEVERITY_LABEL[s]
          }
        >
          {counts[s]} {s}
        </span>
      ))}
    </span>
  )
}

export interface FindingsSelectionControls {
  selection: FixSelection | null
  onChangeChoice: (index: number, patch: Partial<Pick<FindingChoice, 'skip' | 'note'>>) => void
  onDeleteComment: (id: string) => void
  onReset: () => void
}

function FindingNoteInput({
  index,
  saved,
  onSave,
}: {
  index: number
  saved: string
  onSave: (note: string) => void
}) {
  const [draft, setDraft] = useState(saved)
  useEffect(() => {
    setDraft(saved)
  }, [saved])
  const cancelled = useRef(false)
  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false
      return
    }
    if (draft.trim() !== saved.trim()) onSave(draft)
  }
  return (
    <input
      type="text"
      className="finding-note-input"
      aria-label={`Note for finding #${index}`}
      placeholder="Note for Fix…"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.currentTarget.blur()
        } else if (e.key === 'Escape') {
          cancelled.current = true
          setDraft(saved)
          e.currentTarget.blur()
        }
      }}
    />
  )
}

/**
 * A review's findings as cards: verdict, per-severity filters, each reviewer's findings with their
 * file references (opened through `onOpenFile` when `canOpen` allows), and Markdown bodies.
 */
export default function FindingsPanel({
  loaded,
  status,
  branch,
  onOpenFile,
  canOpen,
  actions,
  selectionControls,
}: {
  loaded: LoadedFindings | undefined
  /** Whether the findings cover the branch as it is now; unknown outside Review. */
  status?: FindingsStatus
  branch?: string | null
  onOpenFile?: (ref: FileRef) => void
  canOpen?: (path: string) => boolean
  /** Extra header controls, such as the fix handoff. */
  actions?: ReactNode
  /** Optional Fix selection and diff comment summary controls for the reviewed commit. */
  selectionControls?: FindingsSelectionControls
}) {
  useClockTick()
  const findings = loaded?.findings
  const sections = useMemo(() => parseFindings(findings?.text ?? ''), [findings?.text])
  const parsed = useMemo(() => severityCounts(sections), [sections])
  const running = useRunningReviewLanes(branch)
  const busy = useBusyReviewLanes(branch)
  const roundOpen = useChatTeams((s) =>
    reviewRoundOpen(Object.values(s.teams).flat(), findings?.round ?? ''),
  )
  // Collapsed cards are positional, so they reset with the text; the filter resets per branch.
  const [filterState, setFilterState] = useState<{ branch?: string | null; filter: Severity[] }>({
    filter: [],
  })
  const filter = filterState.branch === branch ? filterState.filter : []
  const setFilter = (next: Severity[]) => setFilterState({ branch, filter: next })
  const [closedState, setClosedState] = useState<{
    text?: string
    closed: Record<string, boolean>
  }>({ closed: {} })
  const closed = closedState.text === findings?.text ? closedState.closed : {}
  const setClosed = (next: Record<string, boolean>) =>
    setClosedState({ text: findings?.text, closed: next })
  const total = sections.reduce((n, s) => n + s.items.length, 0)
  const keys = sections.flatMap((s, i) => s.items.map((_, j) => `${i}:${j}`))
  const allClosed = keys.length > 0 && keys.every((k) => closed[k])
  const numberedSections = useMemo(() => {
    let next = 1
    return sections.map((section) => ({
      ...section,
      numbered: section.items.map((f) => {
        const index = findings?.items?.[next - 1]?.index ?? next
        next++
        return { f, index }
      }),
    }))
  }, [sections, findings?.items])
  const choices = useMemo(
    () => findingChoiceMap(selectionControls?.selection ?? null),
    [selectionControls?.selection],
  )
  const comments = selectionControls?.selection?.comments ?? []
  const hasSelectionChanges =
    !!selectionControls?.selection &&
    (selectionControls.selection.findings.some((f) => f.skip || f.note.trim()) ||
      comments.length > 0)
  const skippedCount = numberedSections.reduce(
    (n, s) => n + s.numbered.filter(({ index }) => choices.get(index)?.skip).length,
    0,
  )
  const earlier =
    !!findings?.text.trim() &&
    !!findings.reviewers.length &&
    findings.reviewers.every((r) => !r.finished)
  const noVerdict = noVerdictReason(findings, (lane) => laneRunning(running, lane))
  // A queued or running reviewer of this round may still replace the earlier text.
  const mayStillWrite = !!findings?.reviewers.some(
    (r) => !r.error && (r.pending ? roundOpen || !!busy : laneRunning(busy, r.lane)),
  )

  if (!branch)
    return (
      <div className="findings-panel">
        <p className="hint">No branch recorded. Findings are unavailable without a branch name.</p>
      </div>
    )
  if (!loaded)
    return (
      <div className="findings-panel">
        <PanelStatus compact kind="loading" message="Loading findings…" />
      </div>
    )
  if (loaded.error)
    return (
      <div className="findings-panel">
        <p role="alert">{loaded.error}</p>
      </div>
    )
  if (!findings)
    return (
      <div className="findings-panel">
        <EmptyState compact icon="◇" title="Not reviewed yet">
          <code>{branch}</code> has not been reviewed yet. Choose Review branch… to get findings.
        </EmptyState>
      </div>
    )

  return (
    <div className="findings-panel" aria-label="Review findings">
      <header className="findings-header">
        <div className="findings-title-row">
          <VerdictBadge findings={findings} running={running} />
          <span className="findings-meta">
            Against {isCommitId(findings.base) ? shortSha(findings.base) : findings.base} ·{' '}
            {status === 'stale'
              ? 'Changed since review · '
              : status === 'writing'
                ? 'Reviewer still writing · '
                : ''}
            {findings.modifiedMs > 0 ? `reviewed ${ago(findings.modifiedMs)}` : 'not written yet'}
          </span>
          <span className="spacer" />
          {actions}
        </div>
        {total > 0 && (
          <div className="findings-toolbar" role="toolbar" aria-label="Filter severities">
            <button
              className={`filter-chip ${filter.length ? '' : 'on'}`}
              aria-pressed={!filter.length}
              onClick={() => setFilter([])}
            >
              All
            </button>
            {SEVERITIES.map((s) => (
              <button
                key={s}
                className={`filter-chip ${filter.includes(s) ? 'on' : ''}`}
                aria-pressed={filter.includes(s)}
                disabled={!parsed[s]}
                onClick={() =>
                  setFilter(filter.includes(s) ? filter.filter((f) => f !== s) : [...filter, s])
                }
              >
                <span className={`severity-dot severity-${s}`} />
                {SEVERITY_LABEL[s]}
                <span className="filter-count">{parsed[s]}</span>
              </button>
            ))}
            <span className="spacer" />
            <button
              className="findings-collapse"
              onClick={() =>
                setClosed(allClosed ? {} : Object.fromEntries(keys.map((k) => [k, true])))
              }
            >
              {allClosed ? 'Expand all' : 'Collapse all'}
            </button>
          </div>
        )}
        {(findings.reviewers.length > 1 || findings.reviewers.some((r) => r.error)) && (
          <div className="findings-reviewers" role="status">
            {findings.reviewers.map((r, i) => (
              <span key={`${r.lane}-${i}`} className="findings-reviewer">
                <VerdictBadge
                  findings={{ ...findings, verdict: r.verdict, reviewers: [r] }}
                  running={running}
                />
                {r.lane ?? 'reviewer'}
                {r.error && <span className="hint"> launch unconfirmed: {r.error}</span>}
              </span>
            ))}
          </div>
        )}
        {earlier && (
          <p className="findings-note">
            {mayStillWrite
              ? 'Showing an earlier attempt’s findings until the current review writes its own.'
              : 'The latest review wrote no findings. These are from an earlier review.'}
          </p>
        )}
        {noVerdict && <p className="findings-note">{noVerdict}</p>}
        {findings.uncovered && (
          <p className="findings-note">
            Codex’s branch review left out untracked files, so merging asks you first.
          </p>
        )}
        {findings.truncated && <p className="findings-note">Findings truncated at 64 KiB.</p>}
        {selectionControls && hasSelectionChanges && (
          <div className="findings-selection-bar" role="status">
            <span>
              {skippedCount > 0 && `${skippedCount} skipped`}
              {skippedCount > 0 && comments.length > 0 && ' · '}
              {comments.length > 0 &&
                `${comments.length} diff ${comments.length === 1 ? 'comment' : 'comments'}`}
              {' — '}Skipping only scopes Fix; verdict and Auto’s merge gate are unchanged.
            </span>
            <span className="spacer" />
            {!!selectionControls.selection?.findings.length && (
              <button
                type="button"
                className="findings-collapse"
                onClick={selectionControls.onReset}
              >
                Reset selection
              </button>
            )}
          </div>
        )}
        {selectionControls && comments.length > 0 && (
          <div className="findings-comments-strip" aria-label="Diff line comments">
            {comments.map((c) => {
              const openable = !!onOpenFile && (canOpen?.(c.path) ?? true)
              return (
                <div key={c.id} className="findings-comment-chip">
                  <button
                    type="button"
                    className="finding-ref"
                    disabled={!openable}
                    title={openable ? `Show ${c.path}:${c.line} in Review` : c.path}
                    onClick={() => onOpenFile?.({ path: c.path, line: c.line })}
                  >
                    {c.path.split('/').pop() ?? c.path}:{c.line} ({c.side})
                  </button>
                  <span className="findings-comment-text">{c.text}</span>
                  <button
                    type="button"
                    className="findings-comment-remove"
                    aria-label={`Remove comment on ${c.path}:${c.line}`}
                    title="Remove comment"
                    onClick={() => selectionControls.onDeleteComment(c.id)}
                  >
                    ×
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </header>
      <div className="findings-body">
        {!findings.text.trim() && (
          <p className="panel-empty panel-empty-start">No findings saved yet.</p>
        )}
        {filter.length > 0 && !filter.some((s) => parsed[s]) && (
          <p className="panel-empty panel-empty-start">No findings of the selected severities.</p>
        )}
        {numberedSections.map((section, i) => {
          const items = section.numbered
            .map(({ f, index }, j) => ({ f, index, key: `${i}:${j}` }))
            .filter(({ f }) => !filter.length || filter.includes(f.severity))
          if (filter.length && !items.length) return null
          return (
            <section key={i} className="findings-section">
              {section.reviewer !== null && (
                <div className="panel-title findings-section-title">{section.reviewer}</div>
              )}
              {section.intro && !filter.length && (
                <div className="findings-intro">
                  <Markdown text={section.intro} />
                </div>
              )}
              {items.map(({ f, index, key }) => {
                const open = !closed[key]
                const choice = choices.get(index)
                const skipped = !!choice?.skip
                return (
                  <article
                    key={key}
                    className={`finding-card severity-${f.severity}${skipped ? ' skipped' : ''}`}
                  >
                    <header className="finding-header">
                      <button
                        className="review-toggle"
                        aria-expanded={open}
                        aria-label={open ? 'Collapse' : 'Expand'}
                        onClick={() => setClosed({ ...closed, [key]: open })}
                      >
                        {open ? '▾' : '▸'}
                      </button>
                      <span className="finding-number" aria-label={`Finding number ${index}`}>
                        #{index}
                      </span>
                      <span className={`severity-pill severity-${f.severity}`}>
                        {SEVERITY_LABEL[f.severity]}
                      </span>
                      <span className="finding-title">
                        <Markdown text={f.title} inline />
                      </span>
                      {selectionControls && (
                        <button
                          type="button"
                          className={`finding-skip-toggle${skipped ? ' is-skipped' : ''}`}
                          aria-pressed={skipped}
                          title={
                            skipped
                              ? 'Excluded from Fix (does not change the verdict or Auto’s merge gate). Click to include.'
                              : 'Exclude this finding from Fix (does not change the verdict or Auto’s merge gate).'
                          }
                          onClick={() =>
                            selectionControls.onChangeChoice(index, { skip: !skipped })
                          }
                        >
                          {skipped ? 'Skipped' : 'Skip'}
                        </button>
                      )}
                    </header>
                    {f.refs.length > 0 && (
                      <div className="finding-refs">
                        {f.refs.map((ref) => {
                          const openable = !!onOpenFile && (canOpen?.(ref.path) ?? true)
                          return (
                            <button
                              key={`${ref.path}:${ref.line}`}
                              className="finding-ref"
                              disabled={!openable}
                              title={
                                openable
                                  ? `Show ${ref.path} in Review`
                                  : onOpenFile
                                    ? `${ref.path} isn't exactly one changed file to show`
                                    : ref.path
                              }
                              onClick={() => onOpenFile?.(ref)}
                            >
                              {refLabel(ref)}
                            </button>
                          )
                        })}
                      </div>
                    )}
                    {open && f.body && (
                      <div className="finding-body">
                        <Markdown text={f.body} />
                      </div>
                    )}
                    {selectionControls && (
                      <div className="finding-note-row">
                        <FindingNoteInput
                          index={index}
                          saved={choice?.note ?? ''}
                          onSave={(note) => selectionControls.onChangeChoice(index, { note })}
                        />
                      </div>
                    )}
                  </article>
                )
              })}
            </section>
          )
        })}
      </div>
    </div>
  )
}
