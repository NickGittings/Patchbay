import { expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const { localModelId } = await import('./localModels')

test('the marker names the local model a command was generated for', () => {
  expect(localModelId('PATCHBAY_LOCAL_MODEL=claude-lmstudio ANTHROPIC_API_KEY= claude')).toBe(
    'claude-lmstudio',
  )
  expect(localModelId('PATCHBAY_LOCAL_MODEL=lm codex -m m')).toBe('lm')
  // Only before the program, and only a valid id.
  expect(localModelId('claude PATCHBAY_LOCAL_MODEL=lm')).toBeUndefined()
  expect(localModelId('PATCHBAY_LOCAL_MODEL=Bad claude')).toBeUndefined()
  expect(localModelId('claude')).toBeUndefined()
})
