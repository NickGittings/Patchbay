import { chatRevisions } from './chatRevisions'
import { controlTeam, useChatTeams, type ChatTeam } from './chatTeams'
import { providerRuns } from './orchestration'

/**
 * Give up on a failed assignment, then read the runs again: Continue work checks the saved copy,
 * which would otherwise still name this job until the next background pass.
 */
export async function discardJob(team: ChatTeam, assignment: string) {
  const { projectId } = team
  const saved = await controlTeam(team, { kind: 'discard', assignment })
  // The discard is saved either way; a failed read is left to the next pass.
  const runs = await providerRuns(projectId).catch(() => undefined)
  if (runs) {
    chatRevisions.delete(projectId)
    useChatTeams.setState((s) => ({ runs: { ...s.runs, [projectId]: runs } }))
  }
  return saved
}
