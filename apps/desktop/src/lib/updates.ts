import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { useStore } from '../store'

export const UPDATE_CHECK_SETTING = 'checkForUpdates'
export const UPDATE_CACHE_KEY = 'patchbay.updateCheck'
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
export const RELEASES_URL = 'https://github.com/NickGittings/Patchbay/releases'

export interface UpdateCheck {
  current: string
  latest: string
  available: boolean
  notesUrl: string
  checkedMs: number
}

interface UpdateCache {
  result?: UpdateCheck
  dismissedVersion?: string | null
}

interface UpdatesState {
  result: UpdateCheck | null
  checking: boolean
  error: string
  dismissedVersion: string | null
}

const checkForUpdatesIpc = () => invoke<UpdateCheck>('check_for_updates')

export function updateCheckEnabled(settings: Record<string, unknown>): boolean {
  return settings[UPDATE_CHECK_SETTING] !== false
}

export function safeReleaseNotesUrl(value: string): string {
  try {
    const parsed = new URL(value)
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      !parsed.port &&
      !parsed.username &&
      !parsed.password &&
      parsed.pathname.startsWith('/NickGittings/Patchbay/releases/')
    )
      return parsed.href
  } catch {
    // Fall back to the canonical releases page.
  }
  return RELEASES_URL
}

function readCache(): UpdateCache {
  try {
    const raw = localStorage.getItem(UPDATE_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as UpdateCache
    return typeof parsed === 'object' && parsed ? parsed : {}
  } catch {
    return {}
  }
}

function writeCache(cache: UpdateCache) {
  try {
    localStorage.setItem(UPDATE_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Storage may be unavailable; keep state in memory.
  }
}

const initialCache = readCache()

export const useUpdates = create<UpdatesState>(() => ({
  result: initialCache.result ?? null,
  checking: false,
  error: '',
  dismissedVersion:
    typeof initialCache.dismissedVersion === 'string' ? initialCache.dismissedVersion : null,
}))

export function isUpdateDue(
  result: UpdateCheck | null,
  nowMs: number,
  currentVersion?: string,
): boolean {
  if (!result || !result.checkedMs) return true
  if (currentVersion && result.current !== currentVersion) return true
  return nowMs - result.checkedMs >= CHECK_INTERVAL_MS
}

/** Discard a cached result recorded for a different installed version while keeping dismissal state. */
export function invalidateStaleUpdateCache(currentVersion: string): boolean {
  const cached = useUpdates.getState().result
  if (!cached || cached.current === currentVersion) return false
  const stored = readCache()
  writeCache({ dismissedVersion: stored.dismissedVersion ?? null })
  useUpdates.setState({ result: null })
  return true
}

export function shouldShowUpdateNotice(
  settings: Record<string, unknown>,
  state: Pick<UpdatesState, 'result' | 'dismissedVersion'>,
): boolean {
  return (
    updateCheckEnabled(settings) &&
    !!state.result?.available &&
    state.dismissedVersion !== state.result.latest
  )
}

export async function runUpdateCheck({ manual = false }: { manual?: boolean } = {}) {
  if (useUpdates.getState().checking) return
  useUpdates.setState({ checking: true, error: '' })
  try {
    const result = await checkForUpdatesIpc()
    const safe: UpdateCheck = { ...result, notesUrl: safeReleaseNotesUrl(result.notesUrl) }
    const dismissed = readCache().dismissedVersion ?? null
    writeCache({ result: safe, dismissedVersion: dismissed })
    useUpdates.setState({ result: safe, checking: false, error: '', dismissedVersion: dismissed })
  } catch (e) {
    useUpdates.setState({
      checking: false,
      error: manual ? String(e) : '',
    })
  }
}

export function dismissUpdate(version: string) {
  const current = readCache()
  writeCache({ ...current, dismissedVersion: version })
  useUpdates.setState({ dismissedVersion: version })
}

function isSmokeRun() {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as { __patchbaySmokeRun?: boolean }).__patchbaySmokeRun)
  )
}

/** Background daily update checker. Silent on errors; disabled cleanly when turned off or in smoke runs. */
export function followUpdates() {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let appVersion: string | undefined

  const schedule = (delayMs: number) => {
    clearTimeout(timer)
    if (stopped) return
    timer = setTimeout(evaluate, Math.max(1000, delayMs))
  }

  const evaluate = () => {
    if (stopped || isSmokeRun()) return
    if (appVersion) invalidateStaleUpdateCache(appVersion)
    const state = useStore.getState()
    if (state.restoring) return
    if (!updateCheckEnabled(state.workspaceSettings)) {
      clearTimeout(timer)
      useUpdates.setState({ error: '' })
      return
    }
    const now = Date.now()
    const cached = useUpdates.getState().result
    if (isUpdateDue(cached, now, appVersion)) {
      void runUpdateCheck({ manual: false }).finally(() =>
        schedule(
          isUpdateDue(useUpdates.getState().result, Date.now(), appVersion)
            ? 15 * 60_000
            : CHECK_INTERVAL_MS,
        ),
      )
    } else if (cached) {
      schedule(CHECK_INTERVAL_MS - (now - cached.checkedMs))
    }
  }

  const unsubscribe = useStore.subscribe((s, prev) => {
    if (
      s.restoring !== prev.restoring ||
      s.workspaceSettings[UPDATE_CHECK_SETTING] !== prev.workspaceSettings[UPDATE_CHECK_SETTING]
    )
      evaluate()
  })

  void getVersion()
    .then((version) => {
      if (stopped || !version) return
      appVersion = version
      if (invalidateStaleUpdateCache(version)) evaluate()
    })
    .catch(() => {})

  evaluate()

  return () => {
    stopped = true
    clearTimeout(timer)
    unsubscribe()
  }
}
