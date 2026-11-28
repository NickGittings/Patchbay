import { useStore } from '../store'
import { STORY_ITEM_MENU, type Story } from '../types'
import { executeExtensionCommand } from './host'
import { evaluateWhen } from './when'
import { commandEnabled, useWhenContext } from './whenContext'

/** Extension commands contributed to `slot` whose `when` clauses hold, and a way to run one. */
export function useExtensionCommands(
  slot: string,
  componentId?: string | null,
  refreshKey?: unknown,
  story?: Story | null,
  args: unknown[] = [],
) {
  const menus = useStore((s) => s.menus)
  const commands = useStore((s) => s.commands)
  const context = { ...useWhenContext(componentId, refreshKey), story }
  const entries = (menus[slot] ?? []).flatMap((entry) => {
    if (!evaluateWhen(entry.when, context)) return []
    const command = commands.find((c) => c.id === entry.command)
    if (!command || !commandEnabled(command, context)) return []
    return [{ id: entry.command, title: command.title }]
  })
  const run = (id: string) => {
    if (
      slot === STORY_ITEM_MENU &&
      !useStore.getState().menus[slot]?.some((entry) => entry.command === id)
    )
      return
    void executeExtensionCommand(id, args, context.component?.id, undefined, undefined, {
      announce: true,
    }).catch((e) => useStore.getState().setMessage(String(e), undefined, undefined, 'error'))
  }
  return { entries, run }
}
