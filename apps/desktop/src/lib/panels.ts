import { useStore } from '../store'

type State = ReturnType<typeof useStore.getState>

/**
 * Navigation shows the Inspector while an existing component or link is selected, unless the user
 * closed it, or with nothing selected once the user opened it (`inspector`: `null` follows the
 * selection).
 */
export const showsInspector = (
  s: Pick<State, 'inspector' | 'selectedId' | 'selectedEdgeId' | 'nodes' | 'edges'>,
) =>
  s.inspector ??
  ((!!s.selectedId && s.nodes.some((n) => n.id === s.selectedId)) ||
    (!!s.selectedEdgeId && s.edges.some((e) => e.id === s.selectedEdgeId)))

/** Hide the Inspector, keeping the selection; selecting something else shows it again. */
export const closeInspector = () => useStore.setState({ inspector: false })
