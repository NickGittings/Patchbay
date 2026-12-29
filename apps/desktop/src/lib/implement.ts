import { requireDeviceAuth } from './providerAuth'
import { useStore } from '../store'
import {
  BUILTIN_SOURCE,
  TASK_ROOT_SCOPE,
  sessionId,
  type DeviceManifest,
  type TerminalSpec,
} from '../types'
import { startTerminal } from './sessions'
import { sessionProtection } from './sessionProtection'

/** A blank command, typed in the terminal's own editor. */
export const CUSTOM: DeviceManifest = {
  id: 'custom',
  name: 'Custom terminal',
  kind: 'task',
  command: '',
  category: 'terminal',
  source: BUILTIN_SOURCE,
}

/** What the Add terminal dialog adds: a preset (`null` for a custom command) or a saved terminal. */
export type TaskTerminalChoice =
  { kind: 'device'; device: DeviceManifest | null } | { kind: 'saved'; terminalId: string }

/** A terminal already running this preset, so adding it again reuses that one. */
export function matching(
  terminals: TerminalSpec[],
  device: Pick<TerminalSpec, 'command' | 'kind' | 'adapter'> & { id?: string; device?: string },
) {
  // A preset's id first: an edited preset no longer matches the command a terminal stored.
  const id = device.device ?? device.id
  return (
    (id ? terminals.find((t) => t.device === id && t.kind === device.kind) : undefined) ??
    terminals.find(
      (t) =>
        t.kind === device.kind &&
        t.command.trim() === device.command.trim() &&
        (t.adapter ?? null) === (device.adapter ?? null),
    )
  )
}

/**
 * The preset named for a new copy beside terminals already using its name: "Claude", then
 * "Claude 2", "Claude 3", so parallel agents tell apart in their tiles. The preset link stays.
 */
export function nextCopy(device: DeviceManifest, terminals: TerminalSpec[]): DeviceManifest {
  const names = new Set(terminals.map((t) => t.name))
  if (!names.has(device.name)) return device
  let n = 2
  while (names.has(`${device.name} ${n}`)) n++
  return { ...device, name: `${device.name} ${n}` }
}

/**
 * A saved copy of this agent on the component that this task isn't showing and isn't running, so
 * adding the agent again reuses it instead of saving one more copy to the map for every worktree.
 * Finished copies still in Build keep their conversation until dismissed or discarded.
 */
function idleCopy(componentId: string, device: DeviceManifest) {
  const s = useStore.getState()
  const terminals = s.nodes.find((n) => n.id === componentId)?.data.terminals ?? []
  return terminals.find((t) => {
    const sid = sessionId(componentId, t.id, s.activeTask)
    const session = s.sessions[sid]
    if (!matching([t], device) || session?.running || s.revealed?.sid === sid) return false
    const record = s.sessionRecords?.find((r) => r.id === sid)
    if (record && sessionProtection(record)) return false
    // Shown in this task as an added or kept tile (including folded finished ones): not idle.
    return (
      !s.componentTerminals.some((a) => a.componentId === componentId && a.terminalId === t.id) &&
      !s.keptTerminals.includes(sid)
    )
  })
}

function focus(componentId: string, terminalId: string, task: string | null) {
  const s = useStore.getState()
  if (task !== s.activeTask) return
  s.setMaximizedTerminal(null)
  s.setActiveSession(sessionId(componentId, terminalId, task))
  s.showBuildTab(sessionId(componentId, terminalId, task))
}

/** One implementation agent coordinates the task's complete selected scope. */
export async function startTaskAgent(
  device: DeviceManifest,
  task = useStore.getState().activeTask,
) {
  const s = useStore.getState()
  const match = matching(s.rootTerminals, device)
  if (!match || !s.sessions[sessionId(TASK_ROOT_SCOPE, match.id, task)]?.running)
    await requireDeviceAuth(device, s.project?.id, task)
  if (
    useStore.getState().project?.id !== s.project?.id ||
    useStore.getState().activeTask !== s.activeTask
  )
    throw new Error('The worktree changed. Click Start again in the worktree you want.')
  const terminalId = match?.id ?? s.addRootTerminal(device)
  focus(TASK_ROOT_SCOPE, terminalId, task)
  return startTerminal(TASK_ROOT_SCOPE, terminalId, task)
}

/**
 * Adds a terminal to the active task at the worktree root or in a component. Presets added to a
 * component are saved on the map, reusing a matching one; an agent reuses a saved copy that's idle
 * and not in this task, else saves another numbered copy. Agents start, other terminals wait.
 */
export async function addTaskTerminal(target: string, choice: TaskTerminalChoice) {
  const s = useStore.getState()
  const device = choice.kind === 'device' ? choice.device : null
  // Adding an agent always adds one more, so several copies of a preset can work side by side;
  // Start agent elsewhere (startTaskAgent) still reuses the one already there.
  const agent = device?.kind === 'agent'
  if (target === TASK_ROOT_SCOPE) {
    if (choice.kind === 'saved') return
    if (device) await requireDeviceAuth(device, s.project?.id, s.activeTask)
    if (
      useStore.getState().project?.id !== s.project?.id ||
      useStore.getState().activeTask !== s.activeTask
    )
      throw new Error('The worktree changed. Your terminal selection was kept.')
    const current = useStore.getState()
    const terminalId = current.addRootTerminal(
      device && agent ? nextCopy(device, current.rootTerminals) : (device ?? CUSTOM),
    )
    if (!agent) return
    focus(TASK_ROOT_SCOPE, terminalId, current.activeTask)
    return startTerminal(TASK_ROOT_SCOPE, terminalId, current.activeTask)
  }
  const node = s.nodes.find((n) => n.id === target)
  if (!node) return
  const preset =
    device ??
    (choice.kind === 'saved'
      ? node.data.terminals.find((t) => t.id === choice.terminalId)
      : undefined)
  if (preset) {
    const match = agent ? undefined : matching(node.data.terminals, preset)
    if (!match || !s.sessions[sessionId(target, match.id, s.activeTask)]?.running)
      await requireDeviceAuth(preset, s.project?.id, s.activeTask, target)
  }
  if (
    useStore.getState().project?.id !== s.project?.id ||
    useStore.getState().activeTask !== s.activeTask
  )
    throw new Error('The worktree changed. Your terminal selection was kept.')
  // Names and idle copies come from the map as it is now, after the auth wait: two quick adds
  // must not both pick "Claude 2".
  const terminals = useStore.getState().nodes.find((n) => n.id === target)?.data.terminals ?? []
  const terminalId =
    choice.kind === 'saved'
      ? choice.terminalId
      : agent && device
        ? (idleCopy(target, device)?.id ??
          s.addTerminal(target, nextCopy(device, terminals), false))
        : ((device && matching(node.data.terminals, device)?.id) ??
          s.addTerminal(target, device, false))
  s.addTaskComponentTerminal(target, terminalId)
  if (device?.kind !== 'agent') return
  const task = s.activeTask
  focus(target, terminalId, task)
  return startTerminal(target, terminalId, task)
}
