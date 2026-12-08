import { useStore } from '../store'

/** Portable workspace setting: the Chat lead runs Patchbay's workflow (stories, plan → build →
 * review stages) instead of answering directly and handing changes to agents. Off by default.
 * Reaches the lead as `team.workflow` through the catalog (`syncTeamCatalog`). */
export const CHAT_WORKFLOW = 'chatWorkflow'

export const chatWorkflowEnabled = (settings = useStore.getState().workspaceSettings) =>
  settings[CHAT_WORKFLOW] === true

export function setChatWorkflow(enabled: boolean) {
  useStore.setState((s) => ({
    workspaceSettings: { ...s.workspaceSettings, [CHAT_WORKFLOW]: enabled },
  }))
}
