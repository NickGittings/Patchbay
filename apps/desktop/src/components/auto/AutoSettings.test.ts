import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import AutoSettings from './AutoSettings'

const state = vi.hoisted(() => {
  const atMs = Date.now() + 60000
  const paused = (wakeId: string) => ({
    status: 'paused',
    pauseKind: 'usage',
    usageChoice: { wakeId },
    resumeTrigger: { kind: 'usage', atMs },
  })
  return {
    workspaceSettings: { autoKeepAwake: true },
    projectOrder: ['p'],
    project: { name: 'Patchbay' },
    tasks: [{ id: 't', title: 'Feature' }],
    auto: paused('a'),
    taskWorkspaces: { t: { auto: paused('b') } },
  }
})
vi.mock('../../store', () => ({
  useStore: Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
  }),
  projectStateOf: () => state,
}))
vi.mock('../../lib/clock', () => ({ useClockNow: () => Date.now() }))
vi.mock('../../lib/workspace', () => ({ saveAutoSettings: vi.fn() }))
vi.mock('../../lib/auto', () => ({ cancelUsageWake: vi.fn(), logUsageWake: vi.fn() }))
vi.mock('../../lib/confirm', () => ({ discardSettings: vi.fn() }))
vi.mock('../Dialog', () => ({ default: ({ children }: { children: unknown }) => children }))

test('Auto settings default to asking and identify each pending wake separately', () => {
  const html = renderToStaticMarkup(createElement(AutoSettings, { onClose: vi.fn() }))
  expect(html).toMatch(/role="radiogroup"[^>]*aria-labelledby="[^"]+"/)
  expect(html).toMatch(/type="radio"[^>]*checked=""[^>]*\/><span>Ask every time<\/span>/)
  expect(html).toContain('class="settings-toggle"')
  expect(html).toContain('class="settings-choice"')
  expect(html).toContain('class="settings-wake-item"')
  for (const label of [
    'Always wake and resume',
    'Never wake',
    'Keep awake while plugged in',
    'Scheduled wakes',
    'Pending wakes',
    'Patchbay · Project folder',
    'Patchbay · Feature',
  ])
    expect(html).toContain(label)
  expect(html.match(/Cancel wake/g)).toHaveLength(2)
})

test('Auto settings expose app-wide defaults and show effective values for new runs', () => {
  state.workspaceSettings = {
    autoKeepAwake: true,
    autoDefaults: { effort: 'thorough', maxRounds: 4, severityFloor: 'high', validate: false },
  } as typeof state.workspaceSettings
  const html = renderToStaticMarkup(createElement(AutoSettings, { onClose: vi.fn() }))
  expect(html).toContain('Defaults for new runs')
  expect(html).toContain('New runs:')
  expect(html).toContain('Thorough · 4 fix rounds · high · Validation off')
  expect(html).toContain('Runs already in progress keep their settings.')
  state.workspaceSettings = { autoKeepAwake: true }
})
