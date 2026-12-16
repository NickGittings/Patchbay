import {
  Background,
  BackgroundVariant,
  BaseEdge,
  ControlButton,
  Controls,
  Handle,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react'
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useStore } from '../store'
import type { SessionRecord, SessionState } from '../types'
import { turnProgress, turnSteps } from '../lib/activity'
import ChatActions from './ChatActions'
import {
  AGENT_CARD_HEIGHT,
  AGENT_CARD_WIDTH,
  AGENT_LANE_LABEL_HEIGHT,
  agentCounts,
  agentDismissible,
  agentLayout,
  agentReveal,
  agentSnippet,
  agentViewport,
  assignmentStatus,
  type AgentCard,
  type AgentEdgeData,
} from '../lib/chatAgents'
import { DISCARD_JOB_HINT, failedJob, stoppedJob, workerStatus } from '../lib/chatProgress'
import { discardJob } from '../lib/discardJob'
import { LEAD_HOME_TASK, RESTART_NOTICE, type ChatTeam } from '../lib/chatTeams'
import { controlWork } from '../lib/chatWork'
import type { Health } from '../lib/display'
import type { ProviderJob } from '../lib/orchestration'
import { simpleKey, useSimpleUi } from '../lib/simpleUi'
import { cardStoppable, stopCard, stopLane, useStoppedCards } from '../lib/stopAgents'
import { resumedSummary, useTeamAutoResume } from '../lib/teamAutoResume'
import { useChatAgents } from '../lib/useChatAgents'
import { withWorkLock } from '../lib/useChatModeWorkflow'
import { useReducedMotion } from '../lib/useReducedMotion'
import { CANVAS_GESTURES } from '../lib/canvasGestures'
import { DETAILS_TRANSITIONING, transitionPanels } from '../lib/panelTransition'
import { useTeamAction, type TeamWork } from '../lib/useTeamWork'
import { worktreeIdentity } from '../lib/workBlocker'
import {
  AssignmentReport,
  Instructions,
  RetryOnAgent,
  showSessions,
  showSettings,
} from './ChatCoordination'
import CanvasMinimap, { MinimapToggle } from './CanvasMinimap'
import EmptyState from './EmptyState'
import Markdown from './findings/Markdown'
import { CloseMenu } from './menuContext'
import Popover from './Popover'
import SimpleStatus from './SimpleStatus'
import StopTeamDialog from './StopTeamDialog'
import { SimpleWorktreeContext } from './stories/simpleChanges'
import { StoryViewTabs } from './stories/StoryBoard'

type AgentNodeData = { card: AgentCard } & Record<string, unknown>
type AgentFlowNode = Node<AgentNodeData, 'agent'>
type LaneFlowNode = Node<{ place: string; stoppable: AgentCard[] }, 'lane'>
type AgentTreeEdge = Edge<AgentEdgeData, 'agentTree'>

const AgentActions = createContext<{
  select: (id: string) => void
  openTerminal: (card: AgentCard) => void
  dismiss: (card: AgentCard) => void
  stop: (card: AgentCard) => void
  stopMany: (cards: readonly AgentCard[]) => void
}>({
  select: () => {},
  openTerminal: () => {},
  dismiss: () => {},
  stop: () => {},
  stopMany: () => {},
})

function StopSquareIcon() {
  return (
    <svg aria-hidden="true" width={9} height={9} viewBox="0 0 10 10" fill="currentColor">
      <rect x="1.5" y="1.5" width="7" height="7" rx="1.2" />
    </svg>
  )
}

const nameOf = ({ role, detail }: AgentCard) => (detail ? `${role} ${detail}` : role)

/** Matches `.agent-details`: its width and its inset from the canvas edge. */
const DETAILS_WIDTH = 360
const DETAILS_INSET = 12

const JOB_HEALTH: Record<string, Health> = {
  'awaiting input': 'input',
  failed: 'fail',
  complete: 'ok',
  working: 'working',
}

function minimapColor(node: Node) {
  if (node.type !== 'agent') return 'transparent'
  const { roleKey, row, ended } = (node as AgentFlowNode).data.card
  const color = `var(--role-${roleKey})`
  return row === 'finished' || ended ? `color-mix(in srgb, ${color} 45%, transparent)` : color
}

function AgentStatus({ card, session }: { card: AgentCard; session: SessionState | undefined }) {
  if (!card.job) {
    if (card.stopped && !session?.running) {
      return <span className="status-label health-waiting">Stopped</span>
    }
    return <SimpleStatus sessions={[session]} />
  }
  const status = assignmentStatus({ job: card.job, sessionId: card.sessionId }, session)
  return (
    <span className={`status-label health-${(status && JOB_HEALTH[status]) ?? 'waiting'}`}>
      {status && status[0].toUpperCase() + status.slice(1)}
    </span>
  )
}

const AgentNode = memo(function AgentNode({ data: { card }, selected }: NodeProps<AgentFlowNode>) {
  const session = useStore((s) => (card.sessionId ? s.sessions[card.sessionId] : undefined))
  const { select, openTerminal, dismiss, stop } = useContext(AgentActions)
  const name = nameOf(card)
  const canStop = cardStoppable(card, session)
  const stopLabel = card.auto ? `Stop the Auto run in ${card.place}` : `Stop ${name}`
  return (
    <article
      className="agent-card"
      data-card={card.id}
      data-focus={card.focused || undefined}
      data-ended={card.ended || undefined}
      data-stopped={card.stopped || undefined}
      data-row={card.row}
      data-role={card.roleKey}
      data-session={card.sessionId}
    >
      <Handle
        className="agent-card-handle"
        type="target"
        position={Position.Left}
        isConnectable={false}
      />
      <header>
        <button
          className="agent-card-name"
          aria-label={`Show details for ${name}`}
          aria-expanded={selected}
          onClick={(e) => {
            e.stopPropagation()
            select(card.id)
          }}
        >
          {card.role}
        </button>
        {card.detail && <span className="agent-card-detail">{card.detail}</span>}
        {canStop && (
          <button
            type="button"
            className="agent-card-stop nodrag nopan"
            aria-label={stopLabel}
            title={stopLabel}
            onClick={(e) => {
              e.stopPropagation()
              stop(card)
            }}
          >
            <StopSquareIcon />
          </button>
        )}
      </header>
      <div className="agent-card-snippet">
        {agentSnippet(card, session).map((line, index) => (
          <p key={index} title={line}>
            {line}
          </p>
        ))}
      </div>
      <footer>
        <AgentStatus card={card} session={session} />
        <div className="agent-card-actions">
          <button
            disabled={!card.record}
            aria-label={`View ${name} terminal`}
            onClick={(e) => {
              e.stopPropagation()
              openTerminal(card)
            }}
          >
            Terminal
          </button>
          {agentDismissible(card) && (
            <button
              aria-label={`Dismiss ${name}`}
              onClick={(e) => {
                e.stopPropagation()
                dismiss(card)
              }}
            >
              Dismiss
            </button>
          )}
        </div>
      </footer>
      <Handle
        className="agent-card-handle"
        type="source"
        position={Position.Bottom}
        isConnectable={false}
      />
    </article>
  )
})

function LaneStopConfirm({
  place,
  cards,
  onConfirm,
}: {
  place: string
  cards: readonly AgentCard[]
  onConfirm: () => void
}) {
  const close = useContext(CloseMenu)
  const hasAuto = cards.some((card) => card.auto)
  return (
    <div className="agent-lane-confirm-body">
      <p className="agent-lane-confirm-title">
        Stop {cards.length === 1 ? '1 agent' : `${cards.length} agents`} in {place}?
      </p>
      <ul className="agent-lane-confirm-roles">
        {cards.map((card) => (
          <li key={card.id}>{nameOf(card)}</li>
        ))}
      </ul>
      {hasAuto && <p className="agent-lane-confirm-note">Stops the worktree’s Auto run too.</p>}
      <div className="agent-lane-confirm-actions">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="danger"
          data-lane-confirm="stop"
          onClick={() => {
            close()
            onConfirm()
          }}
        >
          Stop
        </button>
      </div>
    </div>
  )
}

/** The worktree a lane of agents works in, above the lane, with a hover/focus Stop control. */
function LaneNode({ data: { place, stoppable } }: NodeProps<LaneFlowNode>) {
  const { stopMany } = useContext(AgentActions)
  if (!stoppable.length) {
    return (
      <p className="agent-lane-label" title={place}>
        {place}
      </p>
    )
  }
  const label = `Stop agents in ${place}`
  return (
    <div className="agent-lane-header" onClick={(e) => e.stopPropagation()}>
      <p className="agent-lane-label" title={place}>
        {place}
      </p>
      <Popover
        portal
        caret={false}
        label={<StopSquareIcon />}
        title={label}
        triggerLabel={label}
        className="agent-lane-stop-wrap nodrag nopan"
        triggerClassName="agent-lane-stop nodrag nopan"
        listClassName="agent-lane-confirm"
        initialFocus={(list) =>
          list.querySelector<HTMLElement>('[data-lane-confirm="stop"]') ?? undefined
        }
        onOpenKeyDown={(e, { close }) => {
          if (e.key !== 'Enter') return
          const target = e.target as HTMLElement | null
          if (target?.tagName === 'BUTTON' && !target.dataset.laneConfirm) return
          e.preventDefault()
          e.stopPropagation()
          close(true)
          stopMany(stoppable)
        }}
      >
        <LaneStopConfirm place={place} cards={stoppable} onConfirm={() => stopMany(stoppable)} />
      </Popover>
    </div>
  )
}

const nodeTypes = { agent: AgentNode, lane: LaneNode }

/** Shared wiring or a branch into a card; active lines layer flowing dashes over the solid base. */
function AgentTreeEdgeView({ id, style, data }: EdgeProps<AgentTreeEdge>) {
  if (!data) return null
  return (
    <>
      <BaseEdge id={id} path={data.path} style={style} />
      {data.flow && <path d={data.flow} style={style} className="agent-edge-flow" fill="none" />}
    </>
  )
}

const edgeTypes = { agentTree: AgentTreeEdgeView }

/** The team's overall state, settings, stop controls, and dismissed results, under the tabs. */
function TeamStatus({
  team,
  cards,
  work,
  undo,
  restore,
  workBusy,
  workError,
  onContinue,
  onStopTeam,
}: {
  team: ChatTeam | undefined
  cards: readonly AgentCard[]
  work: TeamWork
  undo: ProviderJob | undefined
  restore: (job: ProviderJob) => void
  workBusy: boolean
  workError?: string
  onContinue: () => void
  onStopTeam: () => void
}) {
  const { sessions, dismissed } = work
  // The last dismissal; its button takes focus from the card that went away.
  const undoButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (undo) undoButton.current?.focus()
  }, [undo])
  const restartState = useTeamAutoResume((s) => (team ? s.notices[team.projectId] : undefined))
  const notice =
    restartState && restartState.teamId === team?.id && !restartState.dismissed
      ? restartState
      : undefined
  // Read live, like each card's own status: `work.sessions` skips some of what that depends on.
  const counts = Object.entries(useStore(useShallow((s) => agentCounts(cards, s.sessions)))).filter(
    ([, count]) => count > 0,
  )
  const canStopTeam = !!team && (team.state === 'running' || team.state === 'paused')
  return (
    <div className="agent-team-status">
      {team && (
        <p role="status">
          {team.state === 'running'
            ? // Stopped and failed jobs count nowhere: with nothing else under way the team is Ready.
              counts.length > 0
              ? counts.map(([status, count]) => `${count} ${status}`).join(' · ')
              : 'Ready'
            : team.state === 'paused'
              ? work.restartNotice
                ? RESTART_NOTICE
                : 'Paused'
              : team.state === 'stopped'
                ? 'Stopped'
                : 'Complete'}
          {team.reset && !team.reset.error && ' · Restoring context…'}
        </p>
      )}
      {team && notice?.kind === 'resumed' && (
        <p role="status" className="agent-team-restart">
          {resumedSummary(notice.activeCount)}{' '}
          <button
            type="button"
            onClick={() => useTeamAutoResume.getState().dismiss(team.projectId)}
          >
            Dismiss
          </button>
        </p>
      )}
      {team && notice?.kind === 'refused' && team.state === 'paused' && notice.reason && (
        <p role="alert" className="agent-team-restart">
          {notice.reason}
        </p>
      )}
      {workError && <p role="alert">{workError}</p>}
      {undo && dismissed.some((job) => job.id === undo.id) && (
        <p role="status">
          Dismissed {undo.terminal.name}.{' '}
          <button ref={undoButton} onClick={() => restore(undo)}>
            Undo
          </button>
        </p>
      )}
      {dismissed.length > 0 && (
        <details className="chat-workers-dismissed">
          <summary>Dismissed ({dismissed.length})</summary>
          <ul>
            {dismissed.map((job) => (
              <li key={job.id}>
                {job.terminal.name} ·{' '}
                {stoppedJob(job)
                  ? 'stopped'
                  : failedJob(job)
                    ? 'failed'
                    : workerStatus(job, sessions)}{' '}
                <button onClick={() => restore(job)}>Restore</button>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="agent-team-status-actions">
        {(team?.state === 'paused' || team?.state === 'stopped') && (
          <button type="button" disabled={workBusy} onClick={onContinue}>
            Continue
          </button>
        )}
        {canStopTeam && (
          <button type="button" disabled={workBusy} onClick={onStopTeam}>
            Stop team…
          </button>
        )}
        <button type="button" onClick={showSettings}>
          Agent settings
        </button>
        <button type="button" onClick={showSessions}>
          Open Sessions
        </button>
      </div>
    </div>
  )
}

function JobDetails({
  team,
  job,
  done,
  dismissible,
  dismiss,
}: {
  team: ChatTeam
  job: ProviderJob
  done: boolean
  dismissible: boolean
  dismiss: () => void
}) {
  const { act, run, busy, error } = useTeamAction(team)
  const retryable = failedJob(job) || stoppedJob(job)
  return (
    <>
      {job.summary && <p>{job.summary}</p>}
      {!(done && job.summary) && <Instructions text={job.instructions} />}
      {job.report && <AssignmentReport report={job.report} />}
      {job.error && <p>{job.error}</p>}
      <div className="chat-workers-actions">
        {retryable && (
          <>
            <button disabled={busy} onClick={() => void act({ kind: 'retry', assignment: job.id })}>
              Retry work
            </button>
            <RetryOnAgent team={team} job={job} busy={busy} run={run} />
            {job.state === 'failed' && !job.stopped && (
              <button
                disabled={busy}
                title={DISCARD_JOB_HINT}
                onClick={() => void run(() => discardJob(team, job.id))}
              >
                Discard job
              </button>
            )}
            <button onClick={showSettings}>Agent settings</button>
          </>
        )}
        {dismissible && <button onClick={dismiss}>Dismiss</button>}
      </div>
      {error && <p role="alert">{error}</p>}
    </>
  )
}

function AgentDetails({
  card,
  team,
  close,
  dismiss,
}: {
  card: AgentCard
  team: ChatTeam | undefined
  close: () => void
  dismiss: (card: AgentCard) => void
}) {
  const session = useStore((s) => (card.sessionId ? s.sessions[card.sessionId] : undefined))
  const working = session?.status?.agent?.state === 'working'
  const steps = working ? turnSteps(session) : []
  const reply = session?.replies?.at(-1)?.text
  // Focus follows the panel, so Escape and the keyboard work from the moment it opens.
  const panel = useRef<HTMLElement>(null)
  useEffect(() => panel.current?.focus({ preventScroll: true }), [])
  return (
    <aside
      ref={panel}
      className="agent-details"
      aria-label={`${nameOf(card)} details`}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.stopPropagation()
        close()
      }}
    >
      <header>
        <strong className="agent-role" data-role={card.roleKey}>
          {card.role}
        </strong>
        <AgentStatus card={card} session={session} />
        <button aria-label="Close details" onClick={close}>
          ×
        </button>
      </header>
      {card.detail && <p>{card.detail}</p>}
      {card.place && <p className="agent-details-place">Works in {card.place}</p>}
      {working && (
        <ChatActions
          working
          showLone
          steps={steps}
          progress={turnProgress(session, session?.status?.agent?.turnId ?? null)}
          cwd={card.record?.spec.cwd}
        />
      )}
      {card.job && team ? (
        <JobDetails
          team={team}
          job={card.job}
          done={card.row === 'finished'}
          dismissible={agentDismissible(card)}
          dismiss={() => dismiss(card)}
        />
      ) : (
        <>
          {card.stopped && !session?.running && <p>Stopped by you</p>}
          {reply && <Markdown text={reply} />}
          {agentDismissible(card) && (
            <div className="chat-workers-actions">
              <button onClick={() => dismiss(card)}>Dismiss</button>
            </div>
          )}
        </>
      )}
    </aside>
  )
}

/**
 * What the graph draws from; session activity reaches the cards through their own subscriptions,
 * except whether each agent is working, which its line shows.
 */
const graphKey = (cards: AgentCard[]) =>
  JSON.stringify(
    cards.map(
      ({
        id,
        row,
        role,
        roleKey,
        detail,
        worktree,
        place,
        focused,
        working,
        ended,
        stopped,
        auto,
        led,
        sessionId,
        job,
      }) => [
        id,
        row,
        role,
        roleKey,
        detail,
        worktree,
        place,
        focused,
        working,
        ended,
        stopped,
        auto,
        led,
        sessionId,
        job?.requestId,
        job?.state,
        job?.stopped,
        job?.error,
        job?.summary,
      ],
    ),
  )

function AgentGraph({ onOpenTerminal }: { onOpenTerminal: (record: SessionRecord) => void }) {
  const worktree = useContext(SimpleWorktreeContext)
  const { cards, team, work, autoOf, projectBranch } = useChatAgents(worktree)
  const tasks = useStore((s) => s.tasks)
  const projectId = worktree?.projectId ?? ''
  const chatKey = simpleKey(projectId, LEAD_HOME_TASK)
  const pendingWorkflow = useSimpleUi((u) => !!u.worktrees[chatKey]?.pendingWorkflow)
  const [selected, setSelected] = useState<string>()
  const [workError, setWorkError] = useState<string>()
  const [confirmStop, setConfirmStop] = useState<{
    team: ChatTeam
    tree?: string
    branch?: string | null
  }>()
  // The open details' card, read by the stable actions to tell an open from a switch.
  const selectedRef = useRef<string>(undefined)
  const [undo, setUndo] = useState<ProviderJob>()
  const key = graphKey(cards)
  const [shown, setShown] = useState({ key, cards })
  if (shown.key !== key) setShown({ key, cards })
  const canvas = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element
      setSize((old) => (old.width === width && old.height === height ? old : { width, height }))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const reducedMotion = useReducedMotion()
  const { positions, lanes, edges, bounds } = useMemo(() => {
    const layout = agentLayout(shown.cards)
    // Working agents' lines flow, unless motion is reduced.
    return reducedMotion
      ? {
          ...layout,
          edges: layout.edges.map((edge) => ({ ...edge, data: { ...edge.data, flow: '' } })),
        }
      : layout
  }, [shown.cards, reducedMotion])
  const nodes = useMemo(() => {
    const byId = new Map<string, AgentCard>(shown.cards.map((card) => [card.id, card]))
    return [
      ...lanes.map(({ worktree: laneTask, place, x, y, width, cardIds }): LaneFlowNode => {
        const stoppable = cardIds
          .map((id) => byId.get(id))
          .filter(
            (card): card is AgentCard =>
              !!card &&
              cardStoppable(card, card.sessionId ? work.sessions[card.sessionId] : undefined),
          )
        return {
          id: `lane:${laneTask ?? ''}`,
          type: 'lane',
          position: { x, y },
          width,
          height: AGENT_LANE_LABEL_HEIGHT,
          selectable: false,
          focusable: false,
          data: { place, stoppable },
        }
      }),
      ...positions.map(({ card, x, y }): AgentFlowNode => ({
        id: card.id,
        type: 'agent',
        position: { x, y },
        width: AGENT_CARD_WIDTH,
        height: AGENT_CARD_HEIGHT,
        selected: card.id === selected,
        data: { card },
      })),
    ]
  }, [lanes, positions, selected, shown.cards, work.sessions])
  const { getViewport, setViewport } = useReactFlow()
  const topology = positions.map(({ card, x, y }) => `${card.id}:${x}:${y}`).join('|')
  // Once the person pans or zooms, agents starting and finishing no longer move their view; the
  // fit control hands framing back to the canvas.
  const userMoved = useRef(false)
  const fitted = useRef(false)
  const frameGraph = useCallback(
    (duration: number) => {
      if (size.width && bounds.width) void setViewport(agentViewport(bounds, size), { duration })
    },
    [bounds, size, setViewport],
  )
  // Read through a ref, so only a new arrangement or canvas size refits.
  const frameRef = useRef(frameGraph)
  useEffect(() => {
    frameRef.current = frameGraph
  }, [frameGraph])
  useEffect(() => {
    if (userMoved.current) return
    const frame = requestAnimationFrame(() => {
      if (!size.width || !topology) return
      // The first fit lands in place; later ones glide to the new arrangement.
      const duration = fitted.current && !reducedMotion ? 300 : 0
      fitted.current = true
      frameRef.current(duration)
    })
    return () => cancelAnimationFrame(frame)
  }, [topology, size, reducedMotion])
  const { setDismissed } = work
  const dismiss = useCallback(
    (card: AgentCard) => {
      if (card.job) {
        setDismissed(card.job, true)
        setUndo(card.job)
      } else if (card.sessionId && projectId) {
        useStoppedCards.getState().dismiss(projectId, card.sessionId)
      }
      setSelected((id) => (id === card.id ? undefined : id))
    },
    [setDismissed, projectId],
  )
  const autoOfRef = useRef(autoOf)
  useEffect(() => {
    autoOfRef.current = autoOf
  })
  const teamRef = useRef(team)
  useEffect(() => {
    teamRef.current = team
  })
  const stop = useCallback(
    (card: AgentCard) => {
      if (!projectId) return
      void stopCard(card, teamRef.current, { projectId, autoOf: autoOfRef.current }).catch((e) =>
        setWorkError(String(e)),
      )
    },
    [projectId],
  )
  const stopMany = useCallback(
    (laneCards: readonly AgentCard[]) => {
      if (!projectId) return
      void stopLane(laneCards, teamRef.current, { projectId, autoOf: autoOfRef.current }).catch(
        (e) => setWorkError(String(e)),
      )
    },
    [projectId],
  )
  const actions = useMemo(
    () => ({
      select: (id: string) => {
        // Opening the details slides the panel in from the right edge; switching cards swaps it.
        if (selectedRef.current === undefined)
          transitionPanels(() => setSelected(id), DETAILS_TRANSITIONING)
        else setSelected(id)
        // Slide the chosen card out from under the details panel, keeping its left edge in view.
        const position = positions.find(({ card }) => card.id === id)
        const width = canvas.current?.clientWidth
        if (!position || !width) return
        const { x, y, zoom } = getViewport()
        const panelLeft = width - Math.min(DETAILS_WIDTH, width - 2 * DETAILS_INSET) - DETAILS_INSET
        const left = x + position.x * zoom
        const overlap = left + AGENT_CARD_WIDTH * zoom + DETAILS_INSET - panelLeft
        const shift = Math.min(overlap, left - DETAILS_INSET)
        if (shift > 0)
          void setViewport({ x: x - shift, y, zoom }, { duration: reducedMotion ? 0 : 200 })
      },
      openTerminal: ({ record }: AgentCard) => {
        if (record) onOpenTerminal(record)
      },
      dismiss,
      stop,
      stopMany,
    }),
    [onOpenTerminal, positions, getViewport, setViewport, reducedMotion, dismiss, stop, stopMany],
  )
  const teamBranch = (targetTeam: ChatTeam) =>
    targetTeam.task === LEAD_HOME_TASK
      ? projectBranch
      : tasks.find((t) => t.id === targetTeam.task)?.branch
  const runTeamWork = (
    command: 'continue' | 'stop',
    targetTeam: ChatTeam,
    confirmedTree?: string,
  ) => {
    setWorkError(undefined)
    void withWorkLock(chatKey, async () => {
      const target = { projectId, task: targetTeam.task }
      const identity = confirmedTree ?? worktreeIdentity(target)
      const outcome = await controlWork(command, target, identity, targetTeam)
      if (outcome.result instanceof Error) setWorkError(outcome.result.message)
    })
  }
  const confirmBranch = confirmStop ? teamBranch(confirmStop.team) : undefined
  const confirmBranchChanged =
    !!confirmStop && confirmStop.branch !== undefined && confirmBranch !== confirmStop.branch
  const details = cards.find((card) => card.id === selected)
  useEffect(() => {
    selectedRef.current = details?.id
  })
  // Deferred to the transition, so it clears only the details being closed: a card chosen in the
  // meantime stays open.
  const closeSelection = () => {
    const closing = selectedRef.current
    transitionPanels(
      () => setSelected((id) => (id === closing ? undefined : id)),
      DETAILS_TRANSITIONING,
    )
  }
  const closeDetails = () => {
    if (details)
      canvas.current
        ?.querySelector<HTMLElement>(`[data-card="${CSS.escape(details.id)}"] .agent-card-name`)
        ?.focus({ preventScroll: true })
    closeSelection()
  }
  return (
    <AgentActions value={actions}>
      <div
        className="agent-canvas"
        ref={canvas}
        // Keyboard focus on an off-screen card pans it into view; a click needs no pan.
        onFocus={(e) => {
          const id = (e.target as Element).closest<HTMLElement>('[data-card]')?.dataset.card
          const position = positions.find(({ card }) => card.id === id)
          if (!position || !canvas.current || !e.target.matches(':focus-visible')) return
          const { clientWidth: width, clientHeight: height } = canvas.current
          const panel =
            selectedRef.current === undefined
              ? undefined
              : Math.min(DETAILS_WIDTH, width - 2 * DETAILS_INSET) + 2 * DETAILS_INSET
          const view = agentReveal(getViewport(), position, { width, height }, panel)
          if (!view) return
          // Later arrivals leave the view on the focused card.
          userMoved.current = true
          void setViewport(view, { duration: reducedMotion ? 0 : 200 })
        }}
        // Minimap pans and zooms reach d3 without a source event, so they are caught here.
        // A drag on the minimap pans; a plain press there leaves auto-fit alone.
        onPointerMoveCapture={(e) => {
          if (e.buttons && (e.target as Element).closest('.react-flow__minimap'))
            userMoved.current = true
        }}
        onWheelCapture={(e) => {
          if ((e.target as Element).closest('.react-flow__minimap')) userMoved.current = true
        }}
      >
        <ReactFlow
          proOptions={{ hideAttribution: true }}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          colorMode="dark"
          {...CANVAS_GESTURES}
          onMoveStart={(event) => {
            // Programmatic moves (fits, sliding a card clear of the details) come without an event.
            if (event) userMoved.current = true
          }}
          minZoom={0.3}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          deleteKeyCode={null}
          defaultEdgeOptions={{ style: { strokeWidth: 2 } }}
          onNodeClick={(_, node) => {
            if (node.type === 'agent') actions.select(node.id)
            else if (selectedRef.current !== undefined) closeSelection()
          }}
          onPaneClick={() => {
            if (selectedRef.current !== undefined) closeSelection()
            // A card that left the graph keeps no selection to reopen on its return.
            else setSelected(undefined)
          }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1}
            color="color-mix(in srgb, var(--border) 55%, transparent)"
          />
          <Controls
            showInteractive={false}
            className="canvas-controls"
            // React Flow's fit centres a tall graph, hiding the lead; ours replaces it.
            showFitView={false}
            onZoomIn={() => {
              userMoved.current = true
            }}
            onZoomOut={() => {
              userMoved.current = true
            }}
          >
            <ControlButton
              className="react-flow__controls-fitview"
              title="Fit View"
              aria-label="Fit View"
              onClick={() => {
                userMoved.current = false
                frameGraph(0)
              }}
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 30" aria-hidden="true">
                <path d="M3.692 4.63c0-.53.4-.938.939-.938h5.215V0H4.708C2.13 0 0 2.054 0 4.63v5.216h3.692V4.631zM27.354 0h-5.2v3.692h5.17c.53 0 .984.4.984.939v5.215H32V4.631A4.624 4.624 0 0027.354 0zm.954 24.83c0 .532-.4.94-.939.94h-5.215v3.768h5.215c2.577 0 4.631-2.13 4.631-4.707v-5.139h-3.692v5.139zm-23.677.94c-.531 0-.939-.4-.939-.94v-5.138H0v5.139c0 2.577 2.13 4.707 4.708 4.707h5.138V25.77H4.631z" />
              </svg>
            </ControlButton>
            <MinimapToggle />
          </Controls>
          <CanvasMinimap nodeColor={minimapColor} />
          {cards.length === 0 && (
            <Panel position="top-center" className="canvas-empty">
              <EmptyState icon="◇" title="No active agents">
                Agents working in this worktree appear here.
              </EmptyState>
            </Panel>
          )}
        </ReactFlow>
        <div className="agent-canvas-top">
          <StoryViewTabs />
          <TeamStatus
            team={team}
            cards={cards}
            work={work}
            undo={undo}
            restore={(job) => {
              work.setDismissed(job, false)
              setUndo(undefined)
            }}
            workBusy={pendingWorkflow}
            workError={workError}
            onContinue={() => team && runTeamWork('continue', team)}
            onStopTeam={() =>
              team &&
              setConfirmStop({
                team,
                tree: worktreeIdentity({ projectId, task: team.task }),
                branch: teamBranch(team),
              })
            }
          />
        </div>
        {confirmStop && (
          <StopTeamDialog
            projectId={projectId}
            team={confirmStop.team}
            disabled={pendingWorkflow}
            branchChanged={confirmBranchChanged}
            onCancel={() => setConfirmStop(undefined)}
            onConfirm={() => runTeamWork('stop', confirmStop.team, confirmStop.tree)}
          />
        )}
        {details && (
          <AgentDetails
            key={details.id}
            card={details}
            team={team}
            close={closeDetails}
            dismiss={dismiss}
          />
        )}
      </div>
    </AgentActions>
  )
}

/** The Agents tab has its own flow store and preserves the map's viewport and selection. */
export default function AgentCanvas({
  onOpenTerminal,
}: {
  onOpenTerminal: (record: SessionRecord) => void
}) {
  return (
    <ReactFlowProvider>
      <AgentGraph onOpenTerminal={onOpenTerminal} />
    </ReactFlowProvider>
  )
}
