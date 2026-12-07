import { useContext } from 'react'
import { SimpleChangesContext } from './stories/simpleChanges'
import { pinChatTerminal, simpleKey, type SimpleDiff } from '../lib/simpleUi'
import { LEAD_HOME_TASK } from '../lib/chatHome'
import type { SimpleEntry } from '../lib/simple'
import { useChatIdentity } from '../lib/chatIdentity'
import { chatReplyId } from '../lib/chatNavigation'
import { useStore } from '../store'
import {
  activityLabel,
  replyTurn,
  turnLength,
  turnProgress,
  turnStartMs,
  turnSteps,
} from '../lib/activity'
import { useClockNow } from '../lib/clock'
import type { SessionRecord } from '../types'
import ChatActions from './ChatActions'
import Markdown from './findings/Markdown'
import SimpleStatus from './SimpleStatus'
import MessageMeta from './MessageMeta'

export default function SimpleAgent({
  record,
  sessionId,
  entries,
  latest,
  working,
  openFile,
}: {
  record?: SessionRecord
  sessionId: string
  entries: SimpleEntry[]
  latest: boolean
  working: boolean
  openFile: (file: SimpleDiff) => void
}) {
  const session = useStore((s) => s.sessions[sessionId])
  const changes = useContext(SimpleChangesContext)
  const edited = latest ? changes.bySession.get(sessionId) : undefined
  const busy = working || (session?.running && session.status?.agent?.state === 'working')
  const identity = useChatIdentity(record)
  // What the agent is doing now, from its hooks, so progress doesn't need its terminal. Until a
  // queued prompt's turn starts, the agent's turn id still names the finished turn: show none.
  const steps =
    latest && busy && session?.status?.agent?.state === 'working' ? turnSteps(session) : []
  const current = steps.at(-1)
  return (
    <article className="simple-agent" data-session={sessionId} data-role={identity.roleKey}>
      <header>
        <strong className="chat-role">{identity.role}</strong>
        {identity.detail && <span className="chat-role-detail">{identity.detail}</span>}
        {latest && <SimpleStatus sessions={[session]} />}
        {record && (
          <button
            aria-label={`View ${identity.role} terminal`}
            title={`View ${identity.role} terminal`}
            onClick={() => {
              const s = useStore.getState()
              // The drawer belongs to the conversation, wherever the focus is.
              pinChatTerminal(
                simpleKey(s.project?.id, LEAD_HOME_TASK),
                sessionId,
                session?.generation,
              )
            }}
          >
            Terminal
          </button>
        )}
      </header>
      {entries.map((entry, index) =>
        entry.kind === 'prompt' ? (
          <div className="simple-prompt" data-chat-entry={entry.id} key={entry.id}>
            <strong>You</strong>
            <MessageMeta atMs={entry.atMs} text={entry.text} />
            <pre>{entry.text}</pre>
          </div>
        ) : entry.kind === 'reply' ? (
          <div className="simple-reply" data-chat-entry={chatReplyId(entry)} key={entry.id}>
            <MessageMeta atMs={entry.atMs} text={entry.text} />
            <ReplyActions
              session={session}
              cwd={record?.spec.cwd}
              {...replyTurn(session, entry, promptBefore(entries, index))}
            />
            <Markdown text={entry.text} />
          </div>
        ) : null,
      )}
      {edited && (
        <button className="simple-edited" onClick={() => openFile(edited)}>
          Edited {edited.path}
        </button>
      )}
      {latest && busy && (
        <>
          <div className="simple-working health-working" role="status">
            <span className="status-dot" aria-hidden />
            <p>
              {current ? activityLabel(current, record?.spec.cwd) : 'Working…'}
              {session?.status?.agent?.state === 'working' && (
                <TurnTimer
                  sinceMs={turnStartMs(
                    promptBefore(entries, entries.length),
                    steps,
                    session.status.agent.sinceMs,
                  )}
                />
              )}
            </p>
          </div>
          <ChatActions
            working
            steps={steps}
            progress={
              // Until the new turn starts, the agent's turn id still names the finished one.
              session?.status?.agent?.state === 'working'
                ? turnProgress(session, session.status.agent.turnId ?? null)
                : undefined
            }
            cwd={record?.spec.cwd}
          />
        </>
      )}
    </article>
  )
}

/** When the user's prompt that started the turn ending at `index` was sent, if it is shown. */
function promptBefore(entries: SimpleEntry[], index: number) {
  for (let i = index - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.kind === 'reply') return undefined
    if (entry.kind === 'prompt') return entry.atMs
  }
  return undefined
}

/** What a finished turn did, folded under its reply so the work stays visible. */
function ReplyActions({
  session,
  turn,
  ...props
}: ReturnType<typeof replyTurn> & {
  session: Parameters<typeof turnProgress>[0]
  cwd?: string
}) {
  return <ChatActions {...props} progress={turnProgress(session, turn)} />
}

/** How long the current turn has run; only this leaf subscribes to the clock. */
function TurnTimer({ sinceMs }: { sinceMs: number }) {
  // The shared clock ticks every ten seconds, so a running turn shows whole minutes.
  const now = useClockNow()
  const ms = Math.max(0, now - sinceMs)
  return (
    <span className="simple-turn-time">
      {' '}
      · {ms < 60_000 ? '<1m' : turnLength(ms - (ms % 60_000))}
    </span>
  )
}
