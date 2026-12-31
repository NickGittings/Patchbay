import type { Viewport } from '@xyflow/react'
import { REVIEW_SCOPE, WORKER_SCOPE, type SessionRecord, type SessionState } from '../types'
import { bootstrapFailureText } from './chat'
import { actionRows, planSummary, turnProgress, turnSteps } from './activity'
import { abandonedJobs, failedJob, stoppedJob, workerStatus } from './chatProgress'
import { assignmentRecord, chatIdentity, type ChatRoleKey } from './chatIdentity'
import { RESTART_NOTICE, type ChatTeam } from './chatTeams'
import { autoJobSessions, autoSessions, leadLaunches, leadReview } from './leadStageRun'
import type { ProviderJob, ProviderRun } from './orchestration'
import { foreignPlanner, relatedSession, type SimpleState, type SimpleWorktree } from './simple'

export type AgentRow = 'lead' | 'worker' | 'other' | 'finished'

/** One agent on the Agents canvas: a session, a team assignment, or both. */
export interface AgentCard {
  id: string
  sessionId?: string
  record?: SessionRecord
  job?: ProviderJob
  row: AgentRow
  role: string
  roleKey: ChatRoleKey
  detail: string
  /** The worktree the agent works in (`recordWorktree`; null for the project folder). */
  worktree: string | null
  /** That worktree's name and branch: shown above each worktree's lane and in the details. */
  place: string
  /** It works in the worktree in focus. */
  focused?: boolean
  /** Its session is mid-turn. */
  working?: boolean
  /** The team's lead whose session has ended: its card stays so the team keeps its shape. */
  ended?: boolean
  /** Stopped individually by the user from the canvas: stays visible as "Stopped" until dismissed. */
  stopped?: boolean
  /** Belongs to an unfinished Auto run in its worktree. */
  auto?: boolean
  /** The team's lead started or took on its work, so its line comes from the lead. */
  led?: boolean
}

/**
 * Who the Agents tab shows: the team's lead, even once its session ends while the team goes on,
 * its undismissed assignments, whatever their state, and every other running agent in scope. A
 * job's session appears only through its job, unless the job was given up on. Only the team's own lead takes the lead row; another
 * team's lead sits with the other agents.
 */
export function chatAgentCards({
  records,
  sessions,
  simple,
  worktree,
  team,
  teams,
  runs,
  identityRuns = runs,
  jobs,
  allJobs,
  includeSharedPlanners = false,
  project = false,
  autoOf,
  simples = [],
  stoppedSessions,
  worktreeOf,
  placeOf = () => '',
}: {
  records: readonly SessionRecord[]
  sessions: Record<string, SessionState>
  simple: SimpleState | null | undefined
  worktree: SimpleWorktree
  team: ChatTeam | undefined
  teams: readonly ChatTeam[] | undefined
  identityRuns?: readonly ProviderRun[]
  runs: readonly ProviderRun[] | undefined
  jobs: readonly ProviderJob[]
  allJobs: readonly ProviderJob[]
  includeSharedPlanners?: boolean
  /** Every running agent of the project, in any worktree: the project's lead works in all. */
  project?: boolean
  /** The worktree a session works in; null for the project folder. */
  worktreeOf: (record: SessionRecord) => string | null
  /** A worktree's label: its name and branch. */
  placeOf?: (task: string | null) => string
  /** Each worktree's Auto run, so runs the lead follows after a pause stay its (`leadLaunches`). */
  autoOf?: (task: string | null) => import('../types').AutoRun | null | undefined
  /** Every worktree's chat, whose logs say who started each review (`leadReview`). */
  simples?: readonly (SimpleState | null | undefined)[]
  /** Non-job sessions the user stopped from the canvas (sessionId → stopped generation). */
  stoppedSessions?: ReadonlyMap<string, number | undefined>
}): AgentCard[] {
  const identity = (record: SessionRecord | undefined) => chatIdentity(record, teams, identityRuns)
  const launches = leadLaunches(team, autoOf)
  const isLead = (record: SessionRecord) => record.id === team?.lead.sessionId
  // Before the live session map fills, the record's last snapshot says whether it runs.
  const leadRunning = (record: SessionRecord) => !!(sessions[record.id] ?? record.snapshot)?.running
  const isAutoSession = (record: SessionRecord, task: string | null) => {
    const run = autoOf?.(task)
    return (
      !!run &&
      (autoSessions(run).includes(record.id) ||
        autoJobSessions(run, runs ?? []).includes(record.id))
    )
  }
  const isStoppedCard = (record: SessionRecord) => {
    if (!stoppedSessions?.has(record.id)) return false
    const live = sessions[record.id]
    if (live?.running) return false
    const gen = stoppedSessions.get(record.id)
    return gen === undefined || live?.generation === undefined || live.generation === gen
  }
  const sessionCard = (record: SessionRecord): AgentCard => {
    const { role, roleKey, detail } = identity(record)
    const task = worktreeOf(record)
    const session = sessions[record.id]
    const lead = isLead(record)
    const stopped = !lead && isStoppedCard(record)
    const auto = !lead && !stopped && isAutoSession(record, task)
    const review =
      record.metadata.componentId === REVIEW_SCOPE
        ? leadReview(record.id, team, launches.autoRuns, simples, launches.autoSince.get(task))
        : undefined
    return {
      worktree: task,
      place: placeOf(task),
      working: !!session?.running && session.status?.agent?.state === 'working',
      ended: (lead && !leadRunning(record)) || stopped ? true : undefined,
      stopped: stopped ? true : undefined,
      auto: auto ? true : undefined,
      // An Auto run the lead started owns its worktree's workflow agents, not its plain terminals.
      led:
        !lead &&
        (review ??
          (launches.sessions.has(record.id) || (launches.tasks.has(task) && roleKey !== 'agent'))),
      id: `session:${record.id}`,
      sessionId: record.id,
      record,
      row: lead
        ? 'lead'
        : roleKey === 'builder' || roleKey === 'subBuilder' || roleKey === 'task'
          ? 'worker'
          : 'other',
      role,
      roleKey,
      detail,
    }
  }
  const started = (record: SessionRecord) =>
    (sessions[record.id] ?? record.snapshot)?.startedMs ?? 0
  // A job given up on has no card, so an agent still running from it stands on its own.
  const abandoned = team ? abandonedJobs(runs ?? [], team.id) : undefined
  const jobSessions = new Set(
    allJobs
      .filter((job) => !abandoned?.has(job))
      .flatMap((job) => {
        const matched = assignmentRecord(job, records, worktree.projectId)?.id
        return [job.sessionId, matched].filter((id): id is string => !!id)
      }),
  )
  const jobCards = jobs.map((job): AgentCard => {
    const record = assignmentRecord(job, records, worktree.projectId)
    if (record) jobSessions.add(record.id)
    const known = chatIdentity(record, teams, identityRuns, job)
    const task = (record && worktreeOf(record)) ?? job.task ?? null
    const session = record && sessions[record.id]
    const stopped = stoppedJob(job)
    return {
      worktree: task,
      place: placeOf(task),
      working: !!session?.running && session.status?.agent?.state === 'working',
      ended: stopped ? true : undefined,
      stopped: stopped ? true : undefined,
      led: true,
      id: `job:${job.id}`,
      sessionId: record?.id,
      record,
      job,
      row: workerStatus(job, sessions) === 'complete' ? 'finished' : 'worker',
      role: known.role,
      roleKey: known.roleKey,
      detail: known.detail || job.terminal.name,
    }
  })
  const sessionCards = records
    .filter(
      (record) =>
        // The team's lead stays after its session ends while the team goes on, so its agents keep
        // their link; a finished or stopped team's ended lead leaves.
        (isLead(record) &&
          (leadRunning(record) || team?.state === 'running' || team?.state === 'paused')) ||
        ((sessions[record.id]?.running || isStoppedCard(record)) &&
          !jobSessions.has(record.id) &&
          (project
            ? record.metadata.projectId === worktree.projectId && record.metadata.kind === 'agent'
            : relatedSession(record, worktree, sessions[record.id]?.generation, simple) &&
              (includeSharedPlanners || !foreignPlanner(record, sessions, simple)))),
    )
    .toSorted((a, b) => started(a) - started(b) || a.id.localeCompare(b.id))
    .map(sessionCard)
  return [
    ...sessionCards.filter((c) => c.row === 'lead'),
    ...jobCards,
    ...sessionCards.filter((c) => c.row !== 'lead'),
  ]
}

/** Finished, failed, or user-stopped work the user can clear from the canvas. */
export const agentDismissible = ({
  job,
  row,
  stopped,
}: Pick<AgentCard, 'job' | 'row' | 'stopped'>) =>
  (!!job && (row === 'finished' || failedJob(job) || stoppedJob(job))) || (!job && !!stopped)

/** What an assignment's card says its state is. */
export function assignmentStatus(
  { job, sessionId }: { job: ProviderJob; sessionId?: string },
  session: SessionState | undefined,
) {
  if (failedJob(job)) return 'failed'
  const status = workerStatus(
    job,
    sessionId && session ? { [sessionId]: session } : {},
    sessionId ?? job.sessionId,
  )
  if (status === 'queued' && sessionId && session?.running) return 'starting'
  return status
}

/** Non-idle team state shown inline beside the Agents toolbar; running/idle stays hidden. */
export function teamStatusIndicator(
  team: ChatTeam | undefined,
  restartNotice: boolean,
): { text: string; tone: 'warning' | 'muted' | 'working' } | undefined {
  if (!team) return undefined
  const parts: string[] = []
  let tone: 'warning' | 'muted' | 'working' = 'working'
  if (team.state === 'paused') {
    parts.push(restartNotice ? RESTART_NOTICE : 'Paused')
    tone = 'warning'
  } else if (team.state === 'stopped') {
    parts.push('Stopped')
    tone = 'muted'
  }
  if (team.reset && !team.reset.error) parts.push('Restoring context…')
  return parts.length ? { text: parts.join(' · '), tone } : undefined
}

const SNIPPET_LENGTH = 180

/** The first line with words in it, without its Markdown lead-in. */
function firstLine(text: string | null | undefined) {
  const line = text
    ?.split('\n')
    .map((l) => l.replace(/^[\s#>*-]+/, '').trim())
    .find(Boolean)
  return line && line.length > SNIPPET_LENGTH ? `${line.slice(0, SNIPPET_LENGTH)}…` : line
}

/** What a card says the agent is doing, most relevant line first. */
export function agentSnippet(
  { job, record, stopped }: Pick<AgentCard, 'job' | 'record' | 'stopped'>,
  session: SessionState | undefined,
): string[] {
  const agent = session?.running ? session.status?.agent : undefined
  const failure = firstLine(bootstrapFailureText(session))
  if (failure) return [failure]
  if (agent?.state === 'needsInput')
    return [
      firstLine(agent.message) ??
        firstLine(agent.questions?.[0]?.question) ??
        'Waiting for your input',
    ]
  if (job && stoppedJob(job)) return [firstLine(job.error) ?? 'Stopped by you']
  if (job && failedJob(job)) return [firstLine(job.error) ?? 'Failed']
  if (job?.state === 'integrating' && job.error) return [firstLine(job.error) ?? 'Failed']
  if (stopped && !session?.running) return ['Stopped by you']
  if (agent?.state === 'working') {
    // As in Chat: the plan's progress on one line, then the newest grouped actions.
    const plan = planSummary(turnProgress(session, agent.turnId ?? null)?.plan)
    const planLine = plan && `${plan.label}${plan.current ? ` · ${plan.current}` : ''}`
    const rows = actionRows(turnSteps(session), record?.spec.cwd, { working: true })
      .slice(planLine ? -2 : -3)
      .toReversed()
      .map((row) => row.label)
    const lines = planLine ? [planLine, ...rows] : rows
    return lines.length ? lines : ['Working…']
  }
  const instructions = firstLine(job?.instructions)
  if (job && ['complete', 'integrated'].includes(job.state) && job.summary)
    return [firstLine(job.summary)!]
  if (job && ['pending', 'launching'].includes(job.state) && instructions) return [instructions]
  const reply = firstLine(session?.replies?.at(-1)?.text) ?? instructions
  return [reply ?? 'No activity yet']
}

export const AGENT_CARD_WIDTH = 260
export const AGENT_CARD_HEIGHT = 140
/** Canvas kept clear around the cards; the left clears the 44px controls footprint and 16px spine offset. */
export const AGENT_CANVAS_INSET = { top: 108, left: 64, right: 24, bottom: 32 }
/** The furthest the canvas zooms out, by hand or to fit every card. */
export const AGENT_MIN_ZOOM = 0.3
/** Room left of a stacked lane's cards for the spine its lines run down. */
export const AGENT_LANE_INDENT = 32
/** A lane's worktree label, above its first card. */
export const AGENT_LANE_LABEL_HEIGHT = 28
/** Clearance left between a truncated single-agent lane label and its top-entry drop line. */
const LABEL_LINE_GAP = 12
export const AGENT_DROP_X = AGENT_CARD_WIDTH - 24
const GAP_X = 24
const GAP_Y = 64
const STACK_GAP = 24

/** Drag starts report the unchanged viewport, but a single scroll can already pan at start. */
export function agentManualMove(
  previous: Viewport,
  view: Viewport,
  event: Event | null | undefined,
) {
  if (!event || event.type === 'mousedown') return false
  // React Flow still delivers a click within one pixel of the press.
  const distance = Math.hypot(view.x - previous.x, view.y - previous.y)
  return previous.zoom !== view.zoom || distance > (event.type === 'mousemove' ? 1 : 0)
}

/** Offset the bottom-right minimap up to the lead row if needed. Hide it if neither spot fits. */
export function agentMinimapOffset(
  cards: readonly { x: number; y: number }[],
  [x, y, zoom]: [number, number, number],
  width: number,
  height: number,
  top: number,
  lanes: readonly { x: number; y: number; width: number }[],
) {
  // CanvasMinimap is 140 × 90 with 12px right and 28px bottom margins.
  const right = width - 12
  const bottom = height - 28
  const clear = (mapY: number) => {
    const overlaps = (node: { x: number; y: number }, w: number, h: number) => {
      const left = x + node.x * zoom
      const nodeTop = y + node.y * zoom
      return (
        left < right &&
        left + w * zoom > right - 140 &&
        nodeTop < mapY + 90 &&
        nodeTop + h * zoom > mapY
      )
    }
    return (
      !cards.some((card) => overlaps(card, AGENT_CARD_WIDTH, AGENT_CARD_HEIGHT)) &&
      !lanes.some((lane) => overlaps(lane, lane.width, AGENT_LANE_LABEL_HEIGHT))
    )
  }
  if (right < 140 || bottom - 90 < top) return null
  if (clear(bottom - 90)) return 0
  return clear(top) ? bottom - 90 - top : null
}

const STAGES: ChatRoleKey[] = ['planner', 'builder', 'subBuilder', 'reviewer', 'merge', 'agent']

const stageOf = (card: AgentCard) => {
  if (card.row === 'finished') return STAGES.length
  const index = STAGES.indexOf(card.roleKey)
  return index === -1 ? STAGES.indexOf('agent') : index
}

/** Retain occupied lanes and append new ones in appearance order, project folder first. */
export function laneOrder(cards: readonly AgentCard[], previous: readonly (string | null)[] = []) {
  const places = new Set(cards.filter((card) => card.row !== 'lead').map((card) => card.worktree))
  const order = previous.filter((place) => places.delete(place))
  if (places.delete(null)) order.push(null)
  return [...order, ...places]
}

/** Each lane runs in workflow order, finished work last. */
function agentLanes(cards: readonly AgentCard[], order: readonly (string | null)[]) {
  return order.map((place) =>
    cards
      .filter((card) => card.row !== 'lead' && card.worktree === place)
      .toSorted((a, b) => stageOf(a) - stageOf(b)),
  )
}

export interface AgentLane {
  worktree: string | null
  place: string
  x: number
  y: number
  /** Label width: full card width unless truncated before a single-agent lane's top-entry line. */
  width: number
  /** Ids of the cards in this lane, in layout order. */
  cardIds: string[]
}

export interface AgentEdgeData extends Record<string, unknown> {
  /** SVG path computed from layout coordinates, ending on card edges. */
  path: string
  /** The parts of `path` that lead to working agents, where dashes flow; empty when none. */
  flow: string
}

/** The lead's stem and the bus arms reaching the given entry points. */
function wiringPath(entryXs: readonly number[], busY: number) {
  const stemX = AGENT_CARD_WIDTH / 2
  const left = Math.min(stemX, ...entryXs)
  const right = Math.max(stemX, ...entryXs)
  const segments = [`M ${stemX},${AGENT_CARD_HEIGHT} V ${busY}`]
  if (left < stemX) segments.push(`M ${stemX},${busY} H ${left}`)
  if (right > stemX) segments.push(`M ${stemX},${busY} H ${right}`)
  return segments.join(' ')
}

const branchData = (path: string, card: AgentCard): AgentEdgeData => ({
  path,
  flow: card.working ? path : '',
})

const sharedRoleClass = (cards: readonly { card: AgentCard }[]) =>
  cards.every(({ card }) => card.roleKey === cards[0].card.roleKey)
    ? `agent-edge-${cards[0].card.roleKey}`
    : 'agent-edge-neutral'

/**
 * The lead at the top left, with fixed-width lanes extending right beneath it.
 * Each lane reserves space for a spine so stacking cards leaves later lanes in place.
 *
 * - A lane with a single linked agent has no side spine: its line drops straight from the shared
 *   bus into the top of its card near the right corner, and its lane label truncates before the drop line.
 * - A lane with stacked agents keeps one straight spine on its left side, drawn once, with
 *   horizontal stubs into each linked card's left edge.
 * - Shared stem/bus wiring and stacked-lane spines are each drawn once (taking a role colour only
 *   when every linked agent they serve shares that role, otherwise neutral), with per-agent
 *   branches in each agent's role colour. Dashes flow only along the parts of each line that lead
 *   to a working agent.
 */
export function agentLayout(cards: readonly AgentCard[], order = laneOrder(cards)) {
  const positions: { card: AgentCard; x: number; y: number }[] = []
  const lead = cards.find((card) => card.row === 'lead')
  const memberLanes = agentLanes(cards, order)
  if (lead) {
    positions.push({ card: lead, x: 0, y: 0 })
  }

  const rowTop = lead ? AGENT_CARD_HEIGHT + GAP_Y : 0
  const busY = rowTop - GAP_Y / 2

  type PlacedCard = { card: AgentCard; x: number; y: number }
  type PlacedLane = {
    worktree: string | null
    hasSpine: boolean
    spineX: number
    dropX: number
    cards: PlacedCard[]
  }
  const lanes: AgentLane[] = []
  const placedLanes: PlacedLane[] = []

  for (const [index, lane] of memberLanes.entries()) {
    const hasLinked = !!lead && lane.some((card) => card.led)
    const hasSpine = hasLinked && lane.length > 1
    const hasTopDrop = hasLinked && lane.length === 1
    const cardX = index * (AGENT_CARD_WIDTH + GAP_X + AGENT_LANE_INDENT)
    const placed: PlacedCard[] = []
    let y = rowTop + AGENT_LANE_LABEL_HEIGHT
    for (const card of lane) {
      positions.push({ card, x: cardX, y })
      placed.push({ card, x: cardX, y })
      y += AGENT_CARD_HEIGHT + STACK_GAP
    }
    lanes.push({
      worktree: lane[0].worktree,
      place: lane[0].place,
      x: cardX,
      y: rowTop,
      width: hasTopDrop ? AGENT_DROP_X - LABEL_LINE_GAP : AGENT_CARD_WIDTH,
      cardIds: lane.map((card) => card.id),
    })
    placedLanes.push({
      worktree: lane[0].worktree,
      hasSpine,
      spineX: cardX - AGENT_LANE_INDENT / 2,
      dropX: cardX + AGENT_DROP_X,
      cards: placed,
    })
  }

  type AgentEdge = {
    id: string
    source: string
    target: string
    type: 'agentTree'
    zIndex: number
    data: AgentEdgeData
    className: string
  }
  const edges: AgentEdge[] = []

  if (lead) {
    const linkedLanes = placedLanes
      .map((lane) => ({ ...lane, linked: lane.cards.filter(({ card }) => card.led) }))
      .filter((lane) => lane.linked.length > 0)
    const allLinked = linkedLanes.flatMap((lane) => lane.linked)

    if (allLinked.length > 0) {
      const entryX = (lane: (typeof linkedLanes)[number]) =>
        lane.hasSpine ? lane.spineX : lane.dropX
      const entryXs = linkedLanes.map(entryX)

      const workingXs = linkedLanes
        .filter((lane) => lane.linked.some(({ card }) => card.working))
        .map(entryX)
      const wiringActive = workingXs.length > 0
      const wiringFinished = !!lead.ended || allLinked.every(({ card }) => card.row === 'finished')
      edges.push({
        id: `${lead.id}:wiring`,
        source: lead.id,
        target: allLinked[0].card.id,
        type: 'agentTree',
        zIndex: wiringActive ? 2 : wiringFinished ? 0 : 1,
        data: {
          path: wiringPath(entryXs, busY),
          flow: wiringActive ? wiringPath(workingXs, busY) : '',
        },
        className: `agent-edge ${sharedRoleClass(allLinked)}${wiringFinished ? ' agent-edge-finished' : ''}`,
      })

      const spineEdges: AgentEdge[] = []
      const branchEdges: AgentEdge[] = []

      for (const lane of linkedLanes) {
        if (!lane.hasSpine) {
          // Single-agent lane: straight vertical drop from the shared bus into the card's top.
          const { card, y } = lane.linked[0]
          const finished = card.row === 'finished' || !!lead.ended
          branchEdges.push({
            id: `${lead.id}>${card.id}`,
            source: lead.id,
            target: card.id,
            type: 'agentTree',
            zIndex: card.working ? 2 : finished ? 0 : 1,
            data: branchData(`M ${lane.dropX},${busY} V ${y}`, card),
            className: `agent-edge agent-edge-${card.roleKey}${finished ? ' agent-edge-finished' : ''}`,
          })
        } else if (lane.linked.length === 1) {
          // Stacked lane with only one linked agent: one unshared branch down the side and in.
          const { card, x, y } = lane.linked[0]
          const midY = y + AGENT_CARD_HEIGHT / 2
          const finished = card.row === 'finished' || !!lead.ended
          branchEdges.push({
            id: `${lead.id}>${card.id}`,
            source: lead.id,
            target: card.id,
            type: 'agentTree',
            zIndex: card.working ? 2 : finished ? 0 : 1,
            data: branchData(`M ${lane.spineX},${busY} V ${midY} H ${x}`, card),
            className: `agent-edge agent-edge-${card.roleKey}${finished ? ' agent-edge-finished' : ''}`,
          })
        } else {
          // Stacked lane with multiple linked agents: one straight spine edge + horizontal stubs.
          const lastMidY = lane.linked.at(-1)!.y + AGENT_CARD_HEIGHT / 2
          // Dashes run down the spine only as far as the lowest working agent.
          const lastWorking = lane.linked.findLast(({ card }) => card.working)
          const spineActive = !!lastWorking
          const spineFinished =
            !!lead.ended || lane.linked.every(({ card }) => card.row === 'finished')
          spineEdges.push({
            id: `${lead.id}:spine:${lane.worktree ?? ''}`,
            source: lead.id,
            target: lane.linked[0].card.id,
            type: 'agentTree',
            zIndex: spineActive ? 2 : spineFinished ? 0 : 1,
            data: {
              path: `M ${lane.spineX},${busY} V ${lastMidY}`,
              flow: lastWorking
                ? `M ${lane.spineX},${busY} V ${lastWorking.y + AGENT_CARD_HEIGHT / 2}`
                : '',
            },
            className: `agent-edge ${sharedRoleClass(lane.linked)}${spineFinished ? ' agent-edge-finished' : ''}`,
          })
          for (const { card, x, y } of lane.linked) {
            const midY = y + AGENT_CARD_HEIGHT / 2
            const finished = card.row === 'finished' || !!lead.ended
            branchEdges.push({
              id: `${lead.id}>${card.id}`,
              source: lead.id,
              target: card.id,
              type: 'agentTree',
              zIndex: card.working ? 2 : finished ? 0 : 1,
              data: branchData(`M ${lane.spineX},${midY} H ${x}`, card),
              className: `agent-edge agent-edge-${card.roleKey}${finished ? ' agent-edge-finished' : ''}`,
            })
          }
        }
      }

      edges.push(...spineEdges, ...branchEdges)
    }
  }

  return { positions, lanes, edges }
}

/** Anchor the origin below the header at full zoom regardless of lane count or height. */
export function agentViewport(top = AGENT_CANVAS_INSET.top): Viewport {
  return { x: AGENT_CANVAS_INSET.left, y: top, zoom: 1 }
}

const unmatchedJobRequest = (card: AgentCard) =>
  card.job && !card.job.sessionId ? card.job.requestId || undefined : undefined
const workerSessionRequest = (card: AgentCard) =>
  !card.job && card.record?.metadata.componentId === WORKER_SCOPE
    ? card.record.metadata.terminalId || undefined
    : undefined

/** Job and session cards can trade places as the session catalog catches up. */
export function agentAdded(previous: readonly AgentCard[], next: readonly AgentCard[]) {
  const ids = new Set(previous.flatMap((c) => [c.id, c.sessionId, c.job?.sessionId]))
  const jobRequests = new Set(previous.map(unmatchedJobRequest).filter((id): id is string => !!id))
  const workerRequests = new Set(
    previous.map(workerSessionRequest).filter((id): id is string => !!id),
  )
  return next.some((c) => {
    const session = c.sessionId ?? c.job?.sessionId
    const jobRequest = unmatchedJobRequest(c)
    const workerRequest = workerSessionRequest(c)
    return (
      !ids.has(c.id) &&
      (!session || !ids.has(session)) &&
      (!jobRequest || !workerRequests.has(jobRequest)) &&
      (!workerRequest || !jobRequests.has(workerRequest))
    )
  })
}

export function agentFit(
  cards: readonly { x: number; y: number }[],
  canvas: { width: number; height: number },
  right = AGENT_CANVAS_INSET.right,
  top = AGENT_CANVAS_INSET.top,
): Viewport {
  const anchor = agentViewport(top)
  const width = Math.max(0, ...cards.map(({ x }) => x + AGENT_CARD_WIDTH))
  const height = Math.max(0, ...cards.map(({ y }) => y + AGENT_CARD_HEIGHT))
  if (!width || !height) return anchor
  const zoom = Math.max(
    AGENT_MIN_ZOOM,
    Math.min(
      1,
      (canvas.width - anchor.x - right) / width,
      (canvas.height - top - AGENT_CANVAS_INSET.bottom) / height,
    ),
  )
  return { ...anchor, zoom }
}

/**
 * Where Fit View goes from `view`: zoomed out just far enough to show every card with the lead
 * still at the top left, or back to the full-size anchor when `view` already does that. `right` is
 * what covers the canvas's right side.
 */
export function agentFitToggle(
  view: Viewport,
  cards: readonly { x: number; y: number }[],
  canvas: { width: number; height: number },
  right = AGENT_CANVAS_INSET.right,
  top = AGENT_CANVAS_INSET.top,
): Viewport {
  const anchor = agentViewport(top)
  const { zoom } = agentFit(cards, canvas, right, top)
  const fitted =
    Math.abs(view.zoom - zoom) < 0.001 &&
    Math.abs(view.x - anchor.x) < 1 &&
    Math.abs(view.y - anchor.y) < 1
  return fitted ? anchor : { ...anchor, zoom }
}

/**
 * The view moved just far enough to show a card inside the canvas insets, or null when it already
 * does. `right` is what covers the canvas's right side. A card larger than the room left keeps its
 * top left corner in view.
 */
export function agentReveal(
  view: Viewport,
  card: { x: number; y: number },
  canvas: { width: number; height: number },
  right = AGENT_CANVAS_INSET.right,
  top = AGENT_CANVAS_INSET.top,
): Viewport | null {
  const shift = (start: number, size: number, min: number, max: number) =>
    Math.max(min - start, Math.min(0, max - (start + size)))
  const { left, bottom } = AGENT_CANVAS_INSET
  const dx = shift(
    view.x + card.x * view.zoom,
    AGENT_CARD_WIDTH * view.zoom,
    left,
    canvas.width - right,
  )
  const dy = shift(
    view.y + card.y * view.zoom,
    AGENT_CARD_HEIGHT * view.zoom,
    top,
    canvas.height - bottom,
  )
  return dx || dy ? { x: view.x + dx, y: view.y + dy, zoom: view.zoom } : null
}
