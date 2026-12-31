import { expect, test } from 'vitest'
import { COORDINATOR_SCOPE, TASK_ROOT_SCOPE, WORKER_SCOPE, type SessionRecord } from '../types'
import { chatIdentity, namedByRole } from './chatIdentity'
import type { ChatTeam } from './chatTeams'
import type { ProviderRun } from './orchestration'

const record = (id: string): SessionRecord => ({
  id,
  metadata: {
    projectId: 'p',
    projectRoot: '/p',
    projectName: 'P',
    task: null,
    componentId: '@task',
    terminalId: id,
    kind: 'agent',
    name: 'Thorough coding',
    adapter: 'codex',
    conversationId: null,
  },
  spec: { command: 'codex', cwd: '/p' },
  snapshot: null,
  history: [],
  interrupted: false,
})
const team = {
  id: 'team',
  projectId: 'p',
  task: null,
  lead: { sessionId: 'lead' },
  scopes: {},
} as ChatTeam
const run = { projectId: 'p', chatTeam: 'team', jobs: [{ sessionId: 'worker' }] } as ProviderRun

test('role follows durable team membership; a preset named after its provider is omitted', () => {
  expect(chatIdentity(record('lead'), [team], [run])).toEqual({
    role: 'Lead',
    roleKey: 'lead',
    detail: 'Codex · Thorough coding',
    title: 'Lead · Codex · Thorough coding',
  })
  expect(
    chatIdentity({ ...record('lead'), metadata: { ...record('lead').metadata, name: 'codex' } }, [
      team,
    ]).title,
  ).toBe('Lead · Codex')
  expect(chatIdentity(record('worker'), [team], [run]).role).toBe('Sub-builder')
  expect(chatIdentity(record('unknown'), [team], [run]).role).toBe('Builder')
  const scoped = (componentId: string) => ({
    ...record('scoped'),
    metadata: { ...record('scoped').metadata, componentId },
  })
  expect(chatIdentity(scoped('@review'), [team], [run]).role).toBe('Reviewer')
  expect(chatIdentity(scoped('@plan')).role).toBe('Planner')
  expect(chatIdentity(scoped('@merge')).title).toBe('Merge · Codex · Thorough coding')
  expect(chatIdentity(scoped('@merge')).roleKey).toBe('merge')
  expect(chatIdentity(record('worker'), [team], [{ ...run, chatTeam: 'other' }]).roleKey).toBe(
    'builder',
  )
  expect(
    chatIdentity(record('adopted'), [
      { ...team, scopes: { adopted: { generation: 1, components: [] } } },
    ]).role,
  ).toBe('Builder')
})

test('agents outside any team take their role from the launch scope', () => {
  const scoped = (componentId: string, kind: 'agent' | 'shell' = 'agent') => ({
    ...record('solo'),
    metadata: { ...record('solo').metadata, componentId, kind },
  })
  expect(chatIdentity(scoped('@task')).roleKey).toBe('builder')
  expect(chatIdentity(scoped(COORDINATOR_SCOPE)).role).toBe('Builder')
  expect(chatIdentity(scoped(WORKER_SCOPE)).role).toBe('Sub-builder')
  expect(chatIdentity(scoped('web')).role).toBe('Builder')
  expect(chatIdentity(scoped('@review')).role).toBe('Reviewer')
  expect(chatIdentity(scoped('@map')).role).toBe('Agent')
  expect(chatIdentity(scoped('@task', 'shell')).role).toBe('Agent')
})

test('tiles use role names for quick tasks, root Builders, coordinators and Sub-builders', () => {
  const scoped = (componentId: string, branch?: string): SessionRecord => {
    const session = record(componentId)
    return { ...session, metadata: { ...session.metadata, componentId, branch } }
  }
  expect(namedByRole(scoped(TASK_ROOT_SCOPE), 'builder')).toBe(true)
  expect(namedByRole(scoped(COORDINATOR_SCOPE), 'builder')).toBe(true)
  expect(namedByRole(scoped(WORKER_SCOPE), 'subBuilder')).toBe(true)
  expect(namedByRole(scoped('api'), 'subBuilder')).toBe(true)
  expect(namedByRole(scoped(WORKER_SCOPE), 'task')).toBe(true)
  expect(namedByRole(scoped('api'), 'builder')).toBe(false)
  expect(namedByRole(scoped(TASK_ROOT_SCOPE, 'feature-x'), 'builder')).toBe(false)
  expect(namedByRole(scoped(TASK_ROOT_SCOPE), 'agent')).toBe(false)
})

test('a plain chat agent only talks, so it is no Builder', () => {
  const chatAgent = { ...record('solo'), spec: { command: 'codex', cwd: '/p', purpose: 'chat' } }
  expect(chatIdentity(chatAgent as SessionRecord).role).toBe('Agent')
})

test('a component named like an object key is no special scope', () => {
  const odd = {
    ...record('odd'),
    metadata: { ...record('odd').metadata, componentId: 'constructor' },
  }
  expect(chatIdentity(odd).roleKey).toBe('builder')
})

test('quick-task worker jobs are labelled Task', () => {
  const taskRun = {
    ...run,
    jobs: [{ ...run.jobs[0], sessionId: 'task-worker', resultKind: 'task' as const }],
  }
  expect(chatIdentity(record('task-worker'), [team], [taskRun])).toMatchObject({
    role: 'Task',
    roleKey: 'task',
  })
  const pendingTaskRun = {
    ...run,
    jobs: [{ state: 'pending', sessionId: null, requestId: 'launch', resultKind: 'task' }],
  } as ProviderRun
  const pendingWorker: SessionRecord = {
    ...record('live'),
    metadata: { ...record('live').metadata, componentId: WORKER_SCOPE, terminalId: 'launch' },
  }
  expect(chatIdentity(pendingWorker, [team], [pendingTaskRun])).toMatchObject({
    role: 'Task',
    roleKey: 'task',
  })
  for (const state of ['launching', 'complete', 'failed'] as const) {
    const job = { ...pendingTaskRun.jobs[0], state }
    expect(chatIdentity(pendingWorker, [], [{ ...run, jobs: [job] }]).role).toBe('Task')
    expect(
      chatIdentity(pendingWorker, [], [{ ...run, jobs: [{ ...job, sessionId: 'different' }] }])
        .role,
    ).toBe('Sub-builder')
  }
  const otherProject: SessionRecord = {
    ...pendingWorker,
    metadata: { ...pendingWorker.metadata, projectId: 'other' },
  }
  expect(chatIdentity(otherProject, [team], [pendingTaskRun]).roleKey).toBe('subBuilder')
})

test('a quick task stays a Task in any state, without its team and after a lead reset', () => {
  const worker: SessionRecord = {
    ...record('worker'),
    metadata: { ...record('worker').metadata, componentId: WORKER_SCOPE },
  }
  const reset = { ...team, lead: { sessionId: 'next-lead' } } as ChatTeam
  const jobRun = (resultKind: string, state: string) =>
    ({ ...run, jobs: [{ sessionId: 'worker', resultKind, state }] }) as ProviderRun
  for (const teams of [undefined, [], [team], [reset]])
    for (const state of ['running', 'complete', 'failed']) {
      expect(chatIdentity(worker, teams, [jobRun('task', state)]).role).toBe('Task')
      for (const kind of ['code', 'report'])
        expect(chatIdentity(worker, teams, [jobRun(kind, state)]).role).toBe('Sub-builder')
    }
})

test('an agent’s model follows its preset', () => {
  const session = record('lead')
  const named = { ...session, metadata: { ...session.metadata, model: 'gpt-5' } }
  expect(chatIdentity(named, [team], [run]).detail).toBe('Codex · Thorough coding · gpt-5')
})
