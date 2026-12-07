import { useState } from 'react'
import {
  actionRows,
  activityLabel,
  condensedRows,
  planSummary,
  turnLength,
  type ActionRow,
} from '../lib/activity'
import type { Activity, PlanStep, TurnProgress } from '../types'

/**
 * A turn's work as Chat shows it: steps grouped into rows ("Explored 6 files (a, b, +4)"), a long
 * turn's middle folded into counts that include steps older than the retained window, and the
 * agent's own plan. While `working` the last row is the step in progress; a finished turn folds
 * everything under "Worked for …".
 */
export default function ChatActions({
  steps,
  progress,
  cwd,
  working = false,
  showLone = false,
  durationMs,
}: {
  steps: readonly Activity[]
  progress?: TurnProgress
  cwd?: string
  working?: boolean
  /** Show a working turn's lone step, where no status line above already names it. */
  showLone?: boolean
  durationMs?: number
}) {
  const plan = progress?.plan ?? undefined
  const actions =
    steps.length || progress?.failed ? <Rows {...{ steps, progress, cwd, working }} /> : null
  if (working) {
    // The status line above already names a lone step.
    if (!plan?.length && !progress?.failed && steps.length < (showLone ? 1 : 2)) return null
    return (
      <div className="chat-actions">
        {actions}
        {plan && <ChatPlan plan={plan} />}
      </div>
    )
  }
  const time = durationMs === undefined ? undefined : turnLength(durationMs)
  if (!actions && !plan?.length)
    return time ? <p className="simple-turn-time">Worked for {time}</p> : null
  const counted = progress ? Object.values(progress.counts).reduce((a, b) => a + b, 0) : 0
  // A turn whose progress holds only failures still names the steps it shows.
  const total = counted || steps.length
  const count = total ? `${total} ${total === 1 ? 'action' : 'actions'}` : undefined
  const summary = [time && `Worked for ${time}`, count].filter(Boolean).join(' · ') || 'Worked'
  return (
    <details className="chat-actions chat-actions-done">
      <summary>{summary}</summary>
      {actions}
      {plan && <ChatPlan plan={plan} />}
    </details>
  )
}

function Rows({
  steps,
  progress,
  cwd,
  working,
}: {
  steps: readonly Activity[]
  progress?: TurnProgress
  cwd?: string
  working: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const { head, middle, tail } = condensedRows(actionRows(steps, cwd, { working }), progress)
  if (expanded)
    return (
      <div className="chat-action-list">
        <button className="chat-action-toggle" onClick={() => setExpanded(false)}>
          Show grouped
        </button>
        <ol>
          {steps.map((step) => (
            <li key={step.sequence}>{activityLabel(step, cwd)}</li>
          ))}
        </ol>
      </div>
    )
  return (
    <ul className="chat-action-rows">
      {middle?.earlier && <Middle label={middle.label} expand={() => setExpanded(true)} />}
      {head.map((row) => (
        <Row key={row.steps[0].sequence} row={row} />
      ))}
      {middle && !middle.earlier && (
        <Middle label={middle.label} expand={() => setExpanded(true)} />
      )}
      {tail.map((row) => (
        <Row key={row.steps[0].sequence} row={row} />
      ))}
    </ul>
  )
}

function Middle({ label, expand }: { label: string; expand: () => void }) {
  return (
    <li className="chat-action-middle">
      <button className="chat-action-toggle" title="Show every retained step" onClick={expand}>
        {label}
      </button>
    </li>
  )
}

function Row({ row }: { row: ActionRow }) {
  return (
    <li
      className="chat-action-row"
      data-kind={row.kind}
      data-running={row.running || undefined}
      title={row.items.join('\n') || undefined}
    >
      <span className="chat-action-marker" aria-hidden>
        {row.running ? '○' : '●'}
      </span>
      {row.label}
    </li>
  )
}

/** The agent's own plan (`TodoWrite`, `update_plan`): "4/6 steps", then ✓ / ● / ○ items. */
export function ChatPlan({ plan }: { plan: readonly PlanStep[] }) {
  const summary = planSummary(plan)
  if (!summary) return null
  return (
    <section className="chat-plan" aria-label="Plan">
      <header>
        {summary.label}
        {summary.current && <span className="chat-plan-current"> · {summary.current}</span>}
      </header>
      <ol>
        {plan.map((step, index) => (
          <li key={index} data-status={step.status}>
            <span className="chat-plan-marker" aria-hidden>
              {step.status === 'completed' ? '✓' : step.status === 'inProgress' ? '●' : '○'}
            </span>
            {step.text}
          </li>
        ))}
      </ol>
    </section>
  )
}
