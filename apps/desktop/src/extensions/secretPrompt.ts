/**
 * Patchbay's own credential prompt for extensions. The person types the value here and it goes
 * straight to the keychain (`extension_secret_set`); extension code only learns whether it saved.
 */
export interface SecretRequest {
  extensionId: string
  extensionName: string
  name: string
  hosts: string[]
  /** The extension's short label, such as "GitHub token". */
  label: string
  /** The extension's own explanation, shown as plain text. */
  description?: string
}

export interface PendingSecret extends SecretRequest {
  id: number
  saving: boolean
}

let current: (PendingSecret & { resolve: (saved: boolean) => void }) | null = null
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

/** Resolves true once the value is saved, false if cancelled before saving. */
export function promptSecret(request: SecretRequest): Promise<boolean> {
  if (!current?.saving) current?.resolve(false)
  return new Promise((resolve) => {
    current = {
      ...request,
      label: request.label.slice(0, 80),
      description: request.description?.slice(0, 500),
      id: nextId++,
      saving: false,
      resolve,
    }
    emit()
  })
}

export function cancelSecret(id: number) {
  if (current?.id !== id) return
  if (!current.saving) current.resolve(false)
  current = null
  emit()
}

/** A dismissed or replaced form leaves its pending result with the write. */
export async function saveSecret(id: number, write: () => Promise<void>) {
  if (current?.id !== id || current.saving) return
  const saving = { ...current, saving: true }
  current = saving
  emit()
  try {
    await write()
  } catch (error) {
    if (current !== saving) {
      saving.resolve(false)
    } else {
      current = { ...saving, saving: false }
      emit()
    }
    throw error
  }
  saving.resolve(true)
  if (current === saving) {
    current = null
    emit()
  }
}

export function subscribeSecret(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const pendingSecret = (): PendingSecret | null => current
