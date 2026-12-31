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
  useStore as useFlowStore,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type OnMove,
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
import { useStore } from '../store'
import type { SessionRecord, SessionState } from '../types'
import { turnProgress, turnSteps } from '../lib/activity'
import ChatActions from './ChatActions'
import {
  AGENT_CANVAS_INSET,
  AGENT_CARD_HEIGHT,
  AGENT_CARD_WIDTH,
  AGENT_LANE_LABEL_HEIGHT,
  AGENT_MIN_ZOOM,
  agentDismissible,
  agentAdded,
  agentFit,
  agentFitToggle,
  agentLayout,
  agentManualMove,
  agentMinimapOffset,
  agentReveal,
  agentSnippet,
  agentViewport,
  assignmentStatus,
  laneOrder,
  teamStatusIndicator,
  type AgentCard,
  type AgentEdgeData,
} from '../lib/chatAgents'
import { DISCARD_JOB_HINT, failedJob, stoppedJob } from '../lib/chatProgress'
import { discardJob } from '../lib/discardJob'
import { LEAD_HOME_TASK, RECOVERY_NOTICE, type ChatTeam } from '../lib/chatTeams'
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
import { useTeamAction } from '../lib/useTeamWork'
import { worktreeIdentity } from '../lib/workBlocker'
import { AssignmentReport, Instructions, RetryOnAgent, showSettings } from './ChatCoordination'
import CanvasMinimap, { MinimapToggle } from './CanvasMinimap'
import EmptyState from './EmptyState'
import Markdown from './findings/Markdown'
import { CloseMenu } from './menuContext'
import Popover from './Popover'
import RailIcon from './RailIcon'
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

function StopSquareIcon({ size = 9 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 10 10" fill="currentColor">
      <rect x="1.5" y="1.5" width="7" height="7" rx="1.2" />
    </svg>
  )
}

function PlayTriangleIcon({ size = 12 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 12 12" fill="currentColor">
      <path d="M3.2 2.2a.7.7 0 0 1 1.05-.6l5.6 3.8a.7.7 0 0 1 0 1.2l-5.6 3.8a.7.7 0 0 1-1.05-.6V2.2Z" />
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

function AgentMinimap({
  positions,
  lanes,
  top,
  onMove,
}: {
  onMove: () => void
  lanes: ReturnType<typeof agentLayout>['lanes']
  positions: ReturnType<typeof agentLayout>['positions']
  top: number
}) {
  // Keep the hit target still through hover, captured drags and trailing wheel events.
  const press = useRef<{ x: number; y: number } | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const [wheel, setWheel] = useState<number | null>(null)
  const wheelEnd = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(wheelEnd.current), [])
  const offset = useFlowStore(
    ({ transform, width, height }) =>
      hover ?? wheel ?? agentMinimapOffset(positions, transform, width, height, top, lanes),
  )
  return (
    <div
      onPointerEnter={() => setHover(offset)}
      onPointerLeave={() => setHover(null)}
      onPointerDownCapture={(e) => {
        // Capture on the original target so d3 still receives the mouse press.
        const target = e.target as Element
        target.setPointerCapture(e.pointerId)
        press.current = { x: e.clientX, y: e.clientY }
        setHover(offset)
      }}
      onLostPointerCapture={() => {
        press.current = null
      }}
      onPointerMoveCapture={(e) => {
        const start = press.current
        if (start && e.buttons && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 1) onMove()
      }}
      onWheelCapture={() => {
        onMove()
        setWheel(offset)
        window.clearTimeout(wheelEnd.current)
        wheelEnd.current = window.setTimeout(() => setWheel(null), 200)
      }}
      style={{
        position: 'absolute',
        right: 0,
        bottom: offset ?? 0,
        visibility: offset === null ? 'hidden' : 'visible',
      }}
    >
      <CanvasMinimap nodeColor={minimapColor} />
    </div>
  )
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

export const AgentNode = memo(function AgentNode({
  data: { card },
  selected,
}: NodeProps<AgentFlowNode>) {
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
        {card.detail && (
          <span className="agent-card-detail" title={card.detail}>
            {card.detail}
          </span>
        )}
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

/** Compact symbol toolbar for team controls and settings, with on-demand status and notices. */
export function TeamStatus({
  team,
  restartNotice,
  workBusy,
  workError,
  onDismissError,
  onContinue,
  onStopTeam,
}: {
  team: ChatTeam | undefined
  restartNotice: boolean
  workBusy: boolean
  workError?: string
  onDismissError?: () => void
  onContinue: () => void
  onStopTeam: () => void
}) {
  const restartState = useTeamAutoResume((s) => (team ? s.notices[team.projectId] : undefined))
  const notice =
    restartState && restartState.teamId === team?.id && !restartState.dismissed
      ? restartState
      : undefined
  const status = teamStatusIndicator(team, restartNotice)
  const canStopTeam = !!team && (team.state === 'running' || team.state === 'paused')
  return (
    <div className="agent-team-status">
      <div className="agent-team-toolbar" role="group" aria-label="Team controls">
        {status && (
          <>
            <span
              className="agent-team-state"
              data-tone={status.tone}
              role="status"
              title={status.text}
            >
              <span className="agent-team-state-dot" aria-hidden="true" />
              <span className="agent-team-state-text">{status.text}</span>
            </span>
            <span className="agent-team-divider" aria-hidden="true" />
          </>
        )}
        {(team?.state === 'paused' || team?.state === 'stopped') && (
          <button
            type="button"
            className="agent-team-icon agent-team-continue"
            disabled={workBusy}
            aria-label="Continue"
            title="Continue team"
            onClick={onContinue}
          >
            <PlayTriangleIcon />
          </button>
        )}
        {canStopTeam && (
          <button
            type="button"
            className="agent-team-icon agent-team-stop"
            disabled={workBusy}
            aria-label="Stop team…"
            title="Stop team…"
            onClick={onStopTeam}
          >
            <StopSquareIcon size={11} />
          </button>
        )}
        <button
          type="button"
          className="agent-team-icon"
          aria-label="Agent settings"
          title="Agent settings"
          onClick={showSettings}
        >
          <RailIcon name="settings" size={14} />
        </button>
      </div>
      {team && notice?.kind === 'resumed' && (
        <p role="status" className="agent-team-notice">
          <span>{resumedSummary(notice.activeCount)}</span>
          <button
            type="button"
            onClick={() => useTeamAutoResume.getState().dismiss(team.projectId)}
          >
            Dismiss
          </button>
        </p>
      )}
      {team && notice?.kind === 'refused' && team.state === 'paused' && notice.reason && (
        <p role="alert" className="agent-team-notice" data-tone="alert">
          {notice.reason}
        </p>
      )}
      {team?.state === 'paused' && team.error === RECOVERY_NOTICE && (
        <p role="alert" className="agent-team-notice" data-tone="alert">
          {RECOVERY_NOTICE}
        </p>
      )}
      {workError && (
        <p role="alert" className="agent-team-notice" data-tone="alert">
          <span>{workError}</span>
          {onDismissError && (
            <button type="button" onClick={onDismissError}>
              Dismiss
            </button>
          )}
        </p>
      )}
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
        job?.sessionId,
        job?.requestId,
        job?.state,
        job?.stopped,
        job?.error,
        job?.summary,
      ],
    ),
  )

const detailsCover = (width: number) =>
  Math.min(DETAILS_WIDTH, width - 2 * DETAILS_INSET) + 2 * DETAILS_INSET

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
  const key = graphKey(cards)
  const [shown, setShown] = useState(() => ({ key, cards, order: laneOrder(cards) }))
  if (shown.key !== key) setShown({ key, cards, order: laneOrder(cards, shown.order) })
  const canvas = useRef<HTMLDivElement>(null)
  const header = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(AGENT_CANVAS_INSET.top)
  useEffect(() => {
    const element = header.current
    if (!element) return
    const measure = () =>
      setTop(Math.max(AGENT_CANVAS_INSET.top, element.offsetTop + element.offsetHeight + 12))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const reducedMotion = useReducedMotion()
  const { positions, lanes, edges } = useMemo(() => {
    const layout = agentLayout(shown.cards, shown.order)
    // Working agents' lines flow, unless motion is reduced.
    return reducedMotion
      ? {
          ...layout,
          edges: layout.edges.map((edge) => ({ ...edge, data: { ...edge.data, flow: '' } })),
        }
      : layout
  }, [shown, reducedMotion])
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
  const details = cards.find((card) => card.id === selected)
  const detailsOpen = !!details
  // Set by a manual pan or zoom, or by Fit View zooming out; Fit View's return to the top-left
  // anchor clears it.
  const userMoved = useRef(false)
  const previousView = useRef({ x: 0, y: 0, zoom: 1 })
  const trackMove = useCallback<OnMove>((event, view) => {
    if (agentManualMove(previousView.current, view, event)) userMoved.current = true
    // Compare the whole drag with the press, including a series of subpixel moves.
    if (event?.type !== 'mousemove') previousView.current = view
  }, [])
  const fitted = useRef(false)
  const frameGraph = useCallback(
    (duration: number) => {
      void setViewport(agentViewport(top), { duration })
    },
    [top, setViewport],
  )
  useEffect(() => {
    if (userMoved.current || detailsOpen) return
    const frame = requestAnimationFrame(() => {
      if (userMoved.current) return
      const duration = fitted.current && !reducedMotion ? 300 : 0
      fitted.current = true
      frameGraph(duration)
    })
    return () => cancelAnimationFrame(frame)
  }, [frameGraph, reducedMotion, detailsOpen])
  const fit = useCallback(
    (toggle: boolean) => {
      if (!canvas.current) return false
      const { clientWidth: width, clientHeight: height } = canvas.current
      if (!width || !height) return false
      const args = [
        positions,
        { width, height },
        detailsOpen ? detailsCover(width) : undefined,
        top,
      ] as const
      const view = toggle ? agentFitToggle(getViewport(), ...args) : agentFit(...args)
      userMoved.current = view.zoom < 1
      void setViewport(view, { duration: 0 })
      return true
    },
    [positions, detailsOpen, top, getViewport, setViewport],
  )
  const membership = useRef({ projectId, cards: shown.cards })
  const syncMembership = useCallback(() => {
    const previous = membership.current
    if (
      previous.projectId !== projectId ||
      !agentAdded(previous.cards, shown.cards) ||
      fit(false)
    ) {
      membership.current = { projectId, cards: shown.cards }
    }
  }, [projectId, shown.cards, fit])
  const syncMembershipRef = useRef(syncMembership)
  useEffect(() => {
    syncMembershipRef.current = syncMembership
  })
  useEffect(() => {
    syncMembership()
  }, [syncMembership])
  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      if (element.clientWidth && element.clientHeight) syncMembershipRef.current()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const { dismissAssignment } = work
  const dismiss = useCallback(
    (card: AgentCard) => {
      if (card.job) {
        dismissAssignment(card.job)
      } else if (card.sessionId && projectId) {
        useStoppedCards.getState().dismiss(projectId, card.sessionId)
      }
      setSelected((id) => (id === card.id ? undefined : id))
    },
    [dismissAssignment, projectId],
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
      setWorkError(undefined)
      void stopCard(card, teamRef.current, { projectId, autoOf: autoOfRef.current }).catch((e) =>
        setWorkError(String(e)),
      )
    },
    [projectId],
  )
  const stopMany = useCallback(
    (laneCards: readonly AgentCard[]) => {
      if (!projectId) return
      setWorkError(undefined)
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
  const restoringFocus = useRef(false)
  const closeDetails = () => {
    restoringFocus.current = true
    if (details)
      canvas.current
        ?.querySelector<HTMLElement>(`[data-card="${CSS.escape(details.id)}"] .agent-card-name`)
        ?.focus({ preventScroll: true })
    restoringFocus.current = false
    closeSelection()
  }
  return (
    <AgentActions value={actions}>
      <div
        className="agent-canvas"
        ref={canvas}
        // Keyboard focus on an off-screen card pans it into view; a click needs no pan.
        onFocus={(e) => {
          if (restoringFocus.current) return
          const id = (e.target as Element).closest<HTMLElement>('[data-card]')?.dataset.card
          const position = positions.find(({ card }) => card.id === id)
          if (!position || !canvas.current || !e.target.matches(':focus-visible')) return
          const { clientWidth: width, clientHeight: height } = canvas.current
          const view = agentReveal(
            getViewport(),
            position,
            { width, height },
            selectedRef.current === undefined ? undefined : detailsCover(width),
            top,
          )
          if (!view) return
          // Keep the focused card in view until the next addition or manual fit.
          userMoved.current = true
          void setViewport(view, { duration: reducedMotion ? 0 : 200 })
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
          onMoveStart={trackMove}
          onMove={trackMove}
          minZoom={AGENT_MIN_ZOOM}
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
            // Its own button: React Flow's fit centres the graph.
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
              title="Fit View (again for full size)"
              aria-label="Fit View"
              onClick={() => fit(true)}
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 30" aria-hidden="true">
                <path d="M3.692 4.63c0-.53.4-.938.939-.938h5.215V0H4.708C2.13 0 0 2.054 0 4.63v5.216h3.692V4.631zM27.354 0h-5.2v3.692h5.17c.53 0 .984.4.984.939v5.215H32V4.631A4.624 4.624 0 0027.354 0zm.954 24.83c0 .532-.4.94-.939.94h-5.215v3.768h5.215c2.577 0 4.631-2.13 4.631-4.707v-5.139h-3.692v5.139zm-23.677.94c-.531 0-.939-.4-.939-.94v-5.138H0v5.139c0 2.577 2.13 4.707 4.708 4.707h5.138V25.77H4.631z" />
              </svg>
            </ControlButton>
            <MinimapToggle />
          </Controls>
          <AgentMinimap
            positions={positions}
            lanes={lanes}
            top={top}
            onMove={() => {
              // Minimap pans and zooms reach d3 without a source event.
              userMoved.current = true
            }}
          />
          {cards.length === 0 && (
            <Panel position="top-center" className="canvas-empty">
              <EmptyState icon="◇" title="No active agents">
                Agents working in this worktree appear here.
              </EmptyState>
            </Panel>
          )}
        </ReactFlow>
        <div ref={header} className="agent-canvas-top">
          <StoryViewTabs />
          <TeamStatus
            team={team}
            restartNotice={work.restartNotice}
            workBusy={pendingWorkflow}
            workError={workError}
            onDismissError={() => setWorkError(undefined)}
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
