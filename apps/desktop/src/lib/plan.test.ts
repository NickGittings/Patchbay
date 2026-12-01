import { expect, test } from 'vitest'
import type { DeviceManifest, SessionRecord } from '../types'
import {
  affectedIds,
  agentDevices,
  nearbyIds,
  plannerDevice,
  plannersElsewhere,
  planTerminals,
} from './plan'

const device = (id: string, kind: DeviceManifest['kind']): DeviceManifest => ({
  id,
  name: id,
  category: 'agents',
  command: id,
  kind,
  source: 'builtin',
})

test('planner terminals come from agent devices, else Claude', () => {
  expect(planTerminals([device('codex', 'agent'), device('dev', 'task')])).toEqual([
    {
      id: 'codex',
      name: 'codex',
      command: 'codex',
      adapter: undefined,
      kind: 'agent',
      device: 'codex',
    },
  ])
  expect(planTerminals([]).map((t) => t.id)).toEqual(['claude'])
})

test('agent presets are offered, else the built-in Claude', () => {
  const codex = device('codex', 'agent')
  expect(agentDevices([codex, device('dev', 'task')])).toEqual([codex])
  expect(agentDevices([]).map((d) => d.id)).toEqual(['claude'])
})

test('the planner device is the preset behind the planner terminal, else Claude', () => {
  const codex = device('codex', 'agent')
  expect(plannerDevice([device('dev', 'task'), codex], 'codex')).toBe(codex)
  expect(plannerDevice([], 'claude')).toMatchObject({ id: 'claude', command: 'claude' })
})

test('nearby components are direct neighbours outside the highlight', () => {
  const edges = [
    { source: 'web', target: 'api' },
    { source: 'api', target: 'db' },
    { source: 'admin', target: 'web' },
    { source: 'other', target: 'lib' },
  ]
  expect([...nearbyIds(['web'], edges)].sort()).toEqual(['admin', 'api'])
  expect([...nearbyIds(['web', 'api'], edges)].sort()).toEqual(['admin', 'db'])
  expect(nearbyIds([], edges).size).toBe(0)
})

test('nearbyIds reuses its result for the same inputs', () => {
  const highlighted = ['web']
  const edges = [{ source: 'web', target: 'api' }]
  expect(nearbyIds(highlighted, edges)).toBe(nearbyIds(highlighted, edges))
})

test('components depending on a changed one, transitively, may be affected', () => {
  // web → api → lib, docs → lib; cli is unrelated.
  const edges = [
    { source: 'web', target: 'api' },
    { source: 'api', target: 'lib' },
    { source: 'docs', target: 'lib' },
    { source: 'lib', target: 'cli' },
  ]
  expect([...affectedIds({ lib: 2, web: 0 }, edges)].sort()).toEqual(['api', 'docs', 'web'])
  expect([...affectedIds({ api: 1, lib: 1 }, edges)].sort()).toEqual(['docs', 'web'])
  expect([...affectedIds({}, edges)]).toEqual([])
})

test('a removed planner preset falls back to the selected role provider', () => {
  const claude = device('claude', 'agent')
  const codex = device('codex', 'agent')
  expect(plannerDevice([claude, codex], 'removed-preset', codex)).toBe(codex)
  expect(plannerDevice([claude, codex], 'claude', codex)).toBe(claude)
})

test('plannersElsewhere lists running planners outside the shown scope, by worktree', () => {
  const record = (id: string, task: string | null, componentId = '@plan') =>
    ({ id, metadata: { projectId: 'p', componentId, task, name: 'Claude' } }) as SessionRecord
  const records = [
    record('shown', null),
    record('lead-plan', '_worktree_main'),
    record('story', 'story-1'),
    record('draft', '_project_draft'),
    record('stopped', 'story-2'),
    record('builder', 'story-1', '@task'),
  ]
  const running = (id: string) => id !== 'stopped'
  expect(plannersElsewhere(records, running, 'p', new Set(['shown']))).toEqual([
    { id: 'lead-plan', name: 'Claude', task: null },
    { id: 'story', name: 'Claude', task: 'story-1' },
  ])
})
