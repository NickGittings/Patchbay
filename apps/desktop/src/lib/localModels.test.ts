import { expect, test, vi } from 'vitest'
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const { localModelId, savedLocalModel } = await import('./localModels')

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

test('saving drops the fields the chosen agent hides', () => {
  const model = {
    id: 'lm',
    name: 'LM',
    baseUrl: 'http://h/v1',
    model: 'm',
    executable: '',
    archived: false,
    authToken: 'secret',
    wireApi: 'chat' as const,
  }
  const saved = (adapter: 'claude' | 'codex' | 'opencode') => {
    const { authToken, wireApi } = savedLocalModel({ ...model, adapter })
    return [authToken, wireApi]
  }
  expect(saved('claude')).toEqual(['secret', null])
  expect(saved('codex')).toEqual([null, 'chat'])
  expect(saved('opencode')).toEqual(['secret', null])
})
