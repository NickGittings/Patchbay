import { beforeEach, expect, test } from 'vitest'
import {
  dismissHint,
  hasOtherPlace,
  isTutorialShortcut,
  nextHint,
  placeHint,
  resetHints,
  setHintsEnabled,
  useHints,
} from './onboarding'

const base = { project: true, chatMode: false, places: false, busy: false }

beforeEach(() => resetHints())

test('shows nothing before a project is open', () => {
  expect(nextHint({ ...base, project: false }, [], true)).toBeNull()
})

test('picks the hint for the current flow', () => {
  expect(nextHint(base, [], true)).toBe('rail')
  expect(nextHint({ ...base, chatMode: true }, [], true)).toBe('chat')
})

test('waits while a dialog is up, and respects the toggle', () => {
  expect(nextHint({ ...base, busy: true }, [], true)).toBeNull()
  expect(nextHint(base, [], false)).toBeNull()
})

test('a dismissed hint stays dismissed until reset', () => {
  dismissHint('rail')
  dismissHint('rail')
  expect(useHints.getState().seen).toEqual(['rail'])
  expect(nextHint({ ...base, places: true }, useHints.getState().seen, true)).toBe('places')
  setHintsEnabled(false)
  resetHints()
  expect(useHints.getState()).toMatchObject({ seen: [], enabled: true })
})

test('only counts real second places for the places hint', () => {
  const single = {
    project: { id: 'a' },
    projectOrder: ['a'],
    projects: { a: { state: {} } },
    tasks: [],
  }
  expect(hasOtherPlace(single)).toBe(false)
  // Main worktree and missing worktrees do not add a second Ctrl+Tab destination.
  expect(
    hasOtherPlace({
      ...single,
      tasks: [{ current: true }, { missing: true }],
    }),
  ).toBe(false)
  // An unavailable project without loaded state is skipped by the switcher.
  expect(
    hasOtherPlace({
      ...single,
      projectOrder: ['a', 'missing'],
      projects: { a: { state: {} }, missing: {} },
    }),
  ).toBe(false)
  expect(hasOtherPlace({ ...single, tasks: [{ current: true }, {}] })).toBe(true)
  expect(
    hasOtherPlace({
      ...single,
      projectOrder: ['a', 'b'],
      projects: { a: { state: {} }, b: { state: {} } },
    }),
  ).toBe(true)
})

test('matches Cmd/Ctrl+/ across layouts and ignores Shift+Slash (?) and IME', () => {
  const key = (overrides: Partial<Parameters<typeof isTutorialShortcut>[0]> = {}) => ({
    defaultPrevented: false,
    isComposing: false,
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    key: '/',
    code: 'Slash',
    ...overrides,
  })
  expect(isTutorialShortcut(key())).toBe(true)
  // German/French layouts where `/` requires Shift (e.g. Shift+7).
  expect(isTutorialShortcut(key({ shiftKey: true, code: 'Digit7' }))).toBe(true)
  // Physical Slash key without Shift when layout maps another char.
  expect(isTutorialShortcut(key({ key: '-', code: 'Slash' }))).toBe(true)
  // US Cmd+Shift+/ produces `?` and does not match.
  expect(isTutorialShortcut(key({ key: '?', shiftKey: true, code: 'Slash' }))).toBe(false)
  expect(isTutorialShortcut(key({ isComposing: true }))).toBe(false)
  expect(isTutorialShortcut(key({ altKey: true }))).toBe(false)
})

test('clamps hint placement inside narrow viewports', () => {
  const composer = { left: 600, right: 800, top: 680, bottom: 780, width: 200, height: 100 }
  expect(placeHint(composer, 'above', { width: 800, height: 800 })).toEqual({
    left: 484,
    bottom: 130,
  })
  expect(placeHint({ ...composer, width: 0 }, 'above', { width: 800, height: 800 })).toBeNull()
})
