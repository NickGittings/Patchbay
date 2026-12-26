import { Fragment, useContext } from 'react'
import { openInEditor } from '../lib/navigation'
import { findWebUrls } from '../lib/links'
import { SimpleChangesContext } from './stories/simpleChanges'
import { pinChatTerminal, simpleKey, type SimpleDiff } from '../lib/simpleUi'
import { LEAD_HOME_TASK } from '../lib/chatHome'
import { bootstrapFailureText } from '../lib/chat'
import { displayPromptText, type SimpleEntry } from '../lib/simple'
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
import Markdown, { WebLink } from './findings/Markdown'
import SimpleStatus from './SimpleStatus'
import MessageMeta from './MessageMeta'

function LinkedText({ text }: { text: string }) {
  const urls = findWebUrls(text)
  if (!urls.length) return <>{text}</>
  const parts: React.ReactNode[] = []
  let last = 0
  for (const url of urls) {
    if (url.start > last)
      parts.push(<Fragment key={`t-${last}`}>{text.slice(last, url.start)}</Fragment>)
    parts.push(<WebLink key={`l-${url.start}`} href={url.href} text={url.text} />)
    last = url.end
  }
  if (last < text.length) parts.push(<Fragment key={`t-${last}`}>{text.slice(last)}</Fragment>)
  return <>{parts}</>
}

function parseChatFileRef(ref: string) {
  const located = /^(.*?)(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))$/.exec(ref)
  if (located) {
    return {
      path: located[1],
      line: Number(located[2] ?? located[4]),
      column: (located[3] ?? located[5]) ? Number(located[3] ?? located[5]) : undefined,
    }
  }
  return { path: ref }
}

export default function SimpleAgent({
  record,
  sessionId,
  entries,
  latest,
  working,
  isLead,
  openFile,
}: {
  record?: SessionRecord
  sessionId: string
  entries: SimpleEntry[]
  latest: boolean
  working: boolean
  isLead?: boolean
  openFile: (file: SimpleDiff) => void
}) {
  const session = useStore((s) => s.sessions[sessionId])
  const changes = useContext(SimpleChangesContext)
  const edited = latest ? changes.bySession.get(sessionId) : undefined
  const busy = working || (session?.running && session.status?.agent?.state === 'working')
  const identity = useChatIdentity(record)
  const leadAuthor = isLead ?? identity.roleKey === 'lead'
  const hasReply = entries.some((entry) => entry.kind === 'reply')
  const startupFailure = latest ? bootstrapFailureText(session) : undefined
  // What the agent is doing now, from its hooks, so progress doesn't need its terminal. Until a
  // queued prompt's turn starts, the agent's turn id still names the finished turn: show none.
  const steps =
    latest && busy && session?.status?.agent?.state === 'working' ? turnSteps(session) : []
  const current = steps.at(-1)
  const openAgentTerminal = () => {
    const s = useStore.getState()
    // The drawer belongs to the conversation, wherever the focus is.
    pinChatTerminal(simpleKey(s.project?.id, LEAD_HOME_TASK), sessionId, session?.generation)
  }
  const openPath = (ref: string) => {
    const state = useStore.getState()
    const projectId = record?.metadata.projectId ?? state.project?.id
    if (!projectId) return
    const task = record ? (record.metadata.task ?? null) : state.activeTask
    void openInEditor(parseChatFileRef(ref), { projectId, task })
  }
  return (
    <article
      className="simple-agent"
      data-session={sessionId}
      data-role={identity.roleKey}
      data-lead={leadAuthor || undefined}
    >
      {!leadAuthor ? (
        <header className="simple-agent-header">
          <strong className="chat-role">{identity.role}</strong>
          {latest && <SimpleStatus sessions={[session]} />}
          {record && !hasReply && (
            <button
              type="button"
              className="message-meta-action"
              aria-label={`View ${identity.role} terminal`}
              title={`View ${identity.role} terminal`}
              onClick={openAgentTerminal}
            >
              Terminal
            </button>
          )}
        </header>
      ) : (
        latest && (
          <div className="simple-agent-status">
            <SimpleStatus sessions={[session]} />
          </div>
        )
      )}
      {entries.map((entry, index) =>
        entry.kind === 'prompt' ? (
          <div className="simple-prompt" data-chat-entry={entry.id} key={entry.id}>
            <div className="simple-prompt-bubble">
              {entry.question && <p className="simple-prompt-question">{entry.question}</p>}
              <pre>
                <LinkedText text={displayPromptText(entry.text)} />
              </pre>
            </div>
            <MessageMeta atMs={entry.atMs} text={displayPromptText(entry.text)} />
          </div>
        ) : entry.kind === 'reply' ? (
          <div
            className={`simple-reply${entry.failed ? ' simple-reply-failed' : ''}`}
            data-chat-entry={chatReplyId(entry)}
            role={entry.failed ? 'alert' : undefined}
            key={entry.id}
          >
            <ReplyActions
              session={session}
              cwd={record?.spec.cwd}
              {...replyTurn(session, entry, promptBefore(entries, index))}
            />
            {entry.failed && <p className="simple-reply-failed-label">Turn failed</p>}
            <div className={entry.failed ? undefined : 'simple-reply-bubble'}>
              <Markdown text={entry.text} onOpenPath={openPath} />
            </div>
            <MessageMeta atMs={entry.atMs} text={entry.text}>
              {record && (
                <button
                  type="button"
                  className="message-meta-action"
                  aria-label={`View ${identity.role} terminal`}
                  title={`View ${identity.role} terminal`}
                  onClick={openAgentTerminal}
                >
                  Terminal
                </button>
              )}
            </MessageMeta>
          </div>
        ) : null,
      )}
      {startupFailure && (
        <div className="simple-reply simple-reply-failed" role="alert">
          <p className="simple-reply-failed-label">Lead startup failed</p>
          <Markdown text={startupFailure} onOpenPath={openPath} />
          <MessageMeta
            atMs={session?.status?.agent?.sinceMs ?? session?.startedMs}
            text={startupFailure}
          >
            {record && (
              <button
                type="button"
                className="message-meta-action"
                aria-label={`View ${identity.role} terminal`}
                title={`View ${identity.role} terminal`}
                onClick={openAgentTerminal}
              >
                Terminal
              </button>
            )}
          </MessageMeta>
        </div>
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
