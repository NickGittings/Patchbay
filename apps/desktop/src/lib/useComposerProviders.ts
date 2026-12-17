import type { AgentRoles, DeviceManifest, SessionRecord } from '../types'
import { usePresetProviders } from './agentHooks'
import { recipientProvider } from './chat'
import { defaultChatPreset } from './chatAgent'
import type { ChatTeam } from './chatTeams'

/** Check hooks before launch, but only show usage for an actual recipient. */
export function useComposerProviders(
  recipient: SessionRecord | undefined,
  team: ChatTeam | undefined,
  starting: boolean,
  devices: DeviceManifest[],
  roles: AgentRoles,
  configured: unknown,
) {
  const preset =
    starting && !recipient
      ? (team?.lead.preset ?? defaultChatPreset(devices, roles, configured))
      : undefined
  const [inferred] = usePresetProviders(preset ? [preset] : [])
  const provider = recipient ? recipientProvider(recipient) : null
  return { provider, hookProvider: recipient ? provider : inferred, hasPreset: !!preset }
}
