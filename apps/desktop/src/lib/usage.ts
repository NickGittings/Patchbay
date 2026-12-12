import { commandProfile } from './agentProfiles'
import { LOCAL_SOURCE, localModelId } from './localModels'
import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import { useStore } from '../store'
import type {
  ProviderUsage,
  SessionState,
  Usage,
  UsageProvider,
  UsageSettings,
  UsageWaitWindow,
  UsageWindow,
} from '../types'
import { AGENT_PROVIDERS, baseProvider, isAgentProvider, providerLabel } from './providers'
import { onUsageChanged, usageRead } from './ipc'
import { sendUsageNotification } from './notifications'
export { restoredUsage, mergeRestoredUsage, parseThreshold } from './usageSettings'

export type UsageLevel = 'ok' | 'warn' | 'limit'
export const USAGE_PROVIDERS = AGENT_PROVIDERS
export const USAGE_MINIMIZED_KEY = 'patchbay.usageMinimized'

/** Providers minimized in the Usage rail, persisted per machine. */
export function readMinimizedProviders(): UsageProvider[] {
  try {
    const raw = localStorage.getItem(USAGE_MINIMIZED_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter(isAgentProvider))]
  } catch {
    return []
  }
}

export function saveMinimizedProviders(providers: readonly UsageProvider[]) {
  try {
    localStorage.setItem(USAGE_MINIMIZED_KEY, JSON.stringify(providers))
  } catch {
    // Keep the preference in memory when storage is unavailable.
  }
}
/** How each provider's usage reaches Patchbay, as the usage panel explains it. A `Record`, so a
 * new provider must say whether core `usage::read_provider` reads it and what an empty reading
 * means. */
export const USAGE_SOURCES: Record<
  UsageProvider,
  { read: false; note: string } | { read: true; empty: string }
> = {
  claude: {
    read: true,
    empty:
      'No current usage yet. Start an interactive Pro or Max session and wait for a response. Other plans may not report limits.',
  },
  codex: {
    read: true,
    empty: 'No current usage in local Codex session logs. Start a Codex session to report limits.',
  },
  antigravity: {
    read: true,
    empty: 'Antigravity reported no current windows. Install and sign in to the Antigravity CLI.',
  },
  muse: { read: false, note: "Muse doesn't report usage to Patchbay yet." },
}
export const USAGE_WINDOWS = ['fiveHour', 'weekly'] as const
export const providerName = (provider: UsageProvider) => providerLabel(provider)
/** The usage a provider spends, if Patchbay reads it: a `claude:<profile>` spends Claude's. */
export function usageProvider(provider: string | null | undefined): UsageProvider | null {
  return baseProvider(provider)
}
export const windowName = (window: 'fiveHour' | 'weekly') =>
  window === 'fiveHour' ? '5-hour' : 'weekly'

/** Active window for a provider slot: with quota groups, the worst unexpired group. */
function activeWindow(
  reading: ProviderUsage | null | undefined,
  key: 'fiveHour' | 'weekly',
  now: number,
): UsageWindow | null {
  const candidates = reading?.groups?.length ? reading.groups.map((g) => g[key]) : [reading?.[key]]
  let worst: UsageWindow | null = null
  for (const w of candidates) {
    if (!w || w.resetsAtMs <= now) continue
    if (
      !worst ||
      w.usedPercent > worst.usedPercent ||
      (w.usedPercent === worst.usedPercent && w.resetsAtMs > worst.resetsAtMs)
    )
      worst = w
  }
  return worst
}

/** Composer warnings describe provider exhaustion independently of Auto and notifications. */
export function exhaustedWindows(
  usage: Usage | null,
  provider: string | null | undefined,
  now: number,
) {
  const key = usageProvider(provider)
  if (!key) return []
  return USAGE_WINDOWS.flatMap((window) => {
    const value = activeWindow(usage?.[key], window, now)
    return value && value.usedPercent >= 100 ? [{ provider: key, key: window, window: value }] : []
  })
}

type UsagePreset = {
  command: string
  adapter?: import('../types').AgentProvider | null
  source?: string
}

/** The provider a plain command runs, as core's `context::command_provider` recognises it. */
function commandProvider(command: string) {
  if (/[;&|]/.test(command)) return null
  const tokens = (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((token) =>
    token.replace(/^["']|["']$/g, ''),
  )
  let program = tokens[0] === 'env' ? 1 : 0
  while (/^[A-Za-z_]\w*=/.test(tokens[program] ?? '')) program++
  const name = tokens[program]
    ?.split(/[/\\]/)
    .pop()
    ?.toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '')
  if (name === 'agy') return 'antigravity'
  return name && isAgentProvider(name) ? name : null
}

/** The subscription a preset spends; OpenRouter profiles and local models spend none. */
export function presetProvider(preset: UsagePreset): UsageProvider | null {
  if (preset.source === LOCAL_SOURCE || localModelId(preset.command)) return null
  const profile = commandProfile(preset.command)
  if (profile) return profile.openRouter ? null : 'claude'
  return preset.adapter !== undefined && preset.adapter !== null
    ? usageProvider(preset.adapter)
    : commandProvider(preset.command)
}

/** Exhausted windows of the subscription a preset would spend. */
export function presetExhausted(usage: Usage | null, preset: UsagePreset, now: number) {
  return exhaustedWindows(usage, presetProvider(preset), now)
}

export function usageLevel(window: UsageWindow, settings: UsageSettings): UsageLevel {
  if (window.usedPercent >= settings.pausePercent) return 'limit'
  return window.usedPercent >= settings.warnPercent ? 'warn' : 'ok'
}

/** Active windows at a warning or limit threshold, shared by badges, alerts and Auto. */
export function usageWarnings(usage: Usage | null, settings: UsageSettings, now: number) {
  return USAGE_PROVIDERS.flatMap((provider) =>
    USAGE_WINDOWS.flatMap((key) => {
      const window = activeWindow(usage?.[provider], key, now)
      if (!window) return []
      const level = usageLevel(window, settings)
      return level === 'ok' ? [] : [{ provider, key, window, level }]
    }),
  )
}

/** A reset later than today names its day, and a week or more away its date. */
export function resetLabel(resetsAtMs: number, now: number): string {
  const reset = new Date(resetsAtMs)
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }
  if (reset.toDateString() === new Date(now).toDateString())
    return reset.toLocaleTimeString([], time)
  const far = resetsAtMs - now >= 6 * 86_400_000
  return reset.toLocaleString([], {
    weekday: 'short',
    ...(far ? { month: 'short', day: 'numeric' } : {}),
    ...time,
  })
}

function limitMessage(
  provider: UsageProvider,
  key: 'fiveHour' | 'weekly',
  w: UsageWindow,
  now: number,
) {
  return `${providerName(provider)} ${windowName(key)} limit is ${Math.round(w.usedPercent)}% used; resets ${resetLabel(w.resetsAtMs, now)}`
}

export function usageBlock(
  usage: Usage | null,
  provider: UsageProvider | null,
  settings: UsageSettings,
  now: number,
): string | null {
  if (!settings.gateAuto || !provider) return null
  for (const warning of usageWarnings(usage, settings, now))
    if (warning.provider === provider && warning.level === 'limit')
      return limitMessage(provider, warning.key, warning.window, now)
  return null
}

/** Whether readings taken after `sinceMs` show each waited window present, unexpired and back
 * under its limit, as after a limit reset that leaves the reset time unchanged. A missing
 * reading or window is unknown, so it never clears a wait. */
export function usageClearedSince(
  usage: Usage | null,
  windows: readonly UsageWaitWindow[],
  sinceMs: number,
  settings: UsageSettings,
  now: number,
) {
  const warnings = usageWarnings(usage, settings, now)
  const blocked = (provider: UsageProvider) =>
    exhaustedWindows(usage, provider, now).length > 0 ||
    (settings.gateAuto && warnings.some((w) => w.provider === provider && w.level === 'limit'))
  return (
    windows.length > 0 &&
    windows.every(({ provider, key }) => {
      const reading = usage?.[provider]
      const window = activeWindow(reading, key, now)
      return !!reading && reading.observedMs > sinceMs && !!window && !blocked(provider)
    })
  )
}

/** Time until a reset: minutes, then hours, then days. */
export function resetsIn(resetsAtMs: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((resetsAtMs - now) / 60_000))
  if (minutes < 60) return `${minutes} min`
  if (minutes < 1440) {
    const rest = minutes % 60
    return `${Math.floor(minutes / 60)} hr${rest ? ` ${rest} min` : ''}`
  }
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  return `${days} ${days === 1 ? 'day' : 'days'}${hours ? ` ${hours} hr` : ''}`
}

/** Snapshot age is explicit because Claude refreshes only while an interactive session runs. */
/** What a screen reader hears for a minimized provider's error badge. */
export function usageErrorText(provider: string, error: string) {
  return `${provider} usage error: ${error}`
}

export function usageAge(observedMs: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - observedMs) / 60_000))
  if (minutes < 1) return 'as of just now'
  if (minutes < 60) return `as of ${minutes} min ago`
  if (minutes < 1440) return `as of ${Math.floor(minutes / 60)} hr ago`
  const days = Math.floor(minutes / 1440)
  return `as of ${days} ${days === 1 ? 'day' : 'days'} ago`
}

/** Resets a provider reports relative to each event drift between reports; within this they
 * are the same window. */
const RESET_TOLERANCE_MS = 120_000

/** The seen id of this window and level, reusing one recorded for a slightly different reset. */
function alertId(seen: Set<string>, prefix: string, resetsAtMs: number, level: UsageLevel) {
  for (const id of seen) {
    const [provider, key, reset, seenLevel] = id.split(':')
    if (
      `${provider}:${key}:` === prefix &&
      seenLevel === level &&
      Math.abs(Number(reset) - resetsAtMs) <= RESET_TOLERANCE_MS
    )
      return id
  }
  return `${prefix}${resetsAtMs}:${level}`
}

/** One alert per provider/window/reset/level, even after usage falls and rises again. */
export function usageAlerts(
  usage: Usage | null,
  settings: UsageSettings,
  now: number,
  seen: Set<string>,
): string[] {
  const alerts: string[] = []
  for (const { provider, key, window: w, level } of usageWarnings(usage, settings, now)) {
    const prefix = `${provider}:${key}:`
    const id = alertId(seen, prefix, w.resetsAtMs, level)
    if (!seen.has(id)) alerts.push(limitMessage(provider, key, w, now))
    seen.add(id)
    // Jumping straight to the pause threshold also passes the warning threshold.
    if (level === 'limit' && w.usedPercent >= settings.warnPercent)
      seen.add(alertId(seen, prefix, w.resetsAtMs, 'warn'))
  }
  // A temporarily absent window must not re-alert when the same reset reappears.
  for (const id of seen) if (Number(id.split(':')[2]) <= now) seen.delete(id)
  return alerts
}

/** A run exited or an agent finished its turn: the moments usage may have moved. */
export function usageMoved(prev: SessionState | undefined, next: SessionState): boolean {
  if (!prev || prev === next) return false
  if (prev.running && !next.running) return true
  const agent = next.status?.agent
  if (!next.running || agent?.state !== 'review') return false
  const before = prev.status?.agent
  return before?.state !== 'review' || before.sinceMs !== agent.sinceMs
}

type UsageState = {
  usage: Usage | null
  error: string | null
}

export const useUsage = create(
  subscribeWithSelector<UsageState>(() => ({
    usage: null,
    error: null,
  })),
)
let reading: Promise<Usage | null> | undefined
/** Share pending reads, unless a mutation needs a fresh snapshot. Superseded reads cannot
 * overwrite the newer result or clear its pending promise. `force` also waits for provider CLIs
 * whose readings core refreshes in the background and reuses for a few minutes. */
export function refreshUsage({ fresh = false, force = false } = {}): Promise<Usage | null> {
  if (reading && !fresh && !force) return reading
  const pending = Promise.resolve()
    .then(() => usageRead(force))
    .then((usage) => {
      if (reading === pending) useUsage.setState({ usage, error: null })
      return usage
    })
    .catch((error) => {
      if (reading === pending) useUsage.setState({ error: String(error) })
      return useUsage.getState().usage
    })
    .finally(() => {
      if (reading === pending) reading = undefined
    })
  reading = pending
  return pending
}

/** Main-window observer; subscriptions and timers are disposed with App. */
export function followUsage() {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const seen = new Set<string>()
  const warn = () => {
    const s = useStore.getState()
    if (disposed || s.restoring) return
    // Consume thresholds even while delivery is disabled, so re-enabling doesn't replay them.
    const messages = usageAlerts(useUsage.getState().usage, s.usageSettings, Date.now(), seen)
    if (!s.notifications.enabled || !s.notifications.usageLimits || !messages.length) return
    const body = messages.join('\n')
    // Keep a toast even when native delivery succeeds, so it is available on return.
    s.setNotificationToast({ message: body, sessions: [], kind: 'warning', heading: 'Usage limit' })
    if (!document.hasFocus())
      void sendUsageNotification(body, () => {
        const s = useStore.getState()
        return (
          !disposed &&
          !document.hasFocus() &&
          s.notifications.enabled &&
          s.notifications.usageLimits
        )
      })
  }
  const refresh = () => void refreshUsage()
  const stopUsage = useUsage.subscribe((s) => s.usage, warn)
  const stopStore = useStore.subscribe((s, prev) => {
    if (
      s.usageSettings !== prev.usageSettings ||
      s.notifications !== prev.notifications ||
      s.restoring !== prev.restoring
    )
      warn()
    // Compares only the run and turn fields, so a replaced map of unchanged sessions stays cheap.
    if (
      s.sessions !== prev.sessions &&
      Object.entries(s.sessions).some(([id, next]) => usageMoved(prev.sessions[id], next))
    ) {
      clearTimeout(timer)
      // Claude debounces its own capture; let the last response reach disk first.
      timer = setTimeout(refresh, 700)
    }
  })
  const interval = setInterval(refresh, 60_000)
  let unlisten: (() => void) | undefined
  void onUsageChanged?.(() => {
    if (!disposed) refresh()
  })?.then((stop) => {
    if (disposed) stop()
    else unlisten = stop
  })
  window.addEventListener('focus', refresh)
  refresh()
  return () => {
    disposed = true
    stopUsage()
    stopStore()
    clearTimeout(timer)
    clearInterval(interval)
    unlisten?.()
    window.removeEventListener('focus', refresh)
  }
}
