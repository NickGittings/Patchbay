import type { SessionRecord, SessionState } from '../types'
import { actionRows, planSummary, turnProgress, turnSteps } from './activity'
import { failedJob, workerSession, workerStatus } from './chatProgress'
import { chatIdentity, ROLE_LABELS, type ChatRoleKey } from './chatIdentity'
import type { ChatTeam } from './chatTeams'
import { leadLaunches } from './leadStageRun'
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
  /** The worktree the agent works in (its task; null for the project folder). */
  worktree: string | null
  /** That worktree's name and branch: shown on the lead's card and above each worktree's lane. */
  place: string
  /** It works in the worktree in focus. */
  focused?: boolean
  /** Its session is mid-turn. */
  working?: boolean
  /** The team's lead whose session has ended: its card stays so the team keeps its shape. */
  ended?: boolean
  /** The team's lead started or took on its work, so its line comes from the lead. */
  led?: boolean
}

/**
 * Who the Agents tab shows: the team's lead, even once its session ends while the team goes on,
 * its undismissed assignments, whatever their state, and every other running agent in scope. A
 * job's session appears only through its job. Only the team's own lead takes the lead row; another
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
  jobs,
  allJobs,
  includeSharedPlanners = false,
  project = false,
  autoOf,
  placeOf = () => '',
}: {
  records: readonly SessionRecord[]
  sessions: Record<string, SessionState>
  simple: SimpleState | null | undefined
  worktree: SimpleWorktree
  team: ChatTeam | undefined
  teams: readonly ChatTeam[] | undefined
  runs: readonly ProviderRun[] | undefined
  jobs: readonly ProviderJob[]
  allJobs: readonly ProviderJob[]
  includeSharedPlanners?: boolean
  /** Every running agent of the project, in any worktree: the project's lead works in all. */
  project?: boolean
  /** A worktree's label: its name and branch. */
  placeOf?: (task: string | null) => string
  /** Each worktree's Auto run, so runs the lead follows after a pause stay its (`leadLaunches`). */
  autoOf?: (task: string | null) => import('../types').AutoRun | null | undefined
}): AgentCard[] {
  const identity = (record: SessionRecord | undefined) => chatIdentity(record, teams, runs)
  const launches = leadLaunches(team, autoOf)
  const isLead = (record: SessionRecord) => record.id === team?.lead.sessionId
  // Before the live session map fills, the record's last snapshot says whether it runs.
  const leadRunning = (record: SessionRecord) => !!(sessions[record.id] ?? record.snapshot)?.running
  const sessionCard = (record: SessionRecord): AgentCard => {
    const { role, roleKey, detail } = identity(record)
    const task = record.metadata.task ?? null
    const session = sessions[record.id]
    const lead = isLead(record)
    return {
      worktree: task,
      place: placeOf(task),
      working: !!session?.running && session.status?.agent?.state === 'working',
      ended: lead && !leadRunning(record) ? true : undefined,
      // An Auto run the lead started owns its worktree's workflow agents, not its plain terminals.
      led:
        !lead &&
        (launches.sessions.has(record.id) || (launches.tasks.has(task) && roleKey !== 'agent')),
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
  const jobSessions = new Set(allJobs.flatMap((job) => job.sessionId ?? []))
  const sessionCards = records
    .filter(
      (record) =>
        // The team's lead stays after its session ends while the team goes on, so its agents keep
        // their link; a finished or stopped team's ended lead leaves.
        (isLead(record) &&
          (leadRunning(record) || team?.state === 'running' || team?.state === 'paused')) ||
        (sessions[record.id]?.running &&
          !jobSessions.has(record.id) &&
          (project
            ? record.metadata.projectId === worktree.projectId && record.metadata.kind === 'agent'
            : relatedSession(record, worktree, sessions[record.id]?.generation, simple) &&
              (includeSharedPlanners || !foreignPlanner(record, sessions, simple)))),
    )
    .toSorted((a, b) => started(a) - started(b) || a.id.localeCompare(b.id))
    .map(sessionCard)
  const jobCards = jobs.map((job): AgentCard => {
    const record = workerSession(job, records as SessionRecord[], worktree.projectId)
    const known = record && identity(record)
    const task = record?.metadata.task ?? job.task ?? null
    const session = record && sessions[record.id]
    return {
      worktree: task,
      place: placeOf(task),
      working: !!session?.running && session.status?.agent?.state === 'working',
      led: true,
      id: `job:${job.id}`,
      sessionId: record?.id,
      record,
      job,
      row: workerStatus(job, sessions) === 'complete' ? 'finished' : 'worker',
      role: known?.role ?? (job.resultKind === 'task' ? ROLE_LABELS.task : ROLE_LABELS.subBuilder),
      roleKey: known?.roleKey ?? (job.resultKind === 'task' ? 'task' : 'subBuilder'),
      detail: known?.detail || job.terminal.name,
    }
  })
  return [
    ...sessionCards.filter((c) => c.row === 'lead'),
    ...jobCards,
    ...sessionCards.filter((c) => c.row !== 'lead'),
  ]
}

/** Finished or failed work the user can clear from the canvas; coordination keeps the record. */
export const agentDismissible = ({ job, row }: Pick<AgentCard, 'job' | 'row'>) =>
  !!job && (row === 'finished' || failedJob(job))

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
  { job, record }: Pick<AgentCard, 'job' | 'record'>,
  session: SessionState | undefined,
): string[] {
  const agent = session?.running ? session.status?.agent : undefined
  if (agent?.state === 'needsInput')
    return [
      firstLine(agent.message) ??
        firstLine(agent.questions?.[0]?.question) ??
        'Waiting for your input',
    ]
  if (job && failedJob(job)) return [firstLine(job.error) ?? 'Failed']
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

export const AGENT_CARD_WIDTH = 340
export const AGENT_CARD_HEIGHT = 140
/** Canvas kept clear around the cards; the top holds the floating tabs and team status. */
export const AGENT_CANVAS_INSET = { top: 96, side: 24, bottom: 32 }
/** Room left of a lane's cards for the spine its lines run down. */
export const AGENT_LANE_INDENT = 32
/** A lane's worktree label, above its first card. */
export const AGENT_LANE_LABEL_HEIGHT = 28
const GAP_X = 24
const GAP_Y = 64
const STACK_GAP = 24
const STAGES: ChatRoleKey[] = ['planner', 'builder', 'subBuilder', 'reviewer', 'merge', 'agent']

const stageOf = (card: AgentCard) => {
  if (card.row === 'finished') return STAGES.length
  const index = STAGES.indexOf(card.roleKey)
  return index === -1 ? STAGES.indexOf('agent') : index
}

/**
 * Each worktree's agents, in a lane of their own: the project folder's first, then the others in
 * the order they appear. A lane runs in workflow order, finished work last.
 */
function agentLanes(cards: readonly AgentCard[]) {
  const places = [
    ...new Set(
      cards
        .filter((card) => card.row !== 'lead')
        .toSorted((a, b) => Number(a.worktree !== null) - Number(b.worktree !== null))
        .map((card) => card.worktree),
    ),
  ]
  return places.map((place) =>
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
}

export interface AgentEdgeData extends Record<string, unknown> {
  /** Where the line turns down its lane, left of the cards. */
  spineX: number
  /** Where the lines enter this row's lanes from the trunk. */
  busY: number
  /** For wrapped lane rows: outer gutter where the trunk drops past earlier rows. */
  trunkX?: number
  /** Where the trunk turns out to `trunkX`, below the lead. */
  topBusY?: number
  /** Outline layout: the line drops straight down the spine shared by every lane. */
  drop?: boolean
  /** Its agent is working, so the line flows. */
  active: boolean
}

/**
 * The lead on top, and each worktree's agents in a lane beneath it, lanes side by side and wrapped
 * at `columns` per row. The lead's line to every agent whose work it started runs down its trunk,
 * along to the agent's lane (via an outer gutter for wrapped rows), down the lane's spine and into
 * the card's side, so lines never cross a card or join two lanes. With one lane per row the layout
 * is an outline instead: the lead shifts left over its lanes and they share one straight spine from
 * the lead, layered working over waiting over finished.
 */
export function agentLayout(cards: readonly AgentCard[], columns = Infinity) {
  const positions: { card: AgentCard; x: number; y: number }[] = []
  const lead = cards.find((card) => card.row === 'lead')
  const members = agentLanes(cards)
  const laneWidth = AGENT_LANE_INDENT + AGENT_CARD_WIDTH
  const step = Math.max(1, columns)
  const rows: AgentCard[][][] = []
  for (let start = 0; start < members.length; start += step) {
    rows.push(members.slice(start, start + step))
  }
  // One lane per row reads as an outline: the lead's left edge lines up with its lanes, so the
  // agents sit indented beneath it and one spine drops straight from the lead into each of them.
  const outline = rows.length > 0 && rows.every((row) => row.length === 1)
  if (lead) {
    positions.push({ card: lead, x: outline ? -laneWidth / 2 : -AGENT_CARD_WIDTH / 2, y: 0 })
  }
  const rowWidthOf = (count: number) => count * laneWidth + Math.max(0, count - 1) * GAP_X
  const maxRowWidth = rows.reduce((max, row) => Math.max(max, rowWidthOf(row.length)), 0)
  const topBusY = AGENT_CARD_HEIGHT + GAP_Y / 2
  // Wrapped rows route down an outer gutter left of the widest row so lines never cross a card.
  const trunkX = rows.length > 1 && !outline ? -maxRowWidth / 2 - AGENT_LANE_INDENT / 2 : undefined
  const lanes: AgentLane[] = []
  const laneEdges: { lane: AgentCard[]; spineX: number; busY: number; wrapped: boolean }[] = []
  let rowTop = lead ? AGENT_CARD_HEIGHT + GAP_Y : 0
  let height = lead ? AGENT_CARD_HEIGHT : 0
  rows.forEach((row, rowIndex) => {
    const rowWidth = rowWidthOf(row.length)
    const busY = rowTop - GAP_Y / 2
    let rowBottom = rowTop + AGENT_LANE_LABEL_HEIGHT
    row.forEach((lane, index) => {
      const x = index * (laneWidth + GAP_X) - rowWidth / 2
      const cardX = x + AGENT_LANE_INDENT
      let y = rowTop + AGENT_LANE_LABEL_HEIGHT
      for (const card of lane) {
        positions.push({ card, x: cardX, y })
        rowBottom = Math.max(rowBottom, y + AGENT_CARD_HEIGHT)
        y += AGENT_CARD_HEIGHT + STACK_GAP
      }
      lanes.push({ worktree: lane[0].worktree, place: lane[0].place, x: cardX, y: rowTop })
      laneEdges.push({
        lane,
        spineX: cardX - AGENT_LANE_INDENT / 2,
        busY,
        wrapped: rowIndex > 0,
      })
    })
    height = Math.max(height, rowBottom)
    rowTop = rowBottom + GAP_Y
  })
  const edges = lead
    ? laneEdges.flatMap(({ lane, spineX, busY, wrapped }) =>
        lane
          .filter((card) => card.led)
          .map((card) => ({
            id: `${lead.id}>${card.id}`,
            source: lead.id,
            target: card.id,
            type: 'agentTree' as const,
            // Where lines share a trunk, a flowing line draws over a waiting one, and a waiting
            // one over finished work.
            zIndex: card.working ? 2 : card.row === 'finished' ? 0 : 1,
            data: {
              spineX,
              busY,
              ...(wrapped && trunkX !== undefined ? { trunkX, topBusY } : {}),
              ...(outline ? { drop: true } : {}),
              active: !!card.working,
            } satisfies AgentEdgeData,
            // Each line takes its agent's role color; finished work fades like its card.
            // An ended lead's lines fade with its card.
            className: `agent-edge agent-edge-${card.roleKey}${card.row === 'finished' || lead.ended ? ' agent-edge-finished' : ''}`,
          })),
      )
    : []
  const minNodeX = positions.reduce((min, p) => Math.min(min, p.x), Infinity)
  const maxNodeX = positions.reduce((max, p) => Math.max(max, p.x + AGENT_CARD_WIDTH), -Infinity)
  const minEdgeX = edges.reduce(
    (min, edge) => Math.min(min, edge.data.spineX, edge.data.trunkX ?? Infinity),
    Infinity,
  )
  // Room `fitView` needs left of the leftmost node so lane spines and the outer trunk stay in view.
  const leftGutter =
    positions.length && Number.isFinite(minEdgeX) ? Math.max(0, minNodeX - minEdgeX) : 0
  return {
    positions,
    lanes,
    edges,
    leftGutter,
    width: positions.length ? maxNodeX - Math.min(minNodeX, minEdgeX) : 0,
    height,
  }
}

/** The lanes per row that shows cards largest in a canvas of this size, preferring fewer rows on a tie. */
export function agentColumns(
  cards: readonly AgentCard[],
  { width, height }: { width: number; height: number },
) {
  if (!width || !height) return Infinity
  const laneCount = Math.max(1, agentLanes(cards).length)
  const availableWidth = width - 2 * AGENT_CANVAS_INSET.side
  const availableHeight = height - AGENT_CANVAS_INSET.top - AGENT_CANVAS_INSET.bottom
  let best = 1
  let bestZoom = 0
  for (let columns = 1; columns <= laneCount; columns++) {
    const size = agentLayout(cards, columns)
    const zoom = Math.min(1, availableWidth / size.width, availableHeight / size.height)
    if (zoom >= bestZoom) {
      best = columns
      bestZoom = zoom
    }
  }
  return best
}

/**
 * The lead's line to a card: straight down, across (via an outer trunk for wrapped rows), down the
 * lane's spine and in, square turns. In an outline the spine starts under the lead, so every line
 * drops straight from the lead's bottom edge down the shared spine.
 */
export function agentTreePath(
  { x: sx, y: sy }: { x: number; y: number },
  { x: tx, y: ty }: { x: number; y: number },
  {
    spineX,
    busY,
    trunkX,
    topBusY,
    drop,
  }: Pick<AgentEdgeData, 'spineX' | 'busY' | 'trunkX' | 'topBusY' | 'drop'>,
) {
  if (drop) return `M ${spineX},${sy} V ${ty} H ${tx}`
  return trunkX !== undefined && topBusY !== undefined
    ? `M ${sx},${sy} V ${topBusY} H ${trunkX} V ${busY} H ${spineX} V ${ty} H ${tx}`
    : `M ${sx},${sy} V ${busY} H ${spineX} V ${ty} H ${tx}`
}
