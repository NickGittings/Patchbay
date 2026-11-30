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
  expect(followedAutoRuns([followed], () => run({}))).toEqual([{ task: 'wt', story: 'story' }])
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
