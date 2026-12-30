import { useTaskRuns } from './chatTeams'
import {
  COORDINATOR_SCOPE,
  MERGE_SCOPE,
  PLAN_SCOPE,
  REVIEW_SCOPE,
  TASK_ROOT_SCOPE,
  WORKER_SCOPE,
  type SessionRecord,
} from '../types'
import { profileHookProvider } from './agentProfiles'
import { baseProvider, providerLabel as label } from './providers'
import { matchesWorker } from './chatProgress'
import { useChatTeams, type ChatTeam } from './chatTeams'
import type { ProviderJob, ProviderRun } from './orchestration'
import { sessionRole } from './sessionList'

/** A provider as shown to people. */
export function providerLabel(provider: string | null | undefined) {
  const base = baseProvider(provider)
  return base ? label(base) : undefined
}

/** The agent's provider as shown to people: its launch profile's, else its adapter's. */
export function agentProviderLabel(record: SessionRecord | undefined) {
  return providerLabel(
    record && (profileHookProvider(record.spec.command) ?? record.metadata.adapter),
  )
}

export type ChatRoleKey =
  'lead' | 'builder' | 'subBuilder' | 'task' | 'planner' | 'reviewer' | 'merge' | 'agent'

export const ROLE_LABELS: Record<ChatRoleKey, string> = {
  lead: 'Lead',
  builder: 'Builder',
  subBuilder: 'Sub-builder',
  task: 'Task',
  planner: 'Planner',
  reviewer: 'Reviewer',
  merge: 'Merge',
  agent: 'Agent',
}

/** Workflow agents keep the role of the scope they were launched in. */
const SCOPE_ROLES: Record<string, ChatRoleKey> = {
  [PLAN_SCOPE]: 'planner',
  [REVIEW_SCOPE]: 'reviewer',
  [MERGE_SCOPE]: 'merge',
}

/** Whether `sid` leads, or is about to lead, a team that is still going. */
export function leadsActiveTeam(sid: string, teams: Record<string, readonly ChatTeam[]>) {
  return Object.values(teams).some((list) =>
    list.some(
      (t) =>
        (t.state === 'running' || t.state === 'paused') &&
        (t.lead.sessionId === sid || t.reset?.nextSession === sid),
    ),
  )
}

type RoleSession = {
  id: string
  metadata: Pick<
    SessionRecord['metadata'],
    'componentId' | 'terminalId' | 'kind' | 'projectId' | 'extensionId'
  >
  spec?: Pick<SessionRecord['spec'], 'purpose'>
}

// Display identity outlives dispatch. A recorded session always wins over a request ID.
function displayJob(job: ProviderJob, record: RoleSession) {
  return job.sessionId
    ? job.sessionId === record.id
    : !!job.requestId &&
        record.metadata.componentId === WORKER_SCOPE &&
        job.requestId === record.metadata.terminalId
}

/** Match the session for a displayed assignment without changing dispatch or result routing. */
export function assignmentRecord(
  job: ProviderJob,
  records: readonly SessionRecord[],
  projectId: string,
) {
  return records.find(
    (record) => record.metadata.projectId === projectId && displayJob(job, record),
  )
}

/** Whether a Chat team adopted `record` or launched it as one of its provider run's jobs. */
export function teamWorker(
  record: SessionRecord | undefined,
  teams: readonly ChatTeam[] = [],
  runs: readonly ProviderRun[] = [],
) {
  return (
    !!record &&
    (teams.some((t) => Object.hasOwn(t.scopes ?? {}, record.id)) ||
      runs.some(
        (r) =>
          teams.some((t) => t.id === r.chatTeam) &&
          r.jobs.some((j) => matchesWorker(j, record, r.projectId)),
      ))
  )
}

/** Whether the role is the display name: a quick task, a Sub-builder or a root Builder. */
export function namedByRole(record: SessionRecord | undefined, roleKey: ChatRoleKey) {
  return (
    roleKey === 'task' ||
    roleKey === 'subBuilder' ||
    (roleKey === 'builder' &&
      !!record &&
      (record.metadata.componentId === COORDINATOR_SCOPE ||
        (record.metadata.componentId === TASK_ROOT_SCOPE &&
          sessionRole(record.metadata).role === 'Build')))
  )
}

/** Messaging a workflow agent adds a team scope, but does not change its launch role. */
export function chatRoleKey(
  record: RoleSession | undefined,
  teams: readonly ChatTeam[] = [],
  runs: readonly ProviderRun[] = [],
  job?: ProviderJob,
): ChatRoleKey {
  if (record && teams.some((t) => t.lead.sessionId === record.id)) return 'lead'
  const scope = record?.metadata.componentId
  if (scope && Object.hasOwn(SCOPE_ROLES, scope)) return SCOPE_ROLES[scope]
  if (scope === COORDINATOR_SCOPE) return 'builder'
  if (job) return job.resultKind === 'task' ? 'task' : 'subBuilder'
  if (!record) return 'agent'
  let worker = scope === WORKER_SCOPE
  for (const run of runs) {
    if (record.metadata.projectId !== run.projectId) continue
    for (const candidate of run.jobs) {
      if (!displayJob(candidate, record)) continue
      if (candidate.resultKind === 'task') return 'task'
      if (teams.some((t) => t.id === run.chatTeam)) worker = true
    }
  }
  if (worker) return 'subBuilder'
  return record.spec?.purpose !== 'chat' && sessionRole(record.metadata).tone === 'implement'
    ? 'builder'
    : 'agent'
}

export function chatIdentity(
  record: SessionRecord | undefined,
  teams: readonly ChatTeam[] = [],
  runs: readonly ProviderRun[] = [],
  job?: ProviderJob,
) {
  const roleKey = chatRoleKey(record, teams, runs, job)
  const role = ROLE_LABELS[roleKey]
  const providerLabel = agentProviderLabel(record)
  const preset = record?.metadata.name
  // A preset named after its provider adds nothing beside the provider label.
  const distinct = preset && preset.toLowerCase() !== providerLabel?.toLowerCase()
  const detail = [providerLabel, distinct ? preset : undefined, record?.metadata.model]
    .filter(Boolean)
    .join(' · ')
  return { role, roleKey, detail, title: detail ? `${role} · ${detail}` : role }
}

export function useChatIdentity(record: SessionRecord | undefined) {
  const teams = useChatTeams((s) => s.teams[record?.metadata.projectId ?? ''])
  const runs = useTaskRuns(record?.metadata.projectId ?? '')
  return chatIdentity(record, teams, runs)
}
