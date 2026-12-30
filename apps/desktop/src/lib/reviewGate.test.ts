import { expect, test } from 'vitest'
import {
  REVIEW_SCOPE,
  type ReviewFindings,
  type SessionRecord,
  type Task,
  type Worktree,
} from '../types'
import {
  fixableFindings,
  fixRefusal,
  mergeReadiness,
  noVerdictReason,
  reviewBase,
  reviewRecordForFix,
  reviewState,
  verdictKind,
  verdictLabel,
} from './reviewGate'

const tree = (path: string, branch: string | undefined, current = false): Worktree => ({
  path,
  branch,
  current,
  main: current,
  head: 'abc',
})
const source = tree('/feature', 'feature')
const counts = (c: Partial<Record<'critical' | 'high' | 'medium' | 'low', number>> = {}) => ({
  critical: 0,
  high: 0,
  medium: 0,
  low: 0,
  ...c,
})
const findings = (extra: Partial<ReviewFindings> = {}): ReviewFindings => ({
  verdict: { clean: true, counts: counts() },
  text: 'Verdict: clean',
  modifiedMs: 100,
  reviewedHead: 'abc',
  base: 'main',
  round: 'r',
  startedMs: 40,
  editedSinceStart: false,
  uncovered: false,
  truncated: false,
  reviewers: [],
  ...extra,
})

test('every route reviews against the merge destination before the task base', () => {
  const main = tree('/main', 'main', true)
  const task = { worktree: source.path, base: 'release' } as Task
  const branches = ['feature', 'main', 'release', 'develop']
  // The open checkout's branch is where the merge goes by default.
  expect(reviewBase(source, [task], [source, main], branches)).toBe('main')
  // An explicit destination (Auto's) wins, then the saved findings' base.
  expect(reviewBase(source, [task], [source, main], branches, { destination: 'develop' })).toBe(
    'develop',
  )
  expect(reviewBase(source, [task], [source, main], branches, { saved: 'release' })).toBe('release')
  // Deleted or renamed branches fall back, and the branch is never its own base.
  expect(reviewBase(source, [task], [source, main], branches, { saved: 'gone' })).toBe('main')
  expect(reviewBase(source, [task], [source, main], branches, { saved: 'feature' })).toBe('main')
  // Without a merge destination the task base still serves.
  const open = { ...source, current: true }
  expect(reviewBase(open, [task], [open], ['feature', 'release'])).toBe('release')
  expect(reviewBase(open, [], [open], ['feature', 'master'])).toBe('master')
  expect(reviewBase(open, [], [open], ['feature', 'topic'])).toBe('')
  expect(reviewBase(undefined, [], [], [])).toBe('')
})

test('a reviewer still writing is not a stale review', () => {
  expect(reviewState(null, source)).toBe('none')
  expect(reviewState(findings(), source)).toBe('current')
  expect(reviewState(findings({ reviewedHead: null }), source)).toBe('stale')
  expect(reviewState(findings({ reviewedHead: null }), source, true)).toBe('writing')
  expect(reviewState(null, source, true)).toBe('writing')
  expect(reviewState(findings({ editedSinceStart: true }), source)).toBe('stale')
  expect(reviewState(findings(), { ...source, head: 'def' })).toBe('stale')
})

test('issues without a counted finding read as unreadable everywhere', () => {
  expect(verdictKind(null)).toBe('none')
  expect(verdictKind({ clean: true, counts: counts() })).toBe('clean')
  expect(verdictKind({ clean: false, counts: counts({ low: 2 }) })).toBe('issues')
  expect(verdictKind({ clean: false, counts: counts() })).toBe('unreadable')
  expect(verdictLabel({ clean: false, counts: counts({ high: 1 }) })).toBe('1 issue')
  expect(verdictLabel({ clean: false, counts: counts() })).toBe('issues not counted')
  expect(verdictLabel({ clean: true, counts: counts() })).toBe('no issues')
})

test('a clean review has nothing to fix', () => {
  expect(fixableFindings(null)).toBe(false)
  expect(fixableFindings(findings())).toBe(false)
  expect(fixableFindings(findings({ text: ' ' }))).toBe(false)
  expect(
    fixableFindings(findings({ verdict: { clean: false, counts: counts({ high: 1 }) } })),
  ).toBe(true)
  // An unread verdict or cut-off findings may hold something to fix.
  expect(fixableFindings(findings({ verdict: null }))).toBe(true)
  expect(fixableFindings(findings({ truncated: true }))).toBe(true)
  // Text an earlier round wrote, while the latest round's reviewer died: review again instead.
  const died = findings({
    verdict: null,
    reviewers: [{ lane: null, finished: false, verdict: null }],
  })
  expect(fixRefusal(died)).toBe('The latest review wrote no findings; review again before fixing')
})

test('no verdict says which reviewer left it, once none still writes', () => {
  const reviewers = [
    { lane: 'claude', finished: true, verdict: { clean: true, counts: counts() } },
    { lane: 'codex', finished: false, verdict: null },
    { lane: 'gemini', finished: false, verdict: null, error: 'spawn failed' },
  ]
  const partial = findings({ verdict: null, reviewers })
  expect(noVerdictReason(partial, (lane) => lane === 'codex')).toBeUndefined()
  expect(noVerdictReason(partial, () => false)).toBe(
    "Reviewer codex stopped without writing findings. Reviewer gemini didn't start: spawn failed. Review again for a verdict.",
  )
  expect(noVerdictReason(findings(), () => false)).toBeUndefined()
  // A council member still queued hasn't stopped; it hasn't started.
  const queued = findings({
    verdict: null,
    reviewers: [reviewers[0], { lane: 'codex', finished: false, verdict: null, pending: true }],
  })
  expect(noVerdictReason(queued, () => false)).toBe(
    "Reviewer codex hasn't started. Review again for a verdict.",
  )
})

test('merge readiness holds back every unfinished, stale or unclean review', () => {
  const ready = mergeReadiness({ findings: findings(), source, destination: 'main' })
  expect(ready).toMatchObject({ ready: true, freshness: 'current', verdict: 'clean', reasons: [] })
  const held = (extra: Parameters<typeof mergeReadiness>[0]) => mergeReadiness(extra).reasons
  expect(held({ findings: findings(), source, destination: 'main', busy: true })).toEqual([
    'A reviewer is still writing its findings.',
  ])
  expect(held({ findings: null, source, destination: 'main' })).toEqual([
    'This branch has not been reviewed.',
  ])
  expect(
    held({ findings: findings(), source: { ...source, head: 'new' }, destination: 'main' }),
  ).toEqual(['The branch changed since its review.'])
  expect(held({ findings: findings(), source, destination: 'develop' })).toEqual([
    'It was reviewed against main, not develop.',
  ])
  expect(
    held({
      findings: findings({ verdict: { clean: false, counts: counts({ high: 2 }) } }),
      source,
      destination: 'main',
    }),
  ).toEqual(['The review found 2 issues to fix.'])
  expect(
    held({
      findings: findings({ verdict: { clean: false, counts: counts() } }),
      source,
      destination: 'main',
    }),
  ).toEqual(['The review reported issues without counting any findings.'])
  expect(held({ findings: findings({ verdict: null }), source, destination: 'main' })).toEqual([
    'The review has no verdict.',
  ])
  expect(held({ findings: findings({ uncovered: true, truncated: true }), source })).toEqual([
    'The Codex review left out untracked files.',
    'The findings were cut off, so some may be missing.',
  ])
  // A severity floor lets lower findings through, as Auto's fix floor does.
  expect(
    mergeReadiness({
      findings: findings({ verdict: { clean: false, counts: counts({ low: 3, medium: 1 }) } }),
      source,
      floor: 'high',
    }).ready,
  ).toBe(true)
})

test('fixes hand off the newest review of this branch in this worktree', () => {
  const record = (id: string, cwd: string, branch: string | null, startedMs: number) =>
    ({
      id,
      metadata: { projectId: 'p', componentId: REVIEW_SCOPE, branch },
      spec: { cwd },
      snapshot: { running: false, startedMs },
      history: [],
    }) as unknown as SessionRecord
  const older = record('older', '/feature', 'feature', 10)
  const newer = record('newer', '/feature', 'feature', 20)
  // The branch reviewed in another checkout, and another branch reviewed here, can't be fixed.
  const moved = record('moved', '/elsewhere', 'feature', 30)
  const other = record('other', '/feature', 'topic', 40)
  expect(reviewRecordForFix([older, moved, other, newer], 'p', source)?.id).toBe('newer')
  expect(reviewRecordForFix([moved, other], 'p', source)).toBeUndefined()
  expect(reviewRecordForFix([newer], 'q', source)).toBeUndefined()
  expect(reviewRecordForFix([newer], 'p', { path: '/feature', branch: undefined })).toBeUndefined()
})
