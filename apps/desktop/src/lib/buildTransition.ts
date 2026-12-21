import type { PlanText } from '../types'

export const AUTOMATIC_BUILD = 'automaticBuild'
// Mirrors the session service's interaction refusal and the desktop bridge's delivery warning.
export const PLANNER_WAIT = 'Wait for the planner to finish'
export const PLANNER_QUESTION = 'Answer the planner’s pending question'
export const BUILD_UNCERTAIN = 'Build delivery uncertain'
export const automaticBuild = (settings: Record<string, unknown>) =>
  settings[AUTOMATIC_BUILD] === true

/** Mirrors build::Approval. The service calculates the revision before dispatch. */
export interface BuildApproval {
  plan: PlanText
  planner: string
  generation?: number
  automatic: boolean
  approvedMs: number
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
  automatic: boolean
  state: 'prepared' | 'pending' | 'confirmed' | 'failedBeforeDelivery'
  outcome: string
  reason:
    | 'freshSelected'
    | 'missingPlanner'
    | 'providerChanged'
    | 'modelChanged'
    | 'presetChanged'
    | 'scopeChanged'
    | 'unknownModel'
    | 'unverified'
    | null
  launchConfirmed: boolean
  providerTurnConfirmed: boolean | null
  current: boolean
  running: boolean
}

export const preparingBuilds = new Map<
  string,
  { projectId: string; task: string | null; requestId: string }
>()
