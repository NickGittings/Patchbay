import { beforeEach, expect, test } from 'vitest'
import { useStore } from '../store'
import type { AutoRun } from '../types'
import {
  autoDraftKey,
  autoDrafts,
  emptyAutoDraft,
  forgetAutoDrafts,
  replacementAutoDraft,
  savedAutoDraft,
} from './autoDrafts'

beforeEach(() => {
  autoDrafts.clear()
  useStore.setState({ workspaceSettings: {} })
})

const keep = (projectId: string, task: string | null) =>
  autoDrafts.set(autoDraftKey(projectId, task), {
    ...emptyAutoDraft(),
    goal: `${projectId}/${task}`,
  })

test("a removed worktree's draft goes, its project's other drafts stay", () => {
  keep('p', null)
  keep('p', 't')
  keep('q', 't')
  forgetAutoDrafts('p', (t) => t === 't')
  expect([...autoDrafts.keys()]).toEqual([autoDraftKey('p', null), autoDraftKey('q', 't')])
})

test("a closed project's drafts all go", () => {
  keep('p', null)
  keep('p', 't')
  keep('q', null)
  forgetAutoDrafts('p')
  expect([...autoDrafts.keys()]).toEqual([autoDraftKey('q', null)])
})

test('a blank goal or destination is inferred again rather than kept', () => {
  const draft = { ...emptyAutoDraft(), goal: '  \n ', destination: '', mode: 'auto' as const }
  expect(savedAutoDraft(draft)).toEqual({ ...draft, goal: undefined, destination: undefined })
  expect(savedAutoDraft({ ...draft, goal: ' Goal ' }).goal).toBe(' Goal ')
})

test('replacing a stopped imported-story run keeps its importedFrom taint and asks before merging', () => {
  const replacement = replacementAutoDraft(
    {
      runId: 'r1',
      stage: 'plan',
      status: 'stopped',
      goal: 'Tracker issue',
      importedFrom: 'patchbay.github-issues',
      effort: 'standard',
      merge: { mode: 'auto', destinationBranch: 'main' },
      device: 'claude',
      round: 0,
      log: [],
      autonomous: true,
    },
    'r1',
  )
  expect(replacement.importedFrom).toBe('patchbay.github-issues')
  expect(replacement.mode).toBe('ask')
})

test.each([
  [true, { cleanup: 'keep' }, undefined],
  [true, { cleanup: 'keep', keepChosen: true }, 'keep'],
  [true, { cleanup: 'delete' }, 'delete'],
  [false, { cleanup: 'keep' }, 'keep'],
] as const)(
  'with Auto deciding cleanup %s, replacing a run with %j starts from %s',
  (autoWorktreeCleanup, merge, expected) => {
    useStore.setState({ workspaceSettings: { autoWorktreeCleanup } })
    const run = { goal: 'Goal', merge: { mode: 'ask', destinationBranch: 'main', ...merge } }
    expect(replacementAutoDraft(run as AutoRun, 'r1').cleanup).toBe(expected)
  },
)

test('replacement carries only explicit overrides', () => {
  const run = {
    merge: { mode: 'ask' },
    overrides: { maxRounds: 3, validate: true },
    defaultOverrides: ['maxRounds'],
  } as AutoRun
  expect(replacementAutoDraft(run, 'old').overrides).toEqual({ validate: true })
})
