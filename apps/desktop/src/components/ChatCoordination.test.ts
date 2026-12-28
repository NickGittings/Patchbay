vi.mock('./LimitNotice', () => ({ LimitResume: () => null }))
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import type { ChatTeam } from '../lib/chatTeams'
import type { ProviderJob } from '../lib/orchestration'
import { simpleKey } from '../lib/simpleUi'
import { teamFlags, useTeamWork } from '../lib/useTeamWork'
import { AssignmentReport, useCoordinationTrayRows } from './ChatCoordination'

const state = vi.hoisted(() => ({
  jobs: [] as ProviderJob[],
  dismissed: [] as string[],
  runState: 'running',
  sessions: {} as Record<string, unknown>,
  limits: [] as unknown[],
}))
vi.mock('../lib/limitSwitch', () => ({ retryJobOnAgent: vi.fn() }))
vi.mock('../lib/useLimitedWork', () => ({
  useLimitedWork: () => state.limits,
  backupLabel: (d: { name: string; backupModel?: string }) => `${d.name} · ${d.backupModel}`,
}))
vi.mock('../store', () => {
  const claude = { id: 'claude', name: 'Claude', kind: 'agent', command: 'claude' }
  const store = { sessions: state.sessions, sessionRecords: [], devices: [claude] }
  return {
    useStore: Object.assign((select: (s: unknown) => unknown) => select(store), {
      getState: () => store,
    }),
  }
})
vi.mock('../lib/chatTeams', () => ({
  RESTART_NOTICE: 'Paused after restart',
  RECOVERY_NOTICE: 'Paused after restoring',
  controlTeam: vi.fn(),
  useChatTeams: (select: (s: unknown) => unknown) =>
    select({ runs: { p: [{ chatTeam: 'team', state: state.runState, jobs: state.jobs }] } }),
}))
vi.mock('../lib/rail', () => ({ selectPanel: vi.fn(), useRail: { setState: vi.fn() } }))
vi.mock('../lib/clock', () => ({ useClockNow: () => 0 }))
vi.mock('../lib/discardJob', () => ({ discardJob: vi.fn() }))

/** What the Agents tab's label reports for a team. */
function Flags({ team }: { team: ChatTeam; openTerminal?: unknown }) {
  const work = useTeamWork(team)
  const { flagged, details } = teamFlags(work, team)
  return createElement('span', null, [work.jobs.length, flagged, ...details].join(', '))
}

/** Test harness rendering `useCoordinationTrayRows` output directly. */
function Alerts({
  team,
  openTerminal,
}: {
  team: ChatTeam
  openTerminal: Parameters<typeof useCoordinationTrayRows>[1]
}) {
  const { rows } = useCoordinationTrayRows(team, openTerminal)
  if (!rows.length) return null
  return createElement(
    'div',
    null,
    rows.map((row) =>
      createElement(
        'div',
        { key: row.id },
        createElement('p', { className: 'chat-tray-text', role: row.role }, row.content),
        row.actions,
        row.overflow,
      ),
    ),
  )
}

test.each([
  ['failed', 'Sub-builder exited', true],
  ['launching', 'Launch unconfirmed; retry required', true],
  ['launching', null, false],
  ['running', null, false],
] as const)('worker %s with error %s flags the Agents tab: %s', (jobState, error, retryable) => {
  state.jobs = [
    {
      id: 'assignment',
      terminal: { name: 'Codex' },
      state: jobState,
      error,
    } as ProviderJob,
    {
      id: 'done',
      terminal: { name: 'Finished worker' },
      state: 'integrated',
      summary: 'Completed task',
    } as ProviderJob,
  ]
  const props = {
    openTerminal: vi.fn(),
    team: { id: 'team', projectId: 'p', state: 'running', messages: [] } as unknown as ChatTeam,
  }
  const html = renderToStaticMarkup(createElement(Flags, props))
  expect(html).toContain(retryable ? '2, 1, 1 failed' : '2, 0')
  expect(html.includes('1 failed')).toBe(retryable)
  // A failure is raised in the chat itself, with its recovery actions, wherever the user is.
  const alerts = renderToStaticMarkup(createElement(Alerts, props))
  if (retryable) {
    expect(alerts).toContain(`Codex · failed · ${error}`)
    expect(alerts).toContain('role="alert"')
    expect(alerts).toContain('Retry work')
    expect(alerts).toContain('Agent settings')
  } else {
    expect(alerts).toBe('')
  }
})

test.each([
  ['task', 'View Task terminal'],
  ['code', 'View Sub-builder terminal'],
] as const)('a waiting %s assignment names its terminal %s', (resultKind, label) => {
  state.jobs = [
    {
      id: 'waiting',
      terminal: { name: 'Codex' },
      state: 'running',
      sessionId: 'worker',
      resultKind,
    } as ProviderJob,
  ]
  state.sessions.worker = { running: true, status: { agent: { state: 'needsInput' } } }
  const html = renderToStaticMarkup(
    createElement(Alerts, {
      openTerminal: vi.fn(),
      team: { id: 'team', projectId: 'p', state: 'running', messages: [] } as unknown as ChatTeam,
    }),
  )
  delete state.sessions.worker
  expect(html).toContain(label)
})

test('a report reads as labelled sections and leaves out empty ones', () => {
  const report = {
    findings: 'Token is dropped',
    references: ['src/auth.ts:12', 'src/login.ts:4'],
    uncertainties: 'Expiry unknown',
    suggestedWork: 'Refresh the token',
  }
  const render = (patch: Partial<typeof report> = {}) =>
    renderToStaticMarkup(createElement(AssignmentReport, { report: { ...report, ...patch } }))
  const html = render()
  for (const [label, text] of [
    ['Findings', 'Token is dropped'],
    ['Uncertainties', 'Expiry unknown'],
    ['Suggested work', 'Refresh the token'],
    ['References', 'src/auth.ts:12\nsrc/login.ts:4'],
  ])
    expect(html).toContain(`<dt>${label}</dt><dd>${text}</dd>`)
  const partial = render({ references: [], uncertainties: ' ' })
  expect(partial.match(/<dt>[^<]*/g)).toEqual(['<dt>Findings', '<dt>Suggested work'])
})

test('a sub-builder at its limit offers its matched backup first, and why a switch failed', () => {
  const job = {
    id: 'assignment',
    terminal: { name: 'Codex', command: 'codex' },
    state: 'failed',
    error: 'Usage limit reached',
  } as ProviderJob
  state.jobs = [job]
  state.limits = [
    {
      work: { job: { job }, role: 'worker' },
      backups: [{ id: 'gemini', name: 'Gemini', command: 'gemini', backupModel: 'pro' }],
      error: 'No backup agent has usage left.',
    },
  ]
  const html = renderToStaticMarkup(
    createElement(Alerts, {
      openTerminal: vi.fn(),
      team: { id: 'team', projectId: 'p', state: 'running', messages: [] } as unknown as ChatTeam,
    }),
  )
  state.limits = []
  expect(html).toContain('No backup agent has usage left.')
  expect(html.indexOf('Retry with Gemini · pro')).toBeGreaterThan(0)
  // The other presets stay available after it.
  expect(html.indexOf('Retry with Claude')).toBeGreaterThan(html.indexOf('Retry with Gemini'))
})

test('the tab flags team errors and treats the restart notice as informational', () => {
  state.jobs = []
  const render = (error: string, component: typeof Alerts = Flags) =>
    renderToStaticMarkup(
      createElement(component, {
        openTerminal: vi.fn(),
        team: {
          id: 'team',
          projectId: 'p',
          state: 'paused',
          error,
          messages: [],
        } as unknown as ChatTeam,
      }),
    )
  expect(render('Paused after restart')).toContain('0, 0')
  expect(render('Paused after restart', Alerts)).toBe('')
  expect(render('launch failed')).toContain('1 coordination issue')
  expect(render('launch failed', Alerts)).toContain(
    '<p class="chat-tray-text" role="alert">launch failed</p>',
  )
})

test('a held integration is flagged once, unless the team already reports it', () => {
  state.jobs = [
    {
      id: 'a',
      state: 'integrating',
      error: 'Invalid integration journal',
      terminal: { name: 'Codex' },
    } as ProviderJob,
  ]
  const render = (component: typeof Alerts, error: string | null) =>
    renderToStaticMarkup(
      createElement(component, {
        openTerminal: vi.fn(),
        team: {
          id: 'team',
          projectId: 'p',
          state: 'running',
          error,
          messages: [],
        } as unknown as ChatTeam,
      }),
    )
  for (const error of [null, 'Invalid integration journal']) {
    expect(render(Flags, error)).toContain('1 coordination issue')
    expect(render(Alerts, error).match(/Invalid integration journal/g)).toHaveLength(1)
  }
})

test('Chat’s own recovery row replaces the bare team error', () => {
  state.jobs = []
  const team = {
    id: 'team',
    projectId: 'p',
    state: 'paused',
    error: 'Paused after restoring',
    messages: [],
  } as unknown as ChatTeam
  expect(renderToStaticMarkup(createElement(Flags, { team }))).toContain('1 coordination issue')
  expect(renderToStaticMarkup(createElement(Alerts, { team, openTerminal: vi.fn() }))).toBe('')
})

test('failed lead requests stay with the lead; an unconfirmed one asks the user to check', () => {
  state.jobs = []
  const render = (component: typeof Alerts, ...requestStates: string[]) =>
    renderToStaticMarkup(
      createElement(component, {
        openTerminal: vi.fn(),
        team: {
          id: 'team',
          projectId: 'p',
          state: 'running',
          messages: [],
          requests: requestStates.map((state, index) => ({
            id: String(index),
            action: 'startCouncilReview',
            state,
            result: 'INCOMPLETE OR STALE: do not report a clean verdict.',
          })),
        } as unknown as ChatTeam,
      }),
    )
  expect(render(Flags, 'failed')).toContain('0, 0')
  expect(render(Alerts, 'failed')).toBe('')
  expect(render(Flags, 'uncertain')).toContain('1 coordination issue')
  const alert = render(Alerts, 'failed', 'uncertain', 'uncertain')
  expect(alert.match(/role="alert"/g)).toHaveLength(1)
  expect(alert.match(/<button\b/g)).toHaveLength(1)
  expect(alert).toContain('Couldn’t confirm whether a request from the lead started')
  expect(alert).toContain('Open Sessions')
  expect(alert).not.toContain('INCOMPLETE')
})

vi.mock('../lib/simpleUi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/simpleUi')>()),
  useSimpleUi: (select: (s: unknown) => unknown) =>
    select({ worktrees: { [simpleKey('p', null)]: { dismissedAssignments: state.dismissed } } }),
}))

test('a dismissed failure clears the badge while a fresh attempt still flags it', () => {
  const failed = {
    id: 'reader',
    requestId: 'attempt-1',
    state: 'failed',
    error: 'Sub-builder exited',
    terminal: { name: 'Codex' },
  } as ProviderJob
  const team = {
    id: 'team',
    projectId: 'p',
    task: null,
    state: 'running',
    messages: [],
  } as unknown as ChatTeam
  state.dismissed = [JSON.stringify(['attempt-1', 'failed', 'Sub-builder exited'])]
  const render = () => renderToStaticMarkup(createElement(Flags, { team }))
  state.jobs = [failed]
  const html = render()
  expect(html).toContain('0, 0')
  expect(html).not.toContain('1 failed')
  expect(renderToStaticMarkup(createElement(Alerts, { team, openTerminal: vi.fn() }))).toBe('')
  state.jobs = [{ ...failed, requestId: 'attempt-2' }]
  expect(render()).toContain('1 failed')
})

test('a failed job can be discarded, and one in a stopped round is no longer raised', () => {
  state.dismissed = []
  state.jobs = [
    { id: 'reader', state: 'failed', error: 'Exited', terminal: { name: 'Codex' } } as ProviderJob,
  ]
  const team = {
    id: 'team',
    projectId: 'p',
    task: null,
    state: 'paused',
    messages: [],
  } as unknown as ChatTeam
  const render = (component: typeof Alerts) =>
    renderToStaticMarkup(createElement(component, { team, openTerminal: vi.fn() }))
  expect(render(Alerts)).toContain('Discard job')
  state.runState = 'stopped'
  try {
    expect(render(Flags)).toContain('0, 0')
    expect(render(Alerts)).toBe('')
  } finally {
    state.runState = 'running'
  }
})

test('each unconfirmed team delivery renders its own row instead of resolving in bulk', () => {
  state.jobs = []
  state.dismissed = []
  const team = {
    id: 'team',
    projectId: 'p',
    task: null,
    state: 'running',
    messages: [
      { id: 'msg-1', state: 'uncertain' },
      { id: 'msg-2', state: 'uncertain' },
    ],
  } as unknown as ChatTeam
  const html = renderToStaticMarkup(createElement(Alerts, { team, openTerminal: vi.fn() }))
  expect(html.match(/Mark delivered/g)).toHaveLength(2)
  expect(html.match(/Retry delivery/g)).toHaveLength(2)
})
