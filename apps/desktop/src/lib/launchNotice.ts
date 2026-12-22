import { useStore } from '../store'
import { sessionBuildTab, type BuildTab } from './buildTabs'
import { revealTerminal, terminalChatDestination } from './attention'

/**
 * Whether Build is on screen with a tab open that shows session `sid`, so nothing has to point to
 * it. A session not listed yet counts as hidden, unless the caller knows its `tab`.
 */
export const shownInBuild = (
  s: { chatMode: boolean; view: string; buildTab: BuildTab } & Parameters<
    typeof sessionBuildTab
  >[0],
  sid: string,
  tab?: BuildTab,
) =>
  !s.chatMode &&
  s.view === 'implementation' &&
  (s.buildTab === 'all' || (tab ?? sessionBuildTab(s, sid)) === s.buildTab)

/** A component terminal's toast name: `component · terminal`, or the terminal alone. */
export function launchName(componentId: string, terminal: string) {
  const component = useStore.getState().nodes.find((n) => n.id === componentId)?.data.name
  return component ? `${component} · ${terminal}` : terminal
}

/**
 * Tell the user a terminal they started out of sight is running in Build, which they can open
 * from the toast. Navigation and Chat show no terminals, and starting one never changes
 * the view. Silent while Build's open tab already shows it. `already` says it was running before this
 * request, which started nothing; `kind` is the terminal's kind.
 */
export function announceLaunch(
  item: { sid: string; componentId: string },
  name: string,
  { already = false, kind }: { already?: boolean; kind?: string } = {},
) {
  const s = useStore.getState()
  if (shownInBuild(s, item.sid, kind === 'agent' ? 'agents' : undefined)) return
  // An agent Chat owns opens in Chat's drawer instead. Before its record arrives, an agent started
  // in Chat may go either way, so the toast names no place; the click routes it once it is known.
  const record = s.sessionRecords.find((r) => r.id === item.sid)
  const chat = record ? !!terminalChatDestination(record, s) : s.chatMode && kind === 'agent'
  s.setMessage(
    chat
      ? `${name} is ${already ? 'already ' : ''}running.`
      : `${name} is ${already ? 'already ' : ''}running in Build.`,
    true,
    {
      label: chat ? 'View terminal' : 'View in Build',
      projectId: s.project?.id,
      run: () => {
        useStore.getState().setMessage('')
        revealTerminal(item)
      },
    },
    'info',
    already ? 'Already running' : 'Started',
  )
}

/**
 * Announce a terminal the user started once `start` resolves to a truthy result; a failed launch shows its
 * own error. Build keeps its tile after it exits, so a short run's output can still be read there.
 * The toast is skipped when the user has since moved to another project or worktree, where it
 * would point at the wrong place.
 */
export async function announceStart(
  start: Promise<unknown>,
  item: { sid: string; componentId: string },
  name: string,
  kind?: string,
) {
  const before = useStore.getState()
  const origin = { project: before.project?.id, task: before.activeTask }
  if (!(await start)) return
  const s = useStore.getState()
  // Session ids name their project and worktree, so keeping the tile is right wherever the user is.
  s.keepTerminal(item.sid)
  if (s.project?.id !== origin.project || s.activeTask !== origin.task) return
  announceLaunch(item, name, { kind })
}
