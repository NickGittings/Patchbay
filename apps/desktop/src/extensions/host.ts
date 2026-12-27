import { settledSessions } from '../lib/settledSessions'
import { convertFileSrc } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import * as ipc from '../lib/ipc'
import { fnv1a } from '../lib/hash'
import { projectFrom, useStore } from '../store'
import {
  STORIES_READ_PERMISSION,
  type Component,
  type ContextSection,
  type Extension,
  type ExtensionBadge,
  type ExtensionRunCommand,
  type Project,
  type Story,
} from '../types'
import { serveContextRequests, setContextCollector } from './context'
import { MAIN_WINDOW_LABEL } from '../lib/mainWindow'
import { promptSecret } from './secretPrompt'
import { cancelReviewsFor, requestReview } from './reviewPrompt'
import {
  onAutoChange,
  checkOutcome,
  notRun,
  setCheckRunner,
  runAcrossReloads,
  type AutoChange,
  type CheckOutcome,
  type CheckRequest,
} from './autoEvents'
import { announceLaunch } from '../lib/launchNotice'
import { linkWorkspaceTerminals } from '../lib/linkTerminals'

const TIMEOUT = 10000
/** Commands may legitimately wait on slow tools (docker, builds). */
const COMMAND_TIMEOUT = 60000
/** An import may include a file picker or several sequential network requests. */
const IMPORT_COMMAND_TIMEOUT = 15 * 60000
const STORY_UPSERT_TIMEOUT = 2 * 60000
const STORY_UPSERT_LIMIT = 64 * 1024 * 1024
const STORY_UPSERT_METHOD = 'stories.upsert'
const STORIES_WRITE_PERMISSION = 'stories:write'
/** Maximum UTF-8 byte length of a file written via `files.write`, matching `files::MAX_TEXT_BYTES`. */
const FILE_WRITE_MAX_BYTES = 2 * 1024 * 1024
/** Room for a 2 MiB UTF-8 file payload plus JSON escaping and RPC framing. */
const FILE_WRITE_LIMIT = 4 * 1024 * 1024
const FILE_WRITE_METHOD = 'files.write'
const FILES_WRITE_PERMISSION = 'files:write'
const FILES_READ_PERMISSION = 'files:read'
const REVIEWS_REGISTER_METHOD = 'reviews.register'
const REVIEW_CHECK_PREFIX = 'check:'
/** API calls such as `terminals.run` poll for up to 8s after spawning. */
const API_TIMEOUT = 30000
/** Calls that wait on the person (a file dialog, a credential prompt). */
const INTERACTIVE_TIMEOUT = 10 * 60000
/** The native broker gives up on a request after 25 seconds. */
const NETWORK_TIMEOUT = 40000
/** Calls that wait for the person; mirrored in bootstrap.js. */
const INTERACTIVE_METHODS = [
  'files.pick',
  'files.write',
  'project.proposeChanges',
  'secrets.prompt',
]
/** How long the host waits on `method` before failing the call. Mirrored in `bootstrap.js`. */
export function apiTimeout(method: string) {
  if (INTERACTIVE_METHODS.includes(method)) return INTERACTIVE_TIMEOUT
  if (method === 'http.fetch') return NETWORK_TIMEOUT
  if (method === STORY_UPSERT_METHOD) return STORY_UPSERT_TIMEOUT
  if (method === 'commands.execute') return IMPORT_COMMAND_TIMEOUT + TIMEOUT
  return API_TIMEOUT
}
/** Consecutive request timeouts before an unresponsive host is stopped. */
const MAX_TIMEOUTS = 3
/** Distinct `terminals.run` sessions one extension may keep. */
const MAX_RUN_TERMINALS = 8
interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}
interface Runtime {
  projectId: string
  taskId: string | null
  renderedViews: Map<string, string>
  project: Project | null
  extension: Extension
  frame: HTMLIFrameElement
  ready: Promise<void>
  isReady: boolean
  resolveReady: () => void
  rejectReady: (error: Error) => void
  pending: Map<number, Pending>
  commands: Set<string>
  providers: Set<string>
  /** Review checks this host registered (`reviews.registerCheck`). */
  checks: Set<string>
  views: Set<string>
  inflight: number
  timeouts: number
  calls: number
  period: number
  disposed: boolean
}
const runtimeKey = (projectId: string, taskId: string | null, id: string) =>
  JSON.stringify([projectId, taskId, id])
const isCurrent = (runtime: Runtime) => {
  const s = useStore.getState()
  return s.activeProjectId === runtime.projectId && s.activeTask === runtime.taskId
}
const runtimes = new Map<string, Runtime>()
const quarantined = new Set<string>()
const viewFrames = new Map<string, HTMLIFrameElement>()
let next = 0
let epoch = 0
let stopping: Promise<void> = Promise.resolve()
let badgeTimer: ReturnType<typeof setTimeout> | undefined
let badgeEpoch = 0
let notifyTimer: ReturnType<typeof setTimeout> | undefined
let lastProjectKey = ''
let lastSelection = ''
let installed = false
const error = (e: unknown) =>
  useStore.getState().setMessage(String(e), undefined, undefined, 'error')
class Timeout extends Error {}
const active = () =>
  useStore.getState().extensions.extensions.filter((e) => e.enabled && !e.errors.length)
const ownerOfCommand = (id: string) =>
  active().find((e) => e.manifest.contributes.commands.some((c) => c.id === id))
const send = (runtime: Runtime, message: Record<string, unknown>) =>
  runtime.frame.contentWindow?.postMessage({ patchbay: 1, ...message }, '*')
function permission(runtime: Runtime, name: string) {
  if (!runtime.extension.manifest.permissions.includes(name))
    throw new Error(`Permission ${name} is required`)
}
/** One slow call isn't a fault; a host that keeps not answering is. */
function strike(runtime: Runtime) {
  if (++runtime.timeouts >= MAX_TIMEOUTS) {
    error(`${runtime.extension.id} stopped responding`)
    shutdown(runtime)
  }
}
/** Call into the host; `strikes: false` leaves counting a timeout to the caller. */
function request(
  runtime: Runtime,
  target: string,
  key: string,
  args: unknown[],
  timeout = TIMEOUT,
  strikes = true,
): Promise<unknown> {
  if (runtime.disposed) return Promise.reject(new Error('Extension stopped'))
  return new Promise((resolve, reject) => {
    const id = ++next
    const timer = setTimeout(() => {
      runtime.pending.delete(id)
      reject(new Timeout(`${runtime.extension.id}: ${target} timed out`))
      if (strikes) strike(runtime)
    }, timeout)
    runtime.pending.set(id, { resolve, reject, timer })
    send(runtime, { method: 'call', id, target, key, args })
  })
}
function requestCommand(runtime: Runtime, id: string, args: unknown[]) {
  const imports = runtime.extension.manifest.permissions.includes(STORIES_WRITE_PERMISSION)
  return request(runtime, 'command', id, args, imports ? IMPORT_COMMAND_TIMEOUT : COMMAND_TIMEOUT)
}
function shutdown(runtime: Runtime, failed = true) {
  if (runtime.disposed) return
  runtime.disposed = true
  if (failed) quarantined.add(runtime.extension.id)
  runtime.rejectReady(new Error('Extension stopped'))
  runtime.frame.remove()
  const key = runtimeKey(runtime.projectId, runtime.taskId, runtime.extension.id)
  cancelReviewsFor(key)
  // A retired runtime may already have been replaced under its key.
  if (runtimes.get(key) === runtime) runtimes.delete(key)
  for (const pending of runtime.pending.values()) {
    clearTimeout(pending.timer)
    pending.reject(new Error('Extension stopped'))
  }
  runtime.pending.clear()
  for (const view of runtime.views) {
    setRuntimeView(runtime, view, '')
    if (isCurrent(runtime)) viewFrames.delete(view)
  }
  scheduleBadges()
}
/** Give deactivate a bounded chance to finish before removing the runtime's frame. */
async function deactivate(runtime: Runtime, timeout = 500) {
  const id = ++next
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, timeout)
    runtime.pending.set(id, {
      resolve: () => {
        clearTimeout(timer)
        resolve()
      },
      reject: () => resolve(),
      timer,
    })
    send(runtime, { method: 'deactivate', id })
  })
  shutdown(runtime, false)
}
async function deactivateAll() {
  epoch++
  invalidateBadges()
  if (Object.keys(useStore.getState().extensionBadges).length)
    useStore.getState().setExtensionBadges({})
  await Promise.all([
    ...[...runtimes.values()].map((runtime) => deactivate(runtime)),
    ...retiring.values(),
  ])
  quarantined.clear()
}
/**
 * Project/task pairs a context collection is briefing an agent for, with how many collections
 * hold each. Their runtimes stay up even for a task that isn't active.
 */
const collecting = new Map<string, number>()
const collectingKey = (projectId: string, taskId: string | null) =>
  JSON.stringify([projectId, taskId])
/**
 * Runtimes `retireStale` is stopping, with when each is done. They can still finish storage work
 * the user already asked for, such as a save made just before switching worktrees.
 */
const retiring = new Map<Runtime, Promise<void>>()
const RETIRE_TIMEOUT = 5000
const RETIRING_METHODS = ['storage.get', 'storage.set', 'workspace.get']
/** Stop runtimes for a task their project has switched away from, or a project now closed. */
function retireStale() {
  if (!runtimes.size) return
  const projects = useStore.getState().captureProjects()
  for (const runtime of runtimes.values()) {
    const entry = projects[runtime.projectId]
    // Startup activations belong to no project.
    if (!runtime.projectId || runtime.disposed) continue
    if (entry && (!entry.state || entry.state.activeTask === runtime.taskId)) continue
    if (entry && collecting.has(collectingKey(runtime.projectId, runtime.taskId))) continue
    // Keep a background host alive while an API call (such as an Auto listener's http.fetch) runs.
    if (entry && runtime.inflight > 0) continue
    // Still loading, it can't hear `deactivate` and has no changes of the user's to finish.
    if (!runtime.isReady) {
      shutdown(runtime, false)
      continue
    }
    // Mark it gone now, so a reactivation for the same key starts a fresh frame.
    runtimes.delete(runtimeKey(runtime.projectId, runtime.taskId, runtime.extension.id))
    retiring.set(
      runtime,
      deactivate(runtime, RETIRE_TIMEOUT).finally(() => retiring.delete(runtime)),
    )
  }
}
/** Status moves between two boards of the same project, for `stories.onDidChange`. */
export function storyChanges(before: Story[], after: Story[]) {
  const previous = new Map(before.map((story) => [story.id, story.status]))
  return after.flatMap((story) => {
    const from = previous.get(story.id)
    return from !== undefined && from !== story.status
      ? [{ id: story.id, field: 'status' as const, from, to: story.status }]
      : []
  })
}
/** Tell current hosts that may read the board about its latest state. */
function notifyStories(previous: Story[] | null) {
  const { stories } = useStore.getState()
  const changes = previous ? storyChanges(previous, stories) : []
  for (const runtime of runtimes.values())
    if (
      isCurrent(runtime) &&
      !runtime.disposed &&
      runtime.extension.manifest.permissions.includes(STORIES_READ_PERMISSION)
    )
      send(runtime, { method: 'event', event: 'stories', value: { stories, changes } })
}
function notify(runtime: Runtime, events = { project: true, selection: true }) {
  if (!runtime.extension.manifest.permissions.includes('project:read')) return
  const s = useStore.getState()
  if (!isCurrent(runtime)) return
  const project = s.project ? s.toProject() : null
  runtime.project = project
  if (events.project) send(runtime, { method: 'event', event: 'project', value: project })
  if (events.selection)
    send(runtime, {
      method: 'event',
      event: 'selection',
      value: project?.components.find((c) => c.id === s.selectedId) ?? null,
    })
}
/** The project as extensions see it, minus canvas positions, which change on every drag step. */
function projectKey(project: Project | null) {
  return JSON.stringify(
    project && { ...project, components: project.components.map(withoutPosition) },
  )
}
function withoutPosition(component: Component) {
  return { ...component, position: undefined }
}
/** Tell running hosts about map or selection edits, coalesced and only when they changed. */
function scheduleNotify() {
  clearTimeout(notifyTimer)
  notifyTimer = setTimeout(() => {
    const s = useStore.getState()
    const project = s.project ? s.toProject() : null
    const key = JSON.stringify([projectKey(project), s.activeTask])
    const selected = project?.components.find((c) => c.id === s.selectedId)
    const selection = JSON.stringify(selected ? withoutPosition(selected) : null)
    const events = { project: key !== lastProjectKey, selection: selection !== lastSelection }
    lastProjectKey = key
    lastSelection = selection
    if (!events.project && !events.selection) return
    for (const runtime of runtimes.values()) notify(runtime, events)
    if (events.project) scheduleBadges()
  }, 150)
}
export async function activateExtension(
  extension: Extension,
  project = useStore.getState().project ? useStore.getState().toProject() : null,
  taskId = useStore.getState().captureProjects()[project?.projectId ?? '']?.state?.activeTask ??
    null,
): Promise<Runtime | undefined> {
  if (!extension.manifest.main || !installed) return undefined
  await stopping
  if (quarantined.has(extension.id))
    throw new Error(`${extension.id} stopped; reload extensions to retry`)
  const projectId = project?.projectId ?? ''
  const key = runtimeKey(projectId, taskId, extension.id)
  // Its last writes land first, so the new host never reads or overwrites older storage.
  for (const [old, done] of retiring)
    if (runtimeKey(old.projectId, old.taskId, old.extension.id) === key) await done
  const existing = runtimes.get(key)
  if (existing) {
    await existing.ready
    notify(existing)
    for (const [view, html] of existing.renderedViews) setRuntimeView(existing, view, html)
    return existing
  }
  if (!active().some((e) => e === extension)) return undefined
  const frame = document.createElement('iframe')
  frame.sandbox.add('allow-scripts')
  frame.hidden = true
  frame.dataset.extensionHost = extension.id
  frame.src = `${convertFileSrc('', 'patchbay-ext')}${extension.id}/__bootstrap.html`
  let resolveReady!: () => void
  let rejectReady!: (e: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const runtime: Runtime = {
    projectId,
    taskId,
    renderedViews: new Map(),
    project,
    extension,
    frame,
    ready,
    isReady: false,
    resolveReady,
    rejectReady,
    pending: new Map(),
    commands: new Set(),
    providers: new Set(),
    checks: new Set(),
    views: new Set(),
    inflight: 0,
    timeouts: 0,
    calls: 0,
    period: Date.now(),
    disposed: false,
  }
  runtimes.set(key, runtime)
  // The frame loads its bootstrap once; another load means it navigated away, and the page
  // it now shows must not inherit this extension's API access.
  let loads = 0
  frame.addEventListener('load', () => {
    if (++loads > 1 && !runtime.disposed) {
      error(`${extension.id}: extension frame navigated away`)
      shutdown(runtime)
    }
  })
  const timer = setTimeout(() => {
    rejectReady(new Error(`${extension.id}: activation timed out`))
    shutdown(runtime)
  }, TIMEOUT)
  document.body.append(frame)
  try {
    await ready
    runtime.isReady = true
    notify(runtime)
    scheduleBadges()
    return runtime
  } catch (e) {
    shutdown(runtime)
    throw e
  } finally {
    clearTimeout(timer)
  }
}
async function activationEvent(
  event: string,
  project = useStore.getState().project ? useStore.getState().toProject() : null,
) {
  const current = epoch
  for (const extension of active()) {
    if (current !== epoch) return
    if (extension.manifest.activationEvents.includes(event))
      await activateExtension(extension, project).catch(error)
  }
}
async function projectActivation() {
  await stopping
  if (!useStore.getState().project) return
  const project = useStore.getState().toProject()
  await activationEvent('onStartup', project)
  await activationEvent('onProjectOpen', project)
  scheduleBadges()
  const current = epoch
  for (const extension of active())
    for (const event of extension.manifest.activationEvents) {
      if (current !== epoch) return
      const file = event.startsWith('workspaceContains:') ? event.slice(18) : null
      if (!file) continue
      const slash = file.lastIndexOf('/')
      const folder = slash < 0 ? '.' : file.slice(0, slash)
      const name = file.slice(slash + 1)
      const files = await ipc.listDir(folder, project.projectId).catch(() => [])
      if (files.some((f) => f.name === name && !f.isDir))
        await activateExtension(extension, project).catch(error)
    }
}
export async function executeExtensionCommand(
  id: string,
  args: unknown[] = [],
  componentId = useStore.getState().selectedId,
  project = useStore.getState().project ? useStore.getState().toProject() : null,
  taskId = useStore.getState().captureProjects()[project?.projectId ?? '']?.state?.activeTask ??
    null,
  /** Toast a terminal it starts: only a command the user ran, never an extension's own call. */
  { announce = false }: { announce?: boolean } = {},
): Promise<unknown> {
  const extension = ownerOfCommand(id)
  const command = extension?.manifest.contributes.commands.find((c) => c.id === id)
  if (!extension || !command) throw new Error(`Unknown command ${id}`)
  const s = useStore.getState()
  if (command.run) {
    if (!componentId || !project) throw new Error('Select a component first')
    const sid = await ipc.commandRun(project, componentId, id, taskId ?? undefined)
    s.addRuntimeTerminal(
      sid,
      {
        projectId: project.projectId,
        taskId,
        componentId,
        terminal: { id: `ext-${id}`, name: command.title, ...command.run },
        commandId: id,
      },
      true,
    )
    // The toast reveals it in the open project's Build, so only a launch there announces itself.
    if (announce && useStore.getState().project?.id === project.projectId)
      announceLaunch({ sid, componentId }, command.title, { kind: command.run.kind })
    return sid
  }
  const runtime = await activateExtension(extension, project, taskId)
  if (!runtime?.commands.has(id)) throw new Error(`Command ${id} was not registered`)
  return requestCommand(runtime, id, args)
}
/** Short stable name for a command, so repeating a `terminals.run` reuses its session. */
const runKey = (run: ExtensionRunCommand) =>
  fnv1a(
    'command' in run
      ? run.command
      : JSON.stringify([run.commandId, Object.entries(run.args).sort()]),
  ).toString(16)
/** `terminals.run`'s second argument: a free-form string or `{ id, args }` for a declared command. */
function runRequest(value: unknown): ExtensionRunCommand {
  if (typeof value === 'string' && value.length <= 32768) return { command: value }
  if (value && typeof value === 'object') {
    const { id, args = {} } = value as { id?: unknown; args?: unknown }
    if (
      typeof id === 'string' &&
      id.length <= 256 &&
      args &&
      typeof args === 'object' &&
      !Array.isArray(args) &&
      Object.values(args).every((v) => typeof v === 'string' && v.length <= 256)
    )
      return { commandId: id, args: args as Record<string, string> }
  }
  throw new Error('Invalid argument')
}
/** What the Build tab shows for a declared command: its template with the arguments filled in. */
function runLabel(extension: Extension, run: ExtensionRunCommand) {
  if ('command' in run) return run.command
  const template = extension.manifest.contributes.terminalCommands?.find(
    (c) => c.id === run.commandId,
  )
  return (template?.command ?? run.commandId).replace(
    /\{(\w+)\}/g,
    (_, name: string) => run.args[name] ?? '',
  )
}
async function runTerminal(runtime: Runtime, componentId: string, run: ExtensionRunCommand) {
  const s = stateForRuntime(runtime)
  if (!s.project) throw new Error('Open a project first')
  const key = runKey(run)
  const own = Object.entries(s.runtimeTerminals).filter(
    ([, t]) => t.projectId === runtime.projectId && t.extensionId === runtime.extension.id,
  )
  const existing = own.find(
    ([, t]) =>
      t.componentId === componentId && t.key === key && (t.taskId ?? null) === runtime.taskId,
  )
  if (existing && s.sessions[existing[0]]?.running)
    throw new Error('That command is still running in this component')
  if (!existing && own.length >= MAX_RUN_TERMINALS)
    throw new Error(`An extension may keep at most ${MAX_RUN_TERMINALS} terminals`)
  const sid = await ipc.extensionTerminalRun(
    s.toProject(),
    runtime.extension.id,
    componentId,
    run,
    key,
    runtime.taskId ?? undefined,
  )
  s.addRuntimeTerminal(sid, {
    projectId: runtime.projectId,
    taskId: runtime.taskId,
    componentId,
    terminal: {
      // The id `extensions::run_terminal` gives it, from which `sid` was derived.
      id: `ext-${runtime.extension.id}-${key}`,
      name: runtime.extension.manifest.displayName ?? runtime.extension.id,
      command: runLabel(runtime.extension, run),
      kind: 'task',
    },
    extensionId: runtime.extension.id,
    key,
    run,
  })
  const deadline = Date.now() + 8000
  // Poll state only; read the output once the command ends or the wait runs out.
  let snapshot = await ipc.terminalSnapshot(sid, 0)
  const generation = snapshot?.generation
  while (snapshot?.running && Date.now() < deadline && !runtime.disposed) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    snapshot = await ipc.terminalSnapshot(sid, 0)
  }
  if (runtime.disposed) throw new Error('Extension stopped')
  if (snapshot) snapshot = await ipc.terminalSnapshot(sid)
  if (snapshot?.generation !== generation)
    throw new Error('Command restarted while reading its result; Refresh again')
  return {
    sessionId: sid,
    output: snapshot
      ? new TextDecoder().decode(Uint8Array.from(atob(snapshot.data), (c) => c.charCodeAt(0)))
      : '',
    exitCode: snapshot?.exitCode ?? null,
    running: snapshot?.running ?? false,
  }
}
const storageQueues = new Map<string, Promise<unknown>>()
async function api(
  runtime: Runtime,
  method: string,
  args: unknown[],
  signal?: AbortSignal,
): Promise<unknown> {
  const s = stateForRuntime(runtime)
  const id = runtime.extension.id
  const text = (i: number, max = 32768) => {
    if (typeof args[i] !== 'string' || (args[i] as string).length > max)
      throw new Error('Invalid argument')
    return args[i] as string
  }
  switch (method) {
    case 'commands.register': {
      const command = text(0)
      if (!runtime.extension.manifest.contributes.commands.some((c) => c.id === command && !c.run))
        throw new Error('Command must be contributed by this extension')
      runtime.commands.add(command)
      return null
    }
    case 'commands.execute': {
      const target = ownerOfCommand(text(0))
      const command = target?.manifest.contributes.commands.find((c) => c.id === args[0])
      if (command?.run) permission(runtime, 'terminals')
      if (target?.id !== id)
        for (const required of target?.manifest.permissions ?? []) permission(runtime, required)
      const commandArgs = Array.isArray(args[1]) ? args[1] : []
      if (target?.id === id && !command?.run) {
        // Never wait on our own activation from inside it.
        if (!runtime.commands.has(text(0))) throw new Error(`Command ${text(0)} is not registered`)
        return requestCommand(runtime, text(0), commandArgs)
      }
      return executeExtensionCommand(
        text(0),
        commandArgs,
        s.selectedId,
        s.project ? s.toProject() : null,
        runtime.taskId,
      )
    }
    case 'workspace.get':
      permission(runtime, 'project:read')
      return s.project ? { projectId: runtime.projectId, taskId: runtime.taskId } : null
    case 'sessions.list':
      permission(runtime, 'sessions:read')
      return ipc.extensionSessionsList(id, s.toProject(), text(0), runtime.taskId ?? undefined)
    case 'urls.open':
      permission(runtime, 'urls:open')
      return ipc.extensionUrlOpen(id, runtime.projectId, text(0, 2048))
    case 'project.get':
      permission(runtime, 'project:read')
      return s.project ? s.toProject() : null
    case 'git.status':
      permission(runtime, 'project:read')
      return { changes: s.gitChanges, repos: s.repos }
    case 'terminals.start':
      permission(runtime, 'terminals')
      if (!s.project) throw new Error('Open a project first')
      // In the host's task worktree, like terminals the user starts there. Never an agent.
      return ipc.extensionTerminalStart(
        s.toProject(),
        id,
        text(0),
        text(1),
        runtime.taskId ?? undefined,
      )
    case 'terminals.run': {
      const run = runRequest(args[1])
      permission(runtime, 'command' in run ? 'terminals:any' : 'terminals')
      return runTerminal(runtime, text(0), run)
    }
    case 'files.read':
      permission(runtime, 'files:read')
      return ipc.extensionFileRead(id, text(0), runtime.projectId, runtime.taskId ?? undefined)
    case REVIEWS_REGISTER_METHOD: {
      permission(runtime, 'auto:read')
      const key = text(0)
      const check = key.startsWith(REVIEW_CHECK_PREFIX) ? key.slice(REVIEW_CHECK_PREFIX.length) : ''
      if (!runtime.extension.manifest.contributes.reviewChecks?.some((c) => c.id === check))
        throw new Error('Review check must be contributed by this extension')
      runtime.checks.add(check)
      return null
    }
    case 'context.register':
    case 'badges.register':
      permission(runtime, 'project:read')
      runtime.providers.add(method.split('.')[0])
      scheduleBadges()
      return null
    case 'views.register': {
      const view = text(0)
      if (!runtime.extension.manifest.contributes.views.some((v) => v.id === view))
        throw new Error('View must be contributed by this extension')
      runtime.views.add(view)
      return null
    }
    case 'views.render': {
      const view = text(0)
      if (!runtime.views.has(view)) throw new Error('View is not registered')
      setRuntimeView(runtime, view, text(1, 512 * 1024))
      return null
    }
    case 'views.postMessage': {
      const view = text(0)
      if (!runtime.views.has(view)) throw new Error('View is not registered')
      if (!isCurrent(runtime)) return null
      viewFrames.get(view)?.contentWindow?.postMessage({ patchbay: 1, value: args[1] }, '*')
      return null
    }
    case 'stories.list':
      permission(runtime, STORIES_READ_PERMISSION)
      if (!runtime.projectId) throw new Error('Open a project first')
      return ipc.extensionStoriesList(id, runtime.projectId)
    case STORY_UPSERT_METHOD: {
      permission(runtime, STORIES_WRITE_PERMISSION)
      if (!runtime.projectId) throw new Error('Open a project first')
      if (!Array.isArray(args[0])) throw new Error('Invalid argument')
      const report = await ipc.extensionStoriesUpsert(
        id,
        runtime.projectId,
        args[0] as import('../types').ExternalStoryItem[],
      )
      // Loaded lazily: the board's module graph is large, and the host is imported early.
      void import('../lib/stories').then((m) => m.refreshStories(runtime.projectId))
      return report
    }
    case 'files.pick': {
      permission(runtime, 'files:pick')
      const options = (args[0] ?? {}) as { title?: unknown; extensions?: unknown }
      const title = typeof options.title === 'string' ? options.title.slice(0, 120) : null
      const extensions = Array.isArray(options.extensions)
        ? options.extensions.filter((e): e is string => typeof e === 'string').slice(0, 16)
        : []
      return ipc.extensionFilePick(id, title, extensions)
    }
    case 'files.write': {
      permission(runtime, FILES_WRITE_PERMISSION)
      const path = text(0, 1024)
      const content = text(1, FILE_WRITE_MAX_BYTES)
      if (new TextEncoder().encode(content).length > FILE_WRITE_MAX_BYTES)
        throw new Error('Draft exceeds 2 MiB')
      if (content.includes('\0')) throw new Error('Draft contains binary data')
      // The backend resolves the real target path and checks `fileWrites` before showing anything.
      const preview = await ipc.extensionFilePreview(
        runtime.projectId,
        id,
        path,
        runtime.taskId ?? undefined,
      )
      // Only skip the dialog for a no-op write when the extension can already read files;
      // otherwise silently returning true would act as a file-content oracle.
      if (
        runtime.extension.manifest.permissions.includes(FILES_READ_PERMISSION) &&
        preview.current?.text === content
      )
        return true
      return requestReview(
        {
          kind: 'file',
          extensionId: id,
          extensionName: runtime.extension.manifest.displayName ?? id,
          projectId: runtime.projectId,
          taskId: runtime.taskId,
          path,
          text: content,
          current: preview.current,
        },
        { ownerKey: runtimeKey(runtime.projectId, runtime.taskId, id), signal },
      )
    }
    case 'project.proposeChanges': {
      permission(runtime, 'project:write')
      if (!s.project) throw new Error('Open a project first')
      const changes = args[0]
      if (!Array.isArray(changes) || JSON.stringify(changes).length > 256 * 1024)
        throw new Error('Invalid argument')
      const before = s.toProject()
      const descriptions = await ipc.extensionMapPreview(id, before, changes)
      return requestReview(
        {
          kind: 'map',
          extensionId: id,
          extensionName: runtime.extension.manifest.displayName ?? id,
          projectId: runtime.projectId,
          beforeSignature: JSON.stringify(before),
          changes,
          descriptions,
        },
        { ownerKey: runtimeKey(runtime.projectId, runtime.taskId, id), signal },
      )
    }
    case 'http.fetch': {
      permission(runtime, 'network')
      const request = args[0]
      if (!request || typeof request !== 'object' || Array.isArray(request))
        throw new Error('Invalid argument')
      return ipc.extensionHttpFetch(id, request as ipc.ExtensionHttpRequest)
    }
    case 'secrets.prompt': {
      permission(runtime, 'secrets')
      permission(runtime, 'network')
      const hosts = [...runtime.extension.manifest.network, ...runtime.extension.approvedHosts]
      if (!hosts.length) throw new Error('Approve a server before saving a credential')
      const options = (args[1] ?? {}) as { label?: unknown; description?: unknown }
      return promptSecret({
        extensionId: id,
        hosts,
        extensionName: runtime.extension.manifest.displayName ?? id,
        name: text(0, 64),
        label: typeof options.label === 'string' && options.label.trim() ? options.label : text(0),
        description: typeof options.description === 'string' ? options.description : undefined,
      })
    }
    case 'secrets.has':
      permission(runtime, 'secrets')
      return ipc.extensionSecretHas(id, text(0, 64))
    case 'secrets.delete':
      permission(runtime, 'secrets')
      return ipc.extensionSecretDelete(id, text(0, 64))
    case 'window.showMessage':
      if (isCurrent(runtime)) s.setMessage(text(0, 2048))
      return null
    case 'storage.get': {
      // An earlier write's failure was reported to its own caller.
      await storageQueues.get(id)?.catch(() => {})
      const data = await ipc.extensionStorageGet(id)
      return Object.hasOwn(data, text(0, 200)) ? data[text(0, 200)] : null
    }
    case 'storage.set': {
      const key = text(0, 200)
      if (['__proto__', 'constructor', 'prototype'].includes(key))
        throw new Error('Invalid storage key')
      const queue = (storageQueues.get(id) ?? Promise.resolve())
        .catch(() => {})
        .then(async () => {
          const data = await ipc.extensionStorageGet(id)
          data[key] = args[1]
          await ipc.extensionStorageSet(id, data)
        })
      storageQueues.set(id, queue)
      await queue
      return null
    }
    case 'dispose': {
      const registration = text(0)
      const key = text(1)
      if (registration === 'commands.register') runtime.commands.delete(key)
      else if (registration === 'views.register') {
        runtime.views.delete(key)
        setRuntimeView(runtime, key, '')
      } else if (registration === REVIEWS_REGISTER_METHOD) {
        if (key.startsWith(REVIEW_CHECK_PREFIX))
          runtime.checks.delete(key.slice(REVIEW_CHECK_PREFIX.length))
      } else {
        runtime.providers.delete(key)
        scheduleBadges()
      }
      return null
    }
    default:
      throw new Error(`Unknown API method ${method}`)
  }
}
async function onMessage(event: MessageEvent) {
  if (event.origin !== 'null' || event.data?.patchbay !== 1) return
  let encoded: string
  try {
    encoded = JSON.stringify(event.data)
  } catch {
    const invalid = [...runtimes.values()].find((r) => r.frame.contentWindow === event.source)
    if (invalid) shutdown(invalid)
    return
  }
  const runtime = [...runtimes.values(), ...retiring.keys()].find(
    (r) => r.frame.contentWindow === event.source,
  )
  if (!runtime) {
    for (const [viewId, frame] of viewFrames)
      if (frame.contentWindow === event.source) {
        const owner = [...runtimes.values()].find((r) => isCurrent(r) && r.views.has(viewId))
        if (owner && encoded.length <= 512 * 1024)
          send(owner, { method: 'viewMessage', viewId, value: event.data.value })
      }
    return
  }
  const message = event.data
  if (runtime.disposed) return
  if (
    retiring.has(runtime) &&
    message.reply === undefined &&
    !RETIRING_METHODS.includes(message.method)
  ) {
    // Answered, so a `deactivate` awaiting the call doesn't wait out the timeout. Nothing awaits
    // `dispose`, where an error would go unhandled in the frame.
    if (message.method !== 'dispose' && Number.isSafeInteger(message.id))
      send(runtime, { reply: message.id, error: 'Extension is stopping' })
    return
  }
  const isImport =
    message.reply === undefined &&
    message.method === STORY_UPSERT_METHOD &&
    runtime.extension.manifest.permissions.includes(STORIES_WRITE_PERMISSION)
  const isFileWrite =
    message.reply === undefined &&
    message.method === FILE_WRITE_METHOD &&
    runtime.extension.manifest.permissions.includes(FILES_WRITE_PERMISSION)
  if (isImport) {
    if (
      encoded.length > STORY_UPSERT_LIMIT ||
      (encoded.length > STORY_UPSERT_LIMIT / 3 &&
        new TextEncoder().encode(encoded).length > STORY_UPSERT_LIMIT)
    ) {
      if (Number.isSafeInteger(message.id))
        send(runtime, { reply: message.id, error: 'The story import exceeds 64 MiB' })
      return
    }
  } else if (isFileWrite) {
    if (encoded.length > FILE_WRITE_LIMIT) {
      if (Number.isSafeInteger(message.id))
        send(runtime, { reply: message.id, error: 'The file write exceeds 2 MiB' })
      return
    }
  } else if (encoded.length > 1024 * 1024) {
    shutdown(runtime)
    return
  }
  const pending = message.reply === undefined ? undefined : runtime.pending.get(message.reply)
  if (pending) {
    clearTimeout(pending.timer)
    runtime.pending.delete(message.reply)
    runtime.timeouts = 0
    if (message.error) pending.reject(new Error(String(message.error)))
    else pending.resolve(message.result)
    return
  }
  if (Date.now() - runtime.period > 1000) {
    runtime.period = Date.now()
    runtime.calls = 0
  }
  if (++runtime.calls > 200) {
    error(`${runtime.extension.id}: message limit exceeded`)
    shutdown(runtime)
    return
  }
  // A reply whose request already timed out (or was never sent): that call has failed, so drop it.
  if (message.reply !== undefined) return
  if (message.method === 'ready') {
    runtime.resolveReady()
    return
  }
  if (message.method === 'failed') {
    runtime.rejectReady(new Error(String(message.error)))
    shutdown(runtime)
    return
  }
  if (
    !Number.isSafeInteger(message.id) ||
    typeof message.method !== 'string' ||
    !Array.isArray(message.args)
  ) {
    shutdown(runtime)
    return
  }
  if (++runtime.inflight > 32) {
    shutdown(runtime)
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const controller = new AbortController()
  try {
    const result = await Promise.race([
      api(runtime, message.method, message.args, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error('API call timed out'))
        }, apiTimeout(message.method))
      }),
    ])
    if (!runtime.disposed) send(runtime, { reply: message.id, result: result ?? null })
  } catch (e) {
    if (!runtime.disposed) send(runtime, { reply: message.id, error: String(e) })
  } finally {
    clearTimeout(timer)
    runtime.inflight--
    if (runtime.inflight === 0) retireStale()
  }
}
/** Start the extensions that activate eagerly, except `caller`, which may still be activating. */
async function activateProviders(caller?: string, project?: Project, taskId?: string | null) {
  if (!useStore.getState().project) return
  await Promise.all(
    active()
      .filter(
        (e) => !e.manifest.activationEvents.length && !quarantined.has(e.id) && e.id !== caller,
      )
      .map((e) => activateExtension(e, project, taskId).catch(error)),
  )
}
/**
 * Ask every ready context provider about each component, all in parallel. A provider's
 * timeouts in one collection count as a single strike, so a slow one isn't stopped at once.
 * Providers answer for `task`, the task the agent runs in (none for the open worktree).
 */
async function collectContext(
  project: Project,
  ids: string[],
  caller?: string,
  task?: string,
): Promise<ContextSection[]> {
  const taskId = task ?? null
  const hold = collectingKey(project.projectId ?? '', taskId)
  collecting.set(hold, (collecting.get(hold) ?? 0) + 1)
  try {
    return await collectFor(project, ids, taskId, caller)
  } finally {
    const left = (collecting.get(hold) ?? 1) - 1
    if (left) collecting.set(hold, left)
    else collecting.delete(hold)
    // A non-active task's runtimes were only kept for this briefing.
    retireStale()
  }
}
async function collectFor(
  project: Project,
  ids: string[],
  taskId: string | null,
  caller?: string,
): Promise<ContextSection[]> {
  await activateProviders(caller, project, taskId)
  const current = epoch
  const components = project.components.filter((c) => !ids.length || ids.includes(c.id))
  const asks = [...runtimes.values()]
    .filter(
      (r) =>
        r.projectId === project.projectId &&
        r.taskId === taskId &&
        r.isReady &&
        r.providers.has('context'),
    )
    .map(async (runtime) => {
      let timedOut = false
      const answers = await Promise.all(
        components.map(async (component) => {
          try {
            const body = await request(runtime, 'provider', 'context', [component], 2000, false)
            if (typeof body !== 'string' || !body) return []
            // The backend names the extension in the title and marks the body untrusted.
            return [
              { source: runtime.extension.id, title: component.name, body: body.slice(0, 32768) },
            ]
          } catch (e) {
            if (e instanceof Timeout) timedOut = true
            else error(e)
            return []
          }
        }),
      )
      if (timedOut) {
        error(`${runtime.extension.id}: context provider timed out`)
        strike(runtime)
      }
      return answers.flat()
    })
  const sections = (await Promise.all(asks)).flat()
  return current === epoch ? sections : []
}
let badgeDue = Infinity
let badgeRunning = false
let badgeFinished = -Infinity
let queuedBadge: 'agent' | 'prompt' | undefined

function invalidateBadges() {
  badgeEpoch++
  clearTimeout(badgeTimer)
  badgeDue = Infinity
  badgeRunning = false
  badgeFinished = -Infinity
  queuedBadge = undefined
}

function scheduleBadges(agent = false) {
  if (!installed) return
  if (badgeRunning) {
    if (!agent || !queuedBadge) queuedBadge = agent ? 'agent' : 'prompt'
    return
  }
  const now = Date.now()
  const due = Math.max(now + 150, agent ? badgeFinished + 2000 : 0)
  if (due >= badgeDue) return
  clearTimeout(badgeTimer)
  badgeDue = due
  const generation = badgeEpoch
  badgeTimer = setTimeout(() => {
    badgeDue = Infinity
    badgeRunning = true
    void refreshBadges(generation)
      .catch(error)
      .finally(() => {
        if (generation !== badgeEpoch) return
        badgeRunning = false
        badgeFinished = Date.now()
        const queued = queuedBadge
        queuedBadge = undefined
        if (queued) scheduleBadges(queued === 'agent')
      })
  }, due - now)
}
async function refreshBadges(generation: number) {
  await activateProviders()
  if (generation !== badgeEpoch) return
  const current = epoch
  const projectId = useStore.getState().project?.id
  const taskId = useStore.getState().activeTask
  const components = useStore.getState().toProject().components
  const providers = [...runtimes.values()].filter((r) => isCurrent(r) && r.providers.has('badges'))
  const collected = await Promise.all(
    providers.map(async (runtime) => {
      const byComponent = new Map<string, ExtensionBadge>()
      for (const component of components) {
        if (generation !== badgeEpoch || current !== epoch || runtime.disposed) return byComponent
        try {
          const badge = (await request(
            runtime,
            'provider',
            'badges',
            [component],
            2000,
          )) as ExtensionBadge | null
          if (badge && typeof badge.text === 'string')
            byComponent.set(component.id, {
              text: badge.text.slice(0, 40),
              tone: ['info', 'success', 'warning', 'error'].includes(badge.tone ?? '')
                ? badge.tone
                : 'info',
              tooltip: typeof badge.tooltip === 'string' ? badge.tooltip.slice(0, 500) : undefined,
            })
        } catch (e) {
          error(e)
          break
        }
      }
      return byComponent
    }),
  )
  const result: Record<string, ExtensionBadge[]> = {}
  for (const component of components) {
    for (const byComponent of collected) {
      const badge = byComponent.get(component.id)
      if (badge) (result[component.id] ??= []).push(badge)
    }
  }
  if (
    current === epoch &&
    generation === badgeEpoch &&
    useStore.getState().project?.id === projectId &&
    useStore.getState().activeTask === taskId &&
    JSON.stringify(result) !== JSON.stringify(useStore.getState().extensionBadges)
  )
    useStore.getState().setExtensionBadges(result)
}
export async function activateView(id: string) {
  const extension = active().find((e) => e.manifest.contributes.views.some((v) => v.id === id))
  if (extension) await activateExtension(extension)
}
export function bindViewFrame(id: string, frame: HTMLIFrameElement | null) {
  if (frame) viewFrames.set(id, frame)
  else viewFrames.delete(id)
}
export function startExtensionHost() {
  if (getCurrentWebviewWindow().label !== MAIN_WINDOW_LABEL) return () => {}
  installed = true
  window.addEventListener('message', onMessage)
  setContextCollector(collectContext)
  const project = useStore.getState().project ? useStore.getState().toProject() : null
  lastProjectKey = JSON.stringify([projectKey(project), useStore.getState().activeTask])
  // Pop-outs send only ids; answer from the main window's own map.
  const unsubscribeContext = serveContextRequests((projectId, ids, task) => {
    const entry = useStore.getState().captureProjects()[projectId]
    if (!entry?.state?.project) return Promise.resolve([])
    return collectContext(projectFromState(entry.state), ids, undefined, task)
  })
  let sessions = settledSessions(useStore.getState().sessions)
  const unsubscribe = useStore.subscribe((s, previous) => {
    const next = settledSessions(s.sessions)
    const changed = next !== sessions || s.gitChanges !== previous.gitChanges
    sessions = next
    if (
      s.extensions !== previous.extensions ||
      s.project?.id !== previous.project?.id ||
      s.activeTask !== previous.activeTask
    )
      invalidateBadges()
    else if (changed) scheduleBadges(true)
    if (s.stories !== previous.stories)
      // Another project's board is no earlier state of this one.
      notifyStories(s.project?.id === previous.project?.id ? previous.stories : null)
    if (
      s.project !== previous.project ||
      s.activeTask !== previous.activeTask ||
      s.projects !== previous.projects
    )
      retireStale()
    if (s.extensions !== previous.extensions) {
      stopping = stopping.then(deactivateAll)
      void stopping
        .then(async () => {
          if (!installed) return
          await activationEvent('onStartup')
          await projectActivation()
        })
        .catch(error)
    } else if (
      s.project !== previous.project ||
      s.nodes !== previous.nodes ||
      s.edges !== previous.edges ||
      s.selectedId !== previous.selectedId ||
      s.activeTask !== previous.activeTask
    ) {
      scheduleNotify()
      if (s.project?.id !== previous.project?.id || s.activeTask !== previous.activeTask) {
        useStore.setState({ extensionViews: {}, extensionBadges: {} })
        void projectActivation().catch(error)
      }
    }
  })
  setCheckRunner(runChecks)
  const unsubscribeAuto = onAutoChange((change) => void notifyAuto(change).catch(error))
  void activationEvent('onStartup').then(projectActivation).catch(error)
  return () => {
    installed = false
    invalidateBadges()
    setCheckRunner(null)
    unsubscribeAuto()
    clearTimeout(notifyTimer)
    unsubscribe()
    unsubscribeContext()
    window.removeEventListener('message', onMessage)
    setContextCollector(undefined)
    stopping = stopping.then(deactivateAll)
  }
}
const CHECK_TIMEOUT = 60_000
/** Time an `auto.onDidChange` listener has to finish async work (such as a webhook) before a
 * background worktree's host may retire. */
const AUTO_EVENT_TIMEOUT = 60_000
/** Hold a project/task's hosts while Auto needs them, even for a worktree on no screen. */
async function holding<T>(projectId: string, taskId: string | null, work: () => Promise<T>) {
  const hold = collectingKey(projectId, taskId)
  collecting.set(hold, (collecting.get(hold) ?? 0) + 1)
  try {
    return await work()
  } finally {
    const left = (collecting.get(hold) ?? 1) - 1
    if (left) collecting.set(hold, left)
    else collecting.delete(hold)
    retireStale()
  }
}
function projectFor(projectId: string) {
  const entry = useStore.getState().captureProjects()[projectId]
  return entry?.state?.project ? projectFromState(entry.state) : null
}
let refreshing: Promise<void> | undefined

async function runChecks(req: CheckRequest): Promise<CheckOutcome[]> {
  const results = await runAcrossReloads(req, () => refreshing ?? stopping, runRegisteredChecks)
  return results.map((result) =>
    result.status === 'notRun' && quarantined.has(result.extensionId)
      ? { ...result, reloadRequired: true }
      : result,
  )
}

async function runRegisteredChecks(req: CheckRequest): Promise<CheckOutcome[]> {
  const project = projectFor(req.projectId)
  if (!project) return req.checks.map((id) => notRun(id, 'Project unavailable'))
  return holding(req.projectId, req.taskId, async () => {
    const groups = new Map<string, string[]>()
    for (const id of req.checks) {
      const [owner] = id.split(':')
      if (!groups.has(owner)) groups.set(owner, [])
      groups.get(owner)!.push(id)
    }
    const results = await Promise.all(
      Array.from(groups, async ([extensionId, ids]) => {
        const unavailable = (detail: string) => ids.map((id) => notRun(id, detail))
        const extension = useStore
          .getState()
          .extensions.extensions.find((e) => e.id === extensionId)
        if (!extension) return unavailable('Extension is not installed')
        if (extension.errors.length) return unavailable('Extension failed to load')
        if (!extension.enabled) return unavailable('Extension is not enabled')
        if (quarantined.has(extensionId))
          return unavailable('Extension stopped; reload extensions to retry')
        const declared = extension.manifest.contributes.reviewChecks ?? []
        const lookup = (id: string) => declared.find((c) => id === `${extensionId}:${c.id}`)
        const removed = 'Extension no longer provides this check'
        if (!ids.some(lookup)) return unavailable(removed)
        let runtime
        try {
          runtime = await activateExtension(extension, project, req.taskId)
        } catch (e) {
          return unavailable(String(e))
        }
        if (!runtime) return unavailable('Extension could not activate')
        const extensionName = extension.manifest.displayName ?? extensionId
        return Promise.all(
          ids.map(async (id) => {
            const check = lookup(id)
            if (!check) return notRun(id, removed)
            const info = {
              id,
              extensionId,
              extensionName,
              title: `${extensionName}: ${check.title}`,
            }
            if (!runtime.checks.has(check.id))
              return { ...notRun(id, 'Extension did not register this check'), ...info }
            try {
              const raw = await request(
                runtime,
                'provider',
                `${REVIEW_CHECK_PREFIX}${check.id}`,
                [{ taskId: req.taskId, componentIds: req.componentIds }],
                CHECK_TIMEOUT,
                false,
              )
              const outcome = checkOutcome(raw, req.severityFloor)
              return { ...info, ...outcome }
            } catch (e) {
              return { ...notRun(id, String(e)), ...info }
            }
          }),
        )
      }),
    )
    return results.flat()
  })
}
/** Tell hosts with `auto:read` in the run's project and worktree that it moved, starting
 * those that activate `onAutoRun`, and holding background worktree hosts until async listeners
 * settle. */
async function notifyAuto(change: AutoChange) {
  const project = projectFor(change.projectId)
  if (!project) return
  const readers = active().filter((e) => e.manifest.permissions.includes('auto:read'))
  if (!readers.length) return
  await holding(change.projectId, change.taskId, async () => {
    await Promise.all(
      readers.map(async (extension) => {
        const key = runtimeKey(change.projectId, change.taskId, extension.id)
        const existing = runtimes.get(key)
        // Wait for a host that is still activating so its `auto.onDidChange` listener is registered.
        const runtime = existing
          ? await existing.ready.then(() => existing).catch(() => undefined)
          : extension.manifest.activationEvents.includes('onAutoRun')
            ? await activateExtension(extension, project, change.taskId).catch((e) => {
                error(e)
                return undefined
              })
            : undefined
        if (runtime && !runtime.disposed) {
          await request(runtime, 'event', 'auto', [change], AUTO_EVENT_TIMEOUT, false).catch(error)
        }
      }),
    )
  })
}
export async function refreshExtensions(registry?: Awaited<ReturnType<typeof ipc.listExtensions>>) {
  const load = loadExtensions(registry)
  refreshing = load
  try {
    await load
  } finally {
    if (refreshing === load) refreshing = undefined
  }
}
async function loadExtensions(registry?: Awaited<ReturnType<typeof ipc.listExtensions>>) {
  const [extensions, devices] = await Promise.all([
    registry ?? ipc.listExtensions(),
    ipc.listDevices(),
  ])
  const s = useStore.getState()
  s.setExtensions(extensions)
  s.setDevices(devices)
  void linkWorkspaceTerminals()
}
export function selectedComponent(): Component | null {
  const s = useStore.getState()
  return s.toProject().components.find((c) => c.id === s.selectedId) ?? null
}

const projectFromState = (s: import('../store').ProjectState): Project => projectFrom(s)
function stateForRuntime(runtime: Runtime) {
  const global = useStore.getState()
  const entry = global.captureProjects()[runtime.projectId]
  const scoped = entry?.state
  return {
    ...global,
    ...scoped,
    project:
      scoped?.project ??
      (runtime.project
        ? { id: runtime.projectId, name: runtime.project.name, root: runtime.project.root }
        : null),
    activeTask: runtime.taskId,
    toProject: () => (scoped ? projectFromState(scoped) : runtime.project!),
  }
}

function setRuntimeView(runtime: Runtime, view: string, html: string) {
  const s = useStore.getState()
  runtime.renderedViews.set(view, html)
  if (isCurrent(runtime)) {
    s.setExtensionView(view, html)
    return
  }
  const entry = s.projects[runtime.projectId]
  if (!entry?.state || entry.state.activeTask !== runtime.taskId) return
  useStore.setState({
    projects: {
      ...s.projects,
      [runtime.projectId]: {
        ...entry,
        state: { ...entry.state, extensionViews: { ...entry.state.extensionViews, [view]: html } },
      },
    },
  })
}
