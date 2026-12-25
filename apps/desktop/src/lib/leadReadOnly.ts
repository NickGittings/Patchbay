import { useStore } from '../store'
import type { AgentProvider } from '../types'
import { readOnlyLeadCapabilities, type ReadOnlyLeadSupport } from './ipc'

/** Portable workspace setting controlling optional read-only Chat lead mode (off by default). */
export const READ_ONLY_LEAD = 'readOnlyLead'

export const readOnlyLeadEnabled = (settings = useStore.getState().workspaceSettings) =>
  settings[READ_ONLY_LEAD] === true

export function setReadOnlyLead(enabled: boolean) {
  useStore.setState((s) => ({
    workspaceSettings: { ...s.workspaceSettings, [READ_ONLY_LEAD]: enabled },
  }))
}

const FALLBACK_SUPPORT: Record<AgentProvider | 'custom', ReadOnlyLeadSupport> = {
  claude: {
    supported: true,
    enforcement: 'native',
    note: 'Passes --disallowedTools Edit,Write,NotebookEdit and enables the PreToolUse read-only guard. Bash remains available for Patchbay commands; unexpected edits are still detected.',
  },
  codex: {
    supported: true,
    enforcement: 'hook',
    note: "Enforces the PreToolUse read-only guard without -s read-only so patchbay-cli agent commands keep reaching Patchbay's localhost TCP bridge (live Codex -s read-only bridge verification pending).",
  },
  opencode: {
    supported: true,
    enforcement: 'native',
    note: 'Sets inline OpenCode permissions denying edit, write, and patch while keeping bash for Patchbay commands (local-model launches only). Unexpected edits are still detected.',
  },
  antigravity: {
    supported: true,
    enforcement: 'hook',
    note: 'Enforces the PreToolUse read-only guard denying write_file, edit_file, replace_file_content, and multi_replace_file_content while allowing run_command for Patchbay commands. Shell commands are checked best-effort.',
  },
  muse: {
    supported: true,
    enforcement: 'hook',
    note: "Stores readOnlyLead in Muse's launch record and enforces the PreToolUse read-only guard (Muse scrubs PATCHBAY_* env vars before hooks). Shell commands are checked best-effort.",
  },
  custom: {
    supported: false,
    enforcement: 'unsupported',
    note: 'Patchbay cannot enforce read-only mode on custom commands. Unexpected project edits are still detected after each lead turn.',
  },
}

let cached: Record<string, ReadOnlyLeadSupport> | null = null

export async function loadReadOnlyLeadCapabilities(): Promise<
  Record<string, ReadOnlyLeadSupport>
> {
  if (cached) return cached
  try {
    cached = await readOnlyLeadCapabilities()
    return cached
  } catch {
    return FALLBACK_SUPPORT
  }
}

export function readOnlySupportFor(
  provider: AgentProvider | null | undefined,
  capabilities?: Record<string, ReadOnlyLeadSupport> | null,
): ReadOnlyLeadSupport {
  const key = provider ?? 'custom'
  return capabilities?.[key] ?? cached?.[key] ?? FALLBACK_SUPPORT[key] ?? FALLBACK_SUPPORT.custom
}
