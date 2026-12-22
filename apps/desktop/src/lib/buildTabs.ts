import { TASK_ROOT_SCOPE, parseSessionId, type RuntimeTerminal, type TerminalSpec } from '../types'
import { SERVE_IDS } from './stack'
import {
  CHECK_IDS,
  commandWords,
  program,
  readPart,
  simpleCommands,
  type ComponentLike,
} from './validators'

export type BuildTab = 'agents' | 'stack' | 'tests' | 'shell' | 'all'

/** Build's tabs in display order, and what an empty one says. */
export const BUILD_TABS: { id: BuildTab; label: string; title: string; empty: string }[] = [
  {
    id: 'agents',
    label: 'Agents',
    title: 'No agents in this task',
    empty: 'Agents you start or hand a plan to show here. Use + above to start one.',
  },
  {
    id: 'stack',
    label: 'Stack',
    title: 'No stack terminals running',
    empty: 'Development servers and watchers show here.',
  },
  {
    id: 'tests',
    label: 'Tests',
    title: 'No tests running',
    empty: 'Test runs and validation checks show here.',
  },
  {
    id: 'shell',
    label: 'Shell',
    title: 'No shells in this task',
    empty: 'Shells and one-off commands show here. Use + above to add one.',
  },
  {
    id: 'all',
    label: 'All',
    title: 'No terminals in this task',
    empty: 'Use + above to start an agent or add a terminal.',
  },
]
export const DEFAULT_BUILD_TAB: BuildTab = 'agents'
/** Element ids tying each tab to the panel it controls. */
export const BUILD_PANEL_ID = 'build-terminals'
export const buildTabId = (tab: BuildTab) => `build-tab-${tab}`

export const isBuildTab = (value: unknown): value is BuildTab =>
  BUILD_TABS.some((tab) => tab.id === value)

/** Servers that serve however they are run. */
const SERVERS = new Set([
  'uvicorn',
  'gunicorn',
  'hypercorn',
  'daphne',
  'puma',
  'http.server',
  'webpack-dev-server',
])
/** Programs that serve only when given one of these subcommands, so `flask db upgrade` doesn't. */
const SERVER_COMMANDS = new Map([
  ['flask', ['run']],
  ['fastapi', ['run']],
  ['rails', ['server', 's']],
  ['manage.py', ['runserver']],
  ['docker-compose', ['up']],
])

/** Whether one simple command starts a server that `readPart` doesn't know. */
function startsServer(part: string): boolean {
  let words = commandWords(part)
  if (['bundle', 'python', 'python3'].includes(program(words[0] ?? '')))
    words = words.slice(words[1] === 'exec' ? 2 : 1)
  if (program(words[0] ?? '') === 'docker' && words[1] === 'compose')
    words = ['docker-compose', ...words.slice(2)]
  const [first = '', ...rest] = words
  const name = program(first)
  return SERVERS.has(name) || !!SERVER_COMMANDS.get(name)?.some((sub) => rest.includes(sub))
}

/**
 * The tab a terminal belongs to. Its Development or Validation role decides when it has one; else
 * its readiness text or stop command, else its command, read approximately. In a compound command
 * a server wins over the checks before it (`tsc && vite`), and a test watcher is a check.
 */
export function buildTabOf(terminal: TerminalSpec): Exclude<BuildTab, 'all'> {
  if (terminal.kind === 'agent') return 'agents'
  if (terminal.action === 'validation') return 'tests'
  if (terminal.action === 'development') return 'stack'
  if (terminal.readyWhen?.trim() || terminal.stopCommand?.trim()) return 'stack'
  // A test may start the server it runs against.
  if (CHECK_IDS.has(terminal.id)) return 'tests'
  const reads = simpleCommands(terminal.command).map((part) =>
    startsServer(part) ? 'serves' : readPart(part),
  )
  const serves = reads.lastIndexOf('serves')
  const checks = reads.lastIndexOf('check')
  if (serves > checks) return 'stack'
  // An id only decides what the command leaves open: `dev` running just checks is still a check.
  if (SERVE_IDS.has(terminal.id) && !(reads.length && reads.every((r) => r === 'check')))
    return 'stack'
  return checks >= 0 ? 'tests' : 'shell'
}

const mapTerminal = (nodes: ComponentLike[], componentId: string, terminalId: string) =>
  nodes.find((n) => n.id === componentId)?.data.terminals.find((t) => t.id === terminalId)

/** A tile's tab. A session's record holds no role, so the map's own terminal decides if it has one. */
export function entryTab(
  entry: { componentId: string; terminal: TerminalSpec },
  nodes: ComponentLike[],
) {
  return buildTabOf(mapTerminal(nodes, entry.componentId, entry.terminal.id) ?? entry.terminal)
}

/** The tab to show so `tab`'s terminals are visible: All shows every terminal, so it stays. */
export const tabShowing = (current: BuildTab, tab: BuildTab): BuildTab =>
  current === 'all' ? current : tab

/** The tab that shows session `sid`; All when nothing names its terminal. */
export function sessionBuildTab(
  s: {
    nodes: ComponentLike[]
    rootTerminals: TerminalSpec[]
    runtimeTerminals: Record<string, RuntimeTerminal>
  },
  sid: string,
): BuildTab {
  const { componentId, terminalId } = parseSessionId(sid)
  const terminal =
    (componentId === TASK_ROOT_SCOPE
      ? s.rootTerminals.find((t) => t.id === terminalId)
      : mapTerminal(s.nodes, componentId, terminalId)) ?? s.runtimeTerminals[sid]?.terminal
  return terminal ? buildTabOf(terminal) : 'all'
}
