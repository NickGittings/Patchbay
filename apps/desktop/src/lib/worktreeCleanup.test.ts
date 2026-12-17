import { expect, test } from 'vitest'
import type { Story } from '../types'
import { decideWorktreeCleanup, openStories } from './worktreeCleanup'

const job = { auto: true, task: 't', request: { source: '/feature' } }
const decide = (
  patch: Partial<Parameters<typeof decideWorktreeCleanup>[0]> = {},
  enabled = true,
  linked: Parameters<typeof decideWorktreeCleanup>[2] = [],
) => decideWorktreeCleanup({ ...job, ...patch }, enabled, linked, '/p')

test('a finished worktree with nothing left in it is deleted', () => {
  expect(decide()).toEqual({ decided: true, action: 'delete' })
  expect(decide({ choice: 'ask' })).toEqual({ decided: true, action: 'delete' })
})

test('a run’s own keep or delete wins over the setting', () => {
  for (const choice of ['keep', 'delete'] as const) {
    expect(decide({ choice })).toEqual({ action: choice })
    expect(decide({ choice }, false)).toEqual({ action: choice })
  }
})

test('with the setting off a run asks or keeps as before', () => {
  expect(decide({ choice: 'ask' }, false)).toEqual({ action: 'ask' })
  expect(decide({}, false)).toEqual({ action: 'keep' })
})

test('lead cleanup follows the setting and requires an identified worktree', () => {
  const lead = { auto: false, lead: true, openStories: [], choice: 'ask' as const }
  expect(decide(lead)).toEqual({ decided: true, action: 'delete' })
  expect(decide(lead, false)).toEqual({ action: 'ask' })
  expect(decide({ ...lead, task: undefined })).toMatchObject({ decided: true, action: 'keep' })
  expect(decide({ ...lead, task: null })).toMatchObject({ decided: true, action: 'keep' })
  expect(decide(lead, true, null)).toMatchObject({ decided: true, action: 'keep' })
})

test('a manual or legacy merge, or a failed delete, still asks', () => {
  expect(decide({ auto: false, choice: 'ask' })).toEqual({ action: 'ask' })
  expect(decide({ choice: 'ask', retry: true })).toEqual({ action: 'ask' })
})

test.each([{ task: null }, { request: { source: '/p' } }])(
  'a run in the project folder is kept (%j)',
  (patch) => {
    expect(decide(patch)).toMatchObject({
      action: 'keep',
      reason: 'the run worked in the project folder',
    })
  },
)

test('a story unfinished at the merge or linked since keeps the worktree', () => {
  const other = [{ id: 's2', title: 'Other' }]
  const kept = { action: 'keep', reason: 'story "Other" is still unfinished there' }
  expect(decide({ openStories: other })).toMatchObject(kept)
  expect(decide({}, true, other)).toMatchObject(kept)
  expect(decide({}, true, null)).toMatchObject({ action: 'keep' })
})

test('open stories are the unfinished ones linked to the worktree beside the run’s own', () => {
  const story = (id: string, patch: Partial<Story> = {}) =>
    ({ id, title: id, kind: 'story', task: 't', status: 'planned', ...patch }) as Story
  const stories = [
    story('other'),
    story('mine', { autoRunId: 'run' }),
    story('resumed', { autoRunId: 'owner' }),
    story('another-run', { autoRunId: 'else' }),
    story('done', { status: 'done' }),
    story('elsewhere', { task: 'u' }),
    story('epic', { kind: 'epic' }),
  ]
  expect(openStories(stories, 't', ['owner', 'run']).map((s) => s.id)).toEqual([
    'other',
    'another-run',
  ])
  expect(openStories(stories, null, [])).toEqual([])
})
