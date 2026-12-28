import { emit } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
export const SHARED_EVENT = 'patchbay://shared-changed'
export function sharedChanged<T>(value: T) {
  if (globalThis.window) void emit(SHARED_EVENT, getCurrentWindow().label).catch(() => {})
  return value
}
