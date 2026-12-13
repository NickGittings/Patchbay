import { beforeEach, expect, test, vi } from 'vitest'
import { useStore } from '../store'
import type { ReviewFindings, SessionRecord, SessionState } from '../types'
import { reviewRead, terminalStop } from './ipc'
import { retireFinishedReviewers } from './reviewRetire'

vi.mock('./ipc', () => ({ reviewRead: vi.fn(), terminalStop: vi.fn(async () => {}) }))

const session = (backgroundWork = true, extra: Partial<SessionState> = {}) =>
  ({
    running: true,
    generation: 1,
    startedMs: 20,
    status: { agent: { state: 'review', authoritative: true, sinceMs: 30, backgroundWork } },
    ...extra,
  }) as SessionState
const findings = (extra: object = {}, startedMs = 10) =>
  ({
    startedMs,
    reviewers: [{ lane: null, finished: true, verdict: { kind: 'clean' }, ...extra }],
  }) as unknown as ReviewFindings
const show = (state: SessionState) => useStore.setState({ sessions: { reviewer: state } })

beforeEach(async () => {
  vi.clearAllMocks()
  useStore.setState(useStore.getInitialState())
  useStore.setState({
    project: { id: 'p', name: 'P', root: '/p' },
    sessionRecords: [
      {
        id: 'reviewer',
        metadata: { projectId: 'p', componentId: '@review', branch: 'feature', lane: null },
        spec: { cwd: '/p' },
      } as SessionRecord,
    ],
  })
  // Forget what an earlier test's run settled.
  show(session(true, { running: false }))
  await retireFinishedReviewers('p')
  vi.mocked(reviewRead).mockResolvedValue(findings())
  show(session())
})

test('a reviewer with a verdict is stopped with the background work it left running', async () => {
  await retireFinishedReviewers('p')
  expect(reviewRead).toHaveBeenCalledWith('p', 'feature')
  expect(terminalStop).toHaveBeenCalledExactlyOnceWith('reviewer')
})

test.each([
  ['no verdict is written yet', findings({ finished: false, verdict: null })],
  ['its findings have no readable verdict', findings({ verdict: null })],
  ['another lane wrote the verdict', findings({ lane: 'codex' })],
  ['a newer round replaced its own', findings({}, 25)],
  ['there are no findings', null],
])('a reviewer keeps running while %s', async (_case, saved) => {
  vi.mocked(reviewRead).mockResolvedValue(saved)
  await retireFinishedReviewers('p')
  expect(terminalStop).not.toHaveBeenCalled()
})

test('a reviewer that started another turn during the read keeps running', async () => {
  vi.mocked(reviewRead).mockImplementation(async () => {
    show(session(false))
    return findings()
  })
  await retireFinishedReviewers('p')
  expect(terminalStop).not.toHaveBeenCalled()
})

test('what a follow-up turn leaves running is kept', async () => {
  show(session(false))
  await retireFinishedReviewers('p')
  expect(reviewRead).not.toHaveBeenCalled()
  show(session())
  await retireFinishedReviewers('p')
  expect(terminalStop).not.toHaveBeenCalled()
  show(session(true, { generation: 2 }))
  await retireFinishedReviewers('p')
  expect(terminalStop).toHaveBeenCalledOnce()
})

test.each([
  ['running', false],
  ['done', true],
])('a reviewer of a %s Auto run is stopped here: %s', async (status, stopped) => {
  useStore.setState({
    auto: { runId: 'run', status, laneSessions: [{ sessionId: 'reviewer' }] } as never,
  })
  await retireFinishedReviewers('p')
  expect(vi.mocked(terminalStop).mock.calls.length > 0).toBe(stopped)
})
