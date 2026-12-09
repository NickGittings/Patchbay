/**
 * Patchbay's own review of an extension's writes: a file it wants to write or map changes it
 * proposes. The person sees exactly what changes before anything is written; extension code
 * only learns whether they accepted.
 */
export type ReviewRequest =
  | {
      kind: 'file'
      extensionId: string
      extensionName: string
      projectId: string
      taskId: string | null
      path: string
      text: string
      /** The file now, or null for a new file. */
      current: { text: string; fingerprint: string } | null
    }
  | {
      kind: 'map'
      extensionId: string
      extensionName: string
      projectId: string
      changes: unknown[]
      descriptions: string[]
    }

export type PendingReview = ReviewRequest & { id: number }

let current: (PendingReview & { resolve: (accepted: boolean) => void }) | null = null
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

/** Resolves true once the change is applied, false on Reject or a newer request. */
export function requestReview(request: ReviewRequest): Promise<boolean> {
  current?.resolve(false)
  return new Promise((resolve) => {
    current = { ...request, id: nextId++, resolve }
    emit()
  })
}

export function settleReview(id: number, accepted: boolean) {
  if (current?.id !== id) return
  const { resolve } = current
  current = null
  emit()
  resolve(accepted)
}

export function subscribeReview(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const pendingReview = (): PendingReview | null => current
