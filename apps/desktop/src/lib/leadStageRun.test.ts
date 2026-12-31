import { expect, test } from 'vitest'
import type { AutoRun } from '../types'
import type { ChatTeam } from './chatTeams'
import { FOLLOWED, followedAutoRuns, leadLaunches } from './leadStageRun'

const followed = {
  id: 'req',
  action: 'startAuto',
  settings: { story: 'story' },
  state: 'failed',
  result: `Auto in wt is paused: it is waiting for the user. ${FOLLOWED}`,
  follow: { task: 'wt', ownershipId: 'first', runId: 'first' },
} as NonNullable<ChatTeam['requests']>[number]
const run = (extra: Partial<AutoRun>) =>
  ({ runId: 'resumed', ownershipId: 'first', status: 'paused', ...extra }) as AutoRun

test('a run the lead follows after a pause for the user stays the lead’s until it ends', () => {
  expect(followedAutoRuns([followed], () => run({}))).toEqual([
    { task: 'wt', story: 'story', stories: ['story'] },
  ])
  const team = { requests: [followed], scopes: {} } as unknown as ChatTeam
  expect(leadLaunches(team, () => run({})).tasks.has('wt')).toBe(true)
  // Without the runs, or once the run ended or was replaced, it isn't the lead's any more.
  expect(leadLaunches(team).tasks.has('wt')).toBe(false)
  expect(followedAutoRuns([followed], () => run({ status: 'done' }))).toEqual([])
  expect(followedAutoRuns([followed], () => run({ ownershipId: 'other' }))).toEqual([])
  expect(followedAutoRuns([{ ...followed, result: 'Auto in wt is done.' }], () => run({}))).toEqual(
    [],
  )
})

test('the lead’s Auto runs keep their ids while running, at the merge gate, done and resumed', () => {
  const runs = (request: object, current?: AutoRun) => [
    ...leadLaunches({ requests: [{ ...followed, ...request }] } as ChatTeam, () => current)
      .autoRuns,
  ]
  const started = {
    state: 'running',
    result: JSON.stringify({ task: 'wt', runId: 'first' }),
    follow: undefined,
  }
  expect(runs(started, run({ runId: 'first', status: 'running' }))).toEqual(['first'])
  // Resumed: launches logged by earlier builds name the later runId.
  expect(runs(started, run({ status: 'running' }))).toEqual(['first', 'resumed'])
  for (const result of ['It waits for the user’s merge approval.', 'It is done.'])
    expect(runs({ state: 'completed', result })).toEqual(['first'])
  // Another run in the worktree isn't the lead's.
  expect(runs({}, run({ runId: 'mine', ownershipId: 'mine' }))).toEqual(['first'])
  expect(runs(started, run({ runId: 'mine', ownershipId: 'mine' }))).toEqual(['first'])
})

test('the lead’s Auto run counts from when it started, not from when the lead asked', () => {
  const request = { ...followed, createdMs: 1 }
  const since = (log: AutoRun['log']) =>
    leadLaunches({ requests: [request] } as ChatTeam, () => run({ log })).autoSince.get('wt')
  expect(
    since([
      { atMs: 9, text: 'Started' },
      { atMs: 12, text: 'Reviewing' },
    ]),
  ).toBe(9)
  expect(since([])).toBeUndefined()
})
