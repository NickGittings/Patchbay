import { expect, test } from 'vitest'
import type { Story } from '../types'
import { decideWorktreeCleanup, openStories } from './worktreeCleanup'

const job = { auto: true, openStories: [], task: 't', request: { source: '/feature' } }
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
  for (const enabled of [true, false]) {
    expect(decide({ choice: 'keep' }, enabled)).toEqual({ action: 'keep' })
    expect(decide({ choice: 'delete' }, enabled)).toEqual({ decided: true, action: 'delete' })
    expect(decide({ choice: 'delete' }, enabled, null)).toMatchObject({
      decided: true,
      action: 'keep',
    })
    expect(decide({ choice: 'delete', task: undefined }, enabled)).toMatchObject({ action: 'keep' })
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

test('a Chat lead merge into main deletes a single-story worktree once its story finishes', () => {
  const s1 = { id: 's1', title: 'Only story' }
  const s2 = { id: 's2', title: 'Other story' }
  const leadMain = {
    auto: false,
    lead: true,
    intoMain: true,
    choice: 'ask' as const,
    request: { source: '/feature', destinationBranch: 'main' },
  }
  // Single unfinished story at launch, now Done on the board -> delete worktree and branch.
  expect(decide({ ...leadMain, openStories: [s1] }, true, [])).toEqual({
    decided: true,
    action: 'delete',
  })
  expect(decide({ ...leadMain, openStories: [s1, s2] }, true, [])).toMatchObject({
    action: 'keep',
    reason: 'stories "Only story", "Other story" were unfinished when the merge started',
  })
  // Another unfinished story at launch -> keep and name the other story.
  expect(decide({ ...leadMain, openStories: [s1, s2] }, true, [s2])).toMatchObject({
    decided: true,
    action: 'keep',
    reason: 'story "Other story" is still unfinished there',
  })
  // A story still unfinished at cleanup -> keep and name it.
  expect(decide({ ...leadMain, openStories: [s1] }, true, [s1])).toMatchObject({
    decided: true,
    action: 'keep',
    reason: 'story "Only story" is still unfinished there',
  })
  // Merging into a non-main branch keeps the worktree when a story was unfinished at launch.
  expect(
    decide(
      {
        ...leadMain,
        intoMain: false,
        request: { source: '/feature', destinationBranch: 'dev' },
        openStories: [s1],
      },
      true,
      [],
    ),
  ).toMatchObject({
    decided: true,
    action: 'keep',
    reason: 'story "Only story" is still unfinished there',
  })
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
