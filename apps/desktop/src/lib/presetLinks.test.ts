import { describe, expect, it } from 'vitest'
import { editTerminal, linkLegacyTerminals, presetLinks } from './presetLinks'
import type { TerminalSpec } from '../types'

const legacy =
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS=64000 ANTHROPIC_BASE_URL=http://192.168.0.131:1234 claude --model m'
const terminal = (command: string, device?: string): TerminalSpec => ({
  id: 't',
  name: 'T',
  kind: 'agent',
  command,
  ...(device ? { device } : {}),
})

describe('linkLegacyTerminals', () => {
  const links = presetLinks(
    [
      { id: 'claude', command: 'claude', source: 'builtin' },
      { id: 'deploy', command: 'npm run deploy', source: 'user' },
      { id: 'lm', command: 'PATCHBAY_LOCAL_MODEL=lm claude --model m', source: 'local' },
    ],
    [
      { id: 'lm', legacyCommand: legacy },
      { id: 'shadow', legacyCommand: 'claude' },
    ],
  )

  it('links copies of local model commands and migrated commands by id', () => {
    const terminals = [
      terminal(` ${legacy} `),
      terminal('PATCHBAY_LOCAL_MODEL=lm claude --model m'),
      terminal(''),
    ]
    const linked = linkLegacyTerminals(terminals, links)
    expect(linked.map((t) => t.device)).toEqual(['lm', 'lm', undefined])
  })

  it('leaves custom presets, commands a built-in shares, and linked terminals alone', () => {
    const terminals = [terminal('claude'), terminal('npm run deploy'), terminal(legacy, 'other')]
    expect(linkLegacyTerminals(terminals, links)).toBe(terminals)
  })
})

describe('editTerminal', () => {
  it('ends the preset link when the command is typed by hand', () => {
    const linked = terminal('claude', 'lm')
    expect(editTerminal(linked, { name: 'Renamed' }).device).toBe('lm')
    expect(editTerminal(linked, { command: 'claude' }).device).toBe('lm')
    expect(editTerminal(linked, { command: 'claude --resume' }).device).toBeUndefined()
    expect(editTerminal(linked, { command: 'x', device: 'deploy' }).device).toBe('deploy')
  })
})
