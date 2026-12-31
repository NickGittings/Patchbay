import WorkFeedback from './WorkFeedback'
import { useEffect } from 'react'
import { useStore } from '../store'
import { useChatFollow } from '../lib/useChatFollow'
import { chatReplyId } from '../lib/chatNavigation'
import { SAVED_ITEM_PREFIX } from '../lib/chatHistory'
import { terminalStatus } from '../lib/display'
import { sections, type thread, type TimelineItem, type SimpleState } from '../lib/simple'
import type { SimpleDiff, SimpleUi } from '../lib/simpleUi'
import type { SessionRecord } from '../types'
import SimpleAgent from './SimpleAgent'
import ChatQuestion from './ChatQuestion'
import ChatFiles, { ChatMediaProvider } from './ChatFiles'
import type { chatInputRequests } from '../lib/chat'

interface TimelineProps {
  scopeKey: string
  model: ReturnType<typeof thread>
  items: TimelineItem[]
  /** Sessions that have led this conversation (rendered without non-lead pills or rules). */
  leads: ReadonlySet<string>
  /** For a question from an agent other than the lead: its role, worktree and branch. */
  questionLabel?: (record: SessionRecord) => string | undefined
  /** The conversation's agent that is working. */
  busyAgent?: string
  questions: ReturnType<typeof chatInputRequests>
  /** The sessions whose input requests Chat shows: the conversation's agents and running workers. */
  askers: SessionRecord[]
  simple: SimpleState | null | undefined
  revealed: ReturnType<typeof useStore.getState>['revealed']
  terminal: SimpleUi['terminal']
  failure?: Error
  openDiff: (file: SimpleDiff) => void
  /** Fill the composer from an empty-state example prompt. */
  onPickExample?: (prompt: string) => void
}

const EMPTY_EXAMPLES: { label: string; prompt: string }[] = [
  {
    label: 'Explain how this repository is organized',
    prompt: 'Explain how this repository is organized and where the main entry points live.',
  },
  {
    label: 'Plan a feature or bug fix',
    prompt: 'Plan ',
  },
  {
    label: 'Queue Auto runs for several tasks',
    prompt: 'Queue an Auto run for each of these, in its own worktree:\n1. ',
  },
]

export default function ChatModeTimeline({
  scopeKey: key,
  model,
  items,
  leads,
  questionLabel,
  busyAgent,
  questions,
  askers,
  simple,
  revealed,
  terminal,
  failure,
  openDiff,
  onPickExample,
}: TimelineProps) {
  const inputKey = JSON.stringify(questions)
  // A lead whose session exists but hasn't talked yet gets an entry-less block that only shows its
  // status (Idle, Starting…). Keep the empty state for those unless the agent is working, needs
  // input, or exited/crashed, or a pending question/failure needs to be shown.
  const workingId = busyAgent
  const statusOnly = items.filter(
    (i): i is Extract<TimelineItem, { kind: 'agent' }> => i.kind === 'agent' && !i.entries.length,
  )
  const statusOnlyActive = useStore((s) =>
    statusOnly.some((i) => {
      if (i.sessionId === workingId) return true
      const health = terminalStatus('agent', s.sessions[i.sessionId]).health
      return health === 'working' || health === 'fail' || health === 'input'
    }),
  )
  const empty =
    items.length === statusOnly.length && !statusOnlyActive && !questions.length && !failure
  const grouped = sections(empty ? [] : items, model.records)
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
      : item.kind === 'files'
        ? [{ id: `files:${item.taskId}`, atMs: item.atMs }]
        : [],
  )
  const contentKey = JSON.stringify([
    items.map((i) =>
      i.kind === 'agent'
        ? `${i.id}:${i.entries.length}`
        : i.kind === 'files'
          ? `${i.id}:${i.paths.length}`
          : `${i.id}:${i.atMs}`,
    ),
    inputKey,
  ])
  const { threadRef, following, unread, jump, onScroll, onReveal } = useChatFollow(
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
      onReveal()
      useStore.getState().setRevealed(null)
    }
  }, [revealed, key, contentKey, threadRef, onReveal])
  const fileOrder = items
    .filter((i): i is Extract<TimelineItem, { kind: 'files' }> => i.kind === 'files')
    .map((i) => `files:${i.taskId}`)
  return (
    <ChatMediaProvider key={key} order={fileOrder}>
      <div className="simple-conversation">
        <div className="simple-thread" ref={threadRef} onScroll={onScroll}>
          {empty && (
            <div className="chat-empty-state">
              <h2 className="chat-empty-headline">What are we building?</h2>
              <p className="chat-empty-subtitle">
                Ask a question, request a change, or queue Auto runs. Each Auto run takes a task
                through plan, build, review and merge.
              </p>
              {onPickExample && (
                <div className="chat-empty-examples">
                  {EMPTY_EXAMPLES.map((example) => (
                    <button
                      key={example.label}
                      type="button"
                      className="chat-empty-example"
                      onClick={() => onPickExample(example.prompt)}
                    >
                      <span>{example.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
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
                    working={!saved && busyAgent === item.sessionId}
                    isLead={saved || leads.has(item.sessionId)}
                    openFile={(file) => openDiff(file)}
                  />
                )
              }
              if (item.kind === 'files') {
                return (
                  <ChatFiles
                    key={item.id}
                    entryId={`files:${item.taskId}`}
                    paths={item.paths}
                    atMs={item.atMs}
                    summary={item.summary}
                  />
                )
              }
              if (item.kind === 'line')
                return (
                  <p className="chat-auto-change" key={item.id}>
                    {item.text}
                    {item.cited ? (
                      <span className="chat-action-cited"> — “{item.cited}”</span>
                    ) : null}
                  </p>
                )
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
      </div>
    </ChatMediaProvider>
  )
}
