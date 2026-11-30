import type { DeviceManifest, TerminalSpec } from '../types'
import { LOCAL_SOURCE, type LocalModel } from './localModels'
import { PROFILE_SOURCE } from './agentProfiles'

/** Sources of presets whose launch command a linked terminal follows (`config::resolve_in`):
 * their commands carry a marker naming the entry. Custom presets apply to new terminals only. */
export const LINKED_SOURCES = new Set([LOCAL_SOURCE, PROFILE_SOURCE])

/** A command that identifies a preset: its current one, or the one a local model replaced. */
export interface PresetLink {
  id: string
  command: string
}

/** Commands that identify each linkable preset. A command another preset (built-in,
 * extension, custom) also runs identifies neither. */
export function presetLinks(
  devices: Pick<DeviceManifest, 'id' | 'command' | 'source'>[],
  models: Pick<LocalModel, 'id' | 'legacyCommand'>[],
): PresetLink[] {
  const shared = new Set(
    devices.filter((d) => !LINKED_SOURCES.has(d.source)).map((d) => d.command.trim()),
  )
  return [
    ...devices
      .filter((d) => LINKED_SOURCES.has(d.source))
      .map((d) => ({ id: d.id, command: d.command.trim() })),
    ...models.map((m) => ({ id: m.id, command: m.legacyCommand?.trim() ?? '' })),
  ].filter((l) => l.command && !shared.has(l.command))
}

/**
 * Link terminals made before presets were linked by id: one holding exactly a config preset's
 * command, or the command a local model was migrated from, gets that preset's id. The same
 * array comes back when nothing changes.
 */
export function linkLegacyTerminals(terminals: TerminalSpec[], links: PresetLink[]) {
  let changed = false
  const linked = terminals.map((t) => {
    if (t.device || !t.command.trim()) return t
    const link = links.find((l) => l.command === t.command.trim())
    if (!link) return t
    changed = true
    return { ...t, device: link.id }
  })
  return changed ? linked : terminals
}

/** `terminal` with `patch` applied. A command typed by hand ends the preset link, so the
 * preset no longer replaces it at launch. */
export function editTerminal(terminal: TerminalSpec, patch: Partial<TerminalSpec>): TerminalSpec {
  const next = { ...terminal, ...patch }
  if ('command' in patch && patch.command !== terminal.command && !('device' in patch))
    delete next.device
  return next
}
