import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('./providerAuth', () => ({ checkProviderAuth: vi.fn() }))
import { DEFAULT_USAGE, type DeviceManifest, type Usage } from '../types'
import {
  backupPresets,
  decideBackup,
  matchedModel,
  modelStrength,
  strengthModels,
  type BackupContext,
} from './agentBackups'
import { DEFAULT_BACKUPS, restoredBackups } from './backupSettings'
import { withModel } from './agentModels'
import { useStore } from '../store'

const NOW = 1_000_000
const preset = (id: string, patch: Partial<DeviceManifest> = {}): DeviceManifest => ({
  id,
  name: id,
  command: id,
  kind: 'agent',
  category: 'agent',
  source: 'builtin',
  ...patch,
})
const claude = preset('claude', { adapter: 'claude' })
const claude2 = preset('claude2', { adapter: 'claude', command: 'claude --verbose' })
const codex = preset('codex', { adapter: 'codex' })
const agy = preset('agy', { adapter: 'antigravity' })
const local = preset('local', { source: 'local', command: 'claude' })
const used = (provider: string, percent: number, resetsAtMs = NOW + 3_600_000) => ({
  [provider]: {
    provider,
    fiveHour: { usedPercent: percent, resetsAtMs, windowMinutes: 300 },
    weekly: null,
    observedMs: NOW,
  },
})
const context = (patch: Partial<BackupContext> = {}): BackupContext => ({
  devices: [claude, claude2, codex, agy],
  backups: DEFAULT_BACKUPS,
  usage: null,
  usageSettings: DEFAULT_USAGE,
  models: {},
  lists: { codex: { models: [{ id: 'gpt-9' }, { id: 'gpt-9-mini' }] } },
  now: NOW,
  ...patch,
})
const usage = (...windows: object[]) => Object.assign({ errors: {} }, ...windows) as Usage
const ids = (presets: DeviceManifest[]) => presets.map((p) => p.id)

beforeEach(() => useStore.setState(useStore.getInitialState()))

test('restoring keeps a valid policy and defaults anything malformed', () => {
  expect(restoredBackups(undefined)).toEqual(DEFAULT_BACKUPS)
  expect(
    restoredBackups({
      mode: 'sometimes',
      order: ['codex', 'codex', 3],
      waitMinutes: -1,
      models: { codex: { strong: 'gpt-9', fast: 'bad model' }, unknown: { fast: 'x' } },
    }),
  ).toEqual({
    mode: 'ask',
    order: ['codex'],
    waitMinutes: 15,
    models: { codex: { strong: 'gpt-9' } },
  })
})

test('automatic order tries other subscriptions in preset order', () => {
  expect(ids(backupPresets({ role: 'implement', stopped: claude }, context()))).toEqual([
    'codex',
    'agy',
  ])
  expect(
    ids(backupPresets({ role: 'implement', stopped: claude, exclude: ['codex'] }, context())),
  ).toEqual(['agy'])
})

test('a custom order is followed, and never returns to the spent subscription', () => {
  const backups = { ...DEFAULT_BACKUPS, order: ['gone', 'claude2', 'agy', 'codex'] }
  expect(ids(backupPresets({ role: 'fix', stopped: claude }, context({ backups })))).toEqual([
    'agy',
    'codex',
  ])
})

test('local models take over only when the user listed them', () => {
  const devices = [claude, local, codex]
  expect(ids(backupPresets({ role: 'fix', stopped: codex }, context({ devices })))).toEqual([
    'claude',
  ])
  const backups = { ...DEFAULT_BACKUPS, order: ['local'] }
  expect(
    ids(backupPresets({ role: 'fix', stopped: codex }, context({ devices, backups }))),
  ).toEqual(['local'])
})

test('a backup over the switch threshold is skipped unless the gate is off', () => {
  const reading = usage(used('codex', 96))
  const request = { role: 'implement' as const, stopped: claude }
  expect(ids(backupPresets(request, context({ usage: reading })))).toEqual(['agy'])
  const usageSettings = { ...DEFAULT_USAGE, gateAuto: false }
  expect(ids(backupPresets(request, context({ usage: reading, usageSettings })))).toEqual([
    'codex',
    'agy',
  ])
  const spent = usage(used('codex', 100))
  expect(ids(backupPresets(request, context({ usage: spent, usageSettings })))).toEqual(['agy'])
})

test('automatic mode waits for a near reset, else switches, else has nothing', () => {
  const request = { role: 'implement' as const, stopped: claude }
  const soon = NOW + 15 * 60_000
  expect(decideBackup(request, context({ usage: usage(used('claude', 100, soon)) }))).toEqual({
    kind: 'wait',
    atMs: soon,
  })
  expect(decideBackup(request, context({ usage: usage(used('claude', 100, soon + 1)) })).kind).toBe(
    'switch',
  )
  // An unknown reset can't be waited for.
  expect(decideBackup(request, context()).kind).toBe('switch')
  // An agent that exited can't be prompted on, so it doesn't wait.
  expect(
    decideBackup(request, context({ usage: usage(used('claude', 100, soon)) }), false).kind,
  ).toBe('switch')
  expect(decideBackup(request, context({ devices: [claude, claude2] }))).toEqual({ kind: 'none' })
})

test('strength comes from corrections and clear names, never list order', () => {
  expect(modelStrength('claude', 'claude-opus-5-6')).toBe('strong')
  expect(modelStrength('codex', 'gpt-9-mini')).toBe('fast')
  expect(modelStrength('codex', 'gpt-9')).toBeUndefined()
  expect(modelStrength('codex', 'gpt-9', { codex: { strong: 'gpt-9' } })).toBe('strong')
  expect(strengthModels('codex', [{ id: 'gpt-9' }, { id: 'gpt-9-mini' }])).toEqual({
    strong: undefined,
    balanced: undefined,
    fast: 'gpt-9-mini',
  })
})

test('a backup matches the stopped model’s strength or keeps its default', () => {
  const listed = [{ id: 'gpt-9' }, { id: 'gpt-9-mini' }]
  expect(matchedModel(claude, 'haiku', codex, {}, listed)).toBe('gpt-9-mini')
  expect(matchedModel(claude, 'opus', codex, {}, listed)).toBeUndefined()
  expect(matchedModel(claude, 'opus', codex, { codex: { strong: 'gpt-9' } }, listed)).toBe('gpt-9')
  expect(matchedModel(claude, undefined, codex, {}, listed)).toBeUndefined()
  expect(matchedModel(codex, 'gpt-9-mini', claude, {})).toBe('haiku')
  const pinned = preset('pinned', { adapter: 'codex', command: 'codex -m gpt-9' })
  expect(matchedModel(claude, 'haiku', pinned, {}, listed)).toBeUndefined()
})

test('a model chosen for the role wins over the matched one', () => {
  const [backup] = backupPresets({ role: 'implement', stopped: claude, model: 'haiku' }, context())
  expect(backup.backupModel).toBe('gpt-9-mini')
  expect(withModel(backup, 'implement').model).toBe('gpt-9-mini')
  useStore.setState({ workspaceSettings: { agentModels: { implement: { codex: 'gpt-9' } } } })
  expect(withModel(backup, 'implement').model).toBe('gpt-9')
})
