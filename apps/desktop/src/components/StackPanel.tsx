import { settledSessions } from '../lib/settledSessions'
import PanelSection, { PanelDetails } from './PanelSection'
import WorktreeSetupStatus from './tasks/WorktreeSetupStatus'
import { taskPassed } from '../lib/autoSettings'
import Menu, { MenuItem } from './Menu'
import Dialog from './Dialog'
import { createPortal } from 'react-dom'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  linkedWithin,
  proposedPatch,
  proposedTerminal,
  stackSetup,
  type DevelopmentSuggestion,
} from '../lib/stack'
import { validatorKey } from '../lib/validators'
import { planTerminals } from '../lib/plan'
import { presetLabel, useAgentModels } from '../lib/agentModels'
import { roleTerminal } from '../lib/agentRoles'
import { revealTerminal } from '../lib/attention'
import {
  applyStackProposal,
  discardStackProposal,
  stackAgentSession,
  startStackAgent,
  useStackProposals,
  type AutoApplied,
} from '../lib/stackAgent'
import ValidationAgentSetup, { CheckList } from './ValidationAgentSetup'
import { ActivityStatus, RecentRuns, ValidatorSetup } from './tasks/TaskActivityPanel'
import { useRail } from '../lib/rail'
import { useGraphActionRunning } from '../lib/graphActivity'
import type { PendingStack, ProposedStackTerminal } from '../types'
import { mapEditsBlocked } from '../lib/mapSave'
import { useStore, type FlowNode } from '../store'
import {
  checkoutName,
  runGraphAction,
  sameCheckout,
  stackRunningIn,
  stopGroup,
} from '../lib/actions'
import { statusTitle, terminalStatus } from '../lib/display'
import { MAP_SCOPE, parseSessionId, sessionId, type ComponentGroup } from '../types'
import { confirmAction } from '../lib/confirm'

const MAX_TIMEOUT = 3600

/** Whole seconds within the range `ActionPlan::build` accepts, or `null` while unusable. */
function parseTimeout(text: string) {
  const seconds = Math.round(Number(text))
  return text.trim() && Number.isFinite(seconds)
    ? Math.max(1, Math.min(MAX_TIMEOUT, seconds))
    : null
}

/** Edits a draft and commits on blur or Enter, so typing isn't rewritten mid-way. */
function TimeoutField({ group }: { group: ComponentGroup }) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    const seconds = draft === null ? null : parseTimeout(draft)
    if (seconds !== null && seconds !== group.readinessTimeoutSeconds)
      useStore.getState().updateGroup(group.id, { readinessTimeoutSeconds: seconds })
    setDraft(null)
  }
  return (
    <label
      className="stack-editor-field stack-timeout-field"
      title="How long each task may take to print its “ready when” text"
    >
      Readiness timeout (seconds)
      <input
        type="number"
        min={1}
        max={MAX_TIMEOUT}
        step={1}
        value={draft ?? group.readinessTimeoutSeconds}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape' && draft !== null) {
            e.preventDefault()
            e.stopPropagation()
            setDraft(null)
          }
        }}
      />
    </label>
  )
}

/** The member's Development terminals in the active worktree: what a stack starts. */
export function DevelopmentStatus({ node, onReveal }: { node: FlowNode; onReveal?: () => void }) {
  const task = useStore((s) => s.activeTask)
  const sessions = useStore((s) => settledSessions(s.sessions))
  const terminals = node.data.terminals.filter((t) => t.action === 'development')
  if (!terminals.length) return null
  return terminals.map((t) => {
    const sid = sessionId(node.id, t.id, task)
    const status = terminalStatus(t.kind, sessions[sid])
    const title = `${t.name}: ${statusTitle(status, t.command || 'interactive shell')}`
    // A terminal that has run has output to show, even after it stopped.
    if (!sessions[sid])
      return (
        <span key={t.id} className={`stack-terminal health-${status.health}`} title={title}>
          <span className="status-dot" />
        </span>
      )
    return (
      <button
        key={t.id}
        type="button"
        className={`stack-terminal health-${status.health}`}
        title={title}
        aria-label={`Show ${node.data.name} › ${t.name} output`}
        onClick={() => {
          revealTerminal({ sid, componentId: node.id })
          onReveal?.()
        }}
      >
        <span className="status-dot" />
      </button>
    )
  })
}

/** Edits the same terminal definitions used by the Inspector and every stack. */
function StackTerminals({ node }: { node: FlowNode }) {
  const { updateTerminal, addTerminal } = useStore.getState()
  return (
    <div className="stack-terminal-editor" aria-label={`${node.data.name} Development terminals`}>
      <p className="hint">Commands run in this component’s folder in the selected worktree.</p>
      {node.data.terminals
        .filter((t) => t.kind === 'task' && t.action !== 'validation')
        .map((t) => (
          <div className="terminal-row" key={t.id}>
            <label className="group-option">
              <input
                type="checkbox"
                checked={t.action === 'development'}
                onChange={(e) =>
                  updateTerminal(node.id, t.id, {
                    action: e.target.checked ? 'development' : undefined,
                  })
                }
              />
              Include {t.name} in Development startup
            </label>
            <label className="stack-editor-field">
              Terminal name
              <input
                aria-label={`${node.data.name} › ${t.id} name`}
                value={t.name}
                onChange={(e) => updateTerminal(node.id, t.id, { name: e.target.value })}
              />
            </label>
            <label className="stack-editor-field">
              Command
              <input
                aria-label={`${node.data.name} › ${t.id} command`}
                placeholder="npm ci && npm run build && npm start"
                value={t.command}
                onChange={(e) => updateTerminal(node.id, t.id, { command: e.target.value })}
              />
            </label>
            <label className="stack-editor-field">
              Ready when
              <input
                aria-label={`${node.data.name} › ${t.id} ready when`}
                placeholder="Output text to wait for (optional)"
                value={t.readyWhen ?? ''}
                onChange={(e) => updateTerminal(node.id, t.id, { readyWhen: e.target.value })}
              />
            </label>
            <label className="stack-editor-field">
              Stop command
              <input
                aria-label={`${node.data.name} › ${t.id} stop command`}
                placeholder="Runs before it stops, e.g. docker compose stop db (optional)"
                title="A running terminal picks up an edit when it restarts or Start reuses it"
                value={t.stopCommand ?? ''}
                onChange={(e) =>
                  updateTerminal(node.id, t.id, { stopCommand: e.target.value || undefined })
                }
              />
            </label>
          </div>
        ))}
      <button
        type="button"
        onClick={() => {
          const id = addTerminal(node.id, null, false)
          updateTerminal(node.id, id, { name: 'Development', action: 'development' })
        }}
      >
        Add Development terminal to {node.data.name}
      </button>
    </div>
  )
}

/** Collapsible terminal configuration for one member component in the stack editor. */
function StackTerminalGroup({ node }: { node: FlowNode }) {
  const devCount = node.data.terminals.filter(
    (t) => t.kind === 'task' && t.action === 'development',
  ).length
  // Closed by default to avoid long scroll, unless the member has no Development terminal yet.
  const [open, setOpen] = useState(() => devCount === 0)
  const countLabel =
    devCount === 0
      ? 'No Development terminals'
      : devCount === 1
        ? '1 Development terminal'
        : `${devCount} Development terminals`
  return (
    <details
      className="stack-terminal-group"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <strong>{node.data.name}</strong>
        <span className="stack-terminal-count"> · {countLabel}</span>
      </summary>
      <StackTerminals node={node} />
    </details>
  )
}

/** Modal dialog editing a stack's name, members, startup options, and member terminals. */
function StackEditorDialog({
  group,
  returnFocus,
  onClose,
}: {
  group: ComponentGroup
  returnFocus?: HTMLElement | null
  onClose: () => void
}) {
  const nodes = useStore((s) => s.nodes)
  const blocked = useStore((s) => !!s.project && mapEditsBlocked(s.projects[s.project.id]))
  const { updateGroup } = useStore.getState()
  const members = nodes.filter((n) => group.componentIds.includes(n.id))
  const title = group.name.trim() ? `Edit ${group.name}` : 'Edit stack'
  return createPortal(
    <Dialog
      title={title}
      className="stack-editor-dialog"
      returnFocus={returnFocus}
      onClose={onClose}
      footer={
        <button type="button" className="primary" onClick={onClose}>
          Done
        </button>
      }
    >
      <fieldset disabled={blocked} className="stack-editor-fields">
        <div className="stack-editor-section">
          <label className="stack-editor-field">
            Name
            <input
              aria-label="Stack name"
              value={group.name}
              onChange={(e) => updateGroup(group.id, { name: e.target.value })}
            />
          </label>
        </div>
        <div className="stack-editor-section">
          <h3>Components</h3>
          <div className="group-members">
            {nodes.map((node) => (
              // The status chips sit beside the label, so clicking one doesn't toggle membership.
              <div key={node.id} className="group-member">
                <label className="group-option">
                  <input
                    type="checkbox"
                    checked={group.componentIds.includes(node.id)}
                    onChange={(e) =>
                      updateGroup(group.id, {
                        componentIds: e.target.checked
                          ? [...group.componentIds, node.id]
                          : group.componentIds.filter((id) => id !== node.id),
                      })
                    }
                  />
                  {node.data.name}
                </label>
                {group.componentIds.includes(node.id) && (
                  <DevelopmentStatus node={node} onReveal={onClose} />
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="stack-editor-section">
          <h3>Startup</h3>
          <div className="stack-editor-startup">
            <label className="group-option">
              <input
                type="checkbox"
                checked={group.orderedStartup}
                onChange={(e) => updateGroup(group.id, { orderedStartup: e.target.checked })}
              />
              Start dependencies first
            </label>
            <TimeoutField group={group} />
          </div>
        </div>
        <div className="stack-editor-section">
          <h3>Terminals</h3>
          <p className="hint">
            Shared with the Inspector. Restart running terminals to apply changes. Chain steps with
            &amp;&amp;.
          </p>
          {members.length > 0 ? (
            <div className="stack-terminal-groups">
              {members.map((n) => (
                <StackTerminalGroup key={n.id} node={n} />
              ))}
            </div>
          ) : (
            <p className="hint">Select components above to configure their terminals.</p>
          )}
        </div>
      </fieldset>
    </Dialog>,
    document.body,
  )
}

export function StackCard({
  group,
  onEdit,
}: {
  group: ComponentGroup
  onEdit: (groupId: string, returnFocus?: HTMLElement | null) => void
}) {
  const nodes = useStore((s) => s.nodes)
  const busy = useStore((s) => s.graphActionBusy)
  const task = useStore((s) => s.activeTask)
  const sessions = useStore((s) => settledSessions(s.sessions))
  const tasks = useStore((s) => s.tasks)
  const parallel = useStore((s) => !!s.project?.instances?.parallelSafe)
  const groups = useStore((s) => s.groups)
  const members = nodes.map((n) => ({ id: n.id, terminals: n.data.terminals }))
  // The project folder is one checkout, whether it ran as main or as the task open there.
  const runningInOf = (g: ComponentGroup) =>
    stackRunningIn(g, members, sessions, [null, ...tasks.map((t) => t.id)]).filter(
      (t, i, all) => all.findIndex((u) => sameCheckout(tasks, t, u)) === i,
    )
  const runningIn = runningInOf(group)
  const named = (checkouts: (string | null)[]) =>
    checkouts.map((t) => checkoutName(tasks, t)).join(', ')
  // Worktrees share one copy of the stack unless detection found them parallel-safe.
  const elsewhereOf = (g: ComponentGroup) =>
    parallel ? [] : runningInOf(g).filter((t) => !sameCheckout(tasks, t, task))
  const elsewhere = elsewhereOf(group)
  // A start here stops every stack of the project in other checkouts, not just this one.
  const othersStopped = groups
    .filter((g) => g.id !== group.id)
    .map((g) => ({ name: g.name, where: elsewhereOf(g) }))
    .filter((o) => o.where.length)
    .map((o) => `${o.name} in ${named(o.where)}`)
    .join(' and ')
  const { removeGroup, toggleHighlight } = useStore.getState()
  const [stopping, setStopping] = useState(false)
  // Read after the delete confirmation, which can stay open while a stop starts or finishes.
  const stoppingNow = useRef(false)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  const memberNodes = nodes.filter((n) => group.componentIds.includes(n.id))
  return (
    <section className="stack-card">
      <div className="panel-section-head">
        <div className="stack-card-title">
          <strong>{group.name}</strong>
          <small className="stack-card-status" role="status">
            {runningIn.length > 0 ? `Running in ${named(runningIn)}` : 'Not running'}
          </small>
        </div>
        <Menu label="⋯" triggerLabel={`Stack actions for ${group.name}`} caret={false} portal>
          <MenuItem
            onClick={() => {
              useStore.getState().clearHighlights()
              group.componentIds.forEach(toggleHighlight)
              useStore.getState().setView('plan')
            }}
          >
            Use as plan scope
          </MenuItem>
          <MenuItem
            disabled={busy || stopping}
            onClick={async () => {
              if (
                !(await confirmAction({
                  title: `Delete ${group.name}`,
                  message: `Delete the ${group.name} stack? Its terminals stop in every worktree.`,
                  confirmLabel: 'Delete stack',
                }))
              )
                return
              const now = useStore.getState()
              if (
                now.graphActionBusy ||
                stoppingNow.current ||
                !now.groups.some((g) => g.id === group.id)
              )
                return
              void stopGroup(group.id, true).then((stopped) => {
                if (stopped) removeGroup(group.id)
              })
            }}
          >
            Delete
          </MenuItem>
        </Menu>
      </div>
      {memberNodes.length > 0 ? (
        <div className="scope-chips">
          {memberNodes.map((n) => (
            <span className="chip" key={n.id}>
              {n.data.name}
              <DevelopmentStatus node={n} />
            </span>
          ))}
        </div>
      ) : (
        <div className="stack-card-empty">
          <button
            type="button"
            className="stack-link-button"
            onClick={() => onEdit(group.id, editButtonRef.current)}
          >
            No components yet. <span>Choose components…</span>
          </button>
        </div>
      )}
      {othersStopped && (
        <p className="hint" role="status">
          Starting here also stops {othersStopped}.
        </p>
      )}
      <div className="row">
        <button
          type="button"
          className="primary"
          title={
            (elsewhere.length
              ? `Stop the stack in ${named(elsewhere)} and start it in the selected worktree`
              : 'Start the stack in the selected worktree') +
            (othersStopped ? `. Also stops ${othersStopped}.` : '')
          }
          disabled={busy || stopping || !group.componentIds.length}
          onClick={() => void runGraphAction({ kind: 'startGroup', groupId: group.id })}
        >
          {elsewhere.length ? 'Move here' : 'Start'}
        </button>
        <button
          type="button"
          disabled={stopping}
          title="Stop what this stack started in the selected worktree; shared terminals keep running"
          onClick={async () => {
            setStopping(true)
            stoppingNow.current = true
            try {
              await stopGroup(group.id)
            } finally {
              stoppingNow.current = false
              setStopping(false)
            }
          }}
        >
          Stop
        </button>
        <button
          ref={editButtonRef}
          type="button"
          aria-haspopup="dialog"
          onClick={(e) => onEdit(group.id, e.currentTarget)}
        >
          Edit…
        </button>
      </div>
    </section>
  )
}

/**
 * Offers the map's dev servers for a stack: marks the ticked ones Development (with the text
 * they print once ready) and, when there is no stack yet, creates one of them.
 */
function StackSuggestions() {
  const nodes = useStore((s) => s.nodes)
  const edges = useStore((s) => s.edges)
  const groups = useStore((s) => s.groups)
  const declined = useStore((s) => s.stackDeclined)
  const blocked = useStore((s) => !!s.project && mapEditsBlocked(s.projects[s.project.id]))
  const { updateTerminal, addGroup, declineStack, restoreStack } = useStore.getState()
  // Unticked rows and edited ready texts; dev servers are cheap to undo, so all start ticked.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set())
  const [ready, setReady] = useState<Record<string, string>>({})
  const [done, setDone] = useState('')
  const setup = useMemo(() => stackSetup(nodes, declined), [nodes, declined])
  const key = (s: DevelopmentSuggestion) => validatorKey(s.componentId, s.terminalId)
  const chosen = setup.suggestions.filter((s) => !unticked.has(key(s)))
  const restore = !!setup.declined && (
    <button onClick={restoreStack}>
      Show {setup.declined === 1 ? '1 dismissed server' : `${setup.declined} dismissed servers`}
    </button>
  )
  const creates = !groups.length
  if (!setup.suggestions.length)
    return done || restore ? (
      <div className="task-action-result">
        {done && (
          <p className="hint" role="status">
            {done}
          </p>
        )}
        {restore && <div className="row">{restore}</div>}
      </div>
    ) : null
  return (
    <div className="task-action-result stack-suggestions">
      <strong title="Dev servers and watchers. Ready when is the output text that allows dependent services to start.">
        {creates ? 'Set up a stack' : 'More dev servers'}
      </strong>
      <div className="validator-suggestions">
        {setup.suggestions.map((s) => (
          <div key={key(s)} className="validator-suggestion">
            <input
              type="checkbox"
              aria-label={`Use ${s.componentName} › ${s.terminalName}`}
              checked={!unticked.has(key(s))}
              onChange={(e) => {
                const on = e.target.checked
                setUnticked((prev) => {
                  const next = new Set(prev)
                  if (on) next.delete(key(s))
                  else next.add(key(s))
                  return next
                })
              }}
            />
            <span className="validator-suggestion-details">
              <span>
                {s.componentName} › {s.terminalName}
              </span>
              <code>{s.command}</code>
              <input
                aria-label={`${s.componentName} › ${s.terminalName} ready when`}
                placeholder="Ready when (optional)"
                value={ready[key(s)] ?? s.readyWhen}
                onChange={(e) => setReady((prev) => ({ ...prev, [key(s)]: e.target.value }))}
              />
            </span>
          </div>
        ))}
      </div>
      <div className="row">
        <button
          disabled={blocked || !chosen.length}
          title={blocked ? 'Resolve the map conflict or project recovery first' : undefined}
          onClick={() => {
            for (const s of chosen)
              updateTerminal(s.componentId, s.terminalId, {
                action: 'development',
                readyWhen: (ready[key(s)] ?? s.readyWhen).trim(),
              })
            if (creates) {
              const members = [...new Set([...setup.ready, ...chosen.map((s) => s.componentId)])]
              addGroup('Local stack', members, linkedWithin(members, edges))
            }
            setDone(
              creates
                ? 'Created “Local stack”. Start it below.'
                : `Marked ${chosen.length === 1 ? 'a terminal' : `${chosen.length} terminals`} as Development. Add their components to a stack below.`,
            )
          }}
        >
          {creates ? 'Create stack' : 'Mark as Development'}
        </button>
        <button onClick={() => declineStack(setup.suggestions.map(key))}>Dismiss</button>
        {restore}
      </div>
    </div>
  )
}

/** A proposed terminal's identity, unique within a submission (the backend refuses repeats). */
const proposedKey = (t: ProposedStackTerminal) =>
  `${t.component}\n${t.terminal ?? `new:${t.name?.trim().toLowerCase()}`}`

/** What parallel instances share and how detection kept them apart. */
function IsolationReview({ pending }: { pending: PendingStack }) {
  const isolation = pending.isolation
  if (!isolation) return null
  return (
    <div className="stack-isolation" aria-label="Parallel instances">
      <strong>Parallel instances</strong>
      <p className="hint">
        {isolation.parallelSafe
          ? 'Worktrees can run their own copy of the app and its checks at the same time.'
          : 'Worktrees run environments and checks one at a time until the blockers are solved.'}
      </p>
      {isolation.resources.map((r, i) => (
        <p className="hint" key={`r${i}`}>
          {r.name} ({r.kind}): <code>{r.approach}</code> · {r.evidence}
        </p>
      ))}
      {isolation.blockers.map((b, i) => (
        <p className="hint" key={`b${i}`}>
          Blocker · {b.name}: {b.reason}
        </p>
      ))}
    </div>
  )
}

/** A setup applied without review because an agent asked for it: what changed, with Undo. */
function AppliedReview({ applied }: { applied: AutoApplied }) {
  const { pending } = applied
  return (
    <div className="task-action-result stack-suggestions" aria-label="Applied run & test setup">
      <strong>Applied automatically · {pending.name}</strong>
      <p className="hint">
        An agent in {applied.checkout} set up run &amp; test. This is what was applied.
      </p>
      {pending.worktreeSetup && (
        <p className="hint">
          Worktree setup: <code>{pending.worktreeSetup.command}</code> ·{' '}
          {pending.worktreeSetup.reason}
        </p>
      )}
      {pending.terminals.map((t, i) => (
        <p className="hint" key={i}>
          Development · {t.component} › {t.terminal ?? t.name}
          {t.command ? (
            <>
              : <code>{t.command}</code>
            </>
          ) : null}{' '}
          · {t.reason}
        </p>
      ))}
      <CheckList
        checks={pending.checks ?? []}
        missing={pending.missingChecks ?? []}
        unchecked={[]}
      />
      <IsolationReview pending={pending} />
      <div className="row">
        <button onClick={applied.undo.run}>Undo</button>
      </div>
    </div>
  )
}

/** Discard a proposal; one an agent triggered also stops agents from detecting again. */
function discard(projectId: string, pending: PendingStack) {
  const s = useStore.getState()
  if (pending.auto && s.project?.id === projectId && !s.project.instances?.detected)
    useStore.setState({
      project: { ...s.project, instances: { parallelSafe: false, detected: true } },
      dirty: true,
    })
  void discardStackProposal(projectId, pending.id)
}

/** The agent's proposed run & test setup, everything ticked, to apply or discard. */
export function StackReview({ pending, projectId }: { pending: PendingStack; projectId: string }) {
  const nodes = useStore((s) => s.nodes)
  const busy = useStackProposals((s) => !!s.busy[projectId])
  const blocked = useStore((s) => mapEditsBlocked(s.projects[projectId]))
  const running = useGraphActionRunning()
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set())
  const [uncheckedChecks, setUncheckedChecks] = useState<number[]>([])
  const [includeSetup, setIncludeSetup] = useState(true)
  const chosen = pending.terminals.filter((t) => !unticked.has(proposedKey(t)))
  const checks = (pending.checks ?? []).filter((_, i) => !uncheckedChecks.includes(i))
  const target = useStore((s) => s.groups.find((g) => g.id === pending.stackId))
  const members = [...new Set(chosen.map((t) => t.component))]
  const removals = target
    ? nodes.flatMap((n) => {
        if (!target.componentIds.includes(n.id) && !members.includes(n.id)) return []
        return n.data.terminals
          .filter(
            (t) =>
              t.kind === 'task' &&
              t.action === 'development' &&
              !chosen.some(
                (p) => p.component === n.id && proposedTerminal(p, n.data.terminals)?.id === t.id,
              ),
          )
          .map((t) => `${n.data.name} › ${t.name}`)
      })
    : []
  const name = (id: string) => nodes.find((n) => n.id === id)?.data.name ?? id
  return (
    <div className="task-action-result stack-suggestions" aria-label="Proposed stack">
      <strong>Proposed run &amp; test setup · {pending.name}</strong>
      <p className="hint">
        {target ? `Replaces “${target.name}” (${target.id}).` : 'Configures Development startup.'}{' '}
        {pending.orderedStartup ? 'Starts dependencies first.' : 'Starts members together.'}{' '}
        Applying saves configuration. Start executes it in the selected worktree.
      </p>
      {pending.stackId && !target && (
        <p className="hint">The target stack was removed. Discard and detect again.</p>
      )}
      <p className="hint">
        Resulting components: {members.map((id) => name(id)).join(', ') || 'none'}.
      </p>
      {target && (
        <p className="hint">
          Removed components:{' '}
          {target.componentIds
            .filter((id) => !members.includes(id))
            .map(name)
            .join(', ') || 'none'}
          .
        </p>
      )}
      <p className="hint">
        Shared terminal edits affect other stacks using them. Stop and start running terminals to
        use changes.
      </p>
      {removals.length > 0 && (
        <p className="hint">
          Removed from Development startup (definitions kept): {removals.join(', ')}.
        </p>
      )}
      <div className="validator-suggestions">
        {pending.worktreeSetup && (
          <label className="validator-suggestion">
            <input
              type="checkbox"
              checked={includeSetup}
              onChange={(e) => setIncludeSetup(e.target.checked)}
            />
            <span className="validator-suggestion-details">
              <span>Worktree setup (for new worktrees)</span>
              <code>{pending.worktreeSetup.command}</code>
              <span className="hint">{pending.worktreeSetup.reason}</span>
              <span className="hint">
                Saves or replaces the worktree setup command. Applying approves it to run.
              </span>
            </span>
          </label>
        )}
        {pending.terminals.map((t) => {
          const key = proposedKey(t)
          const existing = proposedTerminal(
            t,
            nodes.find((n) => n.id === t.component)?.data.terminals ?? [],
          )
          const patch = proposedPatch(t, existing, !!pending.stackId)
          const ready = patch?.readyWhen ?? existing?.readyWhen
          const stop = patch && 'stopCommand' in patch ? patch.stopCommand : existing?.stopCommand
          const changed =
            existing &&
            patch &&
            Object.entries(patch).some(
              ([key, value]) => existing[key as keyof typeof existing] !== value,
            )
          return (
            <label key={key} className="validator-suggestion">
              <input
                type="checkbox"
                checked={!unticked.has(key)}
                onChange={(e) => {
                  const on = e.target.checked
                  setUnticked((prev) => {
                    const next = new Set(prev)
                    if (on) next.delete(key)
                    else next.add(key)
                    return next
                  })
                }}
              />
              <span className="validator-suggestion-details">
                <span>
                  {name(t.component)} › {existing?.name ?? t.terminal ?? `${t.name} (new)`}
                </span>
                <span className="hint">
                  {unticked.has(key)
                    ? 'Excluded'
                    : !existing
                      ? 'Added'
                      : changed
                        ? 'Changed'
                        : 'Unchanged'}
                </span>
                <code>{t.command ?? existing?.command}</code>
                {existing && t.command != null && t.command !== existing.command && (
                  <span className="hint">Replaces: {existing.command}</span>
                )}
                {existing && ready !== (existing.readyWhen ?? '') && (
                  <span className="hint">
                    Previous readiness: {existing.readyWhen || 'no wait'}
                  </span>
                )}
                <span className="hint">
                  {ready ? `Ready when “${ready}”` : 'Starts without waiting'}
                </span>
                {stop && <span className="hint">Stops with: {stop}</span>}
                {existing?.stopCommand && stop !== existing.stopCommand && (
                  <span className="hint">Previous stop command: {existing.stopCommand}</span>
                )}
                <span className="hint">{t.reason}</span>
              </span>
            </label>
          )
        })}
      </div>
      {((pending.checks?.length ?? 0) > 0 || (pending.missingChecks?.length ?? 0) > 0) && (
        <div className="validator-suggestions" aria-label="Proposed checks">
          <strong>Checks</strong>
          <CheckList
            checks={pending.checks ?? []}
            missing={pending.missingChecks ?? []}
            unchecked={uncheckedChecks}
            onToggle={(i, on) =>
              setUncheckedChecks((prev) => (on ? prev.filter((x) => x !== i) : [...prev, i]))
            }
          />
        </div>
      )}
      <IsolationReview pending={pending} />
      <div className="row">
        <button disabled={busy} onClick={() => discard(projectId, pending)}>
          Discard
        </button>
        <button
          disabled={busy || blocked || running || !checks.length || (!!pending.stackId && !target)}
          title={blocked ? 'Resolve the map conflict or project recovery first' : undefined}
          onClick={() =>
            void applyStackProposal(pending, chosen, projectId, includeSetup, {
              checks,
              run: true,
            })
          }
        >
          Apply and run checks
        </button>
        <button
          className="primary"
          disabled={
            busy ||
            blocked ||
            (!!pending.stackId && !target) ||
            (!target &&
              !chosen.length &&
              !checks.length &&
              !pending.isolation &&
              !(includeSetup && pending.worktreeSetup))
          }
          title={blocked ? 'Resolve the map conflict or project recovery first' : undefined}
          onClick={() =>
            void applyStackProposal(pending, chosen, projectId, includeSetup, { checks })
          }
        >
          Apply
        </button>
      </div>
    </div>
  )
}

/**
 * Detection with an agent, for stacks the rules above can't see. A pending proposal locks a new
 * run until it is applied or discarded, though a running agent can always be shown.
 */
function StackAgent({ projectId, pending }: { projectId: string; pending?: PendingStack }) {
  const devices = useStore((s) => s.devices)
  const groups = useStore((s) => s.groups)
  const roles = useStore((s) => s.agentRoles)
  const running = useStore((s) => !!s.sessions[stackAgentSession(projectId)]?.running)
  const blocked = useStore((s) => mapEditsBlocked(s.projects[projectId]))
  useAgentModels()
  const presets = planTerminals(devices)
  const [choice, setChoice] = useState<string>()
  const [target, setTarget] = useState('')
  // Clear a deleted target so restoring or recreating it doesn't silently select it again.
  const stackId = groups.find((g) => g.id === target)?.id
  if (target && !stackId) setTarget('')
  const preset =
    presets.find((t) => t.id === choice) ?? roleTerminal(devices, roles, 'plan') ?? presets[0]
  const locked = !running && !!pending
  return (
    <>
      <div className="stack-agent">
        <label>
          Target
          <select
            aria-label="Stack detection target"
            value={stackId ?? ''}
            disabled={running || !!pending || blocked}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">New stack</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Agent
          <select
            aria-label="Stack detection agent"
            value={preset?.id ?? ''}
            disabled={running || !!pending || blocked || !presets.length}
            onChange={(e) => setChoice(e.target.value)}
          >
            {!presets.length && <option value="">No agents available</option>}
            {presets.map((t) => (
              <option key={t.id} value={t.id}>
                {presetLabel(t, 'plan')}
              </option>
            ))}
          </select>
        </label>
        <button
          disabled={!running && (!preset || locked || blocked)}
          title={
            running
              ? 'Show the running stack detection agent'
              : locked
                ? 'Locked until the proposed stack is applied or discarded'
                : blocked
                  ? 'Resolve the map conflict or project recovery first'
                  : 'An agent reads the project and proposes how to prepare, run and test it in a worktree, and how worktrees run copies at the same time, for you to review'
          }
          onClick={() => {
            if (running)
              revealTerminal({ sid: stackAgentSession(projectId), componentId: MAP_SCOPE })
            else if (preset) void startStackAgent(projectId, preset, { stackId })
          }}
        >
          {running ? 'Show run & test detection' : 'Detect run & test setup'}
        </button>
      </div>
      {locked && <p className="hint">Apply or discard the proposed setup to detect again.</p>}
      <AutoSetupToggle />
    </>
  )
}

/** "Let agents set up run & test automatically": per project, in the workspace layout. */
function AutoSetupToggle() {
  const off = useStore((s) => s.autoSetupOff)
  return (
    <label className="validator-suggestion">
      <input
        type="checkbox"
        checked={!off}
        onChange={(e) => useStore.setState({ autoSetupOff: !e.target.checked })}
      />
      <span className="validator-suggestion-details">
        <span>Let agents set up run &amp; test automatically</span>
        <span className="hint">
          An agent that validates or starts an environment before run &amp; test is set up starts
          detection and applies it, with Undo.
        </span>
      </span>
    </label>
  )
}

/** Anchored dialog for creating a new stack; starts with the selected components if any. */
function NewStackDialog({
  anchor,
  onClose,
  onCreated,
}: {
  anchor: HTMLElement | null
  onClose: () => void
  onCreated: (emptyGroupId: string | null) => void
}) {
  const blocked = useStore((s) => !!s.project && mapEditsBlocked(s.projects[s.project.id]))
  const nodes = useStore((s) => s.nodes)
  const selectedId = useStore((s) => s.selectedId)
  const [name, setName] = useState('')
  const selected = nodes.filter((n) => n.selected || n.id === selectedId)
  const summary =
    selected.length === 0
      ? 'Choose components next'
      : `Includes ${selected.length} selected ${selected.length === 1 ? 'component' : 'components'}: ${selected.map((n) => n.data.name).join(', ')}`
  return createPortal(
    <Dialog
      title="New stack"
      className="new-stack-dialog"
      anchor={anchor}
      returnFocus={anchor}
      onClose={onClose}
    >
      <form
        className="new-stack-form"
        onSubmit={(e) => {
          e.preventDefault()
          const trimmed = name.trim()
          if (!trimmed || blocked) return
          const s = useStore.getState()
          const picked = s.nodes.filter((n) => n.selected || n.id === s.selectedId)
          const ids = picked.map((n) => n.id)
          s.addGroup(trimmed, ids)
          const created = useStore.getState().groups.at(-1)
          onCreated(created && !ids.length ? created.id : null)
        }}
      >
        <div className="new-stack-fields">
          <label className="stack-editor-field">
            Name
            <input
              autoFocus
              aria-label="New stack name"
              placeholder="Stack name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <p className="hint">{summary}</p>
        </div>
        <footer className="settings-footer">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={blocked || !name.trim()}>
            Create
          </button>
        </footer>
      </form>
    </Dialog>,
    document.body,
  )
}

/**
 * Stacks (`Project.groups`): sets of components whose Development terminals start together,
 * dependencies first when ordered, each waiting until it is ready.
 */
export default function StackPanel() {
  const task = useStore((s) => s.activeTask)
  const projectId = useStore((s) => s.project?.id)
  const blocked = useStore((s) => !!s.project && mapEditsBlocked(s.projects[s.project.id]))
  const pending = useStackProposals((s) => (projectId ? s.pending[projectId] : undefined))
  const applied = useStackProposals((s) => (projectId ? s.applied[projectId] : undefined))
  const groups = useStore((s) => s.groups)
  const report = useStore((s) => s.graphActionReport)
  const [newStackAnchor, setNewStackAnchor] = useState<HTMLElement | null>(null)
  const [editing, setEditing] = useState<{
    id: string
    returnFocus?: HTMLElement | null
  } | null>(null)
  const editingGroup = editing ? groups.find((g) => g.id === editing.id) : undefined
  // Clear a deleted stack so restoring or recreating it doesn't silently reopen the editor.
  if (editing && !editingGroup) setEditing(null)
  // Open on a worktree whose setup hasn't finished, as the task list last recorded it.
  const setupAttention = useStore((s) => {
    const status = s.tasks.find((t) => t.id === s.activeTask)?.setup?.status
    return !!status && status !== 'ready' && status !== 'skipped'
  })
  // Asked for once per "Set up validation…", so it opens again after being collapsed.
  const showValidation = useRail((s) => s.showValidationSetup)
  const validation = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!showValidation) return
    validation.current?.scrollIntoView({ block: 'start' })
    useRail.setState({ showValidationSetup: false })
  }, [showValidation])
  // The Review message is skipped while this panel is open, so bring a new proposal into view.
  const detection = useRef<HTMLDivElement>(null)
  const shownProposal = useRef(pending?.id)
  useEffect(() => {
    if (pending && pending.id !== shownProposal.current && !pending.auto)
      detection.current?.scrollIntoView({ block: 'start' })
    shownProposal.current = pending?.id
  }, [pending])
  return (
    <section className="component-groups" aria-label="Stacks">
      {!groups.length && (
        <p className="panel-empty panel-empty-start">
          Start related Development terminals together. Use ＋ New stack or detect one in Run &amp;
          test detection.
        </p>
      )}
      <PanelSection
        title="Stacks"
        actions={
          <button
            type="button"
            disabled={blocked}
            aria-haspopup="dialog"
            aria-expanded={!!newStackAnchor}
            onClick={(e) => setNewStackAnchor(e.currentTarget)}
          >
            ＋ New stack
          </button>
        }
      >
        {groups.map((group) => (
          <StackCard
            key={group.id}
            group={group}
            onEdit={(id, returnFocus) => setEditing({ id, returnFocus })}
          />
        ))}
      </PanelSection>
      <PanelSection title="Recent runs">
        <ActivityStatus />
        {report && <StackActionResult />}
        <RecentRuns />
      </PanelSection>
      <div ref={detection}>
        <PanelDetails title="Run & test detection" reveal={pending?.id ?? applied?.pending.id}>
          {projectId && <StackAgent key={projectId} projectId={projectId} pending={pending} />}
          {projectId && pending && (
            <StackReview key={pending.id} pending={pending} projectId={projectId} />
          )}
          {applied && !pending && <AppliedReview applied={applied} />}
          <StackSuggestions />
        </PanelDetails>
      </div>
      <div ref={validation}>
        <PanelDetails title="Validation setup" reveal={showValidation}>
          {projectId && <ValidationAgentSetup key={`agent:${projectId}`} projectId={projectId} />}
          <ValidatorSetup key={projectId} />
        </PanelDetails>
      </div>
      <PanelDetails title="Worktree setup" reveal={setupAttention}>
        <WorktreeSetupStatus key={task ?? 'main'} />
      </PanelDetails>
      {newStackAnchor && (
        <NewStackDialog
          anchor={newStackAnchor}
          onClose={() => setNewStackAnchor(null)}
          onCreated={(emptyGroupId) => {
            const origin = newStackAnchor
            setNewStackAnchor(null)
            if (emptyGroupId) setEditing({ id: emptyGroupId, returnFocus: origin })
          }}
        />
      )}
      {editingGroup && editing && (
        <StackEditorDialog
          key={editingGroup.id}
          group={editingGroup}
          returnFocus={editing.returnFocus}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  )
}

/** Always show the latest outcome; only offer details when there is something to inspect. */
function StackActionResult() {
  const report = useStore((s) => s.graphActionReport)
  const nodes = useStore((s) => s.nodes)
  if (!report) return null
  const unsuccessful = report.results.filter((result) => !taskPassed(result))
  const skipped = report.plan.skipped.length
  return (
    <div className="stack-action-result">
      {(report.runtime || report.moved) && (
        <p className="hint">{[report.runtime, report.moved].filter(Boolean).join(' ')}</p>
      )}
      <p className="hint" role="status">
        Last action ·{' '}
        {report.results.length
          ? `${report.results.filter(taskPassed).length}/${report.results.length} tasks passed`
          : 'No tasks ran'}
        {unsuccessful.length > 0 && ` · ${unsuccessful.length} unsuccessful`}
        {skipped > 0 && ` · ${skipped} skipped`}
      </p>
      {(unsuccessful.length > 0 || skipped > 0) && (
        <details className="action-results">
          <summary>View details</summary>
          {unsuccessful.map((result) => (
            <button
              className="action-result"
              key={result.sessionId}
              data-session={result.sessionId}
              onClick={() =>
                // Its tile in Build, in the worktree it ran in.
                revealTerminal({
                  sid: result.sessionId,
                  componentId: parseSessionId(result.sessionId).componentId,
                })
              }
            >
              <span>{resultLabel(result.sessionId)}</span>
              <strong
                className={
                  result.outcome === 'failed' || result.outcome === 'stopped' ? result.outcome : ''
                }
                title={result.message}
              >
                {result.outcome}
                {result.exitCode !== null ? ` (${result.exitCode})` : ''}
              </strong>
            </button>
          ))}
          {report.plan.skipped.map((id) => (
            <p className="hint" key={id}>
              {nodes.find((n) => n.id === id)?.data.name ?? id}: no configured tasks
            </p>
          ))}
        </details>
      )}
    </div>
  )
}

/** "Component › Terminal" for a session id, which is opaque. */
function resultLabel(sid: string) {
  const { componentId, terminalId } = parseSessionId(sid)
  const node = useStore.getState().nodes.find((n) => n.id === componentId)
  const terminal = node?.data.terminals.find((t) => t.id === terminalId)
  return `${node?.data.name ?? componentId} › ${terminal?.name ?? terminalId}`
}
