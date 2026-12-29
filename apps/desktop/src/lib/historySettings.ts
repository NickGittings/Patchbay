export const HISTORY_DAYS_SETTING = 'historyDays'
export const DEFAULT_HISTORY_DAYS = 30
// Largest whole day count that fits in a u64 millisecond duration in core.
const MAX_HISTORY_DAYS = 213_503_982_334

export function historyDays(settings: Record<string, unknown>): number {
  const days = settings[HISTORY_DAYS_SETTING]
  return typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= MAX_HISTORY_DAYS
    ? days
    : DEFAULT_HISTORY_DAYS
}
