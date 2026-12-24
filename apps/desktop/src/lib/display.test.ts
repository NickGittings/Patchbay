import { describe, expect, test } from 'vitest'
import type { AgentReport, SessionState, SessionStatus, TerminalKind } from '../types'
import {
  describeTerminal,
  foldedStatus,
  serviceBlock,
  paneAutoStarts,
  plural,
  sessionRun,
  terminalStatus,
} from './display'

test('a count names one thing in the singular, and none or several in the plural', () => {
  expect([0, 1, 2].map((n) => plural(n, 'component'))).toEqual([
    '0 components',
    '1 component',
    '2 components',
  ])
})

test('a service block follows the issue and survives a stop in progress', () => {
  const service = {
    serviceConnected: false,
    serviceRetirement: 'idle' as const,
  }
  expect(serviceBlock(service)).toBeUndefined()
  const failed = { ...service, serviceIssue: 'startupFailed' as const }
  expect(serviceBlock(failed)).toBe('startup')
  expect(serviceBlock({ ...failed, serviceRetirement: 'stopping' })).toBe('older')
  expect(serviceBlock({ ...failed, serviceRetirement: 'reconnecting' })).toBe('startup')
  expect(serviceBlock({ ...failed, serviceRetirementError: 'lost', serviceOutdated: true })).toBe(
    'startup',
  )
  expect(serviceBlock({ ...failed, serviceConnected: true })).toBeUndefined()
  expect(serviceBlock({ ...service, serviceIssue: 'olderServiceBusy' })).toBe('older')
  expect(serviceBlock({ ...service, serviceIssue: 'newerService' })).toBe('newer')
  expect(serviceBlock({ ...service, serviceRetirement: 'reconnecting' })).toBe('older')
  expect(serviceBlock({ ...service, serviceRetirementError: 'connection lost' })).toBe('older')
  expect(
    serviceBlock({ ...service, serviceConnected: true, serviceIssue: 'olderServiceBusy' }),
  ).toBeUndefined()
})

test('a previous build left running by an update is named while connected and while it stops', () => {
  const service = {
    serviceConnected: true,
    serviceRetirement: 'idle' as const,
    serviceOutdated: true,
  }
  expect(serviceBlock(service)).toBe('updated')
  expect(serviceBlock({ ...service, serviceOutdated: false })).toBeUndefined()
  expect(
    serviceBlock({ ...service, serviceConnected: false, serviceRetirement: 'reconnecting' }),
  ).toBe('updated')
  // An older protocol refusing to stop is the blocking case, whatever was connected before.
  expect(
    serviceBlock({ ...service, serviceConnected: false, serviceIssue: 'olderServiceBusy' }),
  ).toBe('older')
})

const NOW = 1_000_000
const status = (patch: Partial<SessionStatus> = {}): SessionStatus => ({
  lastOutputMs: null,
  active: false,
  agent: null,
  url: null,
  ready: false,
  healthy: null,
  stopped: false,
  seenMs: null,
  ...patch,
})
const agent = (state: AgentReport['state'], sinceMs = NOW - 60_000): AgentReport => ({
  state,
  sinceMs,
  message: null,
  prompt: 'fix the build',
})
const running = (patch: Partial<SessionStatus> = {}): SessionState => ({
  running: true,
  status: status(patch),
})
const exited = (exitCode: number, patch: Partial<SessionStatus> = {}): SessionState => ({
  running: false,
  exitCode,
  exitedMs: NOW - 5_000,
  status: status(patch),
})

describe('terminalStatus', () => {
  test('sessions that never ran or lost the service ask for nothing', () => {
    expect(terminalStatus('task', undefined, NOW)).toMatchObject({ label: 'Not started' })
    expect(terminalStatus('task', { running: true, disconnected: true }, NOW)).toMatchObject({
      label: 'Disconnected',
      attention: 0,
    })
  })

  test('an interrupted session explains how to recover after a service restart', () => {
    expect(terminalStatus('agent', { running: false, interrupted: true }, NOW)).toMatchObject({
      health: 'fail',
      label: 'Interrupted',
      detail: 'The session service restarted. Choose Resume in Sessions or Restart to recover.',
      attention: 1,
    })
  })

  test('a failure asks for attention until a window has shown it', () => {
    expect(terminalStatus('task', exited(2), NOW)).toMatchObject({
      health: 'fail',
      detail: 'Exited 2 — 5s ago',
      attention: 3,
      unseenSince: NOW - 5_000,
    })
    expect(terminalStatus('task', exited(2, { seenMs: NOW }), NOW)).toMatchObject({
      health: 'fail',
      attention: 0,
      unseenSince: undefined,
    })
    // An interactive shell's exit code is the user's business.
    expect(terminalStatus('shell', exited(1), NOW).attention).toBe(0)
  })

  test('a stop or a clean exit is not a failure', () => {
    expect(terminalStatus('task', exited(137, { stopped: true }), NOW)).toMatchObject({
      health: 'idle',
      label: 'Stopped',
    })
    expect(terminalStatus('task', exited(0), NOW)).toMatchObject({ health: 'ok', attention: 0 })
  })

  test('agent reports rank needs input above a review', () => {
    expect(terminalStatus('agent', running({ agent: agent('needsInput') }), NOW)).toMatchObject({
      health: 'input',
      attention: 4,
      detail: 'Waiting for your answer — for 1m',
      unseenSince: NOW - 60_000,
    })
    expect(terminalStatus('agent', running({ agent: agent('review') }), NOW)).toMatchObject({
      health: 'review',
      attention: 2,
      unseenSince: NOW - 60_000,
    })
    expect(terminalStatus('agent', running({ agent: agent('working') }), NOW)).toMatchObject({
      label: 'Working',
      attention: 0,
    })
  })

  test('input requests stay in attention after acknowledgement without remaining unseen', () => {
    expect(
      terminalStatus('agent', running({ agent: agent('needsInput'), seenMs: NOW }), NOW),
    ).toMatchObject({
      health: 'input',
      attention: 4,
      unseenSince: undefined,
    })
  })

  test('old input reports do not make stopped, disconnected or interrupted agents ask', () => {
    const waiting = running({ agent: agent('needsInput') })
    for (const session of [
      { ...waiting, running: false, exitCode: 0 },
      { ...waiting, running: false, status: { ...waiting.status!, stopped: true } },
      { ...waiting, disconnected: true },
      { ...waiting, interrupted: true },
    ]) {
      expect(terminalStatus('agent', session, NOW).health).not.toBe('input')
    }
  })

  test('a seen review goes back to waiting', () => {
    const seen = running({ agent: agent('review'), seenMs: NOW })
    expect(terminalStatus('agent', seen, NOW)).toMatchObject({ label: 'Waiting', attention: 0 })
  })

  test('agents without reports are judged by output', () => {
    expect(terminalStatus('agent', running({ active: true }), NOW).label).toBe('Active')
    expect(terminalStatus('agent', running({ lastOutputMs: NOW - 120_000 }), NOW)).toMatchObject({
      label: 'Quiet',
      detail: 'No output for 2m',
    })
  })

  test('services report readiness and health', () => {
    const url = 'http://localhost:3000'
    expect(terminalStatus('task', running({ url, ready: true }), NOW)).toMatchObject({
      health: 'ready',
      url,
    })
    expect(terminalStatus('task', running({ url, healthy: false }), NOW)).toMatchObject({
      health: 'unhealthy',
      attention: 3,
    })
    expect(terminalStatus('shell', running(), NOW).label).toBe('Open')
    expect(terminalStatus('task', running(), NOW).label).toBe('Running')
  })
})

test('describeTerminal names interactive shells', () => {
  expect(describeTerminal({ id: 's', name: 'Shell', command: '', kind: 'shell' })).toBe(
    'interactive shell',
  )
  expect(describeTerminal({ id: 't', name: 'Test', command: 'npm test', kind: 'task' })).toBe(
    'npm test',
  )
})

test('sessionRun tells apart runs that reuse a generation after a service restart', () => {
  const run = sessionRun('sid', { generation: 3, startedMs: 10 })
  expect(sessionRun('sid', { generation: 3, startedMs: 10 })).toBe(run)
  expect(sessionRun('sid', { generation: 3, startedMs: 20 })).not.toBe(run)
  expect(sessionRun('sid', { generation: 4, startedMs: 10 })).not.toBe(run)
  expect(sessionRun('other', { generation: 3, startedMs: 10 })).not.toBe(run)
})

// Review and merge panes must never bypass the launch that records their attempt and findings.
test.each<[string, TerminalKind, boolean]>([
  ['component', 'shell', true],
  ['component', 'task', false],
  ['component', 'agent', false],
  ['@task', 'shell', false],
  ['@task', 'task', false],
  ['@task', 'agent', false],
  ['@plan', 'agent', false],
  ['@review', 'agent', false],
  ['@merge', 'agent', false],
  ['@review', 'shell', false],
  ['@merge', 'shell', false],
])('pane auto-start for %s %s is %s', (scope, kind, expected) => {
  expect(paneAutoStarts(scope, { id: 'terminal', name: 'Terminal', kind, command: '' })).toBe(
    expected,
  )
})

test('foldedStatus prefers outstanding attention, then work, ignoring seen failures', () => {
  const quiet = terminalStatus('agent', running({ agent: agent('idle') }), NOW)
  const working = terminalStatus('agent', running({ agent: agent('working') }), NOW)
  const failed = terminalStatus('agent', exited(1, { seenMs: NOW }), NOW)
  const review = terminalStatus('agent', running({ agent: agent('review') }), NOW)
  expect(failed.health).toBe('fail')
  expect(failed.attention).toBe(0)
  expect(foldedStatus([quiet])).toBeUndefined()
  expect(foldedStatus([quiet, working])).toBe(working)
  expect(foldedStatus([failed])).toBeUndefined()
  expect(foldedStatus([quiet, failed])).toBeUndefined()
  expect(foldedStatus([working, failed])).toBe(working)
  expect(foldedStatus([failed, review, working])).toBe(review)
  const unseenFailure = terminalStatus('agent', exited(1), NOW)
  expect(foldedStatus([working, unseenFailure, review])).toBe(unseenFailure)
  const input = terminalStatus('agent', running({ agent: agent('needsInput') }), NOW)
  expect(foldedStatus([unseenFailure, input, review])).toBe(input)
})

test('terminalStatus surfaces failed idle turns across views and Chat', () => {
  const failedTurn = terminalStatus(
    'agent',
    running({ agent: { ...agent('idle'), message: 'upstream timeout' } }),
    NOW,
  )
  expect(failedTurn).toMatchObject({
    health: 'fail',
    label: 'Turn failed',
    detail: expect.stringContaining('upstream timeout'),
    attention: 3,
  })
  const seenFailed = terminalStatus(
    'agent',
    running({ agent: { ...agent('idle'), message: 'upstream timeout' }, seenMs: NOW }),
    NOW,
  )
  expect(seenFailed).toMatchObject({ health: 'fail', label: 'Turn failed', attention: 0 })
})

test('an entry-less lead shows bootstrap failure without an agent message', () => {
  for (const status of [
    { modelRejected: 'Unknown model' },
    { agent: { state: 'idle', authoritative: true, limitStoppedMs: 10, sinceMs: 10 } },
  ]) {
    expect(
      terminalStatus('agent', {
        running: true,
        chatStartup: 'pending',
        status: status as SessionStatus,
      }),
    ).toMatchObject({
      health: 'fail',
      label: 'Lead startup failed',
    })
  }
})
