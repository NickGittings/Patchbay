import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
import { useStore } from '../store'
import type { DeviceManifest } from '../types'
import { resolveStageAgent, resolveStageReviewers } from './leadStageAgents'

const claude: DeviceManifest = {
  id: 'claude',
  name: 'Claude',
  category: 'Agents',
  command: 'claude',
  kind: 'agent',
  adapter: 'claude',
  source: 'builtin',
}
const codex: DeviceManifest = {
  id: 'codex',
  name: 'Codex',
  category: 'Agents',
  command: 'codex',
  kind: 'agent',
  adapter: 'codex',
  source: 'builtin',
}
const local: DeviceManifest = {
  id: 'local',
  name: 'Local',
  category: 'Agents',
  command: 'my-wrapper --serve',
  kind: 'agent',
  source: 'local',
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState())
  useStore.setState({
    devices: [claude, codex, local],
    agentRoles: { plan: ['claude'], review: ['claude'] },
    workspaceSettings: { agentModels: { plan: { claude: 'claude-sonnet-4-5' } } },
  })
})

test('resolves configured defaults without marking overridden', () => {
  const resolved = resolveStageAgent('plan', {})
  expect(resolved.overridden).toBe(false)
  expect(resolved.device.id).toBe('claude')
  expect(resolved.device.model).toBe('claude-sonnet-4-5')
  expect(resolved.modelOverride).toBeUndefined()
  expect(resolved.label).toBe('Claude (claude-sonnet-4-5)')
})

test('applies a one-off agent and model without mutating global role settings', () => {
  const resolved = resolveStageAgent('plan', { agent: 'codex', model: 'gpt-5-codex' })
  expect(resolved.overridden).toBe(true)
  expect(resolved.device).toMatchObject({
    id: 'codex',
    model: 'gpt-5-codex',
    modelOverride: true,
  })
  expect(resolved.modelOverride).toBe('gpt-5-codex')
  expect(resolved.label).toBe('Codex (gpt-5-codex)')
  expect(useStore.getState().agentRoles.plan).toEqual(['claude'])
  expect(useStore.getState().workspaceSettings.agentModels).toEqual({
    plan: { claude: 'claude-sonnet-4-5' },
  })
})

test('rejects unknown agents, invalid models, and model overrides on unsupported presets', () => {
  expect(() => resolveStageAgent('plan', { agent: 'missing' })).toThrow('missing')
  expect(() => resolveStageAgent('plan', { agent: 'codex', model: '--bad' })).toThrow('Invalid')
  expect(() => resolveStageAgent('plan', { agent: 'local', model: 'foo' })).toThrow(
    'does not support model selection',
  )
})

test('resolves reviewer strings and objects with optional models', () => {
  const defaults = resolveStageReviewers({})
  expect(defaults.overridden).toBe(false)
  expect(defaults.devices.map((d) => d.id)).toEqual(['claude'])

  const chosen = resolveStageReviewers({
    reviewers: ['codex', { agent: 'claude', model: 'claude-opus-4-6' }],
  })
  expect(chosen.overridden).toBe(true)
  expect(chosen.devices[0].id).toBe('codex')
  expect(chosen.devices[1]).toMatchObject({
    id: 'claude',
    model: 'claude-opus-4-6',
    modelOverride: true,
  })
  expect(chosen.label).toBe('Codex, Claude (claude-opus-4-6)')
  expect(() => resolveStageReviewers({ reviewers: [] })).toThrow('non-empty')
})

test('rejects a second reviewer on the same preset lane', () => {
  expect(() =>
    resolveStageReviewers({ reviewers: ['claude', { agent: 'claude', model: 'claude-opus-4-6' }] }),
  ).toThrow('distinct')
})
