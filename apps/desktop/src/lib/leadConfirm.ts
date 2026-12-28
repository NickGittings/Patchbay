import { create } from 'zustand'
import type { ChatTeam } from './chatTeams'

type Workflow = NonNullable<ChatTeam['requests']>[number]

export function needsConfirmation({ action, settings }: Workflow) {
  return (
    action === 'startMerge' &&
    (settings.mergeAnyway === true ||
      (Array.isArray(settings.commitSource) && settings.commitSource.length > 0))
  )
}

export const confirmationKey = (team: ChatTeam, request: Workflow) =>
  JSON.stringify([team.projectId, team.id, request.id])

// Keep approval in memory and bind it to the branches shown, even for an implicit destination.
export interface MergeConfirmation {
  source: string
  destination: string
  cited: string
  confirmed: boolean
}
export const useLeadConfirm = create<{ entries: Record<string, MergeConfirmation> }>(() => ({
  entries: {},
}))

export function saveConfirmation(key: string, entry: MergeConfirmation) {
  useLeadConfirm.setState(({ entries }) => ({ entries: { ...entries, [key]: entry } }))
}

export function dropTeamConfirmations(projectId: string, teamId: string) {
  const prefix = `${JSON.stringify([projectId, teamId]).slice(0, -1)},`
  useLeadConfirm.setState(({ entries }) => {
    const next: Record<string, MergeConfirmation> = {}
    let changed = false
    for (const [key, value] of Object.entries(entries)) {
      if (key.startsWith(prefix)) changed = true
      else next[key] = value
    }
    return changed ? { entries: next } : { entries }
  })
}
