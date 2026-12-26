import { expect, test, vi } from 'vitest'

const mockFixEvents = vi.hoisted(() => ({
  listeners: [] as ((payload: { projectId: string; branch: string }) => void)[],
  unlistens: [] as ReturnType<typeof vi.fn>[],
}))

vi.mock('./ipc', () => ({
  onFixSelectionChanged: vi.fn(
    async (cb: (payload: { projectId: string; branch: string }) => void) => {
      mockFixEvents.listeners.push(cb)
      const unlisten = vi.fn()
      mockFixEvents.unlistens.push(unlisten)
      return unlisten
    },
  ),
  reviewFixSelectionRead: vi.fn(async () => null),
  reviewFixSelectionWrite: vi.fn(async (_p, _b, sel) => sel),
}))

const {
  updateFixSelection,
  flushFixSelection,
  commentableCommit,
  fixButtonLabel,
  normalizeFixSelection,
  selectionSummary,
  subscribeFixSelection,
  withComment,
  withFindingChoice,
  withoutComment,
} = await import('./fixSelection')

test('normalizes choices and comments and drops empty defaults', () => {
  const s = normalizeFixSelection({
    commit: 'abc123',
    round: 'r1',
    findings: [
      { index: 2, skip: false, note: '   ' },
      { index: 1, skip: true, note: '  later  ' },
      { index: 3, skip: false, note: 'check null' },
    ],
    comments: [
      { id: 'c1', path: './src\\a.ts', side: 'new', line: 5, text: '  guard  ', code: 'x\n' },
      { id: 'c2', path: 'src/a.ts', side: 'new', line: 6, text: '   ' },
    ],
  })
  expect(s.findings).toEqual([
    { index: 1, skip: true, note: 'later' },
    { index: 3, skip: false, note: 'check null' },
  ])
  expect(s.comments).toEqual([
    { id: 'c1', path: 'src/a.ts', side: 'new', line: 5, text: 'guard', code: 'x' },
  ])
})

test('updates finding choices and diff comments without mutating prior state', () => {
  const one = withFindingChoice(null, 'abc', 'r1', 1, { skip: true })
  const two = withComment(one, 'abc', 'r1', {
    id: 'c1',
    path: 'src/app.ts',
    side: 'old',
    line: 9,
    text: 'Keep fallback',
  })
  expect(one.comments).toEqual([])
  expect(two.comments).toHaveLength(1)
  expect(withoutComment(two, 'abc', 'r1', 'c1').comments).toEqual([])
})

test('computes selection summary and fix button labels', () => {
  const findings = {
    verdict: { clean: false, counts: { critical: 0, high: 2, medium: 0, low: 0 } },
    text: '- [high] One\n- [high] Two',
    modifiedMs: 1,
    reviewedHead: 'abc',
    base: 'main',
    round: 'r1',
    startedMs: 1,
    editedSinceStart: false,
    uncovered: false,
    truncated: false,
    reviewers: [],
    items: [
      { index: 1, reviewer: null, severity: 'high' as const, title: 'One', body: '' },
      { index: 2, reviewer: null, severity: 'high' as const, title: 'Two', body: '' },
    ],
  }
  const none = selectionSummary(findings, null)
  expect(fixButtonLabel(none, false)).toBe('Fix in Build →')
  expect(none.allSkippedNoComments).toBe(false)

  const partial = selectionSummary(findings, {
    commit: 'abc',
    round: 'r1',
    findings: [{ index: 1, skip: true, note: '' }],
    comments: [],
  })
  expect(fixButtonLabel(partial, false)).toBe('Fix 1 of 2 in Build →')

  const allSkipped = selectionSummary(findings, {
    commit: 'abc',
    round: 'r1',
    findings: [
      { index: 1, skip: true, note: '' },
      { index: 2, skip: true, note: '' },
    ],
    comments: [],
  })
  expect(allSkipped.allSkippedNoComments).toBe(true)

  const commentsOnly = selectionSummary(findings, {
    commit: 'abc',
    round: 'r1',
    findings: [
      { index: 1, skip: true, note: '' },
      { index: 2, skip: true, note: '' },
    ],
    comments: [{ id: 'c1', path: 'a.ts', side: 'new', line: 1, text: 'Rename' }],
  })
  expect(commentsOnly.allSkippedNoComments).toBe(false)
  expect(fixButtonLabel(commentsOnly, false)).toBe('Fix 1 comment in Build →')

  // A report without tagged findings can't be skipped, so it keeps Fix available.
  const comments = [{ id: 'c1', path: 'a.ts', side: 'new' as const, line: 1, text: 'Rename' }]
  const skip = (...indexes: number[]) => ({
    commit: 'abc',
    round: 'r1',
    findings: indexes.map((index) => ({ index, skip: true, note: '' })),
    comments: [],
  })
  const mixed = { ...findings, untagged: 1 }
  const untaggedOnly = selectionSummary(mixed, skip(1, 2))
  expect(untaggedOnly.allSkippedNoComments).toBe(false)
  expect(fixButtonLabel(untaggedOnly, false)).toBe('Fix 1 untagged report in Build →')
  expect(fixButtonLabel(selectionSummary(mixed, skip(1)), false)).toBe(
    'Fix 1 of 2 + 1 untagged report in Build →',
  )
  expect(fixButtonLabel(selectionSummary(findings, { ...skip(), comments }), false)).toBe(
    'Fix findings + 1 comment in Build →',
  )
})

test('allows diff commenting only on the current unedited reviewed commit', () => {
  const base = {
    verdict: { clean: false, counts: { critical: 0, high: 1, medium: 0, low: 0 } },
    text: '- [high] One',
    modifiedMs: 1,
    reviewedHead: 'abc123',
    base: 'main',
    round: 'r1',
    startedMs: 1,
    editedSinceStart: false,
    uncovered: false,
    truncated: false,
    reviewers: [],
    items: [],
  }
  expect(commentableCommit(base, { head: 'abc123' }, false)).toBe('abc123')
  expect(commentableCommit(base, { head: 'def456' }, false)).toBeNull()
  expect(commentableCommit({ ...base, reviewedHead: null }, { head: 'abc123' }, false)).toBeNull()
  expect(
    commentableCommit({ ...base, editedSinceStart: true }, { head: 'abc123' }, false),
  ).toBeNull()
  expect(commentableCommit(base, { head: 'abc123' }, true)).toBeNull()
  expect(commentableCommit(null, { head: 'abc123' }, false)).toBeNull()
})

test('shares one listener across concurrent subscribers with the same key', async () => {
  const { onFixSelectionChanged } = await import('./ipc')
  vi.mocked(onFixSelectionChanged).mockClear()
  mockFixEvents.listeners.length = 0
  mockFixEvents.unlistens.length = 0
  const reloadA = vi.fn()
  const reloadB = vi.fn()
  const unsubA = subscribeFixSelection('p1', 'main', 'abc', 'r1', reloadA)
  const unsubB = subscribeFixSelection('p1', 'main', 'abc', 'r1', reloadB)
  await Promise.resolve()
  await Promise.resolve()
  expect(onFixSelectionChanged).toHaveBeenCalledTimes(1)
  mockFixEvents.listeners[0]({ projectId: 'p1', branch: 'main' })
  expect(reloadA).toHaveBeenCalledTimes(1)
  expect(reloadB).toHaveBeenCalledTimes(1)
  unsubA()
  expect(mockFixEvents.unlistens[0]).not.toHaveBeenCalled()
  mockFixEvents.listeners[0]({ projectId: 'p1', branch: 'main' })
  expect(reloadA).toHaveBeenCalledTimes(1)
  expect(reloadB).toHaveBeenCalledTimes(2)
  unsubB()
  expect(mockFixEvents.unlistens[0]).toHaveBeenCalledTimes(1)
})

test('queued changes include initial choices and survive earlier saves and failures', async () => {
  const { reviewFixSelectionRead, reviewFixSelectionWrite } = await import('./ipc')
  vi.mocked(reviewFixSelectionRead).mockResolvedValueOnce({
    commit: 'abc',
    round: 'r',
    findings: [{ index: 1, note: 'original', skip: false }],
    comments: [],
  })
  const change = (index: number) =>
    updateFixSelection('p', 'branch', 'abc', 'r', (current) =>
      withFindingChoice(current, 'abc', 'r', index, { skip: true }),
    )
  const first = change(2)
  const second = change(3)
  await first
  const third = change(4)
  await Promise.all([second, third])
  expect(
    vi
      .mocked(reviewFixSelectionWrite)
      .mock.calls.at(-1)?.[2]
      .findings.map((f) => f.index),
  ).toEqual([1, 2, 3, 4])
  vi.mocked(reviewFixSelectionWrite).mockRejectedValueOnce(new Error('disk full'))
  void change(5)
  await expect(flushFixSelection('p', 'branch', 'abc', 'r')).rejects.toThrow('disk full')
  await change(6)
  expect(
    vi
      .mocked(reviewFixSelectionWrite)
      .mock.calls.at(-1)?.[2]
      .findings.map((f) => f.index),
  ).toEqual([1, 2, 3, 4, 5, 6])
})
