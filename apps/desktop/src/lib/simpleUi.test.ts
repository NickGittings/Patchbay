import { expect, test, vi } from 'vitest'
import type { StorageValue } from 'zustand/middleware'
import type { SessionRecord, SessionState } from '../types'
import {
  agentsShown,
  emptySimpleUi,
  inputDrawer,
  openChatHistory,
  simpleKey,
  useSimpleUi,
  type SimpleUi,
} from './simpleUi'

const planner = { id: 'planner' } as SessionRecord
const builder = { id: 'builder' } as SessionRecord
const records = [planner.id, builder.id]
const drawer = (
  ui: SimpleUi,
  asking: SessionRecord | undefined,
  sessions: Record<string, SessionState>,
) => inputDrawer(ui, asking, sessions, records)
const session = (state: string, authoritative: boolean, generation = 1): SessionState =>
  ({
    running: true,
    generation,
    status: { agent: { state, authoritative, sinceMs: 100 } },
  }) as SessionState

test('an input drawer stays with its question while keystrokes produce unconfirmed work or idle', () => {
  const opened = drawer(emptySimpleUi(), planner, { planner: session('needsInput', true) })
  expect(opened).toMatchObject({
    terminal: 'input',
    terminalSession: { id: 'planner', generation: 1 },
  })
  for (const state of ['working', 'idle'])
    expect(drawer(opened, undefined, { planner: session(state, false) })).toBe(opened)
  expect(drawer(opened, undefined, { planner: session('working', true) }).terminal).toBe('closed')
  expect(drawer(opened, undefined, { planner: session('working', false, 2) }).terminal).toBe(
    'closed',
  )
  expect(
    drawer(opened, undefined, { planner: { ...session('working', false), running: false } })
      .terminal,
  ).toBe('closed')
})

test('a manually opened drawer pins questions and explicit Hide stays closed for that request', () => {
  const asking = { planner: session('needsInput', true) }
  const opened = drawer({ ...emptySimpleUi(), terminal: 'user' }, planner, asking)
  expect(opened.terminalSession?.id).toBe('planner')
  expect(drawer(opened, undefined, { planner: session('working', false) })).toBe(opened)
  expect(drawer(opened, undefined, { planner: session('working', true) })).toMatchObject({
    terminal: 'user',
    terminalSession: undefined,
  })
  const hidden = { ...opened, terminal: 'closed' as const, terminalSession: undefined }
  expect(drawer(hidden, planner, asking).terminal).toBe('closed')
  expect(drawer(hidden, planner, { planner: session('needsInput', true, 2) }).terminal).toBe(
    'input',
  )
})

test('drafts and drawer intent are independent per worktree', () => {
  useSimpleUi.setState({ worktrees: {} })
  const a = simpleKey('p', null),
    b = simpleKey('p', 't')
  useSimpleUi.getState().patch(a, { draft: 'project', terminal: 'user' })
  useSimpleUi.getState().patch(b, { terminal: 'input' })
  expect(useSimpleUi.getState().worktrees[a]).toMatchObject({ draft: 'project', terminal: 'user' })
  useSimpleUi.getState().patch(b, { terminal: 'closed' })
  expect(useSimpleUi.getState().worktrees[a].terminal).toBe('user')
})

test('an input wait takes the drawer from a View pin', () => {
  const pinned = {
    ...emptySimpleUi(),
    terminal: 'user' as const,
    terminalSession: { id: 'planner', generation: 1, pinned: true },
  }
  const sessions = { planner: session('idle', true), builder: session('needsInput', true) }
  expect(drawer(pinned, undefined, sessions)).toBe(pinned)
  const asked = drawer(pinned, builder, sessions)
  expect(asked).toMatchObject({
    terminal: 'user',
    terminalSession: { id: 'builder', generation: 1 },
    inputRequest: 'builder:1:100',
  })
  expect(asked.terminalSession?.pinned).toBeUndefined()
})

test('a pin whose session was forgotten closes the drawer and yields to input waits', () => {
  const pinned = {
    ...emptySimpleUi(),
    terminal: 'user' as const,
    terminalSession: { id: 'gone', generation: 1, pinned: true },
  }
  expect(drawer(pinned, undefined, {})).toMatchObject({
    terminal: 'closed',
    terminalSession: undefined,
  })
  expect(drawer(pinned, builder, { builder: session('needsInput', true) })).toMatchObject({
    terminal: 'input',
    terminalSession: { id: 'builder' },
  })
})

test('dismissed assignments survive persistence and rehydration', async () => {
  let saved: StorageValue<unknown> | null = null
  const previous = useSimpleUi.persist.getOptions().storage
  useSimpleUi.persist.setOptions({
    storage: {
      getItem: () => saved,
      setItem: (_name, value) => {
        saved = structuredClone(value)
      },
      removeItem: () => {
        saved = null
      },
    },
  })
  try {
    const key = simpleKey('p', 't')
    useSimpleUi.setState({ worktrees: {} })
    useSimpleUi.getState().patch(key, {
      dismissedAssignments: ['failed-worker'],
    })
    const persisted = structuredClone(saved)
    useSimpleUi.setState({ worktrees: {} })
    saved = persisted
    await useSimpleUi.persist.rehydrate()
    expect(useSimpleUi.getState().worktrees[key].dismissedAssignments).toEqual(['failed-worker'])
  } finally {
    useSimpleUi.persist.setOptions({ storage: previous })
  }
})

test('worktree drafts from before one conversation per project fold into it once', async () => {
  const { foldWorktreeDrafts, simpleKey, emptySimpleUi } = await import('./simpleUi')
  const home = simpleKey('p', null)
  const tree = simpleKey('p', 'w1')
  const folded = foldWorktreeDrafts({
    [home]: { ...emptySimpleUi(), draft: 'Home' },
    [tree]: {
      ...emptySimpleUi(),
      draft: 'Fix @app',
      mentions: [{ id: 'app', start: 4, end: 8 }] as never,
    },
  })
  expect(folded[home].draft).toBe('Home\n\nFix @app')
  expect(folded[home].mentions).toEqual([{ id: 'app', start: 10, end: 14 }])
  expect(folded[tree].draft).toBe('')
  expect(foldWorktreeDrafts(folded)).toEqual(folded)
})

test('Chat opens on Agents until another tab is chosen; Navigation opens on the Map', () => {
  expect(agentsShown(undefined, true)).toBe(true)
  expect(agentsShown(emptySimpleUi(), true)).toBe(true)
  expect(agentsShown(undefined, false)).toBe(false)
  // Map or Stories chosen.
  expect(agentsShown({ agents: false, changes: false }, true)).toBe(false)
  // Changes covers Agents in Chat only.
  expect(agentsShown({ changes: true }, true)).toBe(false)
  expect(agentsShown({ agents: true, changes: true }, false)).toBe(true)
  expect(agentsShown({ agents: true, changes: false }, false)).toBe(true)
})

test('openChatHistory closes a user terminal drawer but preserves an active input drawer', () => {
  const key = simpleKey('p', null)
  useSimpleUi.setState({ worktrees: {} })
  useSimpleUi.getState().patch(key, {
    terminal: 'user',
    terminalSession: { id: 'lead', generation: 1, pinned: true },
    terminalMaximized: true,
  })
  openChatHistory(key)
  expect(useSimpleUi.getState().worktrees[key]).toMatchObject({
    history: {},
    terminal: 'closed',
    terminalSession: undefined,
    terminalMaximized: false,
  })
  useSimpleUi.getState().patch(key, {
    history: undefined,
    terminal: 'input',
    terminalSession: { id: 'worker', generation: 2 },
  })
  openChatHistory(key)
  expect(useSimpleUi.getState().worktrees[key]).toMatchObject({
    history: {},
    terminal: 'input',
    terminalSession: { id: 'worker', generation: 2 },
  })
})

test('writing a local draft preserves another window’s newer draft', () => {
  const other = simpleKey('other', null)
  let value = JSON.stringify({ state: { worktrees: { [other]: { draft: 'new' } } } })
  vi.stubGlobal('window', {
    localStorage: {
      getItem: () => value,
      setItem: (_key: string, data: string) => {
        value = data
      },
    },
  })
  try {
    const own = simpleKey('own', null)
    useSimpleUi.getState().patch(own, { draft: 'mine' })
    expect(JSON.parse(value).state.worktrees).toMatchObject({
      [own]: { draft: 'mine' },
      [other]: { draft: 'new' },
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

test('refreshProjectDrafts keeps other windows’ newer drafts intact across subsequent writes', async () => {
  const { refreshProjectDrafts } = await import('./simpleUi')
  const other = simpleKey('other-proj', null)
  const incoming = simpleKey('incoming-proj', null)
  let value = JSON.stringify({ state: { worktrees: {} } })
  vi.stubGlobal('window', {
    localStorage: {
      getItem: () => value,
      setItem: (_key: string, data: string) => {
        value = data
      },
    },
  })
  try {
    // Window A previously held `other` with transient/un-partialized fields in memory.
    useSimpleUi.setState({ worktrees: {} })
    useSimpleUi.getState().patch(other, {
      draft: 'old',
      queued: {
        sessionId: 's1',
        generation: 1,
        text: 'queued',
        draft: 'queued',
        mentions: [],
        stage: 'plan',
        atMs: 1,
      },
      diff: { componentId: 'c1', path: 'a.ts' },
      terminalSession: { id: 's1', generation: 1 },
    })
    // Window B writes a newer draft for `other` and a draft for `incoming`.
    value = JSON.stringify({
      state: {
        worktrees: {
          [other]: { ...emptySimpleUi(), draft: 'newer from window B' },
          [incoming]: { ...emptySimpleUi(), draft: 'incoming draft' },
        },
      },
    })
    // Project `incoming` transfers into Window A, then Window A edits it.
    refreshProjectDrafts('incoming-proj')
    useSimpleUi.getState().patch(incoming, { draft: 'edited here' })
    expect(JSON.parse(value).state.worktrees).toMatchObject({
      [other]: { draft: 'newer from window B' },
      [incoming]: { draft: 'edited here' },
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

test('folding a legacy worktree draft clears the old key on the next save and dropProjectSimpleUi preserves storage', async () => {
  const { refreshProjectDrafts, dropProjectSimpleUi } = await import('./simpleUi')
  const home = simpleKey('fold-proj', null)
  const old = simpleKey('fold-proj', 'old-wt')
  let value = JSON.stringify({
    state: {
      worktrees: {
        [old]: { ...emptySimpleUi(), draft: 'legacy text' },
      },
    },
  })
  vi.stubGlobal('window', {
    localStorage: {
      getItem: () => value,
      setItem: (_key: string, data: string) => {
        value = data
      },
    },
  })
  try {
    refreshProjectDrafts('fold-proj')
    expect(useSimpleUi.getState().worktrees[home].draft).toBe('legacy text')
    // Sending/clearing the folded draft must also clear the legacy worktree key in storage.
    useSimpleUi.getState().patch(home, { draft: '' })
    const saved = JSON.parse(value).state.worktrees
    expect(saved[home].draft).toBe('')
    expect(saved[old].draft).toBe('')

    // dropProjectSimpleUi removes in-memory entries without erasing localStorage.
    useSimpleUi.getState().patch(home, { draft: 'keep me' })
    dropProjectSimpleUi('fold-proj')
    expect(useSimpleUi.getState().worktrees[home]).toBeUndefined()
    expect(JSON.parse(value).state.worktrees[home].draft).toBe('keep me')
  } finally {
    vi.unstubAllGlobals()
  }
})
