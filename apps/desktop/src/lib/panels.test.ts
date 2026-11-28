import { expect, test, vi } from 'vitest'

vi.mock('../store', () => ({ useStore: { getState: () => ({}) } }))
const { showsInspector } = await import('./panels')

const node = (id: string) => ({ id, data: { name: id, terminals: [] } })

test('the inspector follows the selection unless opened or closed', () => {
  const map = { nodes: [node('web')], edges: [] } as unknown as Pick<
    Parameters<typeof showsInspector>[0],
    'nodes' | 'edges'
  >
  const sel = { selectedId: 'web', selectedEdgeId: null, ...map }
  expect(showsInspector({ inspector: null, ...sel })).toBe(true)
  expect(showsInspector({ inspector: false, ...sel })).toBe(false)
  expect(showsInspector({ inspector: null, selectedId: null, selectedEdgeId: null, ...map })).toBe(
    false,
  )
  expect(showsInspector({ ...sel, inspector: null, selectedId: 'gone' })).toBe(false)
  expect(showsInspector({ ...sel, inspector: true, selectedId: null })).toBe(true)
})
