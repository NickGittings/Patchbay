import Menu, { MenuItem, MenuSeparator } from '../Menu'
import PanelSection, { PanelDetails } from '../PanelSection'
import ValidationAgentSetup from '../ValidationAgentSetup'
import { taskPassed } from '../../lib/autoSettings'
import { useMemo, useState } from 'react'
import { openUrl } from '@tauri-apps/plugin-opener'
import { runGraphAction, stopGroup, stopValidation } from '../../lib/actions'
import { revealTerminal } from '../../lib/attention'
import { activityLabel } from '../../lib/taskActions'
import {
  hasValidator,
  validatorKey,
  validatorSetup,
  type ValidatorSuggestion,
} from '../../lib/validators'
import { useStore } from '../../store'
import { selectPanel } from '../../lib/rail'
import { parseSessionId, TASK_ROOT_SCOPE, PLAN_SCOPE } from '../../types'

/** Start or stop a stack, or validate what a component change may affect. */
export function RunSelect() {
  const groups = useStore((s) => s.groups)
  const nodes = useStore((s) => s.nodes)
  const busy = useStore((s) => s.graphActionBusy)
  const declined = useStore((s) => s.validatorDeclined)
  const validated = nodes.filter(hasValidator)
  // Check terminals that could become validators, until the user marks or declines them.
  // Always offered while components exist: with no terminal to suggest, setup still reaches the
  // agent that detects run & test commands.
  const setup = !!nodes.length
  void declined
  if (!nodes.length) return null
  return (
    <Menu
      label="Run"
      triggerLabel="Run"
      title="Start or stop a stack, or validate a component"
      triggerClassName="header-action run-menu-trigger"
      listClassName="run-menu"
      portal
    >
      {!!groups.length && (
        <div className="menu-heading" role="presentation">
          Start stack
        </div>
      )}
      {groups.map((g) => (
        <MenuItem
          key={`start:${g.id}`}
          disabled={busy}
          onClick={() => void runGraphAction({ kind: 'startGroup', groupId: g.id })}
        >
          {g.name}
        </MenuItem>
      ))}
      {!!groups.length && (
        <div className="menu-heading" role="presentation">
          Stop stack
        </div>
      )}
      {groups.map((g) => (
        <MenuItem key={`stop:${g.id}`} onClick={() => void stopGroup(g.id)}>
          {g.name}
        </MenuItem>
      ))}
      {!!validated.length && (
        <div className="menu-heading" role="presentation">
          Validate affected
        </div>
      )}
      {!!validated.length &&
        nodes.map((n) => (
          <MenuItem
            key={`validate:${n.id}`}
            disabled={busy}
            onClick={() => void runGraphAction({ kind: 'validateAffected', componentId: n.id })}
          >
            {n.data.name}
          </MenuItem>
        ))}
      {setup && (groups.length > 0 || validated.length > 0) && <MenuSeparator />}
      {setup && <MenuItem onClick={() => selectPanel('activity')}>Set up validation…</MenuItem>}
    </Menu>
  )
}

/** What a running graph action is doing, with a way to stop checks. */
export function ActivityStatus() {
  const busy = useStore((s) => s.graphActionBusy)
  const action = useStore((s) => s.graphAction)
  if (!busy) return null
  return (
    <div className="row task-actions">
      <span role="status">{action?.kind === 'startGroup' ? 'Starting stack…' : 'Validating…'}</span>
      {(action?.kind === 'validateAffected' ||
        action?.kind === 'validateChanged' ||
        action?.kind === 'validateSelected') && (
        <button onClick={() => void stopValidation()}>Stop checks</button>
      )}
    </div>
  )
}

/** Offers to mark detected check terminals as validators; detectors never assign the role. */
function ValidatorSetup() {
  const nodes = useStore((s) => s.nodes)
  const declined = useStore((s) => s.validatorDeclined)
  const absent = useStore(
    (s) => !!s.activeProjectId && s.projects[s.activeProjectId]?.fingerprint === 'absent',
  )
  const updateTerminal = useStore((s) => s.updateTerminal)
  const declineValidators = useStore((s) => s.declineValidators)
  const restoreValidators = useStore((s) => s.restoreValidators)
  // Rows the user ticked; none start checked, since only the user knows which ones exit.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set())
  const [marked, setMarked] = useState(0)
  const {
    suggestions,
    missing,
    declined: hidden,
  } = useMemo(() => validatorSetup(nodes, declined), [nodes, declined])
  const restore = !!hidden && (
    <button onClick={restoreValidators}>
      Show {hidden === 1 ? '1 dismissed check' : `${hidden} dismissed checks`}
    </button>
  )
  // Only dismissed suggestions left: a compact line to bring them back.
  if (!suggestions.length && !marked) return restore ? <div className="row">{restore}</div> : null
  const key = (s: ValidatorSuggestion) => validatorKey(s.componentId, s.terminalId)
  const checked = (s: ValidatorSuggestion) => ticked.has(key(s))
  const chosen = suggestions.filter(checked)
  return (
    <div className="task-action-result">
      <strong title="Choose checks that exit on their own. Validation waits for them, so avoid watch modes and servers.">
        Set up validation
      </strong>
      <div className="validator-suggestions">
        {suggestions.map((s) => (
          <label key={key(s)} className="validator-suggestion">
            <input
              type="checkbox"
              checked={checked(s)}
              onChange={(e) => {
                const on = e.target.checked
                setTicked((prev) => {
                  const next = new Set(prev)
                  if (on) next.add(key(s))
                  else next.delete(key(s))
                  return next
                })
              }}
            />
            <span className="validator-suggestion-details">
              <span>
                {s.componentName} › {s.terminalName}
              </span>
              <code>{s.command}</code>
            </span>
          </label>
        ))}
      </div>
      {!!suggestions.length && !!missing.length && (
        <p className="hint">
          No check terminal: {missing.map((c) => c.data.name).join(', ')} (add one in the Inspector
          with Graph action Validation).
        </p>
      )}
      {!!marked && (
        <p className="hint" role="status">
          Marked {marked === 1 ? 'a terminal' : `${marked} terminals`} as Validation.{' '}
          {absent
            ? 'The map isn’t saved yet: choose Create map configuration in the Project panel to keep them.'
            : 'The change saves to patchbay.json with the map (see the Project panel).'}
        </p>
      )}
      <div className="row">
        {!!suggestions.length && (
          <>
            <button
              className="primary"
              disabled={!chosen.length}
              onClick={() => {
                for (const s of chosen)
                  updateTerminal(s.componentId, s.terminalId, { action: 'validation' })
                setMarked((n) => n + chosen.length)
              }}
            >
              Mark as Validation
            </button>
            {/* Declined suggestions stay hidden, here and in the Run menu, for this project. */}
            <button onClick={() => declineValidators(suggestions.map(key))}>Dismiss</button>
          </>
        )}
        {restore}
      </div>
    </div>
  )
}

export default function TaskActivityPanel() {
  const open = useStore((s) => s.utilityPanel === 'activity')
  const projectId = useStore((s) => s.project?.id)
  const task = useStore((s) => s.activeTask)
  const nodes = useStore((s) => s.nodes)
  const busy = useStore((s) => s.graphActionBusy)
  const activities = useStore((s) => s.taskActivities)
  const records = useStore((s) => s.sessionRecords)
  if (!open || !projectId) return null
  const own = Object.values(activities).filter((a) => a.projectId === projectId && a.task === task)
  const initiatorLabel = (id: string) => {
    if (id === 'User') return id
    const record = records.find((r) => r.id === id)
    const component = parseSessionId(id).componentId
    const location =
      component === TASK_ROOT_SCOPE
        ? 'Task root'
        : component === PLAN_SCOPE
          ? 'Planner'
          : (nodes.find((n) => n.id === component)?.data.name ?? component)
    return `${location} · ${record?.metadata.name ?? 'Agent'}`
  }
  const ordered = own.slice().reverse()
  const completed = ordered.filter(
    (a) =>
      a.state === 'finished' &&
      !a.error &&
      !a.report?.plan.skipped.length &&
      !a.report?.results.some((r) => !taskPassed(r)),
  )
  const current = ordered.filter((a) => !completed.includes(a))
  const renderActivity = (activity: (typeof own)[number]) => (
    <div key={activity.id} className={`task-action-result panel-section ${activity.state}`}>
      <div className="row">
        <strong>
          {activityLabel(activity.action.kind)} · {activity.state}
        </strong>
        <span className="hint" title={activity.initiator}>
          {initiatorLabel(activity.initiator)}
        </span>
        {activity.state !== 'running' && (
          <button
            disabled={busy}
            onClick={() =>
              activity.action.kind === 'environmentStop'
                ? void stopGroup(activity.action.groupId!)
                : void runGraphAction(
                    activity.action.kind === 'validate'
                      ? {
                          kind: 'validateAffected',
                          componentId: activity.action.componentId!,
                        }
                      : activity.action.kind === 'validateSelected'
                        ? {
                            kind: 'validateSelected',
                            componentIds: activity.action.componentIds!,
                          }
                        : activity.action.kind === 'validateChanged'
                          ? {
                              kind: 'validateChanged',
                              componentIds: activity.action.componentIds!,
                            }
                          : { kind: 'startGroup', groupId: activity.action.groupId! },
                  )
            }
          >
            Rerun
          </button>
        )}
      </div>
      {activity.error && <p className="hint file-tree-error">{activity.error}</p>}
      {!!activity.report?.plan.skipped.length && (
        <p className="hint">
          Missing configured validators/tasks:{' '}
          {activity.report.plan.skipped
            .map((id) => nodes.find((n) => n.id === id)?.data.name ?? id)
            .join(', ')}
        </p>
      )}
      <div className="scope-chips">
        {activity.report?.results
          .filter((result) => !taskPassed(result))
          .map((result) => (
            <button
              key={result.sessionId}
              className="chip"
              onClick={() =>
                revealTerminal({
                  sid: result.sessionId,
                  componentId: parseSessionId(result.sessionId).componentId,
                })
              }
            >
              {records.find((r) => r.id === result.sessionId)?.metadata.name ??
                parseSessionId(result.sessionId).terminalId}
              : {result.outcome}
            </button>
          ))}
        {activity.previewUrls.map((url) => (
          <button
            key={url}
            className="chip"
            onClick={() =>
              void openUrl(url).catch((e) =>
                useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
              )
            }
          >
            Open {url}
          </button>
        ))}
      </div>
    </div>
  )
  return (
    <section
      className="task-activity-panel panel-section"
      role="region"
      aria-label="Worktree activity"
    >
      <ActivityStatus />
      {!own.length && (
        <p className="panel-empty">No stacks started or validations run in this worktree yet.</p>
      )}
      <PanelSection title="Recent activity">
        <div className="task-activity">
          {current.map(renderActivity)}
          {!!completed.length && (
            <PanelDetails title={`Completed activity (${completed.length})`}>
              {completed.map(renderActivity)}
            </PanelDetails>
          )}
        </div>
      </PanelSection>
      <PanelDetails title="Validation setup">
        <ValidationAgentSetup key={`agent:${projectId}`} projectId={projectId} />
        <ValidatorSetup key={projectId} />
      </PanelDetails>
    </section>
  )
}
