import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, test, vi } from 'vitest'
import { teamStatusIndicator } from '../lib/chatAgents'
import type { ChatTeam } from '../lib/chatTeams'
import { RECOVERY_NOTICE, RESTART_NOTICE } from '../lib/chatTeams'
import { resumedSummary, type TeamRestartNotice } from '../lib/teamAutoResume'
import { TeamStatus } from './AgentCanvas'

const mock = vi.hoisted(() => ({ notices: {} as Record<string, TeamRestartNotice> }))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('../store', () => ({
  useStore: Object.assign((select: (s: unknown) => unknown) => select({}), {
    getState: () => ({}),
    subscribe: () => () => {},
  }),
}))
vi.mock('../lib/teamAutoResume', async (actual) => {
  const real = await actual<typeof import('../lib/teamAutoResume')>()
  return {
    ...real,
    useTeamAutoResume: Object.assign(
      (select: (s: { notices: Record<string, TeamRestartNotice> }) => unknown) =>
        select({ notices: mock.notices }),
      { getState: () => ({ dismiss: vi.fn() }) },
    ),
  }
})

const team = (state: ChatTeam['state'], extra: Partial<ChatTeam> = {}): ChatTeam => ({
  id: 'team-1',
  projectId: 'proj-1',
  task: null,
  target: '/tmp/proj',
  state,
  lead: {
    sessionId: 'lead-1',
    generation: 1,
    conversation: null,
    preset: { id: 'lead', name: 'Lead', command: 'codex', kind: 'agent' },
  },
  workers: [],
  limit: 2,
  rounds: [],
  checkpoint: { goal: '', constraints: '', decisions: '', remaining: '', validation: '' },
  messages: [],
  reset: null,
  handoff: null,
  error: null,
  ...extra,
})

const pendingReset: NonNullable<ChatTeam['reset']> = {
  id: 'reset-1',
  nextSession: 'lead-2',
  phase: 'launching',
  clearHistory: false,
  error: null,
}

const renderStatus = (props: Partial<Parameters<typeof TeamStatus>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(TeamStatus, {
      team: undefined,
      restartNotice: false,
      workBusy: false,
      onContinue: () => {},
      onStopTeam: () => {},
      ...props,
    }),
  )

beforeEach(() => {
  mock.notices = {}
})

test('teamStatusIndicator hides idle running and complete states', () => {
  expect(teamStatusIndicator(undefined, false)).toBeUndefined()
  expect(teamStatusIndicator(team('running'), false)).toBeUndefined()
  expect(teamStatusIndicator(team('complete'), false)).toBeUndefined()
  expect(teamStatusIndicator(team('running', { reset: pendingReset }), false)).toEqual({
    text: 'Restoring context…',
    tone: 'working',
  })
  expect(teamStatusIndicator(team('paused'), false)).toEqual({ text: 'Paused', tone: 'warning' })
  expect(teamStatusIndicator(team('paused'), true)).toEqual({
    text: RESTART_NOTICE,
    tone: 'warning',
  })
  expect(teamStatusIndicator(team('stopped'), false)).toEqual({ text: 'Stopped', tone: 'muted' })
  expect(teamStatusIndicator(team('paused', { reset: pendingReset }), false)).toEqual({
    text: 'Paused · Restoring context…',
    tone: 'warning',
  })
})

test('TeamStatus renders compact symbol controls without Ready, Open Sessions, Undo, or Dismissed', () => {
  const noTeam = renderStatus()
  expect(noTeam).toContain('aria-label="Agent settings"')
  expect(noTeam).not.toContain('aria-label="Stop team…"')
  expect(noTeam).not.toContain('aria-label="Continue"')
  expect(noTeam).not.toContain('Open Sessions')
  expect(noTeam).not.toContain('Ready')

  const running = renderStatus({ team: team('running') })
  expect(running).toContain('aria-label="Stop team…"')
  expect(running).toContain('aria-label="Agent settings"')
  expect(running).not.toContain('aria-label="Continue"')
  expect(running).not.toContain('Ready')
  expect(running).not.toContain('Open Sessions')
  expect(running).not.toContain('Undo')
  expect(running).not.toContain('Dismissed')
})

test('TeamStatus shows inline status and Continue when paused or stopped', () => {
  const paused = renderStatus({ team: team('paused') })
  expect(paused).toContain('title="Paused"')
  expect(paused).toContain('<span class="agent-team-state-text">Paused</span>')
  expect(paused).toContain('aria-label="Continue"')
  expect(paused).toContain('aria-label="Stop team…"')
  expect(paused).toContain('aria-label="Agent settings"')

  const stopped = renderStatus({ team: team('stopped') })
  expect(stopped).toContain('title="Stopped"')
  expect(stopped).toContain('<span class="agent-team-state-text">Stopped</span>')
  expect(stopped).toContain('aria-label="Continue"')
  expect(stopped).not.toContain('aria-label="Stop team…"')
  expect(stopped).toContain('aria-label="Agent settings"')
})

test('TeamStatus explains a team paused by recovery', () => {
  expect(renderStatus({ team: team('paused', { error: RECOVERY_NOTICE }) })).toContain(
    RECOVERY_NOTICE,
  )
})

test('TeamStatus renders transient restart notices and work errors', () => {
  const active = team('running')
  mock.notices[active.projectId] = {
    teamId: active.id,
    kind: 'resumed',
    activeCount: 2,
  }
  const withResumed = renderStatus({
    team: active,
    workError: 'Could not stop team',
    onDismissError: () => {},
  })
  expect(withResumed).toContain(resumedSummary(2))
  expect(withResumed).toContain('Could not stop team')
  expect(withResumed.match(/>Dismiss<\/button>/g)?.length).toBe(2)

  const paused = team('paused')
  mock.notices[paused.projectId] = {
    teamId: paused.id,
    kind: 'refused',
    activeCount: 0,
    reason: 'Branch changed since restart',
  }
  const withRefused = renderStatus({ team: paused, restartNotice: true })
  expect(withRefused).toContain(RESTART_NOTICE)
  expect(withRefused).toContain('Branch changed since restart')
})
