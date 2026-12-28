import { LimitResume } from './LimitNotice'
import type { ReactNode } from 'react'
import { useStore } from '../store'
import { RECOVERY_NOTICE, type ChatTeam } from '../lib/chatTeams'
import { ROLE_LABELS } from '../lib/chatIdentity'
import { useClockNow } from '../lib/clock'
import { retryJobOnAgent } from '../lib/limitSwitch'
import { agentDevices } from '../lib/plan'
import { presetExhausted, useUsage } from '../lib/usage'
import type { ProviderJob, ScanReport } from '../lib/orchestration'
import { selectPanel, useRail } from '../lib/rail'
import type { SessionRecord } from '../types'
import { DISCARD_JOB_HINT, workerSession } from '../lib/chatProgress'
import { discardJob } from '../lib/discardJob'
import { backupLabel, useLimitedWork } from '../lib/useLimitedWork'
import { useTeamAction, useTeamWork } from '../lib/useTeamWork'
import { MenuItem } from './Menu'

export interface CoordinationTrayRow {
  id: string
  priority: number
  tone: 'error' | 'warning' | 'info'
  role?: 'alert' | 'status'
  className?: string
  content: ReactNode
  /** Plain-text fallback for screen-reader announcements when `content` holds interactive widgets. */
  announcement?: string
  actions?: ReactNode
  overflow?: ReactNode
  overflowLabel?: string
}

export const showSettings = () => useRail.setState({ settings: 'roles' })
export const showSessions = () => selectPanel('sessions')

/** The agents a failed job can move to: at a usage limit, the backups on offer come first. */
function useRetryOptions(job: ProviderJob) {
  const devices = useStore((s) => s.devices)
  const usage = useUsage((s) => s.usage)
  const limit = useLimitedWork(undefined, { dismissed: true }).find(
    ({ work }) => work.job?.job.id === job.id,
  )
  const presets = agentDevices(devices).filter((d) => d.command !== job.terminal.command)
  const now = useClockNow(
    presets.flatMap((d) => presetExhausted(usage, d, 0)).map((w) => w.window.resetsAtMs),
  )
  const backups = limit?.backups ?? []
  return {
    /** Patchbay is already moving this job. */
    switching: !!limit?.busy,
    options: [
      ...backups.map((device) => ({ device, label: backupLabel(device, limit!.work.role) })),
      ...presets
        .filter((d) => !backups.some((b) => b.id === d.id))
        .map((device) => ({ device, label: device.name })),
    ].map((option) => ({
      ...option,
      exhausted: presetExhausted(usage, option.device, now).length > 0,
    })),
  }
}

/** Offers the other agent presets for a failed assignment (used by Agents canvas). */
export function RetryOnAgent({
  team,
  job,
  busy,
  run,
}: {
  team: ChatTeam
  job: ProviderJob
  busy: boolean
  run: (action: () => Promise<unknown>) => Promise<void>
}) {
  const { options, switching } = useRetryOptions(job)
  if (job.state !== 'failed' || !options.length) return null
  return (
    <select
      aria-label={`Retry ${job.terminal.name} on another agent`}
      value=""
      disabled={busy || switching}
      onChange={(e) => {
        const option = options.find((o) => o.device.id === e.target.value)
        if (option) void run(() => retryJobOnAgent(team, job.id, option.device))
      }}
    >
      <option value="" disabled>
        Retry with…
      </option>
      {options.map(({ device, label, exhausted }) => (
        <option value={device.id} key={device.id} disabled={exhausted}>
          {label}
        </option>
      ))}
    </select>
  )
}

/** Overflow menu items for retrying a failed sub-builder on another agent preset. */
function RetryOnAgentMenuItems({
  team,
  job,
  busy,
  run,
}: {
  team: ChatTeam
  job: ProviderJob
  busy: boolean
  run: (action: () => Promise<unknown>) => Promise<void>
}) {
  const { options, switching } = useRetryOptions(job)
  if (job.state !== 'failed' || !options.length) return null
  return (
    <>
      {options.map(({ device, label, exhausted }) => (
        <MenuItem
          key={device.id}
          disabled={busy || switching || exhausted}
          title={exhausted ? `${device.name} is at its usage limit` : undefined}
          onClick={() => void run(() => retryJobOnAgent(team, job.id, device))}
        >
          Retry with {label}
        </MenuItem>
      ))}
    </>
  )
}

/**
 * Coordination alerts formatted as status-tray rows. Each uncertain team message gets its own row
 * so retrying or marking delivered acts only on that message.
 */
export function useCoordinationTrayRows(
  team: ChatTeam | undefined,
  openTerminal: (record: SessionRecord) => void,
  conversationScope?: string,
) {
  const records = useStore((s) => s.sessionRecords)
  const work = useTeamWork(team)
  const limits = useLimitedWork()
  const { act, run, busy, error } = useTeamAction(team, conversationScope)
  const { teamError, integrations, requests, messages } = work.issues
  const terminal = (job: ProviderJob) =>
    team ? workerSession(job, records, team.projectId) : undefined

  const rows: CoordinationTrayRow[] = []
  if (!team) return { rows, busy }

  for (const job of integrations) {
    rows.push({
      id: `coord-integration:${job.id}`,
      priority: 20,
      tone: 'error',
      role: 'alert',
      content: (
        <>
          {job.terminal.name} · {job.error}
        </>
      ),
    })
  }
  for (const job of work.failures) {
    const limit = limits.find((l) => l.work.job?.job.id === job.id)
    rows.push({
      id: `coord-failure:${job.id}`,
      priority: 20,
      tone: 'error',
      role: 'alert',
      content: (
        <>
          {job.terminal.name} · failed{job.error && <> · {job.error}</>}
          {limit && <LimitResume limit={limit.work.key} />}
          {limit?.error && <> · {limit.error}</>}
        </>
      ),
      actions: (
        <button
          id={job.id}
          disabled={busy || limit?.busy}
          onClick={() => void act({ kind: 'retry', assignment: job.id })}
        >
          Retry work
        </button>
      ),
      overflowLabel: `More options for ${job.terminal.name}`,
      overflow: (
        <>
          <RetryOnAgentMenuItems team={team} job={job} busy={busy} run={run} />
          {job.state === 'failed' && (
            <MenuItem
              disabled={busy}
              title={DISCARD_JOB_HINT}
              onClick={() => void run(() => discardJob(team, job.id))}
            >
              Discard job
            </MenuItem>
          )}
          <MenuItem onClick={showSettings}>Agent settings</MenuItem>
        </>
      ),
    })
  }
  for (const job of work.asking) {
    const record = terminal(job)
    rows.push({
      id: `coord-asking:${job.id}`,
      priority: 40,
      tone: 'warning',
      role: 'alert',
      content: <>{job.terminal.name} · awaiting input</>,
      actions: (
        <button disabled={!record} onClick={() => record && openTerminal(record)}>
          View {job.resultKind === 'task' ? ROLE_LABELS.task : ROLE_LABELS.subBuilder} terminal
        </button>
      ),
    })
  }
  if (team.reset?.error && team.reset.error !== team.error) {
    rows.push({
      id: 'coord-reset-error',
      priority: 22,
      tone: 'error',
      role: 'alert',
      content: team.reset.error,
    })
  }
  // Chat shows the recovery notice itself, with Continue and Stop.
  if (teamError && team.error !== RECOVERY_NOTICE) {
    rows.push({
      id: 'coord-team-error',
      priority: 24,
      tone: 'error',
      role: 'alert',
      content: team.error,
    })
  }
  if (requests.length > 0) {
    rows.push({
      id: 'coord-uncertain-requests',
      priority: 45,
      tone: 'warning',
      role: 'alert',
      content:
        'Couldn’t confirm whether a request from the lead started. Check Sessions before asking again.',
      actions: <button onClick={showSessions}>Open Sessions</button>,
    })
  }
  for (const m of messages) {
    rows.push({
      id: `coord-unconfirmed:${m.id}`,
      priority: 35,
      tone: 'warning',
      role: 'alert',
      content:
        'Message delivery was not confirmed. Inspect the recipient’s terminal before retrying.',
      actions: (
        <>
          <button
            disabled={busy}
            onClick={() => void act({ kind: 'resolveDelivery', id: m.id, delivered: false })}
          >
            Retry delivery
          </button>
          <button
            disabled={busy}
            onClick={() => void act({ kind: 'resolveDelivery', id: m.id, delivered: true })}
          >
            Mark delivered
          </button>
        </>
      ),
      overflowLabel: 'More delivery options',
      overflow: <MenuItem onClick={showSessions}>Open Sessions</MenuItem>,
    })
  }
  if (error) {
    rows.push({
      id: 'coord-action-error',
      priority: 25,
      tone: 'error',
      role: 'alert',
      content: error,
    })
  }

  return { rows, busy }
}

/** Short instructions read in full; long ones show their first line until expanded. */
export function Instructions({ text }: { text: string }) {
  const first = text.split('\n', 1)[0]
  if (first === text && text.length <= 160) return <p>{text}</p>
  return (
    <details className="assignment-instructions">
      <summary>{first}</summary>
      <p>{text}</p>
    </details>
  )
}

const REPORT_FIELDS: [keyof Omit<ScanReport, 'references'>, string][] = [
  ['findings', 'Findings'],
  ['uncertainties', 'Uncertainties'],
  ['suggestedWork', 'Suggested work'],
]

/** A finished assignment's report, read as labelled sections rather than raw data. */
export function AssignmentReport({ report }: { report: ScanReport }) {
  return (
    <details className="assignment-report">
      <summary>Report</summary>
      <dl>
        {REPORT_FIELDS.filter(([field]) => report[field].trim()).map(([field, label]) => (
          <div key={field}>
            <dt>{label}</dt>
            <dd>{report[field]}</dd>
          </div>
        ))}
        {report.references.length > 0 && (
          <div>
            <dt>References</dt>
            <dd>{report.references.join('\n')}</dd>
          </div>
        )}
      </dl>
    </details>
  )
}
