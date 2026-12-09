import { expect, test } from 'vitest'
import { baseProvider, providerInstallGuide, providerLabel, providerProduct } from './providers'
import { providerLabel as chatProviderLabel } from './chatIdentity'
import { exhaustedWindows, presetProvider, usageProvider } from './usage'

test('profiles count as Claude and unknown providers as none', () => {
  expect(baseProvider('claude:router')).toBe('claude')
  expect(baseProvider('antigravity')).toBe('antigravity')
  expect(baseProvider('muse')).toBe('muse')
  expect(baseProvider('aider')).toBeNull()
  expect(baseProvider(null)).toBeNull()
  expect(chatProviderLabel('antigravity')).toBe('Antigravity')
  expect(chatProviderLabel('muse')).toBe('Muse')
  expect(chatProviderLabel('claude:router')).toBe('Claude')
  expect(chatProviderLabel(undefined)).toBeUndefined()
})

test('each provider has its own names and install guide', () => {
  expect(providerLabel('codex')).toBe('Codex')
  expect(providerProduct('antigravity')).toBe('Antigravity CLI')
  expect(providerInstallGuide('antigravity')).toContain('antigravity.google')
  expect(providerLabel('muse')).toBe('Muse')
  expect(providerProduct('muse')).toBe('Muse Code')
  expect(providerInstallGuide('muse')).toContain('dev.meta.ai')
})

test('every provider spends its own usage', () => {
  expect(usageProvider('antigravity')).toBe('antigravity')
  expect(usageProvider('muse')).toBe('muse')
  expect(usageProvider('claude:router')).toBe('claude')
  expect(presetProvider({ command: 'agy', adapter: 'antigravity' })).toBe('antigravity')
  expect(presetProvider({ command: 'agy' })).toBe('antigravity')
  expect(presetProvider({ command: '/opt/homebrew/bin/antigravity' })).toBe('antigravity')
  expect(presetProvider({ command: 'muse', adapter: 'muse' })).toBe('muse')
  expect(presetProvider({ command: 'muse' })).toBe('muse')
  expect(presetProvider({ command: 'codex', adapter: null })).toBe('codex')
  expect(exhaustedWindows(null, 'antigravity', 0)).toEqual([])
  expect(exhaustedWindows(null, 'muse', 0)).toEqual([])
})
