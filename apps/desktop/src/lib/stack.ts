import type { ProposedStackTerminal, TerminalSpec } from '../types'
import { checkLike, program, suggester, validatorKey, type ComponentLike } from './validators'

/** A task terminal that looks like a dev server or watcher and could join a stack. */
export interface DevelopmentSuggestion {
  componentId: string
  componentName: string
  terminalId: string
  terminalName: string
  command: string
  /** Text the server prints once it is up, for known servers; empty starts it without waiting. */
  readyWhen: string
}

/** Terminal ids detection gives long-running tasks. */
export const SERVE_IDS = new Set(['dev', 'serve', 'start', 'watch'])

/**
 * What known servers print when they are ready (matched case-insensitively), by program, or by
 * program and subcommand.
 */
const READY_TEXT = new Map<string, string>([
  ['vite', 'ready in'],
  ['astro', 'ready in'],
  ['next', 'ready'],
  ['uvicorn', 'application startup complete'],
  ['fastapi', 'application startup complete'],
  ['flask', 'running on'],
  ['manage.py runserver', 'starting development server'],
  ['rails server', 'listening on'],
  ['rails s', 'listening on'],
  ['puma', 'listening on'],
  ['webpack serve', 'compiled'],
  ['webpack-dev-server', 'compiled'],
])

/** The ready text of the first known server the command runs, else empty. */
export function readyTextFor(command: string): string {
  const words = command
    .trim()
    .split(/\s+/)
    .map((w) => program(w.replace(/^['"]|['"]$/g, '')))
  for (const [i, word] of words.entries()) {
    const text = READY_TEXT.get(`${word} ${words[i + 1] ?? ''}`) ?? READY_TEXT.get(word)
    if (text) return text
  }
  return ''
}

/**
 * Whether to suggest a terminal for Development: an unassigned task that serves or watches (a
 * dev/serve/start/watch id, script or subcommand, a dev server, a watch flag), unless it ends in
 * the background or runs checks, a test watcher (`jest --watch`, `vitest`) included.
 */
const suggestible = suggester(
  (t, { background, reads }) =>
    !background && (reads.includes('serves') || SERVE_IDS.has(t.id)) && !checkLike(t),
)

/** Whether a component has a terminal marked as Development. */
export const hasDevelopment = (c: ComponentLike) =>
  c.data.terminals.some((t) => t.action === 'development')

/** What the Stack panel offers for setting up a stack. */
export interface StackSetup {
  /** Suggestions not declined, one component's after another. */
  suggestions: DevelopmentSuggestion[]
  /** Components with a Development terminal already, which a new stack includes. */
  ready: string[]
  /** How many suggestions are hidden because they were declined. */
  declined: number
}

/**
 * Unassigned dev-server terminals of components without a Development terminal. `declined` keys
 * (`validatorKey`) are left out.
 */
export function stackSetup(components: ComponentLike[], declined: string[] = []): StackSetup {
  const out: StackSetup = { suggestions: [], ready: [], declined: 0 }
  const skip = new Set(declined)
  for (const c of components) {
    if (hasDevelopment(c)) {
      out.ready.push(c.id)
      continue
    }
    for (const t of c.data.terminals.filter(suggestible)) {
      if (skip.has(validatorKey(c.id, t.id))) out.declined += 1
      else
        out.suggestions.push({
          componentId: c.id,
          componentName: c.data.name,
          terminalId: t.id,
          terminalName: t.name,
          command: t.command,
          readyWhen: t.readyWhen?.trim() || readyTextFor(t.command),
        })
    }
  }
  return out
}

/** Whether any member depends on another, so starting dependencies first matters. */
export const linkedWithin = (ids: string[], edges: { source: string; target: string }[]) => {
  const members = new Set(ids)
  return edges.some((e) => e.source !== e.target && members.has(e.source) && members.has(e.target))
}

/** Names compared ignoring case and spacing. */
export const sameStackName = (a: string, b: string) => {
  const key = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase()
  return key(a) === key(b)
}

/** Resolve the current definition identically when reviewing and applying a proposal. */
export function proposedTerminal(
  proposed: ProposedStackTerminal,
  terminals: TerminalSpec[],
): TerminalSpec | undefined {
  return proposed.terminal
    ? terminals.find((t) => t.id === proposed.terminal)
    : terminals.find((t) => sameStackName(t.name, proposed.name ?? 'Dev'))
}

/**
 * The edit applying the agent's `proposed` terminal makes to `current` (the existing terminal it
 * names, `undefined` for a new one), or `null` to leave it out. Only task terminals join a stack;
 * Validation terminals keep their role. Replacements clear empty readiness; older proposals that
 * omit a command and give no ready text preserve the user's own readiness.
 */
export function proposedPatch(
  proposed: ProposedStackTerminal,
  current: TerminalSpec | undefined,
  replacing = false,
): Partial<TerminalSpec> | null {
  if (current && (current.kind !== 'task' || current.action === 'validation')) return null
  const readyWhen = proposed.readyWhen.trim()
  const stopCommand = proposed.stopCommand?.trim() ?? ''
  if (current)
    return {
      action: 'development',
      ...(proposed.command != null ? { command: proposed.command.trim() } : {}),
      ...(replacing || proposed.command != null || readyWhen ? { readyWhen } : {}),
      // Left out, it keeps the user's; given, it replaces it, and empty clears it.
      ...(proposed.stopCommand !== undefined ? { stopCommand: stopCommand || undefined } : {}),
    }
  return {
    name: proposed.name ?? 'Dev',
    command: proposed.command ?? '',
    kind: 'task',
    action: 'development',
    readyWhen,
    ...(stopCommand ? { stopCommand } : {}),
  }
}
