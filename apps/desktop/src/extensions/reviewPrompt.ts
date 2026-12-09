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

export type PendingReview = ReviewRequest & { id: number }

export interface ReviewOptions {
  /** Identifies the extension host so stopping it closes all of its open/queued reviews. */
  ownerKey?: string
  /** Aborting closes an unaccepted review (for example, when the API call times out). */
  signal?: AbortSignal
}

type QueueEntry = {
  review: PendingReview
  ownerKey?: string
  cancelledWhileAccepting?: boolean
  resolve: (accepted: boolean) => void
  cleanup: () => void
}

const queue: QueueEntry[] = []
/** The review whose Accept IPC is in flight; never replaced or cancelled mid-write. */
let acceptingId: number | null = null
let nextId = 1
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

function removeEntry(index: number, accepted: boolean) {
  const [entry] = queue.splice(index, 1)
  if (!entry) return
  if (acceptingId === entry.review.id) acceptingId = null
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
      review: { ...request, id },
      ownerKey: options.ownerKey,
      resolve,
      cleanup: () => options.signal?.removeEventListener('abort', onAbort),
    }
    const wasEmpty = queue.length === 0
    queue.push(entry)
    if (wasEmpty) emit()
  })
}

/** Mark whether `id`'s Accept IPC is currently in flight so it can't be dismissed mid-write. */
export function setReviewAccepting(id: number, accepting: boolean) {
  if (accepting) {
    if (queue[0]?.review.id === id) acceptingId = id
  } else if (acceptingId === id) {
    acceptingId = null
    const index = queue.findIndex((entry) => entry.review.id === id)
    if (index >= 0 && queue[index].cancelledWhileAccepting) removeEntry(index, false)
  }
}

export function settleReview(id: number, accepted: boolean) {
  const index = queue.findIndex((entry) => entry.review.id === id)
  if (index < 0) return
  removeEntry(index, accepted)
}

/** Cancel one pending review unless its Accept IPC is already running. */
export function cancelReview(id: number) {
  const index = queue.findIndex((entry) => entry.review.id === id)
  if (index < 0) return
  if (acceptingId === id) {
    queue[index].cancelledWhileAccepting = true
    return
  }
  removeEntry(index, false)
}

/** Close all unaccepted reviews owned by `ownerKey` (for example, when its host stops). */
export function cancelReviewsFor(ownerKey: string) {
  for (let i = queue.length - 1; i >= 0; i--) {
    const entry = queue[i]
    if (entry.ownerKey !== ownerKey) continue
    if (acceptingId === entry.review.id) entry.cancelledWhileAccepting = true
    else removeEntry(i, false)
  }
}

export function subscribeReview(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const pendingReview = (): PendingReview | null => queue[0]?.review ?? null
