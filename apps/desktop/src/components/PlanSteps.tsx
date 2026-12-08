import { planStepStatusLabel, planSummary } from '../lib/activity'
import type { PlanStep } from '../types'
import './plan.css'

/** Shared SVG marker for plan steps: hollow pending circle, pulsing in-progress ring, filled check. */
export function PlanStepMarker({ status }: { status: PlanStep['status'] }) {
  return (
    <span className="plan-marker" data-status={status} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
        {status === 'completed' ? (
          <>
            <circle className="plan-marker-fill" cx="7" cy="7" r="5.5" fill="currentColor" />
            <path
              className="plan-marker-check"
              d="M4.5 7.1 6.2 8.8 9.6 5.4"
              stroke="var(--bg)"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        ) : status === 'inProgress' ? (
          <>
            <circle
              className="plan-marker-ring"
              cx="7"
              cy="7"
              r="5"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <circle className="plan-marker-pulse" cx="7" cy="7" r="2.25" fill="currentColor" />
          </>
        ) : (
          <circle
            className="plan-marker-hollow"
            cx="7"
            cy="7"
            r="4.75"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        )}
      </svg>
    </span>
  )
}

/** Shared SVG marker for Chat action rows: running uses the in-progress ring, done a filled dot. */
export function ActionRowMarker({ running }: { running: boolean }) {
  return (
    <span
      className="chat-action-marker plan-marker"
      data-status={running ? 'inProgress' : 'done'}
      aria-hidden="true"
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
        {running ? (
          <>
            <circle
              className="plan-marker-ring"
              cx="7"
              cy="7"
              r="5"
              stroke="currentColor"
              strokeWidth="1.5"
            />
            <circle className="plan-marker-pulse" cx="7" cy="7" r="2.25" fill="currentColor" />
          </>
        ) : (
          <circle className="plan-marker-dot" cx="7" cy="7" r="3.25" fill="currentColor" />
        )}
      </svg>
    </span>
  )
}

/**
 * Shared agent plan checklist (`TodoWrite`, `update_plan`), used in Chat, the Agents panel, and
 * the Workflow Plan inspector.
 */
export default function PlanSteps({
  plan,
  className,
  label = 'Plan',
}: {
  plan: readonly PlanStep[]
  className?: string
  label?: string
}) {
  const summary = planSummary(plan)
  if (!summary) return null
  const percent = Math.round((summary.done / summary.total) * 100)
  return (
    <section className={className ? `plan-steps ${className}` : 'plan-steps'} aria-label={label}>
      <header className="plan-steps-header">
        <div className="plan-steps-meta">
          <span className="plan-steps-count">{summary.label}</span>
          {summary.current && <span className="plan-steps-current">{summary.current}</span>}
        </div>
        <div
          className="plan-steps-bar"
          role="progressbar"
          aria-label="Plan progress"
          aria-valuenow={summary.done}
          aria-valuemin={0}
          aria-valuemax={summary.total}
        >
          <span className="plan-steps-bar-fill" style={{ width: `${percent}%` }} />
        </div>
      </header>
      <ol className="plan-steps-list">
        {plan.map((step, index) => (
          <li
            key={`${index}:${step.text}`}
            className="plan-steps-item"
            data-status={step.status}
            aria-current={step.status === 'inProgress' ? 'step' : undefined}
          >
            <PlanStepMarker status={step.status} />
            <span className="plan-steps-text">
              <span className="plan-sr-only">{planStepStatusLabel(step.status)}: </span>
              {step.text}
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}
