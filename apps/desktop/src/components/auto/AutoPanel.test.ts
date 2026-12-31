import { beforeEach, expect, test, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import type { ReviewFindings } from '../../types'
import type { PowerStatus } from '../../lib/autoPower'
import AutoPanel from './AutoPanel'

type Snapshot = ReturnType<typeof import('../../store').useStore.getState>
const mock = vi.hoisted(() => ({
  state: {} as Snapshot,
  findings: null as ReviewFindings | null,
  power: { status: 'inactive' } as { status: PowerStatus; error?: string },
  stage: null as null | { autoCurrent: boolean; stepper: unknown[] },
}))
vi.mock('../../store', () => ({
  useStore: Object.assign((select: (s: Snapshot) => unknown) => select(mock.state), {
    subscribe: () => () => {},
  }),
}))
vi.mock('../../lib/auto', () => ({
  STAGE_LABELS: { review: 'Review' },
  effortSettings: () => ({ maxRounds: 2, severityFloor: 'low', validate: false }),
  inPlace: (run: { baseCommit?: string }) => !!run.baseCommit,
}))
vi.mock('../../lib/autoPower', () => ({
  useAutoPower: () => mock.power,
  setAutoKeepAwake: vi.fn(),
}))
vi.mock('../../lib/simpleActions', () => ({ logSimple: vi.fn() }))
vi.mock('../../lib/stageRecord', () => ({ isAutoControl: () => true, recordAutoControl: vi.fn() }))
vi.mock('../../lib/attention', () => ({ revealTerminal: vi.fn() }))
vi.mock('../../lib/tasks', () => ({ activeTaskOf: () => ({ branch: 'feature' }) }))
vi.mock('../../lib/useReviewFindings', () => ({
  useReviewFindings: () => ({ findings: mock.findings }),
}))
vi.mock('../../lib/reviewAgents', () => ({
  useRunningReviewLanes: () => 'reviewer',
  laneRunning: (running: string, lane: string) => running === lane,
}))
vi.mock('./BackupButton', () => ({ default: () => null }))
vi.mock('./AutoDialog', () => ({ default: () => null }))
vi.mock('../../lib/useStageModel', () => ({ useStageModel: () => mock.stage }))
vi.mock('../../lib/clock', () => ({ useClockNow: () => Date.now() }))
vi.mock('../../lib/plan', () => ({ agentDevices: () => [] }))
vi.mock('../../lib/usage', () => ({
  resetsIn: () => '1h',
  presetExhausted: () => [],
  useUsage: () => null,
}))

beforeEach(() => {
  mock.power = { status: 'inactive' }
  mock.stage = null
  mock.state = {
    workspaceSettings: {},
    project: { id: 'p' },
    auto: {
      runId: 'run',
      status: 'running',
      stage: 'review',
      goal: 'Ship',
      effort: 'standard',
      branch: 'feature',
      round: 0,
      log: [],
      merge: { destinationBranch: 'main' },
    },
  } as unknown as Snapshot
})

test.each([true, false])('usage prompt is shared and dismissed per pause (simple=%s)', (simple) => {
  mock.state.auto = {
    ...mock.state.auto!,
    status: 'paused',
    pauseKind: 'usage',
    usageWait: { providers: ['codex'], atMs: Date.now() + 3600000 },
  }
  const render = () =>
    renderToStaticMarkup(createElement(AutoPanel, { simple, onIntegrations: () => {} }))
  const html = render()
  for (const label of [
    'Wake and resume',
    'Stay paused',
    'Resume without waking',
    'Continue with another agent',
  ])
    expect(html).toContain(label)
  for (const autoWake of ['never', 'always']) {
    mock.state.workspaceSettings = { autoWake }
    expect(render()).not.toContain('Wake and resume')
    expect(render()).toContain('Resume when usage resets')
    expect(render().includes('even with this switch off')).toBe(autoWake === 'always')
  }
  mock.state.auto.usageChoice = { wakeId: 'a'.repeat(32) }
  mock.state.auto.resumeTrigger = { kind: 'usage', atMs: mock.state.auto.usageWait!.atMs }
  expect(render()).toContain('Stay paused')
  expect(render()).toContain('Cancel schedule')
  mock.state.auto.stopPending = true
  expect(render()).not.toContain('Scheduling computer wake')
  expect(render()).not.toContain('>Stay paused</button>')
  mock.state.auto.usageWait = undefined
  mock.state.auto.usageChoice = undefined
  mock.state.workspaceSettings = { autoWake: 'always' }
  expect(render()).not.toContain('Reset time unknown')
  expect(render()).not.toContain('>Stay paused</button>')
  mock.state.auto.stopPending = false
  mock.state.workspaceSettings = {}
  mock.state.auto.usageChoice = 'stay'
  expect(render()).not.toContain('Wake and resume')
})

test('Power labels errors even when sleep prevention reports an active state', () => {
  mock.state.workspaceSettings = { autoKeepAwake: true }
  mock.power = { status: 'active', error: 'Permission denied' }
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).toContain('Sleep prevention error. Permission denied')
  expect(html).toContain('Keep Patchbay open.')
  expect(html).toContain('This setting cannot wake a sleeping device.')
})

test('Change stage renders as a compact trigger when unfinished, disables during stopPending, and hides when finished', () => {
  const running = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(running).toContain('auto-redirect-trigger')
  expect(running).toContain('Change stage')
  expect(running).not.toContain('class="auto-redirect"')
  expect(running).not.toMatch(/class="menu-trigger auto-redirect-trigger"[^>]*disabled=""/)

  mock.state.auto!.stopPending = true
  const stopping = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(stopping).toMatch(/class="menu-trigger auto-redirect-trigger"[^>]*disabled=""/)

  mock.state.auto = { ...mock.state.auto!, status: 'done', stopPending: false }
  const done = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(done).not.toContain('auto-redirect-trigger')
})

test.each(['writing', 'unreadable', 'failed'])(
  'Auto keeps its findings link when the verdict is %s',
  (state) => {
    mock.findings = {
      verdict: null,
      text: 'Existing findings',
      reviewers: [
        {
          lane: 'reviewer',
          finished: state === 'unreadable',
          error: state === 'writing' ? null : 'No readable verdict',
        },
      ],
    } as ReviewFindings
    const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
    expect(html).toContain('Review:')
    expect(html).toContain('View findings')
    expect(html).toContain(state === 'writing' ? 'Reviewing…' : 'No verdict')
  },
)

test('Auto offers Review even when findings could not be loaded', () => {
  mock.findings = null
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).toContain('No verdict')
  expect(html).toContain('View findings')
})

test('a scheduled paused run exposes its deadline and schedule controls in Simple mode', () => {
  mock.state.auto = {
    ...mock.state.auto!,
    status: 'paused',
    pauseKind: 'scheduled',
    resumeTrigger: { kind: 'time', atMs: 2000000000000 },
  }
  const html = renderToStaticMarkup(
    createElement(AutoPanel, { onIntegrations: () => {}, simple: true }),
  )
  expect(html).toContain('Cancel schedule')
  expect(html).toContain('Change schedule')
  expect(html).toContain('Resume now')
  expect(html).toContain('datetime-local')
  expect(html).toContain('Requires Patchbay open')
})

test.each([
  ['running', undefined, true, false],
  ['waitingOnYou', 'agentInput', true, false],
  ['waitingOnYou', 'fixBudget', true, true],
  ['paused', undefined, false, true],
] as const)(
  'a %s run waiting for %s offers Pause: %s, Resume: %s',
  (status, waitingFor, pause, resume) => {
    mock.state.auto = { ...mock.state.auto!, status, waitingFor }
    const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
    expect(html.includes('>Pause</button>')).toBe(pause)
    expect(html.includes('>Resume</button>')).toBe(resume)
  },
)

test('an attention pause cannot schedule around the issue', () => {
  mock.state.auto = { ...mock.state.auto!, status: 'paused', pauseKind: 'needsUser' }
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).not.toContain('datetime-local')
})

test('the run panel exposes autonomous decisions and recovery attempts in Simple mode', () => {
  mock.state.auto = {
    ...mock.state.auto!,
    autonomous: true,
    recovery: { stage: 'review', attempts: 2, mark: 'm', reason: 'Missing review artifact' },
    log: [{ atMs: 1, text: 'Recovery 2/3: relaunch the stage' }],
  }
  const html = renderToStaticMarkup(
    createElement(AutoPanel, { onIntegrations: () => {}, simple: true }),
  )
  expect(html).toContain('Autonomous execution')
  expect(html).toContain('Recovery 2/3 without progress')
  expect(html).toContain('Missing review artifact')
  expect(html).toContain('relaunch the stage')
})

test('an imported autonomous run never claims automatic merge even if mode is still auto in memory', () => {
  mock.state.auto = {
    ...mock.state.auto!,
    autonomous: true,
    importedFrom: 'patchbay.github-issues',
    merge: { mode: 'auto', destinationBranch: 'main' },
  }
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).toContain('Merge approval required')
  expect(html).not.toContain('Automatic merge after review')
})

test('the run’s stages read as Chat’s, with fixing as a pass inside Review', () => {
  mock.state.auto = { ...mock.state.auto!, stage: 'fix' }
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).toContain('aria-label="Run stages"')
  expect(html).toMatch(
    /data-state="current" title="Fixing"><span>Review<small class="stage-note-hidden"> · Fixing<\/small><\/span>/,
  )
  expect(html).not.toContain('Implement')
})

test('the run panel shows effective Advanced settings in Simple mode', () => {
  const html = renderToStaticMarkup(
    createElement(AutoPanel, { onIntegrations: () => {}, simple: true }),
  )
  expect(html).toContain('<dt>Fix round limit</dt><dd>2</dd>')
  expect(html).toContain('<dt>Lowest severity to fix</dt><dd>low</dd>')
  expect(html).toContain('<dt>Validate</dt><dd>Off</dd>')
})

test('a finished run that later work superseded shows that work’s stages', () => {
  mock.state.auto = { ...mock.state.auto!, status: 'done', stage: 'done' }
  mock.stage = {
    autoCurrent: false,
    stepper: [
      { stage: 'plan', state: 'done' },
      { stage: 'build', state: 'done' },
      { stage: 'review', state: 'current' },
      { stage: 'merge', state: 'upcoming' },
    ],
  }
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).toContain('aria-label="Current work stages"')
  expect(html).toContain('Work continued after this run')
  expect(html).toMatch(/data-state="current"[^>]*><span>Review/)
})

test.each([true, false])(
  'shows incomplete validation without accepting failed checks (simple=%s)',
  (simple) => {
    mock.state.auto = {
      ...mock.state.auto!,
      status: 'paused',
      stage: 'validate',
      pauseKind: 'needsUser',
      reviewChecks: ['a:x', 'b:y', 'c:z', 'd:w'],
      validationChecks: [
        { id: 'a:x', status: 'passed' },
        { id: 'b:y', status: 'failed' },
        { id: 'c:z', status: 'notRun', detail: '<offline>' },
      ],
    }
    const html = renderToStaticMarkup(
      createElement(AutoPanel, { simple, onIntegrations: () => {} }),
    )
    expect(html).toMatch(/<dt>Validation<\/dt><dd>[^<]*<div>a:x .*?c:z .*?<\/dd><dt>/)
    for (const text of [
      'a:x — Passed',
      'b:y — Failed',
      'c:z — Did not run',
      '&lt;offline&gt;',
      '1 did not run · 1 without a recorded result',
    ])
      expect(html).toContain(text)
    expect(html).not.toContain('Continue without these checks')
  },
)

test('unrecorded checks have no known outcome or override', () => {
  mock.state.auto = {
    ...mock.state.auto!,
    status: 'paused',
    stage: 'validate',
    pauseKind: 'interrupted',
    reviewChecks: ['lint:test'],
    validationChecks: undefined,
  }
  const html = renderToStaticMarkup(
    createElement(AutoPanel, { simple: true, onIntegrations: () => {} }),
  )
  expect(html).toContain('lint:test — No recorded result')
  expect(html).not.toContain('Did not run')
  expect(html).not.toContain('Continue without these checks')
})

test('merge status errors still name incomplete checks', () => {
  mock.state.auto = {
    ...mock.state.auto!,
    status: 'waitingOnYou',
    stage: 'mergeGate',
    gateError: 'Offline',
    reviewChecks: ['lint:test'],
    validationChecks: [{ id: 'lint:test', status: 'notRun' }],
  }
  const html = renderToStaticMarkup(createElement(AutoPanel, { onIntegrations: () => {} }))
  expect(html).toContain('Offline. Validation incomplete: lint:test did not run.')
})
