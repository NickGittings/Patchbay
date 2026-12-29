import { invoke } from '@tauri-apps/api/core'
import { confirmAction } from './confirm'

export const HISTORY_DAYS_SETTING = 'historyDays'
export const DEFAULT_HISTORY_DAYS = 30
const HISTORY_DAY_OPTIONS = [7, DEFAULT_HISTORY_DAYS, 90]
// Largest whole day count that fits in a u64 millisecond duration in core.
const MAX_HISTORY_DAYS = 213_503_982_334

export function historyDays(settings: Record<string, unknown>): number {
  const days = settings[HISTORY_DAYS_SETTING]
  return typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= MAX_HISTORY_DAYS
    ? days
    : DEFAULT_HISTORY_DAYS
}

/** Day limits to offer besides Keep forever (0), including an already saved other value. */
export function historyDayOptions(saved: number): number[] {
  return [...new Set([...HISTORY_DAY_OPTIONS, saved])].filter(Boolean).sort((a, b) => a - b)
}

interface HistoryPreview {
  messages: number
  runs: number
}

export async function confirmHistoryChange(current: number, days: number): Promise<boolean> {
  if (days === 0 || (current !== 0 && days >= current)) return true

  let message: string
  try {
    const { messages, runs } = await invoke<HistoryPreview>('preview_history', { days })
    message = `Cleanup would permanently remove ${messages} Chat message${messages === 1 ? '' : 's'} and ${runs} archived run${runs === 1 ? '' : 's'} from currently open projects.`
  } catch {
    message =
      'Could not count the Chat messages and archived runs that cleanup would permanently remove.'
  }
  return confirmAction({
    title: `Shorten history to ${days} days?`,
    message,
    detail: 'This applies to all projects on this machine, including projects you open later.',
    confirmLabel: 'Shorten history',
  })
}
