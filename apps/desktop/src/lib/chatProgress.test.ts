import { expect, test } from 'vitest'
import type { ProviderJob, ProviderRun } from './orchestration'
import type { SessionRecord, SessionState } from '../types'
import { teamJobs, workerSession, workerStatus } from './chatProgress'
const job = (state: ProviderJob['state'], extra = {}): ProviderJob =>
  ({ state, ...extra }) as ProviderJob

test('names team jobs by lifecycle and live input reports; retains code pending integration', () => {
  const jobs = [
    job('pending'),
    job('launching'),
    job('running'),
    job('integrating'),
    job('running', { sessionId: 'asking' }),
    job('complete', { resultKind: 'code' }),
    job('complete', { resultKind: 'report' }),
    job('complete', { resultKind: 'code', sharedWorktree: true }),
    job('integrated'),
    job('failed'),
  ]
  const sessions = {
    asking: { running: true, status: { agent: { state: 'needsInput' } } },
  } as unknown as Record<string, SessionState>
  expect(jobs.map((j) => workerStatus(j, sessions))).toEqual([
    'queued',
    'starting',
    'working',
    'integrating',
    'awaiting input',
    'integrating',
    'complete',
    'complete',
    'complete',
    'failed',
  ])
  expect(workerStatus(job('integrated', { sessionId: 'asking' }), sessions)).toBe('complete')
  expect(
    teamJobs(
      [
        { chatTeam: 'ours', jobs },
        { chatTeam: 'other', jobs: [job('pending')] },
      ] as ProviderRun[],
      'ours',
    ),
  ).toEqual(jobs)
})
test('worker terminal resolves only its exact session in this project', () => {
  const records = [
    { id: 'worker', metadata: { projectId: 'p' } },
    { id: 'lead', metadata: { projectId: 'p' } },
  ] as SessionRecord[]
  expect(workerSession(job('running', { sessionId: 'worker' }), records, 'p')).toBe(records[0])
  expect(workerSession(job('pending'), records, 'p')).toBeUndefined()
  expect(workerSession(job('running', { sessionId: 'worker' }), records, 'other')).toBeUndefined()
})

test('only a pending worker in this project can match by launch request', () => {
  const worker = {
    id: 'live',
    metadata: { projectId: 'p', componentId: '@worker', terminalId: 'launch' },
  } as SessionRecord
  const pending = job('pending', { requestId: 'launch' })
  expect(workerSession(pending, [worker], 'p')).toBe(worker)
  expect(workerSession(pending, [worker], 'other')).toBeUndefined()
  const planner = { ...worker, metadata: { ...worker.metadata, componentId: '@plan' } }
  expect(workerSession(pending, [planner], 'p')).toBeUndefined()
  expect(workerSession({ ...pending, sessionId: 'different' }, [worker], 'p')).toBeUndefined()
  expect(workerSession({ ...pending, state: 'failed' }, [worker], 'p')).toBeUndefined()
  expect(
    workerStatus(
      pending,
      {
        live: { running: true, status: { agent: { state: 'needsInput' } } },
      } as unknown as Record<string, SessionState>,
      worker.id,
    ),
  ).toBe('awaiting input')
})
