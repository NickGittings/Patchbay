import { afterEach, expect, test } from 'vitest'
import { checkOutcome, runReviewChecks, setCheckRunner } from './autoEvents'

const minor = { severity: 'low', title: 'Typo' }
const blocker = { severity: 'high', title: 'Secret committed', file: '.env', detail: 'Remove it' }

test('only valid lists without blocking findings pass', () => {
  for (const raw of [[], [minor]]) expect(checkOutcome(raw, 'medium').status).toBe('passed')
  for (const raw of [
    undefined,
    {},
    [null],
    [{ severity: 'high' }],
    [{ severity: 'bogus', title: 'Bad' }, minor],
  ])
    expect(checkOutcome(raw, 'medium').status).toBe('notRun')
})
test('blocking findings survive malformed entries and the output limit', () => {
  for (const raw of [[blocker], [null, blocker], [...Array(50).fill(minor), blocker]])
    expect(checkOutcome(raw, 'medium')).toEqual({
      status: 'failed',
      text: '- [high] Secret committed (.env)\n  Remove it',
    })
})

const request = {
  checks: ['a:x', 'b:y'],
  projectId: 'p',
  taskId: null,
  componentIds: [],
  severityFloor: 'low',
}
afterEach(() => setCheckRunner(null))
test('an absent or rejecting host leaves every check incomplete', async () => {
  for (const runner of [
    null,
    async () => {
      throw new Error('offline')
    },
  ]) {
    setCheckRunner(runner)
    expect(await runReviewChecks(request)).toMatchObject(
      request.checks.map((id) => ({ id, status: 'notRun', detail: expect.any(String) })),
    )
  }
})
test('only requested checks count, in recorded order', async () => {
  setCheckRunner(async () =>
    ['b:y', 'b:new'].map((id) => ({
      id,
      extensionId: 'b',
      extensionName: 'B',
      text: '',
      status: 'passed' as const,
    })),
  )
  expect(await runReviewChecks(request)).toMatchObject([
    { id: 'a:x', status: 'notRun' },
    { id: 'b:y', status: 'passed' },
  ])
})
