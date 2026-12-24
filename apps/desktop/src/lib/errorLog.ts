import { invoke } from '@tauri-apps/api/core'

type Report = { source: string; error: unknown; componentStack?: string | null }
const recent = new Map<string, number>()
const RESIZE_LOOP = 'ResizeObserver loop'

export function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return error.message
    return typeof error === 'string' ? error : (JSON.stringify(error) ?? String(error))
  } catch {
    return 'Unknown error'
  }
}

export function errorDetails({ source, error, componentStack }: Report) {
  const id = new URLSearchParams(globalThis.location?.search).get('component')
  return [
    new Date().toISOString(),
    'Window: ' + (id ?? 'main'),
    'Source: ' + source,
    errorMessage(error),
    error instanceof Error && error.stack,
    componentStack,
    globalThis.navigator?.userAgent,
  ]
    .filter(Boolean)
    .join('\n')
}

export async function logError(report: Report) {
  try {
    const key = JSON.stringify([report.source, errorMessage(report.error)]).slice(0, 2048)
    const now = Date.now()
    if (now - (recent.get(key) ?? -Infinity) < 10000) return
    recent.delete(key)
    if (recent.size >= 64) recent.delete(recent.keys().next().value!)
    recent.set(key, now)
    await invoke('interface_error_log', { entry: errorDetails(report) })
  } catch (error) {
    console.error('Could not log interface error', error)
  }
}

export function installErrorLog() {
  window.addEventListener('error', (event) => {
    if (!event.message?.startsWith(RESIZE_LOOP))
      void logError({ source: 'window', error: event.error ?? event.message })
  })
  window.addEventListener('unhandledrejection', (event) => {
    void logError({ source: 'unhandledrejection', error: event.reason })
  })
}
