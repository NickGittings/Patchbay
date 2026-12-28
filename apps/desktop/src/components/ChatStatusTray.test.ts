import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import type { HookProvider } from '../lib/agentHooks'
import type { ChatTeam } from '../lib/chatTeams'
import type { ProviderJob } from '../lib/orchestration'
import { EMPTY_SIMPLE_UI, simpleKey, type SimpleUi } from '../lib/simpleUi'
import ChatAgentPicker from './ChatAgentPicker'
import ChatStatusTray from './ChatStatusTray'

const state = vi.hoisted(() => ({
  jobs: [] as ProviderJob[],
  ui: {} as Partial<SimpleUi>,
}))

vi.mock('./LimitNotice', () => ({
  LimitResume: () => null,
  default: () => null,
  LimitPrimary: () => null,
  LimitMenuItems: () => null,
}))
vi.mock('../lib/useLimitedWork', () => ({
  useOtherLimits: () => [],
  useLimitedWork: () => [],
  backupLabel: () => '',
}))
vi.mock('../store', () => {
  const store = {
    project: { id: 'p', root: '/repo', name: 'Repo', components: [] },
    sessions: {},
    sessionRecords: [],
    devices: [
      { id: 'codex', name: 'Codex', kind: 'agent', command: 'codex' },
      { id: 'claude', name: 'Claude', kind: 'agent', command: 'claude' },
    ],
    agentRoles: {},
    workspaceSettings: {},
    tasks: [],
    serviceConnected: true,
    activeTask: null,
    simple: undefined,
    auto: undefined,
    taskWorkspaces: {},
  }
  return {
    useStore: Object.assign(
      (select?: (s: unknown) => unknown) => (select ? select(store) : store),
      {
        getState: () => store,
      },
    ),
  }
})

vi.mock('../lib/chatTeams', () => ({
  RESTART_NOTICE: 'Paused after restart',
  RECOVERY_NOTICE: 'Paused after restoring',
  controlTeam: vi.fn(),
  retryOnAgent: vi.fn(),
  useChatTeams: (select: (s: unknown) => unknown) =>
    select({
      teams: { p: [] },
      runs: { p: [{ chatTeam: 'team', jobs: state.jobs }] },
    }),
}))

vi.mock('../lib/simpleUi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/simpleUi')>()),
  useSimpleUi: Object.assign(
    (select: (s: unknown) => unknown) =>
      select({
        worktrees: { [simpleKey('p', null)]: { ...EMPTY_SIMPLE_UI, ...state.ui } },
      }),
    { getState: () => ({ worktrees: {}, patch: vi.fn() }) },
  ),
}))

vi.mock('../lib/agentHooks', () => ({
  missingHooks: () => undefined,
  openIntegrations: vi.fn(),
  sessionReportedHooks: () => false,
  useAgentHooksInstalled: () => ({}),
  usePresetProviders: (presets: readonly ({ adapter?: HookProvider } | undefined)[]) =>
    presets.map((p) => p?.adapter),
}))

vi.mock('../lib/usage', () => ({
  exhaustedWindows: () => [],
  presetExhausted: () => [],
  providerName: (p: string) => p,
  resetLabel: () => '',
  resetsIn: () => '',
  useUsage: () => null,
  windowName: (k: string) => k,
}))

vi.mock('../lib/clock', () => ({ useClockNow: () => 0 }))
vi.mock('../lib/rail', () => ({ selectPanel: vi.fn(), useRail: { setState: vi.fn() } }))
vi.mock('../lib/sessions', () => ({ restartTerminal: vi.fn() }))
vi.mock('../lib/windows', () => ({
  MAIN_WINDOW_LABEL: 'main',
  isMainWindow: () => true,
  activeWindow: () => true,
}))

test('ChatAgentPicker omits role="dialog" while closed so global shortcuts keep working', () => {
  const html = renderToStaticMarkup(createElement(ChatAgentPicker, { records: [], task: null }))
  expect(html).not.toContain('role="dialog"')
  expect(html).toContain('aria-hidden="true"')
})

test('ChatStatusTray announces alerts hidden behind +N more and keeps composer/team unconfirmed rows separate', () => {
  state.jobs = [
    {
      id: 'worker-1',
      terminal: { name: 'Codex' },
      state: 'failed',
      error: 'Worker crashed',
    } as ProviderJob,
  ]
  state.ui = {
    unconfirmed: {
      sessionId: 'lead-1',
      generation: 1,
      text: 'Hello',
      stage: 'plan',
      mentions: [],
      atMs: 1,
    },
  }
  const team = {
    id: 'team',
    projectId: 'p',
    task: null,
    state: 'running',
    lead: { sessionId: 'lead-1', generation: 1 },
    messages: [{ id: 'msg-1', state: 'uncertain' }],
  } as unknown as ChatTeam

  const html = renderToStaticMarkup(
    createElement(ChatStatusTray, {
      scopeKey: simpleKey('p', null),
      conversationScope: 'team:c1:',
      task: null,
      workTarget: { projectId: 'p', task: null },
      records: [],
      team,
      hookProviders: [],
      reporting: new Set<HookProvider>(),
      pendingWork: '',
      workOutcomes: [],
      openTerminal: vi.fn(),
    }),
  )
  // Primary row is the highest-priority worker failure; the 2 unconfirmed rows sit behind "+2 more".
  expect(html).toContain('Codex · failed · Worker crashed')
  expect(html).toContain('+2 more')
  // Composer unconfirmed ("Mark sent") and team unconfirmed ("Mark delivered") stay separate rows.
  expect(html).toContain('Mark sent')
  expect(html).toContain('Mark delivered')
  // Hidden rows outside the inert collapse container are mirrored in the live-announcement region.
  expect(html).toContain('class="chat-tray-live"')
  // Only the persistent live region carries role="alert", so expand/collapse never re-announces rows.
  expect(html.match(/role="alert"/g)).toHaveLength(3)
})
