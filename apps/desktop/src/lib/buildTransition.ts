import type { PlanText } from '../types'

// Mirrors the session service's interaction refusal and the desktop bridge's delivery warning.
export const PLANNER_WAIT = 'Wait for the planner to finish'
export const PLANNER_QUESTION = 'Answer the planner’s pending question'
export const BUILD_UNCERTAIN = 'Build delivery uncertain'
// Mirror build::Attempt::check and the service's refusal of a cancelled request.
export const BUILDER_ACCEPTED = 'A Builder already accepted this plan'
export const BUILDER_WORKING = 'A Builder is still working in this worktree'
export const BUILD_CANCELLED = 'Build cancelled'

/** Mirrors build::Approval. The service calculates the revision before dispatch. */
export interface BuildApproval {
  plan: PlanText
  planner: string
  generation?: number
  approvedMs: number
  /** Approved outside Auto, which may also stop a planner that reports no status. */
  manual: boolean
}

export type BuildAction =
  | { kind: 'inspect'; requestId?: string }
  | {
      kind: 'reserve'
      requestId: string
      terminalId: string
      build: BuildApproval
      story: string | null
    }
  | { kind: 'cancel' | 'release'; requestId: string }

export interface BuildStatus {
  requestId: string
  destination: string
  story: string | null
  source: string | null
  generation: number | null
  revision: string
  approvedMs: number
  updatedMs: number
  state: 'prepared' | 'pending' | 'confirmed' | 'failedBeforeDelivery'
  outcome: string
  launchConfirmed: boolean
  providerTurnConfirmed: boolean | null
  current: boolean
  running: boolean
  /** The Builder is in a turn, whichever request started it. */
  working: boolean
}

export const preparingBuilds = new Map<
  string,
  { projectId: string; task: string | null; requestId: string }
>()
