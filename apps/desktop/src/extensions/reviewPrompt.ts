/**
 * Patchbay's own review of an extension's writes: a file it wants to write or map changes it
 * proposes. The person sees exactly what changes before anything is written; extension code
 * only learns whether they accepted. Requests queue in FIFO order so a later request never
 * replaces an open dialog or interrupts an in-flight accept.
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
      /** JSON signature of the map when previewed, checked before applying on Accept. */
      beforeSignature: string
      changes: unknown[]
      descriptions: string[]
    }

export type PendingReview = ReviewRequest & { id: number; accepting: boolean; cancelled?: boolean }

export interface ReviewOptions {
  /** Identifies the extension host so stopping it closes all of its open/queued reviews. */
  ownerKey?: string
  /** Aborting closes an unaccepted review (for example, when the API call times out). */
  signal?: AbortSignal
}

type QueueEntry = {
  review: PendingReview
  ownerKey?: string
  resolve: (accepted: boolean) => void
  cleanup: () => void
}

const queue: QueueEntry[] = []
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

function removeEntry(index: number, accepted: boolean) {
  const [entry] = queue.splice(index, 1)
  if (!entry) return
  entry.cleanup()
  if (index === 0) emit()
  entry.resolve(accepted)
}

/** Queue a review; resolves true once the change is applied, false on Reject, timeout or host stop. */
export function requestReview(
  request: ReviewRequest,
  options: ReviewOptions = {},
): Promise<boolean> {
  if (options.signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const id = nextId++
    const onAbort = () => cancelReview(id)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const entry: QueueEntry = {
      review: { ...request, id, accepting: false },
      ownerKey: options.ownerKey,
      resolve,
      cleanup: () => options.signal?.removeEventListener('abort', onAbort),
    }
    const wasEmpty = queue.length === 0
    queue.push(entry)
    if (wasEmpty) emit()
  })
}

/** Claim the write before starting IPC, even if the dialog remounts. */
export function setReviewAccepting(id: number, accepting: boolean) {
  const entry = queue[0]
  if (entry?.review.id !== id || entry.review.accepting === accepting) return false
  if (!accepting && entry.review.cancelled) removeEntry(0, false)
  else {
    entry.review = { ...entry.review, accepting }
    emit()
  }
  return true
}

export function settleReview(id: number, accepted: boolean) {
  const index = queue.findIndex((entry) => entry.review.id === id)
  if (index < 0) return
  const entry = queue[index]
  if (!accepted && entry.review.accepting) {
    entry.review = { ...entry.review, cancelled: true }
    emit()
    return
  }
  removeEntry(index, accepted)
}

export function cancelReview(id: number) {
  settleReview(id, false)
}

/** Close all unaccepted reviews owned by `ownerKey` (for example, when its host stops). */
export function cancelReviewsFor(ownerKey: string) {
  for (let i = queue.length - 1; i >= 0; i--) {
    const entry = queue[i]
    if (entry.ownerKey !== ownerKey) continue
    cancelReview(entry.review.id)
  }
}

export function subscribeReview(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const pendingReview = (): PendingReview | null => queue[0]?.review ?? null
