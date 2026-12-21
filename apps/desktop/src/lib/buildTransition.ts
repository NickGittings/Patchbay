import type { PlanText } from '../types'

export const AUTOMATIC_BUILD = 'automaticBuild'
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
