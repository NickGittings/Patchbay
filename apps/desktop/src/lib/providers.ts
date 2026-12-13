import type { AgentProvider } from '../types'

/** Every agent CLI Patchbay integrates with, as core `adapters::Adapter` names them. */
export const AGENT_PROVIDERS = [
  'claude',
  'codex',
  'antigravity',
  'muse',
] as const satisfies readonly AgentProvider[]

const LABELS: Record<AgentProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  muse: 'Muse',
}
const PRODUCTS: Record<AgentProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity CLI',
  muse: 'Muse Code',
}
const INSTALL_GUIDES: Record<AgentProvider, string> = {
  claude: 'https://code.claude.com/docs/en/setup',
  codex: 'https://developers.openai.com/codex/cli/',
  antigravity: 'https://antigravity.google/docs/install?tab=cli',
  muse: 'https://dev.meta.ai/docs/muse-code/',
}

/** The provider's short name, as Chat and notices show it. */
export const providerLabel = (provider: AgentProvider) => LABELS[provider]
/** The CLI's product name, as setup and sign-in show it. */
export const providerProduct = (provider: AgentProvider) => PRODUCTS[provider]
export const providerInstallGuide = (provider: AgentProvider) => INSTALL_GUIDES[provider]

export const isAgentProvider = (value: unknown): value is AgentProvider =>
  (AGENT_PROVIDERS as readonly unknown[]).includes(value)

/** The provider behind a hook provider: a `claude:<profile>` is Claude. */
export function baseProvider(provider: string | null | undefined): AgentProvider | null {
  if (provider?.startsWith('claude:')) return 'claude'
  return isAgentProvider(provider) ? provider : null
}

/** The provider a plain command runs, as core's `context::command_provider` recognises it. */
export function commandProvider(command: string) {
  // Shell operators, not the characters inside a quoted argument.
  if (/[;&|]/.test(command.replace(/"[^"]*"|'[^']*'/g, ''))) return null
  const tokens = (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((token) =>
    token.replace(/^["']|["']$/g, ''),
  )
  let program = tokens[0] === 'env' ? 1 : 0
  while (/^[A-Za-z_]\w*=/.test(tokens[program] ?? '')) program++
  const name = tokens[program]
    ?.split(/[/\\]/)
    .pop()
    ?.toLowerCase()
    // A script named after the provider counts, as `claude.sh` does.
    .replace(/(?<=.)\.[^.]*$/, '')
  if (name === 'agy') return 'antigravity'
  return name && isAgentProvider(name) ? name : null
}
