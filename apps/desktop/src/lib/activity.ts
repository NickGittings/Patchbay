import {
  MAP_SCOPE,
  MERGE_SCOPE,
  PLAN_SCOPE,
  REVIEW_SCOPE,
  TASK_ROOT_SCOPE,
  type Activity,
  type ActivityKind,
  type Component,
  type PlanStep,
  type SessionRecord,
  type SessionState,
  type Task,
  type TurnProgress,
} from '../types'
import { hydrateJournal } from './journal'
export const hydrateActivity = hydrateJournal('activity', 50)
/**
 * Commands and patch bodies are never file paths. Only known single-file tool targets link (core
 * names Codex's `read_file`/`write_file`/`edit_file` Read/Write/Edit, and `apply_patch` Edit with
 * the one file its headers name, `agent_hooks::patched_file`). The raw Codex names stay accepted:
 * an installed hook reporter is only replaced on reinstall, so older ones still send them.
 */
const WRITES = ['Edit', 'Write', 'MultiEdit', 'write_file', 'edit_file']
export const fileActivity = (activity: Activity) =>
  activity.fileTarget === true &&
  ['Read', 'read_file', ...WRITES].includes(activity.tool) &&
  !!activity.target
/** File activity that changes the file, which alone marks the map and file tree: reading a file isn't working on it. */
export const writeActivity = (activity: Activity) =>
  fileActivity(activity) && WRITES.includes(activity.tool)
const absolute = (path: string) => path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
export function normalizedPath(path: string) {
  const parts: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '.' || !part) continue
    if (part === '..') {
      if (parts.length && parts.at(-1) !== '..') parts.pop()
      else if (!absolute(path)) parts.push(part)
    } else parts.push(part)
  }
  return (path.startsWith('/') ? '/' : '') + parts.join('/')
}
const inside = (file: string, dir: string) =>
  file === dir || file.startsWith(`${dir.replace(/\/$/, '')}/`)

/**
 * `file` relative to `base`, both normalized and absolute, with `../` for files outside it as
 * project paths name external components (`../billing/…`); another drive stays absolute.
 */
function relativeTo(file: string, base: string) {
  if (inside(file, base)) return file.slice(base.replace(/\/$/, '').length + 1)
  const from = base.split('/').filter(Boolean)
  const to = file.split('/').filter(Boolean)
  let common = 0
  while (common < from.length && common < to.length && from[common] === to[common]) common++
  if (!common && !(file.startsWith('/') && base.startsWith('/'))) return file
  return [...Array<string>(from.length - common).fill('..'), ...to.slice(common)].join('/')
}

/** Component roots in `worktree`, longest first, normalized once for many activities. */
export interface ActivityRoots {
  worktree: string
  components: { id: string; root: string }[]
}
export function activityRoots(
  components: readonly Pick<Component, 'id' | 'path'>[],
  worktree: string,
): ActivityRoots {
  // Relative component roots follow this session's worktree, not the project's original folder.
  return {
    worktree: normalizedPath(worktree),
    components: components
      .map((c) => ({
        id: c.id,
        root: normalizedPath(absolute(c.path) ? c.path : `${worktree}/${c.path}`),
      }))
      .sort((a, b) => b.root.length - a.root.length),
  }
}

/** The component and root-relative path of a file activity, as change lists name them. */
export function activityFile(
  activity: Activity,
  record: SessionRecord,
  components: readonly Pick<Component, 'id' | 'path'>[] | ActivityRoots,
  worktree: string,
) {
  if (!fileActivity(activity) || !activity.target) return undefined
  const roots = 'worktree' in components ? components : activityRoots(components, worktree)
  const cwd = record.spec.cwd
  const file = normalizedPath(
    absolute(activity.target) ? activity.target : `${cwd}/${activity.target}`,
  )
  // Patchbay's plans and findings, and Git's own files, under a `.git` folder aren't work on the
  // component that contains it.
  if (file.split('/').includes('.git')) return undefined
  const owner = roots.components.find((c) => inside(file, c.root))
  if (owner) return { componentId: owner.id, path: relativeTo(file, roots.worktree) }
  if (inside(file, roots.worktree))
    return { componentId: '@project', path: relativeTo(file, roots.worktree) }
  return undefined
}
/**
 * The newest write reported by hooks, resolved in the worktree's change-list coordinates, with its
 * time. With `listed`, only a file still in that change list counts: a write since committed or
 * reverted, or outside the change list, never names a file the list can't show.
 */
export function newestWrite(
  record: SessionRecord,
  session: Pick<SessionState, 'activity'> | undefined,
  components: readonly Pick<Component, 'id' | 'path'>[],
  worktree: string,
  listed?: readonly { componentId: string; path: string }[],
) {
  const writes = session?.activity
    ?.filter(writeActivity)
    .toSorted((a, b) => b.atMs - a.atMs || b.sequence - a.sequence)
  if (!writes?.length) return undefined
  const roots = activityRoots(components, worktree)
  for (const activity of writes) {
    const file = activityFile(activity, record, roots, worktree)
    if (!file) continue
    const match = listed
      ? listed.find((l) => l.componentId === file.componentId && l.path === file.path)
      : file
    if (match) return { file: match, atMs: activity.atMs }
  }
  return undefined
}
/** Which role agent a session is, for the map's chips; `null` for scopes that don't work on files. */
export type AgentRole = 'plan' | 'build' | 'fix' | 'review' | 'merge'
export function agentRole(record: SessionRecord): AgentRole | null {
  const scope = record.metadata.componentId
  if (scope === PLAN_SCOPE) return 'plan'
  if (scope === REVIEW_SCOPE) return 'review'
  if (scope === MERGE_SCOPE) return 'merge'
  if (scope === TASK_ROOT_SCOPE) return record.metadata.branch ? 'fix' : 'build'
  if (scope === MAP_SCOPE) return null
  return 'build'
}

/** Files one session wrote in a component: `live` while its newest is under ten seconds old. */
export interface RoleActivity {
  role: AgentRole
  sessionId: string
  /** The session's scope, for `revealTerminal`. */
  scope: string
  lastMs: number
  live: boolean
  paths: string[]
}

export const LIVE_MS = 10000

/** Accepted file writes in the selected worktree, per component and session. */
function* worktreeActivity(
  records: readonly SessionRecord[],
  sessions: Record<string, SessionState>,
  projectId: string,
  task: string | null,
  worktree: string,
  components: readonly Pick<Component, 'id' | 'path'>[] | ActivityRoots,
  now: number,
) {
  const roots = 'worktree' in components ? components : activityRoots(components, worktree)
  for (const record of records) {
    if (
      record.metadata.projectId !== projectId ||
      (record.spec.cwd !== worktree && (record.metadata.task ?? null) !== task)
    )
      continue
    if (record.metadata.componentId === PLAN_SCOPE && record.spec.cwd !== worktree) continue
    for (const activity of sessions[record.id]?.activity ?? []) {
      if (activity.atMs > now || !writeActivity(activity)) continue
      const file = activityFile(activity, record, roots, worktree)
      if (file) yield { record, activity, file }
    }
  }
}

/** Role agents' file writes per component, newest session first. */
export function componentActivity(...args: Parameters<typeof worktreeActivity>) {
  const now = args[6]
  const byComponent = new Map<string, Map<string, RoleActivity>>()
  for (const { record, activity, file } of worktreeActivity(...args)) {
    const role = agentRole(record)
    if (!role) continue
    const entries = byComponent.get(file.componentId) ?? new Map<string, RoleActivity>()
    byComponent.set(file.componentId, entries)
    const entry = entries.get(record.id) ?? {
      role,
      sessionId: record.id,
      scope: record.metadata.componentId,
      lastMs: 0,
      live: false,
      paths: [],
    }
    entries.set(record.id, entry)
    entry.lastMs = Math.max(entry.lastMs, activity.atMs)
    entry.live = now - entry.lastMs <= LIVE_MS
    if (!entry.paths.includes(file.path)) entry.paths.push(file.path)
  }
  return new Map(
    [...byComponent].map(([id, entries]) => [
      id,
      [...entries.values()].sort((a, b) => b.lastMs - a.lastMs),
    ]),
  )
}

/** Components of `componentActivity` a role agent touched in the last ten seconds, sorted. */
export function liveComponents(found: ReadonlyMap<string, readonly RoleActivity[]>) {
  return [...found]
    .filter(([, entries]) => entries.some((e) => e.live))
    .map(([id]) => id)
    .sort()
}

/** Review/merge/planner scopes run at a worktree root; component sessions also retain that root. */
export function activityRoot(record: SessionRecord, tasks: readonly Task[], fallback: string) {
  if ([PLAN_SCOPE, REVIEW_SCOPE, MERGE_SCOPE].includes(record.metadata.componentId))
    return record.spec.cwd
  return (
    tasks.find((task) => task.id === record.metadata.task)?.worktree ??
    record.metadata.projectRoot ??
    fallback
  )
}

const VERBS: Record<string, string> = {
  Bash: 'Running',
  Read: 'Reading',
  read_file: 'Reading',
  Edit: 'Editing',
  MultiEdit: 'Editing',
  edit_file: 'Editing',
  Write: 'Writing',
  write_file: 'Writing',
  Grep: 'Searching',
  Glob: 'Finding',
  WebFetch: 'Fetching',
  WebSearch: 'Searching the web for',
}
/**
 * One tool step as Chat shows it: a verb and what it acts on, with files named relative to the
 * agent's folder. A tool without a known verb or a target keeps its own name.
 */
export function activityLabel(activity: Activity, cwd?: string) {
  const verb = VERBS[activity.tool]
  const target = activityTarget(activity, cwd)
  if (!target) return verb ? `${verb}…` : activity.tool
  return `${verb ?? activity.tool} ${target}`
}
/** What a step acts on as Chat names it: files relative to the agent's folder, else as reported. */
function activityTarget(activity: Activity, cwd?: string) {
  let target = activity.target?.trim() ?? ''
  if (target && activity.fileTarget && cwd && absolute(target)) {
    const file = normalizedPath(target)
    const base = normalizedPath(cwd)
    if (inside(file, base) && file !== base) target = relativeTo(file, base)
  }
  return target
}
/**
 * The steps of the turn a session is working on, oldest first: those reported under its current
 * turn, or every retained step when the provider names no turn.
 */
export function turnSteps(session: Pick<SessionState, 'activity' | 'status'> | undefined) {
  const turn = session?.status?.agent?.turnId
  return (session?.activity ?? [])
    .filter((a) => !turn || !a.turn || a.turn === turn)
    .toSorted((a, b) => a.sequence - b.sequence)
}
/**
 * The steps and duration of the turn a saved reply ended, from the session's retained window: the
 * reply's turn comes from `replies` of the same generation, so a reply the window has dropped, a
 * run since replaced, or a provider that names no turn shows no steps. The duration runs from
 * the earlier of the prompt that started the turn and its first step.
 */
export function replyTurn(
  session: Pick<SessionState, 'activity' | 'replies' | 'generation'> | undefined,
  reply: { generation: number; sequence: number; atMs: number },
  promptAtMs?: number,
): { steps: Activity[]; durationMs?: number; turn?: string | null } {
  const turn =
    session?.generation === reply.generation
      ? session.replies?.find((r) => r.sequence === reply.sequence)?.turn
      : undefined
  const steps = turn
    ? (session?.activity ?? [])
        .filter((a) => a.turn === turn)
        .toSorted((a, b) => a.sequence - b.sequence)
    : []
  const starts = [promptAtMs, steps[0]?.atMs].filter(
    (ms): ms is number => ms !== undefined && ms <= reply.atMs,
  )
  return {
    steps,
    turn,
    durationMs: starts.length ? reply.atMs - Math.min(...starts) : undefined,
  }
}

/** A turn's length: "42s", "3m 12s", "1h 4m". */
export function turnLength(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`
  const m = Math.floor(s / 60)
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`
}

/**
 * When the running turn began: the earlier of the prompt that started it and its first retained
 * step. The agent's state time is only a fallback, since answering a permission request resets it.
 */
export function turnStartMs(
  promptAtMs: number | undefined,
  steps: readonly Activity[],
  stateSinceMs: number,
) {
  const starts = [promptAtMs, steps[0]?.atMs].filter((ms): ms is number => ms !== undefined)
  return starts.length ? Math.min(...starts) : stateSinceMs
}

/** Turns whose progress a run keeps, as core does (`status::PROGRESS_TURNS`). */
export const PROGRESS_TURNS = 20
/** Every progress field's tool kinds, in display order. */
export const ACTIVITY_KINDS: readonly ActivityKind[] = [
  'explore',
  'edit',
  'command',
  'task',
  'other',
]

const KINDS: Record<string, ActivityKind> = {
  Read: 'explore',
  Grep: 'explore',
  Glob: 'explore',
  LS: 'explore',
  WebFetch: 'explore',
  WebSearch: 'explore',
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Bash: 'command',
  Task: 'task',
  Agent: 'task',
}
/**
 * A step's kind: core's (`status::ActivityKind`), else its tool classified the same way. Keep
 * `KINDS` in step with `ActivityKind::of`; hooks already rename Codex/Gemini file tools.
 */
export const activityKind = (activity: Activity): ActivityKind =>
  activity.kind ?? KINDS[activity.tool] ?? 'other'

const progressTotal = (p: TurnProgress) =>
  ACTIVITY_KINDS.reduce((sum, kind) => sum + (p.counts?.[kind] ?? 0), 0) + (p.failed ?? 0)

/**
 * Merge a snapshot's progress with what this window holds of the same run, by turn. Every change
 * of an entry adds a step or a failure, so the entry with the larger total is the newer; ties
 * take the incoming one. A newer run's progress replaces the older run's, and only the newest
 * `PROGRESS_TURNS` turns stay.
 */
export function hydrateProgress(
  previous: SessionState | undefined,
  generation: number,
  incoming: readonly TurnProgress[] = [],
): TurnProgress[] {
  if (previous?.generation !== undefined && previous.generation > generation)
    return previous.progress ?? []
  const live = previous?.generation === generation ? (previous.progress ?? []) : []
  const merged = incoming.map((entry) => {
    const known = live.find((p) => p.turn === entry.turn)
    return known && progressTotal(known) > progressTotal(entry) ? known : entry
  })
  // Keep turns oldest first, so the cap drops the oldest: a live-only turn goes where it stood
  // among the shared ones, and every live turn is newer than a snapshot that shares none.
  const shared = new Set(incoming.map((p) => p.turn))
  const firstShared = live.findIndex((p) => shared.has(p.turn))
  let front = 0
  live.forEach((entry, i) => {
    if (shared.has(entry.turn)) return
    if (firstShared === -1) merged.push(entry)
    else if (i < firstShared) merged.splice(front++, 0, entry)
    else merged.splice(merged.findIndex((p) => p.turn === live[i - 1].turn) + 1, 0, entry)
  })
  return merged.slice(-PROGRESS_TURNS)
}

/**
 * Add one live `progress` event: it replaces its turn's entry unless that one is ahead, or
 * becomes the newest turn. A newer run starts over; an older run's event changes nothing.
 */
export function addProgress(
  previous: SessionState | undefined,
  generation: number,
  entry: TurnProgress,
): TurnProgress[] {
  if (previous?.generation !== undefined && previous.generation > generation)
    return previous.progress ?? []
  const merged = previous?.generation === generation ? [...(previous.progress ?? [])] : []
  const index = merged.findIndex((p) => p.turn === entry.turn)
  if (index === -1) merged.push(entry)
  else if (progressTotal(entry) >= progressTotal(merged[index])) merged[index] = entry
  return merged.slice(-PROGRESS_TURNS)
}

/** A turn's progress from the session's retained window, as `replyTurn` finds a reply's turn. */
export function turnProgress(
  session: Pick<SessionState, 'progress'> | undefined,
  turn: string | null | undefined,
): TurnProgress | undefined {
  // Core keeps progress only for identified turns; a turnless reply shows just its duration.
  if (turn == null) return undefined
  return session?.progress?.findLast((p) => p.turn === turn)
}

/** Explore steps split further, so reads, searches and fetches read as what they were. */
type RowGroup =
  'read' | 'search' | 'fetch' | 'edit' | 'command' | 'task' | 'plan' | `other:${string}`
const PLAN_TOOLS = ['TodoWrite', 'update_plan']
function rowGroup(activity: Activity): RowGroup {
  const kind = activityKind(activity)
  if (kind === 'explore') {
    if (['Grep', 'Glob', 'WebSearch'].includes(activity.tool)) return 'search'
    if (activity.tool === 'WebFetch') return 'fetch'
    return 'read'
  }
  if (kind === 'other')
    return PLAN_TOOLS.includes(activity.tool) ? 'plan' : `other:${activity.tool}`
  return kind
}

/** Past and present verbs, and the noun counting several items, per group. */
const ROW_WORDS: Record<string, { done: string; running: string; noun?: [string, string] }> = {
  read: { done: 'Explored', running: 'Reading', noun: ['file', 'files'] },
  search: { done: 'Searched', running: 'Searching', noun: ['pattern', 'patterns'] },
  fetch: { done: 'Fetched', running: 'Fetching', noun: ['page', 'pages'] },
  edit: { done: 'Edited', running: 'Editing', noun: ['file', 'files'] },
  command: { done: 'Ran', running: 'Running', noun: ['command', 'commands'] },
  task: { done: 'Ran', running: 'Running', noun: ['task', 'tasks'] },
  plan: { done: 'Updated the plan', running: 'Updating the plan' },
}

/** Consecutive steps of one kind as Chat shows them: "Explored 6 files (a, b, +4)". */
export interface ActionRow {
  kind: ActivityKind
  label: string
  /** Every item the row names, for its tooltip. */
  items: string[]
  steps: Activity[]
  /** The step in progress: only the last row of a working turn. */
  running: boolean
}

/** Items a row names before folding the rest into "+k". */
const ROW_ITEMS = 2

/**
 * A turn's steps, oldest first, merged into rows of consecutive steps of the same kind. Files are
 * named relative to `cwd`, and counted once each; commands, searches and tasks count every run.
 * While `working`, the last row is the step in progress ("Running", "Reading", ...).
 */
export function actionRows(
  steps: readonly Activity[],
  cwd: string | undefined,
  { working = false }: { working?: boolean } = {},
): ActionRow[] {
  const groups: { group: RowGroup; steps: Activity[] }[] = []
  for (const step of steps) {
    const group = rowGroup(step)
    const last = groups.at(-1)
    if (last?.group === group) last.steps.push(step)
    else groups.push({ group, steps: [step] })
  }
  return groups.map(({ group, steps }, index) => {
    const running = working && index === groups.length - 1
    const targets = steps.map((s) => activityTarget(s, cwd)).filter(Boolean)
    const items = [...new Set(targets)]
    const files = group === 'read' || group === 'edit'
    const count = files ? items.length : steps.length
    const words = ROW_WORDS[group]
    let verb: string
    let counted = ''
    if (words) {
      verb = running ? words.running : words.done
      if (words.noun && count > 1) counted = ` ${count} ${words.noun[1]}`
      else if (group === 'task' && !items.length) counted = ' a task'
    } else {
      const tool = steps[0].tool
      verb = running ? `Using ${tool}` : `Used ${tool}`
      if (steps.length > 1) counted = ` ${steps.length} times`
    }
    const shown = items.slice(0, ROW_ITEMS)
    const more = items.length - shown.length
    const list =
      group === 'plan' || !shown.length ? '' : ` (${shown.join(', ')}${more ? `, +${more}` : ''})`
    return {
      kind: activityKind(steps[0]),
      label: `${verb}${counted}${list}`,
      items,
      steps,
      running,
    }
  })
}

/** Rows kept at each end of a long turn. */
const CONDENSED_ENDS = 3
const COUNT_NOUNS: Record<ActivityKind, [string, string]> = {
  explore: ['read', 'reads'],
  edit: ['edit', 'edits'],
  command: ['command', 'commands'],
  task: ['task', 'tasks'],
  other: ['other step', 'other steps'],
}

/** A long turn's rows with its middle folded into one summary row. */
export interface CondensedRows {
  head: ActionRow[]
  /** "… 159 more actions (95 reads, 39 edits, 24 commands, 1 task: 5 failed)", if any. */
  middle?: { label: string; rows: ActionRow[]; hidden: number; earlier: boolean }
  tail: ActionRow[]
}

const zeroCounts = (): Record<ActivityKind, number> => ({
  explore: 0,
  edit: 0,
  command: 0,
  task: 0,
  other: 0,
})

/**
 * Keep a turn's first and last rows and fold the middle into a count by kind. With `progress`,
 * the counts are the turn's (which core never caps) minus the steps the shown rows hold, so
 * steps older than the retained window still count; its failures are named too.
 */
export function condensedRows(
  rows: readonly ActionRow[],
  progress?: Pick<TurnProgress, 'counts' | 'failed'>,
): CondensedRows {
  const long = rows.length > CONDENSED_ENDS * 2
  const head = rows.slice(0, CONDENSED_ENDS)
  const tail = rows.slice(CONDENSED_ENDS).slice(long ? -CONDENSED_ENDS : undefined)
  const folded = long ? rows.slice(CONDENSED_ENDS, -CONDENSED_ENDS) : []
  const counts = zeroCounts()
  if (progress) {
    for (const kind of ACTIVITY_KINDS) counts[kind] = progress.counts?.[kind] ?? 0
    for (const row of [...head, ...tail]) for (const step of row.steps) counts[activityKind(step)]--
  } else {
    for (const row of folded) for (const step of row.steps) counts[activityKind(step)]++
  }
  const parts = ACTIVITY_KINDS.filter((kind) => counts[kind] > 0).map(
    (kind) => `${counts[kind]} ${COUNT_NOUNS[kind][counts[kind] === 1 ? 0 : 1]}`,
  )
  const hidden = ACTIVITY_KINDS.reduce((sum, kind) => sum + Math.max(0, counts[kind]), 0)
  const failed = progress?.failed ?? 0
  if (!hidden && !failed) return { head, tail }
  const detail = `${parts.join(', ')}${failed ? `${parts.length ? ': ' : ''}${failed} failed` : ''}`
  // A short turn folds no rows, so every hidden step predates the retained window: say so and
  // show it before the rows rather than between them.
  const earlier = !long && hidden > 0
  const noun = hidden === 1 ? 'action' : 'actions'
  const label = hidden
    ? `\u2026 ${hidden} ${earlier ? 'earlier' : 'more'} ${noun} (${detail})`
    : `${failed} failed`
  return { head, middle: { label, rows: folded, hidden, earlier }, tail }
}

/** The most recent non-empty plan reported in a session's retained turns. */
export function latestPlan(
  session: Pick<SessionState, 'progress'> | undefined,
): PlanStep[] | undefined {
  return session?.progress?.findLast((p) => p.plan?.length)?.plan ?? undefined
}

const PLAN_STEP_STATUS_LABELS: Record<PlanStep['status'], string> = {
  pending: 'Pending',
  inProgress: 'In progress',
  completed: 'Completed',
}

/** Accessible status word for a plan step's state, used as visually hidden text beside its marker. */
export function planStepStatusLabel(status: PlanStep['status']): string {
  return PLAN_STEP_STATUS_LABELS[status]
}

/** A plan's progress: "4 of 6 steps", and the step in progress as it reads while running. */
export function planSummary(plan: readonly PlanStep[] | null | undefined) {
  if (!plan?.length) return undefined
  const done = plan.filter((s) => s.status === 'completed').length
  const step = plan.find((s) => s.status === 'inProgress')
  const noun = plan.length === 1 ? 'step' : 'steps'
  return {
    done,
    total: plan.length,
    label: `${done} of ${plan.length} ${noun}`,
    current: step ? step.active || step.text : undefined,
  }
}
