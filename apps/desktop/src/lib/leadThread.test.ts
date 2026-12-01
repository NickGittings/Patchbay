import { expect, test } from 'vitest'
import { leadThread } from './leadThread'
import type { TimelineItem } from './simple'

const agent = (id: string, sessionId: string, atMs: number): TimelineItem => ({
  kind: 'agent',
  id,
  atMs,
  sessionId,
  entries: [],
})

test('shows only the lead: no other agents, narration, plans or stage results', () => {
  const conversation = [
    agent('lead', 'L', 1),
    agent('planner', 'P', 2),
    { kind: 'line', id: 'here', atMs: 3, text: 'Building…' } as TimelineItem,
    { kind: 'plan', id: 'plan', atMs: 4, text: '# Plan', stale: false } as TimelineItem,
    { kind: 'result', id: 'review', atMs: 5, result: 'review' } as TimelineItem,
    { kind: 'result', id: 'merge', atMs: 6, result: 'merge' } as TimelineItem,
    agent('later', 'L', 7),
  ]
  expect(leadThread({ conversation, leads: new Set(['L']) }).map((i) => i.id)).toEqual([
    'lead',
    'later',
  ])
})

test('the user’s messages stay even when an earlier lead received them', () => {
  const prompt = {
    kind: 'agent',
    id: 'old',
    atMs: 1,
    sessionId: 'L0',
    entries: [{ id: 'p', kind: 'prompt', atMs: 1, stage: 'plan', text: 'hi', mentions: [] }],
  } as TimelineItem
  const items = leadThread({ conversation: [prompt, agent('lead', 'L', 2)], leads: new Set(['L']) })
  expect(items.map((i) => i.id)).toEqual(['old', 'lead'])
})
