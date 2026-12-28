export const coordinationReset = new Set<(id?: string) => void>()
export const chatRevisions = new Map<string, string>()

/** Auto ownership releases per project: the request in flight, or `true` once the store saved it. */
export const ownershipReleases = new Map<string, Map<string, symbol | true>>()

/** Forget what was read from or saved to a store that may have been closed or replaced. */
export function forgetCoordination(projectId?: string) {
  for (const reset of coordinationReset) reset(projectId)
  if (projectId === undefined) {
    chatRevisions.clear()
    ownershipReleases.clear()
  } else {
    chatRevisions.delete(projectId)
    ownershipReleases.delete(projectId)
  }
}
