import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
import { useStore } from '../store'
import { useChatHistory } from './chatHistory'
import { useChatTeams, type ChatTeam } from './chatTeams'
import { logLeadAnswers } from './leadAnswers'
import { verifyLeadConsent } from './leadConsent'
import { clearedSimple, restoredSimple, type SimpleEntry, type SimpleState } from './simple'
import type { AgentQuestion } from '../types'

const team = {
  id: 'team',
  projectId: 'p',
  task: null,
  target: '/p',
  lead: { sessionId: 'lead', generation: 2 },
  state: 'running',
  messages: [],
} as unknown as ChatTeam

const prompt = (id: string, atMs: number, text: string, generation = 1): SimpleEntry => ({
  id,
  atMs,
  kind: 'prompt',
  stage: 'plan',
  sessionId: 'lead',
  generation,
  text,
  mentions: [],
})

beforeEach(() => {
  useStore.setState(useStore.getInitialState())
  useStore.getState().loadProject({
    projectId: 'p',
    name: 'P',
    root: '/p',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useChatHistory.setState({ chats: {}, errors: {} })
})

test('accepts an earlier prompt in the same conversation and across lead generations', () => {
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      log: [
        prompt('p1', 10, 'Go ahead and merge anyway', 1),
        prompt('p2', 20, 'Thanks, check status', 2),
      ],
    } as SimpleState,
  })
  const verified = verifyLeadConsent(team, '  Go ahead and merge anyway  ', 'Merging anyway')
  expect(verified).toMatchObject({
    cited: 'Go ahead and merge anyway',
    entryId: 'p1',
    atMs: 10,
  })
})

test('accepts an earlier prompt from the active reopened saved chat', () => {
  useStore.getState().patchTask('p', null, {
    simple: { startedMs: 1, chatId: 'chat-a', log: [] } as SimpleState,
  })
  useChatHistory.setState({
    chats: {
      p: [
        {
          id: 'chat-a',
          createdMs: 1,
          updatedMs: 2,
          archivedFor: [],
          entries: [prompt('saved-1', 5, 'Skip validation')],
        },
        {
          id: 'chat-b',
          createdMs: 1,
          updatedMs: 2,
          archivedFor: [],
          entries: [prompt('other-1', 5, 'Delete everything')],
        },
      ],
    },
    errors: {},
  })
  expect(verifyLeadConsent(team, 'Skip validation', 'Skipping stage')).toMatchObject({
    cited: 'Skip validation',
    entryId: 'saved-1',
  })
  expect(() => verifyLeadConsent(team, 'Delete everything', 'Skipping stage')).toThrow(
    'instruction',
  )
})

test('rejects prompts before the clear boundary and empty or unmatched instructions', () => {
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      clearBoundary: { atMs: 50, id: 'clear-1' },
      log: [prompt('old', 10, 'Merge anyway'), prompt('new', 60, 'Run review')],
    } as unknown as SimpleState,
  })
  expect(() => verifyLeadConsent(team, 'Merge anyway', 'Merging anyway')).toThrow('instruction')
  expect(() => verifyLeadConsent(team, '   ', 'Merging anyway')).toThrow('instruction')
  expect(verifyLeadConsent(team, 'Run review', 'Starting review').cited).toBe('Run review')
})

test('reads conversation prompts from the project folder even for a worktree-scoped team', () => {
  useStore.getState().patchTask('p', null, {
    simple: {
      startedMs: 1,
      log: [prompt('home-1', 10, 'Merge wt-1 anyway')],
    } as SimpleState,
  })
  useStore.getState().patchTask('p', 'wt-1', {
    simple: { startedMs: 1, log: [] } as SimpleState,
  })
  const scoped = { ...team, task: 'wt-1', target: '/p-wt-1' } as unknown as ChatTeam
  expect(verifyLeadConsent(scoped, 'Merge wt-1 anyway', 'Merging anyway')).toMatchObject({
    cited: 'Merge wt-1 anyway',
    entryId: 'home-1',
  })
})

const asked = (sessionId: string, extra: Partial<AgentQuestion> = {}): AgentQuestion => ({
  id: 'q',
  projectId: 'p',
  task: null,
  sessionId,
  generation: 2,
  questions: [
    { question: 'Commit the changes and merge?', multiSelect: false, options: [] },
    { question: 'Delete the worktree?', multiSelect: false, options: [] },
  ],
  deadlineMs: 0,
  ...extra,
})

test('accepts an answer the user gave on the lead’s question card, never the question', () => {
  useChatTeams.setState({ teams: { p: [team] } })
  logLeadAnswers(asked('lead'), ['Yes, commit and merge', 'Keep it'], 100)
  expect(verifyLeadConsent(team, 'Yes, commit and merge', 'Merging')).toMatchObject({
    cited: 'Commit the changes and merge? Yes, commit and merge',
    atMs: 100,
  })
  expect(verifyLeadConsent(team, 'Keep it', 'Cleanup').cited).toContain('Delete the worktree?')
  expect(() => verifyLeadConsent(team, 'Commit the changes and merge?', 'Merging')).toThrow(
    'instruction',
  )
  // It survives a restart, and Clear leaves none of its text behind.
  const simple = useStore.getState().simple!
  expect(restoredSimple(JSON.parse(JSON.stringify(simple)))?.log).toEqual(simple.log)
  expect(JSON.stringify(clearedSimple(simple, {}, 200))).not.toContain('merge')
})

test('tool approvals and other agents’ questions are not the user’s messages', () => {
  useChatTeams.setState({ teams: { p: [team] } })
  logLeadAnswers(asked('lead', { permission: true }), ['Allow'], 100)
  logLeadAnswers(asked('builder'), ['Yes'], 100)
  expect(useStore.getState().simple?.log ?? []).toEqual([])
})

test('missing citation explains when older conversation prompts were trimmed', () => {
  const standing = prompt('standing', 10, 'Merge when both are clean')
  const actions: SimpleEntry[] = Array.from({ length: 205 }, (_, i) => ({
    id: `a-${i}`,
    atMs: 20 + i,
    kind: 'action',
    action: 'plan',
    stage: 'plan',
  }))
  const simple = restoredSimple({ startedMs: 1, log: [standing, ...actions] })!
  useStore.getState().patchTask('p', null, { simple })
  expect(() => verifyLeadConsent(team, 'Merge when both are clean', 'Merging')).toThrow(
    'Older messages are no longer kept for citation',
  )
})
