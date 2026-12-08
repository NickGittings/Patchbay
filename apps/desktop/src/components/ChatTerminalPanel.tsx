import { useChatIdentity } from '../lib/chatIdentity'
import type { SessionRecord } from '../types'
import RailIcon from './RailIcon'
import TerminalPane from './TerminalPane'

/**
 * Chat's terminal takes the composer's place (or all of Chat, maximized) until closed. Only ×
 * closes it: Escape belongs to the program running in the terminal.
 */
export default function ChatTerminalPanel({
  record,
  maximized,
  closing,
  toggleMaximized,
  close,
}: {
  record: SessionRecord
  maximized: boolean
  closing?: boolean
  toggleMaximized: () => void
  close: () => void
}) {
  const identity = useChatIdentity(record)
  return (
    <section
      className="simple-terminal-drawer chat-terminal-panel"
      data-maximized={maximized || undefined}
      data-closing={closing || undefined}
      aria-label={`${identity.role} terminal`}
    >
      <header>
        <span title={identity.title}>{identity.title}</span>
        <button
          className="tile-icon"
          aria-pressed={maximized}
          aria-label={maximized ? 'Restore terminal size' : 'Maximize terminal'}
          title={maximized ? 'Restore' : 'Maximize'}
          onClick={toggleMaximized}
        >
          <RailIcon name={maximized ? 'restore' : 'maximize'} size={14} />
        </button>
        <button
          className="tile-icon"
          aria-label="Close terminal"
          title="Close terminal"
          onClick={close}
        >
          <RailIcon name="close" size={14} />
        </button>
      </header>
      <TerminalPane
        key={record.id}
        componentId={record.metadata.componentId}
        terminal={{
          id: record.metadata.terminalId,
          name: record.metadata.name,
          kind: 'agent',
          command: record.spec.command,
          device: record.metadata.device ?? undefined,
        }}
        task={record.metadata.task ?? null}
        existingSessionId={record.id}
        focus={false}
      />
    </section>
  )
}
