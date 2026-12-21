import { expect, test } from 'vitest'
import {
  REVIEW_SCOPE,
  type DeviceManifest,
  type ReviewFindings,
  type SessionRecord,
  type Severity,
} from '../types'
import { chooseFix, continueReview, describeFix } from './fixOwner'

const profile = (configDir: string) =>
  `PATCHBAY_AGENT_PROFILE=${btoa(JSON.stringify({ id: configDir, configDir }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')} claude`
const device = (id: string, adapter: 'claude' | 'codex', command: string = adapter) =>
  ({
    id,
    name: id,
    adapter,
    command,
    kind: 'agent',
    category: 'agent',
    source: 'builtin',
  }) as DeviceManifest
const claude = device('claude', 'claude')
const codex = device('codex', 'codex')
const work = device('work', 'claude', profile('/work'))
const devices = [codex, claude, work]

const reviewer = (d: DeviceManifest, startedMs = 1, extra: Partial<SessionRecord> = {}) =>
  ({
    id: `review-${d.id}`,
    metadata: {
      projectId: 'p',
      componentId: REVIEW_SCOPE,
      name: `Review · ${d.name}`,
      adapter: d.adapter,
      command: d.command,
      branch: 'feature',
      lane: d.id,
      conversationId: `conversation-${d.id}`,
    },
    spec: { cwd: '/feature', command: d.command },
    snapshot: { running: false, generation: 1, startedMs },
    history: [],
    interrupted: false,
    ...extra,
  }) as unknown as SessionRecord
type Lane = [string, Partial<Record<Severity, number>>, boolean?]
const round = (...lanes: Lane[]) =>
  ({
    reviewers: lanes.map(([lane, counts, finished = true]) => ({
      lane,
      finished,
      verdict: { clean: false, counts },
    })),
  }) as unknown as ReviewFindings
const choose = (
  records: SessionRecord[],
  findings: ReviewFindings | null,
  chosen?: DeviceManifest,
  continues = true,
) => {
  const result = chooseFix({ anchor: records[0], records, findings, devices, chosen, continues })
  return [result.owner.id, result.device?.id]
}

test('a single reviewer continues with its own preset', () => {
  const single = reviewer(work)
  single.metadata.lane = null
  expect(choose([single], null)).toEqual(['review-work', 'work'])
})

test('a reviewer that can continue wins, then the worst findings, then the newest', () => {
  const all = [reviewer(codex, 9), reviewer(claude, 1), reviewer(work, 2)]
  expect(
    choose(all, round(['codex', { critical: 3 }], ['claude', { high: 1 }], ['work', { low: 9 }])),
  ).toEqual(['review-claude', 'claude'])
  const tied = round(['claude', { high: 1 }], ['work', { high: 1 }])
  expect(choose(all, tied)).toEqual(['review-work', 'work'])
})

test('starting fresh, only the findings pick the reviewer', () => {
  const all = [reviewer(claude), reviewer(codex)]
  const findings = round(['codex', { critical: 3 }], ['claude', { low: 1 }])
  expect(choose(all, findings, undefined, false)).toEqual(['review-codex', 'codex'])
})

test('a reviewer whose preset was replaced keeps its account', () => {
  const replaced = reviewer({ ...work, id: 'gone', command: `${work.command} --verbose` })
  expect(choose([replaced], null)).toEqual(['review-gone', 'work'])
})

test('every window picks the same reviewer of a full tie, whatever order it lists them in', () => {
  const all = [reviewer(work), reviewer(claude)]
  const findings = round(['work', { low: 1 }], ['claude', { low: 1 }])
  expect(choose(all, findings)).toEqual(['review-claude', 'claude'])
  expect(choose([...all].reverse(), findings)).toEqual(['review-claude', 'claude'])
})

test('unfinished lanes, other branches and spent reviewers never own the fix', () => {
  const other = reviewer(work, 9)
  other.metadata.branch = 'other'
  const all = [reviewer(codex), reviewer(claude), other]
  const findings = round(
    ['codex', { low: 1 }],
    ['claude', { high: 5 }, false],
    ['work', { high: 9 }],
  )
  expect(choose(all, findings)).toEqual(['review-codex', 'codex'])
  const spent = [reviewer(claude, 9, { handedTo: 'fix' }), reviewer(work)]
  expect(choose(spent, round(['claude', { high: 5 }], ['work', { low: 1 }]))).toEqual([
    'review-work',
    'work',
  ])
})

test('an explicit Fix agent wins and only its own provider and account can continue', () => {
  const all = [reviewer(claude), reviewer(work)]
  const findings = round(['claude', { critical: 1 }], ['work', { low: 1 }])
  expect(choose(all, findings, work)).toEqual(['review-work', 'work'])
  expect(choose(all, findings, codex)[1]).toBe('codex')
})

test('the button says who continues or why the fix starts fresh', () => {
  const plan = (r: SessionRecord, chosen?: DeviceManifest) =>
    chooseFix({ anchor: r, records: [r], findings: null, devices, chosen, continues: true })
  expect(describeFix(plan(reviewer(claude)), true)).toContain('Continue Review · claude')
  expect(describeFix(plan(reviewer(claude)), false)).toContain('Start fresh is selected')
  expect(describeFix(plan(reviewer(claude), codex), true)).toContain('differs from the reviewer')
  expect(describeFix(plan(reviewer(codex)), true)).toContain('can’t continue')
  expect([continueReview({}), continueReview({ continueReview: false })]).toEqual([true, false])
})
