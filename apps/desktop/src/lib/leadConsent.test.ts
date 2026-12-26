import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
import { useStore } from '../store'
import { useChatHistory } from './chatHistory'
import type { ChatTeam } from './chatTeams'
import { verifyLeadConsent } from './leadConsent'
import type { SimpleEntry, SimpleState } from './simple'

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
