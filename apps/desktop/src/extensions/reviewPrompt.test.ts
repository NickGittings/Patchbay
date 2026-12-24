import { afterEach, describe, expect, it } from 'vitest'
import {
  cancelReviewsFor,
  pendingReview,
  requestReview,
  setReviewAccepting,
  settleReview,
  type ReviewRequest,
} from './reviewPrompt'

const fileReq = (path: string, extensionId = 'acme.ext'): ReviewRequest => ({
  kind: 'file',
  extensionId,
  extensionName: extensionId,
  projectId: 'p1',
  taskId: null,
  path,
  text: 'after',
  current: { text: 'before', fingerprint: 'fp' },
})

afterEach(() => {
  while (pendingReview()) settleReview(pendingReview()!.id, true)
})

describe('reviewPrompt', () => {
  it('queues requests in FIFO order instead of replacing the open review', async () => {
    const first = requestReview(fileReq('docs/a.md', 'acme.one'), { ownerKey: 'k1' })
    const firstPending = pendingReview()!
    expect(firstPending.kind === 'file' && firstPending.path).toBe('docs/a.md')

    const second = requestReview(fileReq('docs/b.md', 'acme.two'), { ownerKey: 'k2' })
    expect(pendingReview()!.id).toBe(firstPending.id)

    settleReview(firstPending.id, true)
    expect(await first).toBe(true)

    const secondPending = pendingReview()!
    expect(secondPending.kind === 'file' && secondPending.path).toBe('docs/b.md')
    settleReview(secondPending.id, false)
    expect(await second).toBe(false)
    expect(pendingReview()).toBeNull()
  })

  it('closes pending reviews on timeout abort and host shutdown', async () => {
    const controller = new AbortController()
    const timed = requestReview(fileReq('docs/a.md'), {
      ownerKey: 'k1',
      signal: controller.signal,
    })
    const owned = requestReview(fileReq('docs/b.md'), { ownerKey: 'k1' })
    const other = requestReview(fileReq('docs/c.md'), { ownerKey: 'k2' })

    controller.abort()
    expect(await timed).toBe(false)
    const afterAbort = pendingReview()!
    expect(afterAbort.kind === 'file' && afterAbort.path).toBe('docs/b.md')

    cancelReviewsFor('k1')
    expect(await owned).toBe(false)
    const afterCancel = pendingReview()!
    expect(afterCancel.kind === 'file' && afterCancel.path).toBe('docs/c.md')

    settleReview(pendingReview()!.id, true)
    expect(await other).toBe(true)
  })

  it('does not cancel a review whose Accept IPC is already in flight', async () => {
    const controller = new AbortController()
    const req = requestReview(fileReq('docs/a.md'), { ownerKey: 'k1', signal: controller.signal })
    const active = pendingReview()!
    setReviewAccepting(active.id, true)

    expect(pendingReview()?.accepting).toBe(true)
    expect(setReviewAccepting(active.id, true)).toBe(false)
    settleReview(active.id, false)
    expect(pendingReview()?.cancelled).toBe(true)
    controller.abort()
    cancelReviewsFor('k1')
    expect(pendingReview()?.id).toBe(active.id)

    settleReview(active.id, true)
    expect(await req).toBe(true)
    expect(pendingReview()).toBeNull()
  })

  it('closes a review cancelled during Accept once the failed Accept finishes', async () => {
    const controller = new AbortController()
    const req = requestReview(fileReq('docs/a.md'), { ownerKey: 'k1', signal: controller.signal })
    const active = pendingReview()!
    setReviewAccepting(active.id, true)

    controller.abort()
    expect(pendingReview()?.id).toBe(active.id)

    setReviewAccepting(active.id, false)
    expect(await req).toBe(false)
    expect(pendingReview()).toBeNull()
  })
})
