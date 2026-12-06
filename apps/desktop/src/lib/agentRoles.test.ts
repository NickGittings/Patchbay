import { expect, test } from 'vitest'
import type { DeviceManifest, WorkspaceDocument } from '../types'
import {
  autoRoleAgents,
  chatRolePresets,
  restoredAgentDefaults,
  restoredAgentRoles,
  roleDevice,
  roleDevices,
} from './agentRoles'

const device = (id: string, kind: DeviceManifest['kind'] = 'agent'): DeviceManifest => ({
  id,
  name: id,
  category: 'agents',
  command: id,
  kind,
  source: 'builtin',
})
const claude = device('claude')
const codex = device('codex')
const devices = [claude, codex, device('dev', 'task')]

test('a role launches its assigned preset while it is installed', () => {
  expect(roleDevice(devices, { implement: ['codex'] }, 'implement')).toBe(codex)
  expect(roleDevice(devices, { implement: ['gone', 'codex'] }, 'implement')).toBe(codex)
})

test('an unassigned or uninstalled role falls back to the caller, then the first preset', () => {
  expect(roleDevice(devices, {}, 'fix', codex)).toBe(codex)
  expect(roleDevice(devices, { fix: ['gone'] }, 'fix', codex)).toBe(codex)
  expect(roleDevice(devices, {}, 'merge')).toBe(claude)
  expect(roleDevice(devices, { merge: ['dev'] }, 'merge')).toBe(claude)
  expect(roleDevice([], {}, 'plan')).toMatchObject({ id: 'claude' })
})

test('only review runs several presets', () => {
  const roles = { review: ['codex', 'claude'], plan: ['codex', 'claude'] }
  expect(roleDevices(devices, roles, 'review')).toEqual([codex, claude])
  expect(roleDevices(devices, roles, 'plan')).toEqual([codex])
  expect(roleDevices(devices, {}, 'review')).toEqual([claude])
})

test('a chat checks the hooks of every preset its stages launch, each once', () => {
  const other = device('other')
  const all = [claude, codex, other]
  expect(chatRolePresets(all, {})).toEqual([claude])
  expect(chatRolePresets(all, { plan: ['codex'] })).toEqual([codex, claude])
  expect(
    chatRolePresets(all, { plan: ['codex'], review: ['other', 'codex'], fix: ['claude'] }),
  ).toEqual([codex, other, claude])
  expect(chatRolePresets(all, { plan: ['codex'], review: ['codex'], merge: ['codex'] })).toEqual([
    codex,
  ])
})

test('restored assignments drop malformed entries and keep one preset outside review', () => {
  expect(restoredAgentRoles(null)).toEqual({})
  expect(restoredAgentRoles(['codex'])).toEqual({})
  expect(
    restoredAgentRoles({
      plan: ['claude', 'codex'],
      review: ['codex', 'codex', 7, '', 'claude'],
      fix: 'codex',
      merge: [],
      other: ['codex'],
    }),
  ).toEqual({ plan: ['claude'], review: ['codex', 'claude'] })
})

test('scanners and workers restore several presets and default to off', () => {
  const roles = restoredAgentRoles({
    scan: ['codex', 'codex', 'claude'],
    worker: ['claude', 7, 'codex'],
  })
  expect(roles).toEqual({ scan: ['codex', 'claude'], worker: ['claude', 'codex'] })
  expect(roleDevices(devices, roles, 'scan')).toEqual([codex, claude])
  expect(roleDevices(devices, roles, 'worker')).toEqual([claude, codex])
  expect(roleDevices(devices, {}, 'scan')).toEqual([])
  expect(roleDevices(devices, {}, 'worker')).toEqual([])
  expect(roleDevices(devices, { scan: ['missing'] }, 'scan')).toEqual([])
})

const legacyProject = (id: string, agentRoles: unknown) =>
  ({
    id,
    root: `/${id}`,
    name: id,
    savedFingerprint: '',
    draft: null,
    layout: { agentRoles },
  }) satisfies WorkspaceDocument['projects'][number]

test('legacy defaults prefer the active project and fill missing roles from other projects', () => {
  const projects = [
    legacyProject('krilo', { plan: ['codex'], review: ['codex'] }),
    legacyProject('safari', {}),
    legacyProject('other', { plan: ['claude'], fix: ['claude'] }),
  ]
  expect(restoredAgentDefaults({ projects, activeProject: 'safari' })).toEqual({
    agentRoles: { plan: ['codex'], review: ['codex'], fix: ['claude'] },
  })
  expect(restoredAgentDefaults({ projects, activeProject: 'other' })).toEqual({
    agentRoles: { plan: ['claude'], review: ['codex'], fix: ['claude'] },
  })
})

test('saved global defaults including cleared roles override legacy project settings', () => {
  const projects = [legacyProject('p', { review: ['claude'], fix: ['claude'] })]
  for (const agentRoles of [{}, { review: ['codex', 'codex'] }]) {
    expect(
      restoredAgentDefaults({
        projects,
        activeProject: 'p',
        settings: { agentRoles },
      }),
    ).toEqual({ agentRoles: restoredAgentRoles(agentRoles) })
  }
})

test('malformed global defaults are sanitized without resurrecting old project assignments', () => {
  expect(
    restoredAgentDefaults({
      projects: [legacyProject('p', { review: ['claude'] })],
      activeProject: 'p',
      settings: { agentRoles: 'bad' },
    }),
  ).toEqual({ agentRoles: {} })
  expect(restoredAgentDefaults({ projects: [], activeProject: null })).toEqual({
    agentRoles: {},
  })
})

test('autoRoleAgents follows global roles for unpicked stages and sets device to plan', () => {
  const other = device('other')
  const all = [claude, codex, other]
  const resolved = autoRoleAgents(all, {
    plan: ['codex'],
    implement: ['other'],
    review: ['other', 'codex'],
    fix: ['claude'],
    merge: ['codex'],
    scan: ['codex'],
    worker: ['other', 'claude'],
  })
  expect(resolved).toEqual({
    device: 'codex',
    agents: {
      plan: 'codex',
      implement: 'other',
      review: 'other',
      fix: 'claude',
      merge: 'codex',
      scan: 'codex',
      worker: 'other',
    },
    reviewers: ['other', 'codex'],
    scanners: ['codex'],
    workers: ['other', 'claude'],
  })
})

test('autoRoleAgents lets explicit picks override roles', () => {
  const roles = {
    plan: ['claude'],
    implement: ['claude'],
    review: ['claude'],
    fix: ['claude'],
    merge: ['claude'],
    scan: ['claude'],
    worker: ['claude'],
  }
  expect(
    autoRoleAgents(devices, roles, {
      agents: { plan: 'codex', merge: 'codex' },
      reviewers: ['codex'],
      scanners: [],
      workers: ['codex'],
    }),
  ).toEqual({
    device: 'codex',
    agents: {
      plan: 'codex',
      implement: 'claude',
      review: 'codex',
      fix: 'claude',
      merge: 'codex',
      scan: 'claude',
      worker: 'claude',
    },
    reviewers: ['codex'],
    scanners: [],
    workers: ['codex'],
  })
  // A review pick in agents applies when reviewers is omitted.
  expect(autoRoleAgents(devices, roles, { agents: { review: 'codex' } })).toMatchObject({
    reviewers: ['codex'],
    agents: { review: 'codex' },
  })
})

test('autoRoleAgents drops removed required picks back to the role and keeps removed scanners/workers off', () => {
  const roles = {
    plan: ['claude'],
    review: ['claude'],
    merge: ['codex'],
    scan: ['claude'],
    worker: ['codex'],
  }
  expect(
    autoRoleAgents(devices, roles, {
      agents: { plan: 'gone', merge: 'gone' },
      reviewers: ['gone'],
      scanners: ['gone'],
      workers: ['gone'],
    }),
  ).toEqual({
    device: 'claude',
    agents: {
      plan: 'claude',
      implement: 'claude',
      review: 'claude',
      fix: 'claude',
      merge: 'codex',
      scan: 'claude',
      worker: 'codex',
    },
    reviewers: ['claude'],
    scanners: [],
    workers: [],
  })
  // Explicit empty lists stay off even when the role has presets configured.
  expect(autoRoleAgents(devices, roles, { scanners: [], workers: [] })).toMatchObject({
    scanners: [],
    workers: [],
  })
})

test('autoRoleAgents uses fallback for unassigned required roles while honoring configured roles', () => {
  expect(autoRoleAgents(devices, {}, { fallback: 'codex' })).toMatchObject({
    device: 'codex',
    agents: {
      plan: 'codex',
      implement: 'codex',
      review: 'codex',
      fix: 'codex',
      merge: 'codex',
    },
    reviewers: ['codex'],
    scanners: [],
    workers: [],
  })
  expect(autoRoleAgents(devices, { review: ['claude'] }, { fallback: 'codex' })).toMatchObject({
    device: 'codex',
    agents: {
      plan: 'codex',
      implement: 'codex',
      review: 'claude',
      fix: 'claude',
      merge: 'codex',
    },
    reviewers: ['claude'],
  })
})

test('autoRoleAgents preserves explicit reviewer ordering and tolerates an empty device list', () => {
  expect(autoRoleAgents(devices, {}, { reviewers: ['codex', 'claude'] })).toMatchObject({
    reviewers: ['codex', 'claude'],
    agents: { review: 'codex', fix: 'codex' },
  })
  expect(() => autoRoleAgents([], {})).not.toThrow()
})

test('autoRoleAgents falls implement back to plan and fix back to review', () => {
  expect(autoRoleAgents(devices, { plan: ['codex'] })).toMatchObject({
    device: 'codex',
    agents: {
      plan: 'codex',
      implement: 'codex',
      review: 'claude',
      fix: 'claude',
    },
  })
  expect(
    autoRoleAgents(devices, {}, { agents: { plan: 'codex' }, reviewers: ['codex'] }),
  ).toMatchObject({
    device: 'codex',
    agents: {
      plan: 'codex',
      implement: 'codex',
      review: 'codex',
      fix: 'codex',
    },
  })
})
