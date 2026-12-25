import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
import { invoke } from '@tauri-apps/api/core'
import {
  CHAT_LIMIT,
  appendTaskResultToChat,
  archiveChat,
  chatTitle,
  clearChatUnread,
  deleteChat,
  liveEntries,
  loadChats,
  renameChat,
  restoredChats,
  savedItems,
  savedContext,
  useChatHistory,
  type SavedChat,
  historyError,
  setHistoryError,
} from './chatHistory'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'
import type { SimpleEntry, SimpleState } from './simple'

const prompt = (id: string, atMs: number, text: string): SimpleEntry => ({
  id,
  atMs,
  stage: 'plan',
  kind: 'prompt',
  sessionId: 'lead',
  text,
  mentions: [],
})
const reply = (sessionId: string, sequence: number, atMs: number, text: string): SimpleEntry => ({
  id: `reply:${sessionId}:1:${sequence}`,
  atMs,
  stage: 'plan',
  kind: 'reply',
  sessionId,
  generation: 1,
  sequence,
  text,
})
let saved: unknown
let revision = ''
beforeEach(() => {
  vi.resetAllMocks()
  saved = null
  revision = ''
  useChatHistory.setState({ chats: {}, errors: {} })
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'chat_history_read') return { document: saved, revision }
    if (cmd === 'chat_history_write') {
      const { document, revision: expected } = args as { document: unknown; revision: string }
      if (expected !== revision) return false
      saved = document
      revision = `rev-${Number(revision.replace('rev-', '') || 0) + 1}`
      return true
    }
  })
})
const chats = () => (saved as { chats: SavedChat[] }).chats

test('titles come from the user’s name or the first message', () => {
  expect(chatTitle({ entries: [prompt('a', 1, 'Add user stories. Then more.')] })).toBe(
    'Add user stories…',
  )
  expect(chatTitle({ title: 'Promo', entries: [prompt('a', 1, 'x')] })).toBe('Promo')
  expect(chatTitle({ entries: [] })).toBe('New chat')
})

test('malformed saved chats and entries are dropped', () => {
  expect(restoredChats({ version: 2, chats: [] })).toEqual([])
  const restored = restoredChats({
    version: 1,
    chats: [
      { id: 'a', createdMs: 1, updatedMs: 2, entries: [prompt('p', 1, 'hi'), { id: 3 }] },
      { id: '', createdMs: 1, updatedMs: 2, entries: [] },
      null,
    ],
  })
  expect(restored).toHaveLength(1)
  expect(restored[0].entries).toHaveLength(1)
  expect(restored[0].archivedFor).toEqual([])
})

test('archiving appends once per mark and never saves an empty new chat', async () => {
  await archiveChat('p', { chatId: 'empty', entries: [], mark: 'm0' })
  expect(saved).toBeNull()
  await archiveChat('p', { chatId: 'a', entries: [prompt('p1', 1, 'one')], mark: 'm1', nowMs: 5 })
  await archiveChat('p', { chatId: 'a', entries: [prompt('p1', 1, 'one')], mark: 'm1', nowMs: 6 })
  await archiveChat('p', {
    chatId: 'a',
    entries: [prompt('p1', 1, 'one'), prompt('p2', 7, 'two')],
    mark: 'm2',
    nowMs: 8,
  })
  expect(chats()).toHaveLength(1)
  expect(chats()[0].entries.map((e) => e.id)).toEqual(['p1', 'p2'])
  expect(chats()[0].updatedMs).toBe(8)
  expect(useChatHistory.getState().chats.p).toEqual(chats())
})

test('the oldest chats go past the limit, but never the open one', async () => {
  saved = {
    version: 1,
    chats: Array.from({ length: CHAT_LIMIT }, (_, i) => ({
      id: `c${i}`,
      createdMs: i,
      updatedMs: i + 10,
      entries: [prompt(`p${i}`, i, `chat ${i}`)],
      archivedFor: [],
    })),
  }
  await renameChat('p', 'c0', 'Oldest but open', 'c0')
  expect(chats()).toHaveLength(CHAT_LIMIT)
  // Opening the oldest chat while saving a new one keeps it, as the most recent.
  await archiveChat('p', {
    chatId: 'new',
    entries: [prompt('n', 99, 'new')],
    mark: 'm',
    opening: 'c0',
    nowMs: 100,
  })
  const ids = chats().map((c) => c.id)
  expect(ids).toHaveLength(CHAT_LIMIT)
  expect(ids.slice(0, 2)).toEqual(['c0', 'new'])
  expect(ids).not.toContain('c1')
  await deleteChat('p', 'new')
  expect(chats().map((c) => c.id)).not.toContain('new')
})

test('a failed write rejects and keeps the cache', async () => {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'chat_history_write') throw new Error('disk full')
    return { document: null, revision: '' }
  })
  await expect(
    archiveChat('p', { chatId: 'a', entries: [prompt('p1', 1, 'one')], mark: 'm' }),
  ).rejects.toThrow('disk full')
  expect(useChatHistory.getState().chats.p).toBeUndefined()
})

test('newer-version or unreadable history files refuse writes instead of wiping them', async () => {
  const future = { version: 2, chats: [{ id: 'future', entries: [] }] }
  saved = future
  await expect(loadChats('p')).rejects.toThrow('format version 2')
  expect(useChatHistory.getState().errors.p.read).toContain('format version 2')
  await expect(
    archiveChat('p', { chatId: 'a', entries: [prompt('p1', 1, 'one')], mark: 'm' }),
  ).rejects.toThrow('format version 2')
  expect(saved).toBe(future)
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'chat_history_write')).toBe(false)

  saved = { version: 1, chats: 'corrupt' }
  await expect(renameChat('p', 'a', 'Name')).rejects.toThrow('unreadable')
  expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'chat_history_write')).toBe(false)
})

test('saved prompts are capped and a successful save clears earlier errors', async () => {
  useChatHistory.setState({ errors: { p: { lostChat: 'lost', save: 'unsaved', read: 'unread' } } })
  await archiveChat('p', {
    chatId: 'big',
    entries: [prompt('p1', 1, 'x'.repeat(30_000))],
    mark: 'm1',
  })
  const entry = chats()[0].entries[0]
  expect(entry.kind === 'prompt' ? entry.text.length : 0).toBeLessThanOrEqual(16 * 1024)
  expect(useChatHistory.getState().errors.p).toEqual({})
})

test('opening a saved chat from an empty new chat bumps its recency without saving the empty one', async () => {
  saved = {
    version: 1,
    chats: [
      {
        id: 'old',
        createdMs: 1,
        updatedMs: 10,
        entries: [prompt('p0', 1, 'old')],
        archivedFor: [],
      },
      {
        id: 'new',
        createdMs: 2,
        updatedMs: 20,
        entries: [prompt('p1', 2, 'new')],
        archivedFor: [],
      },
    ],
  }
  await archiveChat('p', { chatId: 'empty', entries: [], mark: 'm1', opening: 'old', nowMs: 50 })
  expect(chats().map((c) => c.id)).toEqual(['old', 'new'])
  expect(chats()[0].updatedMs).toBe(51)
  // Retrying the same mark under a different chatId writes nothing again.
  const writesBefore = vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === 'chat_history_write').length
  await archiveChat('p', {
    chatId: 'other-empty',
    entries: [],
    mark: 'm1',
    opening: 'old',
    nowMs: 60,
  })
  expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'chat_history_write').length).toBe(
    writesBefore,
  )
})

test('the live conversation is the user’s messages and lead replies after the last clear', () => {
  const simple: SimpleState = {
    startedMs: 0,
    clearBoundary: { atMs: 2, runs: [] },
    log: [prompt('old', 1, 'before clear'), prompt('p', 3, 'now'), reply('worker', 1, 4, 'worker')],
  }
  const entries = liveEntries(
    simple,
    {
      lead: {
        running: true,
        generation: 1,
        replies: [{ sequence: 2, atMs: 5, text: 'unlogged', turn: null }],
      },
    },
    new Set(['lead']),
  )
  expect(entries.map((e) => ('text' in e ? e.text : ''))).toEqual(['now', 'unlogged'])
})

test('saved messages group into timeline blocks per speaker', () => {
  const items = savedItems({
    id: 'c',
    createdMs: 0,
    updatedMs: 0,
    archivedFor: [],
    entries: [
      reply('lead', 1, 2, 'a'),
      reply('other-lead', 2, 3, 'b'),
      reply('other-lead', 3, 4, 'c'),
      prompt('p', 1, 'q'),
    ],
  })
  expect(items.map((i) => i.kind === 'agent' && [i.sessionId, i.entries.length])).toEqual([
    ['lead', 2],
    ['other-lead', 2],
  ])
})

test('appendTaskResultToChat adds paths and summary, marks unread, deduplicates, and clearChatUnread clears it', async () => {
  saved = {
    version: 1,
    chats: [
      {
        id: 'promo',
        title: 'Promo',
        createdMs: 1,
        updatedMs: 10,
        entries: [prompt('p1', 1, 'Record a clip')],
        archivedFor: [],
      },
    ],
  }
  const appended = await appendTaskResultToChat('p', 'promo', {
    taskId: 'qt-clip',
    atMs: 50,
    paths: ['/repo/.git/patchbay/outputs/qt-clip/clip.mp4'],
    summary: 'Recorded 5s clip',
  })
  expect(appended).toBe(true)
  expect(chats()[0].unread).toEqual({ count: 1, lastMs: 50 })
  expect(chats()[0].entries.at(-1)).toMatchObject({
    kind: 'files',
    taskId: 'qt-clip',
    paths: ['/repo/.git/patchbay/outputs/qt-clip/clip.mp4'],
    summary: 'Recorded 5s clip',
  })
  // Retrying the same taskId does not double-count unread.
  const again = await appendTaskResultToChat('p', 'promo', {
    taskId: 'qt-clip',
    atMs: 50,
    paths: ['/repo/.git/patchbay/outputs/qt-clip/clip.mp4'],
    summary: 'Recorded 5s clip',
  })
  expect(again).toBe(false)
  expect(chats()[0].unread?.count).toBe(1)

  // Opening the chat clears unread.
  await clearChatUnread('p', 'promo')
  expect(chats()[0].unread).toBeUndefined()
})

test('chatTitle strips legacy [Quick task] prefixes from saved prompts', () => {
  expect(
    chatTitle({
      title: '',
      entries: [prompt('p1', 1, '[Quick task] Capture home screenshot')],
    }),
  ).toBe('Capture home screenshot')
})

test('reconstructed context excludes provider failures from lead dialogue', () => {
  const failed = reply('lead', 1, 2, 'HTTP 429')
  if (failed.kind !== 'reply') throw new Error('expected a reply')
  expect(
    savedContext([prompt('p', 1, 'Hello'), { ...failed, failed: true }, reply('lead', 2, 3, 'Hi')]),
  ).toBe('User: Hello\n\nLead: Hi')
})

test('History puts a task report before a simultaneous prompt even inside a lead group', () => {
  const items = savedItems({
    id: 'c',
    createdMs: 0,
    updatedMs: 2,
    archivedFor: [],
    entries: [
      prompt('first', 1, 'Start'),
      prompt('next', 2, 'Status?'),
      { kind: 'files', id: 'f', taskId: 't', paths: ['result.png'], atMs: 2, stage: 'plan' },
    ],
  })
  expect(items.map((item) => item.id)).toEqual(['saved:c:first', 'saved:c:f', 'saved:c:next'])
})

test('a stale revision re-reads and preserves both another process’s chat and this one', async () => {
  let conflicted = false
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === 'chat_history_read') return { document: saved, revision }
    if (cmd === 'chat_history_write') {
      const { document, revision: expected } = args as { document: unknown; revision: string }
      if (!conflicted) {
        conflicted = true
        // Another Patchbay saved its own chat between our read and write.
        saved = {
          version: 1,
          chats: [
            {
              id: 'other',
              createdMs: 1,
              updatedMs: 2,
              entries: [prompt('o1', 1, 'from other process')],
              archivedFor: ['m-other'],
            },
          ],
        }
        revision = 'rev-other'
        return false
      }
      if (expected !== revision) return false
      saved = document
      revision = 'rev-merged'
      return true
    }
  })
  await archiveChat('p', {
    chatId: 'mine',
    entries: [prompt('m1', 5, 'from this process')],
    mark: 'm-mine',
    nowMs: 10,
  })
  expect(chats().map((c) => c.id)).toEqual(['mine', 'other'])
  expect(useChatHistory.getState().chats.p.map((c) => c.id)).toEqual(['mine', 'other'])
})

test('repeated write conflicts reject after five attempts', async () => {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === 'chat_history_read') return { document: saved, revision }
    if (cmd === 'chat_history_write') return false
  })
  await expect(
    archiveChat('p', {
      chatId: 'mine',
      entries: [prompt('m1', 5, 'from this process')],
      mark: 'm-mine',
    }),
  ).rejects.toThrow('Chat history is being changed by another Patchbay; try again.')
  expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'chat_history_write')).toHaveLength(
    5,
  )
  expect(useChatHistory.getState().chats.p).toBeUndefined()
})

const files = (taskId: string, atMs: number, summary = 'Done'): SimpleEntry => ({
  id: `files:${taskId}`,
  kind: 'files',
  stage: 'build',
  atMs,
  taskId,
  paths: [],
  summary,
})
const savedChat = (id: string, updatedMs: number, entries: SimpleEntry[]): SavedChat => ({
  id,
  createdMs: 1,
  updatedMs,
  entries,
  archivedFor: [],
})
const deliver = (taskId: string, atMs: number) =>
  appendTaskResultToChat('p', 'a', { taskId, atMs, paths: [], summary: 'Done' })
const taskRuns = (id: string, summary: string) =>
  [
    {
      chatTeam: 'team',
      jobs: [{ id, resultKind: 'task', state: 'complete', reportedMs: 5, outputs: [], summary }],
    },
  ] as unknown as ProviderRun[]

test('a delivered result stays read after many newer results and handoffs, and after a reload', async () => {
  saved = { version: 1, chats: [savedChat('a', 1, [prompt('p1', 1, 'one')])] }
  expect(await deliver('first', 2)).toBe(true)
  // Enough later entries that the first result's own entry is trimmed too.
  for (let i = 0; i < 210; i++) await deliver(`t${i}`, 10 + i)
  for (let i = 0; i < 70; i++)
    await archiveChat('p', { chatId: 'a', entries: [], mark: `handoff-${i}`, nowMs: 300 + i })
  await clearChatUnread('p', 'a')
  expect(chats()[0].entries.some((e) => e.id === 'files:first')).toBe(false)
  saved = JSON.parse(JSON.stringify(saved))
  useChatHistory.setState({ chats: {} })
  await loadChats('p')
  expect(await deliver('first', 2)).toBe(false)
  expect(await deliver('t0', 10)).toBe(false)
  expect(chats()[0].unread).toBeUndefined()
  // Handoff marks stay bounded.
  expect(chats()[0].archivedFor.filter((m) => !m.startsWith('task:'))).toHaveLength(64)
})

test('a result archived from the open chat is not delivered again as unread', async () => {
  await archiveChat('p', {
    chatId: 'a',
    entries: [prompt('p1', 1, 'one'), files('seen', 2)],
    mark: 'm',
  })
  useChatHistory.setState({ chats: {} })
  expect(await deliver('seen', 2)).toBe(false)
  expect(chats()[0].unread).toBeUndefined()
})

test('an older chat with a saved result but no mark does not receive it again', async () => {
  // The oldest result is trimmed on read, so its mark must come from the untrimmed entries.
  const entries = Array.from({ length: 201 }, (_, i) => files(`t${i}`, i + 1))
  saved = { version: 1, chats: [savedChat('a', 1, entries)] }
  expect(await deliver('t0', 1)).toBe(false)
  expect(await deliver('t200', 201)).toBe(false)
})

const documentSize = () => new TextEncoder().encode(JSON.stringify(saved)).length
const REPORT = 'r'.repeat(60 * 1024)

test('large reports are shortened, least recently used first, before any chat is dropped', async () => {
  saved = {
    version: 1,
    chats: Array.from({ length: CHAT_LIMIT }, (_, i) =>
      savedChat(`c${i}`, 100 - i, [
        prompt(`p${i}`, 1, 'x'),
        ...Array.from({ length: 5 }, (_, n) => files(`t${i}-${n}`, 2 + n, REPORT)),
      ]),
    ),
  }
  // The active chat is the oldest, and is still shortened last.
  await renameChat('p', 'c29', 'Open', 'c29')
  expect(chats()).toHaveLength(CHAT_LIMIT)
  expect(documentSize()).toBeLessThan(8 * 1024 * 1024)
  const summaries = (id: string) =>
    chats()
      .find((c) => c.id === id)!
      .entries.flatMap((e) => (e.kind === 'files' ? [e] : []))
  expect(summaries('c0').every((e) => e.summary === REPORT && !e.shortened)).toBe(true)
  expect(summaries('c29').every((e) => e.summary === REPORT && !e.shortened)).toBe(true)
  for (const e of summaries('c28')) {
    expect(e.shortened).toBe(true)
    expect(e.summary).toHaveLength(256)
    expect(e.summary).toMatch(/\[Report shortened\]$/)
  }
})

test('one chat full of large reports fits, and a small document keeps its reports', async () => {
  const entries = Array.from({ length: 200 }, (_, i) => files(`t${i}`, i + 1, REPORT))
  await archiveChat('p', { chatId: 'a', entries, mark: 'm' })
  expect(chats()[0].entries).toHaveLength(200)
  expect(documentSize()).toBeLessThan(8 * 1024 * 1024)

  saved = null
  await archiveChat('p', { chatId: 'b', entries: entries.slice(0, 3), mark: 'm' })
  expect(chats()[0].entries).toEqual(entries.slice(0, 3))
})

test('a shortened report reads its full text from the run, else shows the excerpt', () => {
  const short = { ...files('t', 5, 'excerpt'), shortened: true } as SimpleEntry
  const chat = savedChat('a', 5, [short, files('kept', 6, 'whole')])
  const summaries = (runs?: ProviderRun[]) =>
    savedItems(chat, runs).map((i) => i.kind === 'files' && i.summary)
  expect(summaries(taskRuns('t', 'the full report'))).toEqual(['the full report', 'whole'])
  expect(summaries(taskRuns('other', 'unrelated'))).toEqual(['excerpt', 'whole'])
  expect(summaries()).toEqual(['excerpt', 'whole'])
})

test('the live conversation includes a text-only task result but not a blank one', () => {
  const team = { id: 'team', requests: [], messages: [] } as Pick<
    ChatTeam,
    'id' | 'requests' | 'messages'
  >
  const entries = (summary: string) =>
    liveEntries({ startedMs: 0, log: [] }, {}, new Set(), team, taskRuns('t', summary))
  expect(entries('It is 42.')).toMatchObject([{ kind: 'files', paths: [], summary: 'It is 42.' }])
  expect(entries('  ')).toEqual([])
})

test('reads and unrelated writes keep a lost conversation’s alert', async () => {
  const errors = () => useChatHistory.getState().errors.p
  const chat = { id: 'a', createdMs: 1, updatedMs: 1, entries: [], archivedFor: [] }
  saved = { version: 1, chats: [chat] }
  useChatHistory.setState({ errors: { p: { lostChat: 'lost', save: 'unsaved', read: 'unread' } } })
  // A result for a deleted chat reads the history and writes nothing.
  const result = { atMs: 2, paths: [], summary: 'Done' }
  await appendTaskResultToChat('p', 'deleted', { taskId: 't1', ...result })
  expect(errors()).toEqual({ lostChat: 'lost', save: 'unsaved' })
  setHistoryError('p', { read: 'unread' })
  await loadChats('p')
  expect(errors()).toEqual({ lostChat: 'lost', save: 'unsaved' })
  await appendTaskResultToChat('p', 'a', { taskId: 't2', ...result })
  expect(errors()).toEqual({ lostChat: 'lost' })
  expect(historyError(errors())).toBe('lost')
  await archiveChat('p', { chatId: 'b', entries: [prompt('p1', 3, 'Next')], mark: 'm1' })
  expect(historyError(errors())).toBeUndefined()
})

test('shortening leaves reports alone that an excerpt would not make smaller', async () => {
  const files = (id: string, summary: string): SimpleEntry => ({
    id,
    kind: 'files',
    stage: 'build',
    atMs: 1,
    taskId: id,
    paths: [],
    summary,
  })
  const near = 'n'.repeat(260)
  const huge = 'h'.repeat(7 * 1024 * 1024)
  await archiveChat('p', {
    chatId: 'a',
    entries: [files('near', near), files('huge', huge)],
    mark: 'm1',
  })
  const [first, second] = chats()[0].entries
  expect(first).toMatchObject({ taskId: 'near', summary: near })
  expect(first).not.toHaveProperty('shortened')
  expect(second).toMatchObject({ taskId: 'huge', shortened: true })
})
