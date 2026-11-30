import { useStore, type ProjectState } from '../store'
import { listLocalModels } from './localModels'
import { linkLegacyTerminals, presetLinks, type PresetLink } from './presetLinks'

/** Link the open projects' terminals that still hold a copy of a config preset's command, so
 * the map and Chat find them by preset id. Launches resolve such copies on their own; this keeps
 * the frontend's matching in step. A config that can't be read links nothing. */
export async function linkWorkspaceTerminals() {
  const models = await listLocalModels().catch(() => [])
  const s = useStore.getState()
  const links = presetLinks(s.devices, models)
  if (!links.length) return
  for (const [id, entry] of Object.entries(s.captureProjects())) {
    if (entry.state) {
      const patch = linkedState(entry.state, links)
      if (patch) useStore.getState().patchProject(id, patch)
    }
  }
}

/** The parts of `state` whose terminals gained a link, or `null` when none did. */
export function linkedState(
  state: Pick<ProjectState, 'nodes' | 'rootTerminals' | 'taskWorkspaces'>,
  links: PresetLink[],
): Partial<ProjectState> | null {
  const patch: Partial<ProjectState> = {}
  const rootTerminals = linkLegacyTerminals(state.rootTerminals, links)
  if (rootTerminals !== state.rootTerminals) patch.rootTerminals = rootTerminals
  let nodesChanged = false
  const nodes = state.nodes.map((node) => {
    const terminals = linkLegacyTerminals(node.data.terminals, links)
    if (terminals === node.data.terminals) return node
    nodesChanged = true
    return { ...node, data: { ...node.data, terminals } }
  })
  // The map isn't marked unsaved: links only name what the terminals already run.
  if (nodesChanged) patch.nodes = nodes
  let tasksChanged = false
  const taskWorkspaces = Object.fromEntries(
    Object.entries(state.taskWorkspaces).map(([task, workspace]) => {
      const roots = linkLegacyTerminals(workspace.rootTerminals, links)
      if (roots === workspace.rootTerminals) return [task, workspace]
      tasksChanged = true
      return [task, { ...workspace, rootTerminals: roots }]
    }),
  )
  if (tasksChanged) patch.taskWorkspaces = taskWorkspaces
  return Object.keys(patch).length ? patch : null
}
