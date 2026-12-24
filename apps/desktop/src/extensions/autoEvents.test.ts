import { afterEach, expect, test } from 'vitest'
import {
  checkOutcome,
  notRun,
  runAcrossReloads,
  runReviewChecks,
  setCheckRunner,
} from './autoEvents'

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

test('waits for registry startup and retries only interrupted checks after a reload', async () => {
  let release!: () => void
  let ready = new Promise<void>((resolve) => {
    release = resolve
  })
  const attempts: string[][] = []
  setCheckRunner((req) =>
    runAcrossReloads(
      req,
      () => ready,
      async ({ checks }) => {
        attempts.push(checks)
        if (attempts.length === 1) {
          ready = Promise.reject(new Error('Reload failed'))
          return [notRun('a:x', 'Extension stopped'), { ...notRun('b:y', ''), status: 'failed' }]
        }
        return [{ ...notRun('a:x', ''), status: 'passed' }]
      },
    ),
  )
  const results = runReviewChecks(request)
  await Promise.resolve()
  expect(attempts).toEqual([])
  release()
  expect(await results).toMatchObject([
    { id: 'a:x', status: 'passed' },
    { id: 'b:y', status: 'failed' },
  ])
  expect(attempts).toEqual([request.checks, ['a:x']])
})

test('a failed startup refresh still runs checks in the existing registry', async () => {
  const ready = Promise.reject(new Error('Registry unavailable'))
  const results = await runAcrossReloads(
    request,
    () => ready,
    async ({ checks }) => checks.map((id) => ({ ...notRun(id, ''), status: 'passed' as const })),
  )
  expect(results.map((check) => check.status)).toEqual(['passed', 'passed'])
})
