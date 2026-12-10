import { beforeEach, expect, test, vi } from 'vitest'
import type { Extension } from '../types'
import indexHtml from '../../index.html?raw'

const storage = new Map<string, string>()
const style = new Map<string, string>()
const root = {
  dataset: {} as Record<string, string>,
  style: {
    setProperty: (name: string, value: string) => style.set(name, value),
    removeProperty: (name: string) => style.delete(name),
  },
}
let systemLight = false
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
})
vi.stubGlobal('document', { documentElement: root })
vi.stubGlobal('matchMedia', () => ({ matches: systemLight, addEventListener: () => {} }))

const themes = await import('./themes')

function extension(enabled = true): Extension {
  return {
    id: 'acme.dusk',
    dir: '/x',
    enabled,
    errors: [],
    approvedHosts: [],
    manifest: {
      name: 'dusk',
      publisher: 'acme',
      version: '0.1.0',
      displayName: 'Dusk',
      engines: { patchbay: '^0.1.0' },
      activationEvents: [],
      permissions: [],
      network: [],
      contributes: {
        devices: [],
        detectors: [],
        commands: [],
        menus: {},
        context: [],
        views: [],
        terminalCommands: [],
        themes: [{ id: 'dusk', label: 'Dusk', kind: 'dark', colors: { bg: '#101018' } }],
      },
    },
  }
}

beforeEach(() => {
  storage.clear()
  style.clear()
  systemLight = false
  themes.setTheme('system')
})

test('built-in choices set data-theme and System follows the OS', () => {
  themes.setTheme('light')
  expect(root.dataset.theme).toBe('light')
  expect(storage.get('patchbay.theme')).toBe('light')
  systemLight = true
  themes.setTheme('system')
  expect(root.dataset.theme).toBe('light')
  systemLight = false
  themes.setTheme('system')
  expect(root.dataset.theme).toBe('dark')
})

test('an extension theme applies its colors, then clears them when switched away', () => {
  themes.themeExtensionsChanged([extension()])
  themes.setTheme(themes.themeChoice('acme.dusk', 'dusk'))
  expect(root.dataset.theme).toBe('dark')
  expect(style.get('--bg')).toBe('#101018')
  expect(JSON.parse(storage.get('patchbay.themeColors')!)).toMatchObject({ kind: 'dark' })
  themes.setTheme('light')
  expect(style.has('--bg')).toBe(false)
})

test('a disabled extension theme falls back to System but stays chosen', () => {
  themes.themeExtensionsChanged([extension()])
  themes.setTheme('ext:acme.dusk/dusk')
  systemLight = true
  themes.themeExtensionsChanged([extension(false)])
  expect(root.dataset.theme).toBe('light')
  expect(style.has('--bg')).toBe(false)
  expect(storage.get('patchbay.theme')).toBe('ext:acme.dusk/dusk')
  expect(JSON.parse(storage.get('patchbay.themeColors')!)).toEqual({ choice: 'ext:acme.dusk/dusk' })
  expect(themes.extensionThemes([extension(false)])).toEqual([])
})

test('another window follows the published colors, not the bare choice', async () => {
  // A component window: a fresh module that never loads the extension registry.
  vi.resetModules()
  const themes = await import('./themes')
  const listeners: ((event: { key: string; newValue: string | null }) => void)[] = []
  vi.stubGlobal('addEventListener', (type: string, fn: (typeof listeners)[number]) => {
    if (type === 'storage') listeners.push(fn)
  })
  themes.installTheme()
  storage.set('patchbay.theme', 'ext:acme.dusk/dusk')
  listeners.forEach((fn) => fn({ key: 'patchbay.theme', newValue: 'ext:acme.dusk/dusk' }))
  expect(themes.useTheme.getState().choice).toBe('system')
  const entry = JSON.stringify({
    choice: 'ext:acme.dusk/dusk',
    kind: 'light',
    colors: { bg: '#fff8ee' },
  })
  storage.set('patchbay.themeColors', entry)
  listeners.forEach((fn) => fn({ key: 'patchbay.themeColors', newValue: entry }))
  expect(themes.useTheme.getState().choice).toBe('ext:acme.dusk/dusk')
  expect(root.dataset.theme).toBe('light')
  expect(style.get('--bg')).toBe('#fff8ee')
})

test('index.html paints the theme early from the same storage keys', () => {
  const html = indexHtml
  expect(html).toContain(`localStorage.getItem('${themes.THEME_KEY}')`)
  expect(html).toContain(`localStorage.getItem('${themes.THEME_COLORS_KEY}')`)
})
