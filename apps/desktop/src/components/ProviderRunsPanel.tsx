import './provider-runs.css'
import { useEffect, useState } from 'react'
import { projectOf, useStore } from '../store'
import { PLAN_SCOPE, plannerSessionId } from '../types'
import { roleDevice, roleDevices } from '../lib/agentRoles'
import { unfinished } from '../lib/autoSettings'
import { presetLabel, retryTerminal, useAgentModels } from '../lib/agentModels'
import {
  controlProviderRun,
  createProviderRun,
  driveProviderRuns,
  providerRuns,
  scanDrift,
  type ProviderRun,
} from '../lib/orchestration'
import { startTerminal } from '../lib/sessions'
import { ROLE_LABELS } from '../lib/chatIdentity'
import { shortSha } from '../lib/commitId'
import { recordPlannerStart } from '../lib/stageRecord'
import { AssignmentReport } from './ChatCoordination'
import CopyButton from './CopyButton'
import TerminalPane from './TerminalPane'

function Commit({ commit }: { commit: string | null }) {
  if (!commit) return '—'
  return (
    <>
      <code title={commit}>{shortSha(commit)}</code>{' '}
      <CopyButton icon revealOnError text={commit} label="Copy commit" />
    </>
  )
}

/** Scan reports stay in Plan; assignment and integration results stay in Build. */
export default function ProviderRunsPanel({ kind }: { kind: ProviderRun['kind'] }) {
  const projectId = useStore((s) => s.project?.id)
  const task = useStore((s) => s.activeTask)
  const roles = useStore((s) => s.agentRoles)
  useAgentModels()
  const devices = useStore((s) => s.devices)
  const highlighted = useStore((s) => s.highlighted)
  const auto = useStore((s) => s.auto)
  const records = useStore((s) => s.sessionRecords)
  const [runs, setRuns] = useState<ProviderRun[]>([])
  const [goal, setGoal] = useState('')
  const [editedGoal, setEditedGoal] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<string>()
  useEffect(() => {
    if (!projectId) return
    let disposed = false
    const load = () =>
      void providerRuns(projectId)
        .then((runs) => {
          if (!disposed)
            setRuns(runs.filter((r) => !r.chatTeam && r.task === task && r.kind === kind))
        })
        .catch((e) => {
          if (!disposed) setError(String(e))
        })
    load()
    const timer = setInterval(load, 1500)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [projectId, task, kind])
  const run = runs.at(-1)
  const shownGoal = editedGoal ? goal : (run?.goal ?? goal)
  const autoActive = unfinished(auto?.status)
  const canPlan = kind === 'scan' && run?.state === 'complete' && !autoActive
  // Selecting the text, not the nodes, keeps map drags from rerendering the panel.
  const drift = useStore((s) =>
    canPlan
      ? scanDrift(
          run,
          shownGoal,
          s.highlighted,
          (id) => s.nodes.find((n) => n.id === id)?.data.name ?? id,
        )
      : '',
  )
  const action = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const record = records.find((r) => r.id === selected)
  const scanners = roleDevices(devices, roles, 'scan')
  if (!run && (kind !== 'scan' || !scanners.length)) return null
  const active = run && !['stopped', 'complete'].includes(run.state)
  return (
    <section
      className="provider-runs"
      aria-label={kind === 'scan' ? 'Scan findings' : 'Sub-builders'}
    >
      {kind === 'scan' && !autoActive && !active && (
        <div className="row">
          <input
            aria-label="Scan goal"
            placeholder="Goal to investigate before planning"
            value={shownGoal}
            onChange={(e) => {
              setGoal(e.target.value)
              setEditedGoal(true)
            }}
          />
          <button
            disabled={busy || !shownGoal.trim() || !scanners.length}
            onClick={() =>
              void action(async () => {
                const project = projectId && projectOf(projectId)
                if (!project) return
                await createProviderRun(project, 'scan', shownGoal, highlighted, task, scanners)
                await driveProviderRuns(projectId!)
              })
            }
          >
            Scan and plan
          </button>
          <span className="hint">{scanners.map((s) => presetLabel(s, 'scan')).join(', ')}</span>
        </div>
      )}
      {run && (
        <>
          <div className="row">
            <strong>
              {kind === 'scan' ? 'Scans' : 'Sub-builders'} · {run.state}
            </strong>
            {active && (
              <button
                disabled={busy}
                onClick={() =>
                  void action(() =>
                    controlProviderRun(projectId!, run.id, {
                      kind: run.state === 'paused' ? 'resume' : 'pause',
                    }),
                  )
                }
              >
                {run.state === 'paused' ? 'Resume' : 'Pause'}
              </button>
            )}
            {active && (
              <button
                disabled={busy}
                onClick={() =>
                  void action(() => controlProviderRun(projectId!, run.id, { kind: 'stop' }))
                }
              >
                Stop
              </button>
            )}
            {kind === 'scan' && run.state === 'paused' && run.jobs.some((j) => j.report) && (
              <button
                disabled={busy}
                onClick={() =>
                  void action(() =>
                    controlProviderRun(projectId!, run.id, { kind: 'continueScan' }),
                  )
                }
              >
                Continue with available findings
              </button>
            )}
            {canPlan && (
              <button
                disabled={busy || !!drift}
                onClick={() =>
                  void action(async () => {
                    const planner = roleDevice(devices, roles, 'plan')
                    const sid = plannerSessionId(planner.id, projectId, task)
                    if (useStore.getState().sessions[sid]?.running)
                      throw new Error(
                        'Close the current planner before starting with scan findings',
                      )
                    // The backend validates goal, scope and source again when the planner starts.
                    const requestId = await startTerminal(PLAN_SCOPE, planner.id, task, projectId, {
                      kickoff: { kind: 'plan' },
                      scanRound: run.id,
                      auto: {
                        goal: run.goal,
                        fixFloor: null,
                        effortNote: 'Resolve the independent scan findings before planning.',
                        commit: false,
                      },
                    })
                    if (requestId) recordPlannerStart(projectId, task, planner.id, requestId)
                  })
                }
              >
                Start planner with findings
              </button>
            )}
          </div>
          {drift && <p role="status">{drift}</p>}
          {run.error && <p role="status">{run.error}</p>}
          <table>
            <thead>
              <tr>
                <th>{kind === 'scan' ? 'Scan' : 'Assignment'}</th>
                <th>Provider</th>
                <th>Status</th>
                <th>Integration</th>
                <th>Terminal</th>
              </tr>
            </thead>
            <tbody>
              {[...(run.coordinator ? [run.coordinator] : []), ...run.jobs].map((job) => (
                <tr key={job.id}>
                  <td title={job.instructions}>
                    {kind === 'scan'
                      ? job.instructions || 'Scan'
                      : job.id === run.coordinator?.id
                        ? ROLE_LABELS.builder
                        : ROLE_LABELS.subBuilder}
                    {kind === 'implementation' &&
                      job.id !== run.coordinator?.id &&
                      job.instructions && <p>{job.instructions}</p>}
                    {job.summary && <p>{job.summary}</p>}
                    {job.report && <AssignmentReport report={job.report} />}
                    {job.error && <p>{job.error}</p>}
                  </td>
                  <td>
                    {job.terminal.name} ({job.preset})
                    {job.terminal.model && ` · ${job.terminal.model}`}
                  </td>
                  <td>
                    {job.state}
                    {(job.state === 'failed' ||
                      (job.state === 'launching' && run.state === 'paused')) &&
                      run.state !== 'stopped' && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            void action(() =>
                              controlProviderRun(projectId!, run.id, {
                                kind: 'retry',
                                job: job.id,
                                // The model chosen now, as the old one may be why it failed.
                                terminal: retryTerminal(run, job),
                              }),
                            )
                          }
                        >
                          Retry
                        </button>
                      )}
                  </td>
                  <td>
                    <Commit commit={job.integratedHead ?? job.commit} />
                  </td>
                  <td>
                    {job.sessionId && (
                      <button
                        onClick={() =>
                          setSelected(selected === job.sessionId ? undefined : job.sessionId!)
                        }
                      >
                        Terminal
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {record && (
        <div style={{ height: 300 }}>
          <TerminalPane
            componentId={record.metadata.componentId}
            terminal={{
              id: record.metadata.terminalId,
              name: record.metadata.name,
              kind: 'agent',
              command: record.spec.command,
              device: record.metadata.device ?? undefined,
            }}
            existingSessionId={record.id}
            task={record.metadata.task ?? null}
          />
        </div>
      )}
    </section>
  )
}
