import { terminalStatus } from './display'
import type { TaskWorkspace, FlowNode } from '../store'
import { chatRoleKey, ROLE_LABELS } from './chatIdentity'
import { sessionRole } from './sessionList'
import { taskRuns, type useChatTeams } from './chatTeams'
import {
  MAP_SCOPE,
  parseSessionId,
  TASK_ROOT_SCOPE,
  showsInBuild,
  sessionId,
  type RuntimeTerminal,
  type SessionRecord,
  type SessionState,
  type TerminalSpec,
} from '../types'

export interface TaskTerminal {
  componentId: string
  /** The map component's name; absent when no component on the map owns the terminal. */
  label?: string
  terminal: TerminalSpec
  sid: string
  retained?: boolean
}
/**
 * A task's terminals: its own root terminals, the saved component terminals added to it, then
 * any other session running in its worktree (started by an environment, validation, a stack, an
 * extension or an agent, or no longer on the map) so nothing it runs is out of sight. Detection
 * agents (`MAP_SCOPE`) belong to the project and show in every worktree. Exited sessions stay
 * while `kept` lists them, so a failure's output doesn't vanish.
 */
export function taskTerminals(
  workspace: Pick<TaskWorkspace, 'rootTerminals' | 'componentTerminals'>,
  nodes: FlowNode[],
  runtimes: Record<string, RuntimeTerminal>,
  projectId: string,
  task: string | null,
  sessions: Record<string, SessionState> = {},
  kept: readonly string[] = [],
): TaskTerminal[] {
  const listed = (sid: string) =>
    !!sessions[sid]?.running || (kept.includes(sid) && !!sessions[sid])
  const component = (node: FlowNode, terminal: TerminalSpec): TaskTerminal => ({
    componentId: node.id,
    label: node.data.name,
    terminal,
    sid: sessionId(node.id, terminal.id, task, projectId),
  })
  const entries: TaskTerminal[] = [
    ...workspace.rootTerminals.map((terminal) => ({
      componentId: TASK_ROOT_SCOPE,
      terminal,
      sid: sessionId(TASK_ROOT_SCOPE, terminal.id, task, projectId),
    })),
    ...workspace.componentTerminals.flatMap(({ componentId, terminalId }) => {
      const node = nodes.find((n) => n.id === componentId)
      const terminal = node?.data.terminals.find((t) => t.id === terminalId)
      return node && terminal ? [component(node, terminal)] : []
    }),
  ]
  for (const node of nodes)
    for (const terminal of node.data.terminals) {
      const entry = component(node, terminal)
      if (listed(entry.sid) && !entries.some((e) => e.sid === entry.sid)) entries.push(entry)
    }
  for (const [sid, runtime] of Object.entries(runtimes)) {
    if (
      !showsInBuild(runtime.componentId) ||
      !listed(sid) ||
      runtime.projectId !== projectId ||
      // Dependency and run & test detection belong to the project, whatever the worktree.
      ((runtime.taskId ?? null) !== task && runtime.componentId !== MAP_SCOPE) ||
      entries.some((e) => e.sid === sid)
    )
      continue
    entries.push(retainedTerminal(sid, runtime, nodes))
  }
  return entries
}
/** A session the map no longer names, shown with what its record says it ran. */
export function retainedTerminal(
  sid: string,
  runtime: RuntimeTerminal,
  nodes: FlowNode[],
): TaskTerminal {
  return {
    componentId: runtime.componentId,
    label: nodes.find((n) => n.id === runtime.componentId)?.data.name,
    terminal: runtime.terminal,
    sid,
    retained: true,
  }
}
/** Live and finished Build tiles share Chat's launch and job identity, keeping detection and extension labels. */
export function tileLabel(
  { sid, componentId, label, terminal }: TaskTerminal,
  record?: SessionRecord,
  coordination?: ReturnType<typeof useChatTeams.getState>,
) {
  if (terminal.kind !== 'agent') return label
  const projectId = record?.metadata.projectId ?? parseSessionId(sid).projectId
  const session = record ?? {
    id: sid,
    metadata: { projectId, componentId, kind: terminal.kind, terminalId: terminal.id },
  }
  const key = chatRoleKey(
    session,
    coordination?.teams[projectId],
    coordination && taskRuns(projectId, coordination),
  )
  const role =
    key === 'agent' && record?.spec?.purpose !== 'chat'
      ? sessionRole(session.metadata).role
      : ROLE_LABELS[key]
  return label ? `${role} · ${label}` : role
}

export function finished(session?: SessionState) {
  return !!session && !session.running && !session.disconnected
}

export function foldsTile(
  { sid, terminal }: Pick<TaskTerminal, 'sid' | 'terminal'>,
  session: SessionState | undefined,
  active: string | null,
  maximized: string | null,
  pins: Record<string, string>,
  expanded: readonly string[],
  collapsed: readonly string[] = [],
) {
  return (
    finished(session) &&
    sid !== active &&
    sid !== maximized &&
    !(sid in pins) &&
    !expanded.includes(sid) &&
    (collapsed.includes(sid) || !terminalStatus(terminal.kind, session).unseenSince)
  )
}
