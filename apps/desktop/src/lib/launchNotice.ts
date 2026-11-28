import { useStore } from '../store'
import { revealTerminal, terminalChatDestination } from './attention'

/** Whether Build is on screen, where a launch shows up without being announced. */
export const inBuild = (s: { chatMode: boolean; view: string }) =>
  !s.chatMode && s.view === 'implementation'

/** A component terminal's toast name: `component · terminal`, or the terminal alone. */
export function launchName(componentId: string, terminal: string) {
  const component = useStore.getState().nodes.find((n) => n.id === componentId)?.data.name
  return component ? `${component} · ${terminal}` : terminal
}

/**
 * Tell the user a terminal they started from Navigation or Chat is running in Build, which they
 * can open from the toast. Navigation and Chat show no terminals, and starting one never changes
 * the view. Silent while Build is already showing.
 */
export function announceLaunch(item: { sid: string; componentId: string }, name: string) {
  const s = useStore.getState()
  if (inBuild(s)) return
  // An agent Chat owns opens in Chat's drawer instead.
  const record = s.sessionRecords.find((r) => r.id === item.sid)
  const chat = !!record && !!terminalChatDestination(record, s)
  s.setMessage(
    chat ? `${name} is running.` : `${name} is running in Build.`,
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
    'Started',
  )
}
