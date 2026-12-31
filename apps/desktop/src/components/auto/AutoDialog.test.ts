const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  cursor: 0,
  effects: [] as import('react').EffectCallback[],
  runAgents: [] as string[],
}))
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states))
      hooks.states[index] = typeof initial === 'function' ? initial() : initial
    return [
      hooks.states[index],
      (value: unknown) => {
        hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value
      },
    ]
  },
  useEffect: (effect: import('react').EffectCallback) => {
    hooks.effects.push(effect)
  },
  useMemo: (fn: () => unknown) => fn(),
  useId: () => 'test-id',
  useContext: (ctx: { _currentValue?: unknown }) => ctx._currentValue,
}))
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}))
vi.mock('../../store', async (original) => {
  const store = await original<typeof import('../../store')>()
  return {
    ...store,
    // Read the live store when simulating client renders with the static renderer.
    useStore: Object.assign(
      <T>(select: (state: ReturnType<typeof store.useStore.getState>) => T) =>
        select(store.useStore.getState()),
      store.useStore,
    ),
  }
})
vi.mock('../../lib/auto', async () => ({
  ...(await vi.importActual('../../lib/autoSettings')),
  runAgents: () => hooks.runAgents,
  AutoHooksRequired: class extends Error {},
  autoSnapshot: vi.fn(),
  checkAutoHooks: vi.fn(),
  inferStage: vi.fn(),
  IN_PLACE_MERGE: { mode: 'ask', destinationBranch: '' },
  reviewBaseMoved: vi.fn(),
  startAuto: vi.fn(),
}))
vi.mock('../../lib/autoWorktree', () => ({ seedAutoTask: vi.fn() }))
vi.mock('../../lib/ipc', () => ({
  storyList: vi.fn(async () => []),
}))
vi.mock('../../lib/simpleActions', () => ({ logSimple: vi.fn() }))
import { beforeEach, expect, test, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import AutoDialog from './AutoDialog'
import { useStore } from '../../store'
import { autoDraftKey, autoDrafts, emptyAutoDraft, type AutoDraft } from '../../lib/autoDrafts'
import { autoSnapshot, inferStage } from '../../lib/auto'

beforeEach(() => {
  hooks.cursor = 0
  hooks.states = []
  hooks.effects = []
  vi.resetAllMocks()
  useStore.setState(useStore.getInitialState())
  useStore.setState({
    devices: [
      {
        id: 'codex',
        name: 'Codex',
        command: 'codex',
        kind: 'agent',
        source: 'builtin',
        category: 'agent',
      },
    ],
  })
  autoDrafts.clear()
})

test('Auto defaults to unchecked main from the project folder on a feature branch', async () => {
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'Project',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  const key = autoDraftKey('p', null)
  const simpleDraft = { ...emptyAutoDraft(), destination: 'deleted-branch' }
  autoDrafts.set(key, simpleDraft)
  const source = { path: '/p', branch: 'feature', head: 'abc', current: true, main: true }
  vi.mocked(autoSnapshot).mockResolvedValue({
    source,
    worktrees: [source],
    branches: ['feature', 'main', 'release'],
    base: 'main',
    goal: 'Finish the feature',
    plan: '',
    planMark: '',
    proposal: false,
    changedComponents: [],
    hasChanges: true,
    findings: null,
    freshness: 'none',
    outcome: 'notMerged',
    agents: [],
    inPlace: false,
    baseInputs: '',
  })
  vi.mocked(inferStage).mockReturnValue({ stage: 'review', status: 'running', reason: 'Review' })
  const render = () => {
    hooks.cursor = 0
    hooks.effects = []
    return renderToStaticMarkup(createElement(AutoDialog, { onIntegrations: () => {} }))
  }
  // The second snapshot uses the destination filled in by the first.
  for (let i = 0; i < 2; i++) {
    render()
    const cleanups = hooks.effects.map((effect) => effect())
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    cleanups.forEach((cleanup) => cleanup?.())
  }
  const html = render()
  expect(autoDrafts.get(key)?.destination).toBeUndefined()
  expect(html).toContain('<option value="main" selected="">main (creates worktree)</option>')
  expect(html).toContain('<option value="release">release (creates worktree)</option>')
  expect(html).not.toContain('<option value="feature"')
  expect(html).toContain('<button class="primary auto-start">Start</button>')
  expect(inferStage).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ effort: 'standard' }),
    true,
  )
  expect(html).toContain(
    '<input type="checkbox" role="switch" checked=""/>Validate after implementation and fixes',
  )
})

test.each([false, true])(
  'Full/Simple launch controls default both independent toggles off (simple=%s)',
  (simple) => {
    const html = renderToStaticMarkup(
      createElement(AutoDialog, { simple, onIntegrations: () => {} }),
    )
    expect(html).toContain('Autonomous execution')
    expect(html).toContain('Merge automatically after review')
    expect(html).toContain('<input type="checkbox" role="switch"/>Autonomous execution')
    expect(html).toContain('<input type="checkbox" role="switch"/>Merge automatically after review')
  },
)

test.each([false, true])(
  'Full/Simple launch controls preserve automatic merge and autonomous preferences independently (simple=%s)',
  (simple) => {
    for (const autonomous of [false, true]) {
      autoDrafts.set(autoDraftKey(undefined, null), {
        ...emptyAutoDraft(),
        autonomous,
        mode: 'auto',
      })
      const html = renderToStaticMarkup(
        createElement(AutoDialog, { simple, onIntegrations: () => {} }),
      )
      expect(html).toMatch(
        /<input type="checkbox" role="switch" checked=""\/>Merge automatically after review/,
      )
      expect(html).not.toMatch(/<input type="checkbox" disabled=""[^>]*\/>Merge automatically/)
      expect(html).toContain(
        autonomous
          ? '<input type="checkbox" role="switch" checked=""/>Autonomous execution'
          : '<input type="checkbox" role="switch"/>Autonomous execution',
      )
    }
  },
)

test('Chat Auto dialog hides Advanced normally but keeps it when replacing a run with Advanced overrides', () => {
  const plain = renderToStaticMarkup(
    createElement(AutoDialog, { simple: true, onIntegrations: () => {} }),
  )
  expect(plain).not.toContain('Lowest severity to fix')
  expect(plain).not.toContain('Validate after implementation and fixes')

  autoDrafts.set(autoDraftKey(undefined, null), {
    ...emptyAutoDraft(),
    replacementFor: 'stopped-run',
    replacementEffort: 'light',
    overrides: { maxRounds: 2, severityFloor: 'low', validate: true },
  })
  hooks.cursor = 0
  hooks.states = []
  const replacement = renderToStaticMarkup(
    createElement(AutoDialog, { simple: true, onIntegrations: () => {} }),
  )
  expect(replacement).toContain('Lowest severity to fix')
  expect(replacement).toContain('<option value="low" selected="">low</option>')
  expect(replacement).toContain(
    '<input type="checkbox" role="switch" checked=""/>Validate after implementation and fixes',
  )
})

test.each([false, true])(
  'AutoDialog disables automatic merge for imported stories and imported descendants (simple=%s)',
  (simple) => {
    const parent = {
      id: 'parent',
      kind: 'feature' as const,
      parent: null,
      title: 'Parent',
      description: '',
      acceptance: [],
      components: [],
      task: null,
      autoRunId: null,
      status: 'backlog' as const,
      createdMs: 1,
      updatedMs: 1,
      order: 0,
    }
    const child = {
      ...parent,
      id: 'child',
      kind: 'story' as const,
      parent: 'parent',
      source: { extension: 'patchbay.github-issues', externalId: '42' },
    }
    useStore.setState({
      stories: [parent, child],
      extensions: useStore.getInitialState().extensions,
    })
    autoDrafts.set(autoDraftKey(undefined, null), {
      ...emptyAutoDraft(),
      story: 'parent',
      mode: 'auto',
    })
    const html = renderToStaticMarkup(
      createElement(AutoDialog, { simple, onIntegrations: () => {} }),
    )
    expect(html).toContain(
      '<input type="checkbox" role="switch" disabled=""/>Merge automatically after review',
    )
    expect(html).toContain('Imported tracker stories always ask before merging.')
  },
)

test('AutoDialog refreshes the saved board so a stale store snapshot cannot miss an imported descendant', async () => {
  const { storyList } = await import('../../lib/ipc')
  const parent = {
    id: 'parent',
    kind: 'feature' as const,
    parent: null,
    title: 'Parent',
    description: '',
    acceptance: [],
    components: [],
    task: null,
    autoRunId: null,
    status: 'backlog' as const,
    createdMs: 1,
    updatedMs: 1,
    order: 0,
  }
  const child = {
    ...parent,
    id: 'child',
    kind: 'story' as const,
    parent: 'parent',
    source: { extension: 'patchbay.github-issues', externalId: '99' },
  }
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'Project',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({
    stories: [parent],
    extensions: useStore.getInitialState().extensions,
  })
  vi.mocked(storyList).mockResolvedValue([parent, child])
  vi.mocked(autoSnapshot).mockResolvedValue({
    source: { path: '/p', branch: 'feature', head: 'abc', current: true, main: true },
    worktrees: [{ path: '/p', branch: 'feature', head: 'abc', current: true, main: true }],
    branches: ['feature', 'main'],
    base: 'main',
    goal: 'Parent',
    plan: '',
    planMark: '',
    proposal: false,
    changedComponents: [],
    hasChanges: true,
    findings: null,
    freshness: 'none',
    outcome: 'notMerged',
    agents: [],
    inPlace: false,
    baseInputs: '',
  })
  vi.mocked(inferStage).mockReturnValue({ stage: 'plan', status: 'running', reason: 'Plan' })
  autoDrafts.set(autoDraftKey('p', null), {
    ...emptyAutoDraft(),
    story: 'parent',
    mode: 'auto',
    autonomous: true,
  })
  const render = () => {
    hooks.cursor = 0
    hooks.effects = []
    return renderToStaticMarkup(createElement(AutoDialog, { onIntegrations: () => {} }))
  }
  render()
  const cleanups = hooks.effects.map((effect) => effect())
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  cleanups.forEach((cleanup) => cleanup?.())
  const html = render()
  expect(html).toContain(
    '<input type="checkbox" role="switch" disabled=""/>Merge automatically after review',
  )
  expect(html).toContain('Imported tracker stories always ask before merging.')
  expect(html).toContain('I&#x27;ve read this goal and want agents to act on it without asking me')
})

test('in-place Start with a stale auto draft starts when a story is freshly discovered as imported', async () => {
  const { startAuto, IN_PLACE_MERGE } = await import('../../lib/auto')
  const { storyList } = await import('../../lib/ipc')
  const parent = {
    id: 'parent',
    kind: 'feature' as const,
    parent: null,
    title: 'Parent',
    description: '',
    acceptance: [],
    components: [],
    task: null,
    status: 'backlog' as const,
    order: 0,
    createdMs: 1,
    updatedMs: 1,
  }
  const child = {
    ...parent,
    id: 'child',
    kind: 'story' as const,
    parent: 'parent',
    title: 'Imported child',
    source: { extension: 'patchbay.linear', externalId: 'LIN-9' },
  }
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'Project',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({
    stories: [parent],
    extensions: useStore.getInitialState().extensions,
  })
  vi.mocked(storyList).mockResolvedValueOnce([parent]).mockResolvedValueOnce([parent, child])
  vi.mocked(autoSnapshot).mockResolvedValue({
    source: { path: '/p', branch: 'main', head: 'abc', current: true, main: true },
    worktrees: [{ path: '/p', branch: 'main', head: 'abc', current: true, main: true }],
    branches: ['main'],
    base: 'main',
    goal: 'Parent',
    plan: '',
    planMark: '',
    proposal: false,
    changedComponents: [],
    hasChanges: true,
    findings: null,
    freshness: 'none',
    outcome: 'notMerged',
    agents: [],
    inPlace: true,
    baseInputs: '',
  })
  vi.mocked(inferStage).mockReturnValue({ stage: 'plan', status: 'running', reason: 'Plan' })
  vi.mocked(startAuto).mockResolvedValue(undefined)
  autoDrafts.set(autoDraftKey('p', null), {
    ...emptyAutoDraft(),
    story: 'parent',
    mode: 'auto',
    autonomous: false,
  })
  const render = () => {
    hooks.cursor = 0
    hooks.effects = []
    return renderToStaticMarkup(createElement(AutoDialog, { onIntegrations: () => {} }))
  }
  render()
  const cleanups = hooks.effects.map((effect) => effect())
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  cleanups.forEach((cleanup) => cleanup?.())

  hooks.cursor = 0
  hooks.effects = []
  const tree = AutoDialog({ onIntegrations: () => {} }) as {
    props: { children: unknown }
  }
  const findStart = (node: unknown): { props: { onClick?: () => void } } | undefined => {
    if (!node || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = findStart(item)
        if (found) return found
      }
      return undefined
    }
    const el = node as { props?: { className?: string; onClick?: () => void; children?: unknown } }
    if (el.props?.className === 'primary auto-start')
      return el as { props: { onClick?: () => void } }
    return findStart(el.props?.children)
  }
  const startButton = findStart(tree)
  expect(startButton?.props.onClick).toBeTypeOf('function')
  startButton!.props.onClick!()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(startAuto).toHaveBeenCalledWith(
    'p',
    null,
    expect.objectContaining({
      importedFrom: 'patchbay.linear',
      merge: IN_PLACE_MERGE,
    }),
  )
  expect(render()).not.toContain('always asks before merging')
})

test('AutoDialog refetches savedBoard when grouped selection changes under the same first story', async () => {
  const { storyList } = await import('../../lib/ipc')
  const base = {
    kind: 'story' as const,
    parent: null,
    description: '',
    acceptance: [],
    components: [],
    task: null,
    autoRunId: null,
    status: 'backlog' as const,
    createdMs: 1,
    updatedMs: 1,
    order: 0,
  }
  const s1 = { ...base, id: 's1', title: 'One' }
  const s2 = { ...base, id: 's2', title: 'Two' }
  const s3 = {
    ...base,
    id: 's3',
    title: 'Three',
    source: { extension: 'patchbay.github-issues', externalId: '7' },
  }
  useStore.getState().loadProject({
    projectId: 'p',
    root: '/p',
    name: 'Project',
    schemaVersion: 4,
    components: [],
    links: [],
  })
  useStore.setState({
    stories: [s1, s2],
    extensions: useStore.getInitialState().extensions,
  })
  vi.mocked(storyList).mockResolvedValueOnce([s1, s2]).mockResolvedValueOnce([s1, s2, s3])
  vi.mocked(autoSnapshot).mockResolvedValue({
    source: { path: '/p', branch: 'feature', head: 'abc', current: true, main: true },
    worktrees: [{ path: '/p', branch: 'feature', head: 'abc', current: true, main: true }],
    branches: ['feature', 'main'],
    base: 'main',
    goal: 'One',
    plan: '',
    planMark: '',
    proposal: false,
    changedComponents: [],
    hasChanges: true,
    findings: null,
    freshness: 'none',
    outcome: 'notMerged',
    agents: [],
    inPlace: false,
    baseInputs: '',
  })
  vi.mocked(inferStage).mockReturnValue({ stage: 'plan', status: 'running', reason: 'Plan' })
  const key = autoDraftKey('p', null)
  const render = () => {
    hooks.cursor = 0
    hooks.effects = []
    return renderToStaticMarkup(createElement(AutoDialog, { onIntegrations: () => {} }))
  }
  autoDrafts.set(key, {
    ...emptyAutoDraft(),
    story: 's1',
    stories: ['s1', 's2'],
    mode: 'auto',
    autonomous: true,
  })
  render()
  let cleanups = hooks.effects.map((effect) => effect())
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  cleanups.forEach((cleanup) => cleanup?.())
  expect(render()).not.toContain('Imported tracker stories always ask before merging.')

  // Changing the second story while keeping `s1` first must refetch and show the import notice.
  // The mounted dialog holds its draft in state, so change the selection there.
  Object.assign(hooks.states.find((x) => (x as AutoDraft | null)?.stories) as AutoDraft, {
    stories: ['s1', 's3'],
  })
  render()
  cleanups = hooks.effects.map((effect) => effect())
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  cleanups.forEach((cleanup) => cleanup?.())
  const html = render()
  expect(storyList).toHaveBeenCalledTimes(2)
  expect(html).toContain('Imported tracker stories always ask before merging.')
})
