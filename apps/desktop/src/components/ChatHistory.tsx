import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import Dialog from './Dialog'
import SimpleAgent from './SimpleAgent'
import ChatFiles, { ChatMediaProvider } from './ChatFiles'
import { useStore } from '../store'
import {
  chatTitle,
  deleteChat,
  loadChats,
  renameChat,
  savedItems,
  historyError,
  useChatHistory,
  type SavedChat,
} from '../lib/chatHistory'
import { useChatTeams } from '../lib/chatTeams'
import { ago } from '../lib/review'
import { useClockNow } from '../lib/clock'
import { isMac } from '../lib/platform'
import type { SimpleEntry } from '../lib/simple'
import type { SimpleDiff } from '../lib/simpleUi'

const SHORTCUT = isMac ? '⌘K' : 'Ctrl+K'

/** Saved chats other than the open one, newest first, and their unread task results. */
function useOtherChats(projectId: string, activeId: string | undefined) {
  const chats = useChatHistory((s) => s.chats[projectId])
  const others = (chats ?? [])
    .filter((c) => c.id !== activeId)
    .toSorted((a, b) => b.updatedMs - a.updatedMs)
  const unread = others.reduce((sum, c) => sum + (c.unread?.count ?? 0), 0)
  return { chats, others, unread }
}

/** Chat's header title button: shows the current chat's title and opens or closes History. */
export function ChatHistoryButton({
  projectId,
  activeId,
  title,
  shown,
  toggle,
}: {
  projectId: string
  activeId: string | undefined
  /** Current chat's title, shown as the button label. */
  title?: string
  shown: boolean
  toggle: () => void
}) {
  const { unread } = useOtherChats(projectId, activeId)
  useEffect(() => {
    if (projectId) void loadChats(projectId).catch(() => {})
  }, [projectId])
  const label = title || 'New chat'
  return (
    <button
      type="button"
      className={`chat-header-title${shown ? ' active' : ''}`}
      aria-pressed={shown}
      title={`Chat history (${SHORTCUT})`}
      aria-label={
        unread > 0 ? `${label} — Chat history (${unread} unread)` : `${label} — Chat history`
      }
      onClick={toggle}
    >
      <span className="chat-history-trigger-label">
        <span className="chat-header-title-text">{label}</span>
        <span className="chat-header-caret" aria-hidden>
          ▾
        </span>
        {unread > 0 && <span className="chat-history-dot" aria-hidden />}
      </span>
    </button>
  )
}

/**
 * Chat history in place of the conversation, like a maximized terminal: the project's saved
 * chats, newest first, with the open one marked. Choosing another shows its transcript
 * read-only, and Continue this chat saves the open one and resumes the other's lead
 * conversation. New chat saves the open one and starts a fresh lead conversation. Escape steps
 * back from a preview to the list, then closes History.
 */
export default function ChatHistoryPanel({
  projectId,
  activeId,
  current,
  blocked,
  focusRequest,
  preview,
  closing,
  setPreview,
  openDiff,
  newChat,
  open,
  close,
}: {
  projectId: string
  /** The open conversation's chat id, if it has one yet. */
  activeId: string | undefined
  /** The open conversation's messages since its last save. */
  current: () => SimpleEntry[]
  /** Why the chat can't change now, if it can't. */
  blocked: string | undefined
  /** Incremented by Cmd/Ctrl+K to focus the filter. */
  focusRequest: number
  /** The saved chat shown read-only, if one is. */
  preview: string | undefined
  closing?: boolean
  setPreview: (id: string | undefined) => void
  openDiff: (file: SimpleDiff) => void
  newChat: () => void
  open: (chat: SavedChat) => void
  close: () => void
}) {
  const { chats, others } = useOtherChats(projectId, activeId)
  const error = useChatHistory((s) => historyError(s.errors[projectId]))
  const [editing, setEditing] = useState<{ chat: SavedChat; title: string }>()
  const [removing, setRemoving] = useState<SavedChat>()
  const [failure, setFailure] = useState<string>()
  const now = useClockNow()
  const saved = chats?.find((c) => c.id === activeId)
  const live = current()
  const active: SavedChat | undefined =
    saved || live.length
      ? {
          id: activeId ?? '',
          title: saved?.title,
          createdMs: saved?.createdMs ?? live[0]?.atMs ?? now,
          updatedMs: live.at(-1)?.atMs ?? saved?.updatedMs ?? now,
          lead: saved?.lead,
          entries: [...(saved?.entries ?? []), ...live],
          archivedFor: [],
        }
      : undefined
  const previewed = preview ? others.find((c) => c.id === preview) : undefined
  // A previewed chat that was deleted, or became the open one, returns to the list.
  useEffect(() => {
    if (preview && chats && !previewed) setPreview(undefined)
  }, [preview, chats, previewed, setPreview])
  const attempt = (work: Promise<unknown>) =>
    work.then(
      () => setFailure(undefined),
      (e: unknown) => setFailure(String(e)),
    )
  const rename = (chat: SavedChat) => setEditing({ chat, title: chat.title ?? chatTitle(chat) })
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || editing || removing) return
    e.preventDefault()
    e.stopPropagation()
    if (previewed) setPreview(undefined)
    else close()
  }
  return (
    <section
      className="chat-history-panel"
      data-closing={closing || undefined}
      aria-label={previewed ? `Saved chat: ${chatTitle(previewed)}` : 'Chat history'}
      onKeyDown={onKeyDown}
    >
      {previewed ? (
        <ChatPreview
          projectId={projectId}
          chat={previewed}
          blocked={blocked}
          back={() => setPreview(undefined)}
          rename={() => rename(previewed)}
          remove={() => setRemoving(previewed)}
          open={() => open(previewed)}
          openDiff={openDiff}
        />
      ) : (
        <ChatList
          active={active}
          renamable={!!saved}
          others={others}
          now={now}
          blocked={blocked}
          focusRequest={focusRequest}
          newChat={newChat}
          choose={(chat, isCurrent) => (isCurrent ? close() : setPreview(chat.id))}
          close={close}
          rename={rename}
          remove={setRemoving}
        />
      )}
      {(failure ?? error) && (
        <p className="chat-history-note" role="alert">
          {failure ?? error}
        </p>
      )}
      {editing && (
        <Dialog
          title="Rename chat"
          className="confirm-dialog"
          onClose={() => setEditing(undefined)}
          footer={
            <>
              <button onClick={() => setEditing(undefined)}>Cancel</button>
              <button
                type="submit"
                form="chat-rename"
                className="primary"
                disabled={!editing.title.trim()}
              >
                Rename
              </button>
            </>
          }
        >
          <form
            id="chat-rename"
            onSubmit={(e) => {
              e.preventDefault()
              void attempt(renameChat(projectId, editing.chat.id, editing.title, activeId))
              setEditing(undefined)
            }}
          >
            <input
              autoFocus
              aria-label="Chat name"
              value={editing.title}
              maxLength={120}
              onChange={(e) => setEditing({ ...editing, title: e.target.value })}
            />
          </form>
        </Dialog>
      )}
      {removing && (
        <Dialog
          title="Delete chat"
          className="confirm-dialog"
          onClose={() => setRemoving(undefined)}
          footer={
            <>
              <button autoFocus onClick={() => setRemoving(undefined)}>
                Cancel
              </button>
              <button
                className="danger"
                onClick={() => {
                  void attempt(deleteChat(projectId, removing.id, activeId))
                  setRemoving(undefined)
                }}
              >
                Delete
              </button>
            </>
          }
        >
          <p>
            Delete “{chatTitle(removing)}” from Chat history? Its work, worktrees and the provider’s
            own conversation are kept.
          </p>
        </Dialog>
      )}
    </section>
  )
}

function ChatList({
  active,
  renamable,
  others,
  now,
  blocked,
  focusRequest,
  newChat,
  choose,
  close,
  rename,
  remove,
}: {
  active: SavedChat | undefined
  /** Whether the open chat has been saved, so it has a name to change. */
  renamable: boolean
  others: SavedChat[]
  now: number
  blocked: string | undefined
  focusRequest: number
  newChat: () => void
  choose: (chat: SavedChat, isCurrent: boolean) => void
  close: () => void
  rename: (chat: SavedChat) => void
  remove: (chat: SavedChat) => void
}) {
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const filter = useRef<HTMLInputElement>(null)
  useEffect(() => {
    filter.current?.focus()
    filter.current?.select()
  }, [focusRequest])
  const needle = query.trim().toLowerCase()
  const matches = (chat: SavedChat) => !needle || chatTitle(chat).toLowerCase().includes(needle)
  const shownActive = active && matches(active) ? active : undefined
  const shownOthers = others.filter(matches)
  const choices = [
    ...(shownActive ? [{ chat: shownActive, current: true }] : []),
    ...shownOthers.map((chat) => ({ chat, current: false })),
  ]
  const selected = choices.length ? Math.min(selectedIndex, choices.length - 1) : -1
  return (
    <>
      <header className="chat-history-header">
        <button title="Back to the chat" aria-label="Back to the chat" onClick={close}>
          ←
        </button>
        <strong>History</strong>
        <button
          className="primary"
          disabled={!!blocked}
          title={blocked}
          onClick={() => {
            newChat()
            close()
          }}
        >
          New chat
        </button>
      </header>
      <div className="chat-history-search">
        <input
          ref={filter}
          type="search"
          className="chat-history-filter"
          aria-label="Filter chats"
          placeholder={`Filter chats… (${SHORTCUT})`}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSelectedIndex(0)
          }}
          onKeyDown={(e) => {
            if (!choices.length) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setSelectedIndex((selected + 1) % choices.length)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setSelectedIndex((selected - 1 + choices.length) % choices.length)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              const choice = choices[selected]
              if (choice) choose(choice.chat, choice.current)
            }
          }}
        />
      </div>
      <ul className="chat-history-rows" aria-label="Saved chats">
        {choices.map(({ chat, current }, index) => {
          const unread = current ? 0 : (chat.unread?.count ?? 0)
          return (
            <li
              key={chat.id || 'current'}
              className={`chat-history-row${index === selected ? ' selected' : ''}`}
              aria-current={current || undefined}
              onMouseEnter={() => setSelectedIndex(index)}
            >
              <button
                className="chat-history-open"
                title={`${new Date(chat.updatedMs).toLocaleString()}${chat.lead ? ` · ${chat.lead.presetName}` : ''}`}
                onClick={() => choose(chat, current)}
              >
                <span className="chat-history-title">{chatTitle(chat)}</span>
                {current && <span className="chat-history-current">Open</span>}
                {unread > 0 && (
                  <span
                    className="chat-history-unread"
                    aria-label={`${unread} unread`}
                    title={`${unread} unread task ${unread === 1 ? 'result' : 'results'}`}
                  >
                    {unread}
                  </span>
                )}
                <span className="chat-history-when">{ago(chat.updatedMs, now)}</span>
              </button>
              {(!current || renamable) && (
                <button
                  className="chat-history-side"
                  title="Rename"
                  aria-label={`Rename ${chatTitle(chat)}`}
                  onClick={() => rename(chat)}
                >
                  ✎
                </button>
              )}
              {!current && (
                <button
                  className="chat-history-side"
                  title="Delete from Chat history"
                  aria-label={`Delete ${chatTitle(chat)}`}
                  onClick={() => remove(chat)}
                >
                  ×
                </button>
              )}
            </li>
          )
        })}
      </ul>
      {!choices.length && (
        <p className="chat-history-note">{needle ? 'No matching chats.' : 'No saved chats yet.'}</p>
      )}
      <p className="chat-history-note">
        Worktrees, agents and their results belong to the project.
      </p>
    </>
  )
}

/** A saved chat's transcript, read-only, until the user continues it. */
function ChatPreview({
  projectId,
  chat,
  blocked,
  back,
  rename,
  remove,
  open,
  openDiff,
}: {
  projectId: string
  chat: SavedChat
  blocked: string | undefined
  back: () => void
  rename: () => void
  remove: () => void
  open: () => void
  openDiff: (file: SimpleDiff) => void
}) {
  const records = useStore((s) => s.sessionRecords)
  const runs = useChatTeams((s) => s.runs[projectId])
  const items = savedItems(chat, runs)
  return (
    <>
      <header className="chat-history-header">
        <button
          autoFocus={!!blocked}
          title="Back to History"
          aria-label="Back to History"
          onClick={back}
        >
          ←
        </button>
        <strong className="chat-history-title">{chatTitle(chat)}</strong>
        <button title="Rename" aria-label={`Rename ${chatTitle(chat)}`} onClick={rename}>
          ✎
        </button>
        <button
          title="Delete from Chat history"
          aria-label={`Delete ${chatTitle(chat)}`}
          onClick={remove}
        >
          ×
        </button>
        <button
          className="primary"
          autoFocus={!blocked}
          disabled={!!blocked}
          title={blocked}
          onClick={open}
        >
          Continue this chat
        </button>
      </header>
      <ChatMediaProvider
        key={chat.id}
        order={items.filter((i) => i.kind === 'files').map((i) => i.id)}
      >
        <div className="simple-thread chat-history-transcript">
          {!items.length && <p className="simple-narration">This chat has no saved messages.</p>}
          {items.map((item) =>
            item.kind === 'agent' ? (
              <SimpleAgent
                key={item.id}
                record={records.find((r) => r.id === item.sessionId)}
                sessionId={item.sessionId}
                entries={item.entries}
                latest={false}
                working={false}
                isLead
                openFile={openDiff}
              />
            ) : item.kind === 'files' ? (
              <ChatFiles
                key={item.id}
                entryId={item.id}
                paths={item.paths}
                atMs={item.atMs}
                summary={item.summary}
              />
            ) : null,
          )}
        </div>
      </ChatMediaProvider>
    </>
  )
}
