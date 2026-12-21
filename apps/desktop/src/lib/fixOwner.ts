import {
  REVIEW_SCOPE,
  SEVERITIES,
  type AgentProvider,
  type DeviceManifest,
  type ReviewFindings,
  type SessionRecord,
  type Verdict,
} from '../types'
import { commandProfile } from './agentProfiles'
import { agentDevices } from './plan'
import { sessionTimeMs } from './sessionList'

/** The Fix conversation setting: on unless the user chose Start fresh. */
export const CONTINUE_REVIEW = 'continueReview'
export const continueReview = (settings: Record<string, unknown>) =>
  settings[CONTINUE_REVIEW] !== false

// Mirror the refusals in fix::claim.
export const FIXER_WORKING = 'A Fix agent is still working in this worktree'
export const REVIEWER_WORKING = 'A reviewer is still working in this worktree'

/** Mirrors `fix::Handoff`. The service decides whether the conversation can continue. */
export interface FixHandoff {
  reviewer: string
  generation: number | null
  continueReview: boolean
}

/** Mirrors `fix::CONTINUES`, only to prefer a reviewer that can continue and to say so. */
const CONTINUES: readonly (AgentProvider | null)[] = ['claude']
const resumable = (r: SessionRecord) =>
  !r.handedTo && !!r.metadata.conversationId && CONTINUES.includes(r.metadata.adapter)

const account = (command: string | undefined) => commandProfile(command ?? '')?.configDir
const sameAccount = (r: SessionRecord, device: DeviceManifest) =>
  r.metadata.adapter === (device.adapter ?? null) &&
  account(r.metadata.command) === account(device.command)

/** Most critical findings first, then most high ones, and so on. */
const compareVerdicts = (a: Verdict | null | undefined, b: Verdict | null | undefined) =>
  SEVERITIES.map((s) => (b?.counts[s] ?? 0) - (a?.counts[s] ?? 0)).find((d) => d) ?? 0

/** The installed preset a reviewer ran: recorded, named by its lane, or matched by command. */
function reviewerDevice(record: SessionRecord, devices: DeviceManifest[]) {
  const { device, lane, command, adapter } = record.metadata
  return (
    devices.find((d) => d.id === device) ??
    devices.find((d) => d.id === lane) ??
    devices.find((d) => d.command === command) ??
    devices.find((d) => sameAccount(record, d)) ??
    devices.find((d) => d.adapter === adapter)
  )
}

/**
 * The one reviewer whose conversation a fix continues, and the preset the fix launches. The rest
 * of the round reaches it as findings, so no two agents edit. `chosen` is an explicit Fix agent,
 * which wins: only a reviewer on its provider and account can continue, and without one the fix
 * starts fresh with it. The order is total, so every window picks the same reviewer.
 */
export function chooseFix({
  anchor,
  records,
  findings,
  devices,
  chosen,
  continues,
}: {
  /** A review of the branch in this worktree; its siblings in the latest round compete with it. */
  anchor: SessionRecord
  records: SessionRecord[]
  findings: ReviewFindings | null | undefined
  devices: DeviceManifest[]
  chosen?: DeviceManifest
  /** The Fix conversation choice. Starting fresh, only the findings pick the reviewer. */
  continues: boolean
}): { owner: SessionRecord; device: DeviceManifest | undefined } {
  const lanes = new Map(
    (findings?.reviewers ?? []).filter((r) => r.finished).map((r) => [r.lane ?? '', r.verdict]),
  )
  const lane = (r: SessionRecord) => r.metadata.lane ?? ''
  const round = records.filter(
    (r) =>
      r.metadata.projectId === anchor.metadata.projectId &&
      r.metadata.componentId === REVIEW_SCOPE &&
      r.metadata.branch === anchor.metadata.branch &&
      r.spec.cwd === anchor.spec.cwd &&
      lanes.has(lane(r)),
  )
  const [owner = anchor] = (round.length ? round : [anchor])
    .filter((r) => !chosen || sameAccount(r, chosen))
    .sort(
      (a, b) =>
        (continues ? Number(resumable(b)) - Number(resumable(a)) : 0) ||
        compareVerdicts(lanes.get(lane(a)), lanes.get(lane(b))) ||
        (sessionTimeMs(b) ?? 0) - (sessionTimeMs(a) ?? 0) ||
        (lane(a) < lane(b) ? -1 : 1),
    )
  return { owner, device: chosen ?? reviewerDevice(owner, agentDevices(devices)) }
}

/** What Fix is about to do, for its button. The terminal then says what actually happened. */
export function describeFix(
  { owner, device }: ReturnType<typeof chooseFix>,
  continues: boolean,
): string {
  if (continues && device && resumable(owner) && sameAccount(owner, device))
    return `Continue ${owner.metadata.name} with write access to address all findings`
  const why = !continues
    ? 'Start fresh is selected in Agent roles'
    : owner.handedTo
      ? 'the reviewer already continued into a fix'
      : device && !sameAccount(owner, device)
        ? 'the Fix agent differs from the reviewer'
        : !CONTINUES.includes(owner.metadata.adapter)
          ? 'this reviewer’s conversation can’t continue'
          : 'the reviewer’s conversation wasn’t recorded'
  return `Start a fresh agent in the reviewed worktree to address the findings: ${why}`
}
