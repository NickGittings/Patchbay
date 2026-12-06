import WorkFeedback from './WorkFeedback'
import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store'
import { useChatFollow } from '../lib/useChatFollow'
import { chatReplyId } from '../lib/chatNavigation'
import { SAVED_ITEM_PREFIX } from '../lib/chatHistory'
import { sections, type thread, type TimelineItem, type SimpleState } from '../lib/simple'
import type { SimpleFlow } from '../lib/simpleFlow'
import { pinChatTerminal, simpleKey, type SimpleDiff, type SimpleUi } from '../lib/simpleUi'
import { LEAD_HOME_TASK } from '../lib/chatHome'
import { summarizeOutputPaths } from '../lib/chatOutputs'
import { stripQuickPrefix } from '../lib/simpleComposer'
import type { SessionRecord } from '../types'
import SimpleAgent from './SimpleAgent'
import ChatQuestion from './ChatQuestion'
import ChatFiles, { ChatFileThumbnails } from './ChatFiles'
import MessageMeta from './MessageMeta'
import Markdown from './findings/Markdown'
import type { chatInputRequests } from '../lib/chat'

interface TimelineProps {
  scopeKey: string
  model: ReturnType<typeof thread>
  items: TimelineItem[]
  /** For a question from an agent other than the lead: its role, worktree and branch. */
  questionLabel?: (record: SessionRecord) => string | undefined
  /** The conversation's agent that is working, when it isn't the focused worktree's. */
  busyAgent?: string
  state: SimpleFlow
  questions: ReturnType<typeof chatInputRequests>
  /** The sessions whose input requests Chat shows: the conversation's agents and running workers. */
  askers: SessionRecord[]
  simple: SimpleState | null | undefined
  revealed: ReturnType<typeof useStore.getState>['revealed']
  terminal: SimpleUi['terminal']
  failure?: Error
  openDiff: (file: SimpleDiff) => void
}
export default function ChatModeTimeline({
  scopeKey: key,
  model,
  items,
  questionLabel,
  busyAgent,
  state,
  questions,
  askers,
  simple,
  revealed,
  terminal,
  failure,
  openDiff,
}: TimelineProps) {
  const inputKey = JSON.stringify(questions)
  const grouped = sections(items, model.records)
  // What can grow the thread as shown (only the user and the lead talk), without serializing its records or
  // reply texts on every render.
  const replies = items.flatMap((item) =>
    item.kind === 'agent'
      ? item.entries.flatMap((entry) =>
          entry.kind === 'reply'
            ? [
                {
                  id: chatReplyId(entry),
                  atMs: entry.atMs,
                },
              ]
            : [],
        )
      : item.kind === 'quickTask'
        ? [item.promptReply, item.relayReply].flatMap((entry) =>
            entry ? [{ id: chatReplyId(entry), atMs: entry.atMs }] : [],
          )
        : [],
  )
  const contentKey = JSON.stringify([
    items.map((i) =>
      i.kind === 'agent'
        ? `${i.id}:${i.entries.length}`
        : i.kind === 'files'
          ? `${i.id}:${i.paths.length}`
          : i.kind === 'quickTask'
            ? `${i.id}:${i.running}:${i.status ?? ''}:${i.files.length}:${!!i.promptReply}:${!!i.relayReply}`
            : `${i.id}:${i.atMs}`,
    ),
    state.step,
    inputKey,
  ])
  const { threadRef, following, unread, jump, onScroll } = useChatFollow(
    key,
    JSON.stringify([simple?.startedMs, simple?.clearBoundary?.atMs, simple?.coordinationHandoff]),
    replies,
    contentKey + terminal,
  )
  useEffect(() => {
    if (!revealed) return
    const blocks = threadRef.current?.querySelectorAll<HTMLElement>('[data-session]')
    const block = [...(blocks ?? [])].filter((el) => el.dataset.session === revealed?.sid).at(-1)
    if (block) {
      const section = block.closest<HTMLDetailsElement>('details.simple-section')
      if (section) section.open = true
      block.scrollIntoView({ block: 'nearest' })
      useStore.getState().setRevealed(null)
    }
  }, [revealed, key, contentKey, threadRef])
  return (
    <>
      <div className="simple-thread" ref={threadRef} onScroll={onScroll}>
        {!items.length && (
          <p className="simple-narration">
            Describe what you want to build or change. Your lead starts with your first message.
          </p>
        )}
        {grouped.map((section, sectionIndex) => {
          const content = section.items.map((item) => {
            if (item.kind === 'agent') {
              const saved = item.id.startsWith(SAVED_ITEM_PREFIX)
              const latest =
                !saved &&
                !items
                  .slice(items.indexOf(item) + 1)
                  .some((i) => i.kind === 'agent' && i.sessionId === item.sessionId)
              return (
                <SimpleAgent
                  key={item.id}
                  record={item.record}
                  sessionId={item.sessionId}
                  entries={item.entries}
                  latest={latest}
                  working={!saved && (busyAgent ?? state.busyAgent?.id) === item.sessionId}
                  openFile={(file) => openDiff(file)}
                />
              )
            }
            if (item.kind === 'files') {
              return <ChatFiles key={item.id} paths={item.paths} />
            }
            if (item.kind === 'quickTask') {
              return <QuickTaskGroup key={item.id} item={item} />
            }
            // Chat shows no stage cards; the lead reports plans, reviews and merges.
            return null
          })
          return sectionIndex === grouped.length - 1 ? (
            <div key={section.id}>{content}</div>
          ) : (
            <details className="simple-section" key={section.id}>
              <summary>
                {[
                  section.title,
                  section.summary,
                  new Date(section.atMs).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  }),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </summary>
              {content}
            </details>
          )
        })}
        {questions.map((request) => {
          const record = askers.find((r) => r.id === request.sessionId)
          if (!record) return null
          const label = questionLabel?.(record)
          return (
            <div key={`${request.sessionId}:${request.generation}:${request.sinceMs}`}>
              {label && <span className="chat-worktree-chip">{label}</span>}
              <ChatQuestion record={record} request={request} />
            </div>
          )
        })}
        {failure && <WorkFeedback error={failure} />}
      </div>
      {!following && (
        <div className="simple-jump">
          <button onClick={jump}>
            Jump to latest
            {unread > 0 ? ` (${unread} new ${unread === 1 ? 'reply' : 'replies'})` : ''}
          </button>
        </div>
      )}
    </>
  )
}

function QuickTaskGroup({ item }: { item: Extract<TimelineItem, { kind: 'quickTask' }> }) {
  const [open, setOpen] = useState(item.running || !!item.failed)
  const userToggled = useRef(false)
  const prevRunning = useRef(item.running)
  useEffect(() => {
    if (prevRunning.current && !item.running && !item.failed && !userToggled.current) {
      setOpen(false)
    } else if (!prevRunning.current && item.running && !userToggled.current) {
      setOpen(true)
    }
    prevRunning.current = item.running
  }, [item.running, item.failed])

  const filesSummary = summarizeOutputPaths(item.files)
  const detail = item.running
    ? (item.status ?? 'Running…')
    : item.failed
      ? 'Failed'
      : filesSummary || 'Done'

  const openTaskTerminal = () => {
    if (!item.taskSessionId) return
    const s = useStore.getState()
    pinChatTerminal(
      simpleKey(s.project?.id, LEAD_HOME_TASK),
      item.taskSessionId,
      s.sessions[item.taskSessionId]?.generation,
    )
  }

  return (
    <details
      className="quick-task-group"
      data-running={item.running || undefined}
      data-failed={!!item.failed || undefined}
      open={open}
      onToggle={(e) => {
        const next = e.currentTarget.open
        if (next !== open) {
          userToggled.current = true
          setOpen(next)
        }
      }}
    >
      <summary className="quick-task-summary">
        <span className="quick-task-badge">Quick task</span>
        <span className="quick-task-title">{item.title}</span>
        <span className="quick-task-detail">· {detail}</span>
        {!open && item.files.length > 0 && <ChatFileThumbnails paths={item.files} />}
      </summary>
      <div className="quick-task-body">
        {item.prompt && (
          <div className="simple-prompt" data-chat-entry={item.prompt.id}>
            <strong>You</strong>
            <MessageMeta atMs={item.prompt.atMs} text={item.prompt.text} />
            <pre>{stripQuickPrefix(item.prompt.text) || item.prompt.text}</pre>
          </div>
        )}
        {item.promptReply && (
          <div className="simple-reply" data-chat-entry={chatReplyId(item.promptReply)}>
            <MessageMeta atMs={item.promptReply.atMs} text={item.promptReply.text} />
            <Markdown text={item.promptReply.text} />
          </div>
        )}
        {item.running && (
          <div className="quick-task-status health-working" role="status">
            <span className="status-dot" aria-hidden />
            <span>{item.status ?? 'Running quick task…'}</span>
            {item.taskSessionId && (
              <button type="button" onClick={openTaskTerminal}>
                Terminal
              </button>
            )}
          </div>
        )}
        {item.failed && (
          <div className="quick-task-failed" role="alert">
            <span>{item.failed}</span>
            {item.taskSessionId && (
              <button type="button" onClick={openTaskTerminal}>
                Terminal
              </button>
            )}
          </div>
        )}
        {item.files.length > 0 && <ChatFiles paths={item.files} />}
        {item.relayReply && (
          <div className="simple-reply" data-chat-entry={chatReplyId(item.relayReply)}>
            <MessageMeta atMs={item.relayReply.atMs} text={item.relayReply.text} />
            <Markdown text={item.relayReply.text} />
          </div>
        )}
      </div>
    </details>
  )
}
