import { useStore } from '../store'
import { AGENT_PROVIDERS } from './providers'
import { type UsageProvider, type UsageWaitWindow } from '../types'

export const USAGE_RESUMES = 'usageResumes'
export type UsageOffer = {
  key: string
  projectId: string
  sid: string
  stoppedMs: number
  atMs: number
  providers: UsageProvider[]
  windows: UsageWaitWindow[]
  owner: string
}
type Choice = 'stay' | 'resume' | { wakeId: string }
export type UsageResume = Omit<UsageOffer, 'key' | 'owner'> & { choice: Choice }
export const wakeChoice = () => ({ wakeId: crypto.randomUUID().replaceAll('-', '') })
export function usageResumes(
  settings = useStore.getState().workspaceSettings,
): Record<string, UsageResume> {
  const raw = settings?.[USAGE_RESUMES]
  if (!raw || typeof raw !== 'object') return {}
  return Object.fromEntries(
    Object.entries(raw).filter(([key, r]: [string, UsageResume]) => {
      if (
        !r ||
        typeof r.projectId !== 'string' ||
        !r.projectId ||
        typeof r.sid !== 'string' ||
        !r.sid ||
        !Number.isSafeInteger(r.atMs) ||
        !Number.isSafeInteger(r.stoppedMs) ||
        r.stoppedMs <= 0 ||
        r.atMs <= r.stoppedMs
      )
        return false
      try {
        const tuple = JSON.parse(key)
        if (
          !Array.isArray(tuple) ||
          tuple.length !== 3 ||
          tuple[0] !== r.sid ||
          tuple[2] !== r.stoppedMs ||
          !(tuple[1] === null || Number.isSafeInteger(tuple[1]))
        )
          return false
      } catch {
        return false
      }
      return (
        (r.choice === 'resume' ||
          r.choice === 'stay' ||
          (typeof r.choice === 'object' &&
            typeof r.choice?.wakeId === 'string' &&
            /^[a-f0-9]{32}$/.test(r.choice.wakeId))) &&
        Array.isArray(r.providers) &&
        r.providers.length &&
        r.providers.every((p) => AGENT_PROVIDERS.includes(p)) &&
        Array.isArray(r.windows) &&
        r.windows.length &&
        r.windows.every(
          (w) =>
            w && r.providers.includes(w.provider) && (w.key === 'fiveHour' || w.key === 'weekly'),
        )
      )
    }),
  )
}
export function usageResumeOf(key: string): UsageResume | undefined {
  return usageResumes()[key]
}
export function scheduled(key: string) {
  const r = usageResumeOf(key)
  return !!r && r.choice !== 'stay'
}
let flush: (() => unknown) | undefined
export function registerUsageResumeFlush(fn: () => unknown) {
  flush = fn
}
function save(entries: Record<string, UsageResume>) {
  useStore.setState((s) => ({
    workspaceSettings: { ...s.workspaceSettings, [USAGE_RESUMES]: entries },
  }))
  void flush?.()
}
export function chooseLimitResume(
  { key, projectId, sid, atMs, stoppedMs, providers, windows }: UsageOffer,
  choice: Choice,
) {
  save({
    ...usageResumes(),
    [key]: { projectId, sid, atMs, stoppedMs, providers, windows, choice },
  })
}
export function cancelLimitWake(id: string) {
  const entries = usageResumes()
  for (const [key, r] of Object.entries(entries))
    if (typeof r.choice === 'object' && r.choice.wakeId === id)
      save({ ...entries, [key]: { ...r, choice: 'resume' } })
}
export function clearLimitResume(key: string) {
  const entries = usageResumes()
  if (entries[key]) {
    delete entries[key]
    save(entries)
  }
}
let quitting = false
export const markQuitting = () => {
  quitting = true
}
export const resetQuitting = () => {
  quitting = false
}
export const isQuitting = () => quitting
