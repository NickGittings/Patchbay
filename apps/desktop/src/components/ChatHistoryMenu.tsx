import { useContext, useEffect, useState } from 'react'
import Dialog from './Dialog'
import { MenuItem, MenuRow, MenuSeparator, MenuSideButton } from './Menu'
import Popover from './Popover'
import { CloseMenu, MenuOpens } from './menuContext'
import {
  chatTitle,
  deleteChat,
  loadChats,
  renameChat,
  useChatHistory,
  type SavedChat,
} from '../lib/chatHistory'
import { ago } from '../lib/review'
import { useClockNow } from '../lib/clock'
import { isMac } from '../lib/platform'
import type { SimpleEntry } from '../lib/simple'

/**
 * Chat history: the project's saved conversations, newest first, with the open one checked.
 * Opening another saves this one and resumes the other's lead conversation; New chat saves this
 * one and starts a fresh lead conversation. Includes a type-to-filter quick switcher opened with
 * Cmd/Ctrl+K and unread badges for background quick-task results.
 */
export default function ChatHistoryMenu({
  projectId,
  activeId,
  current,
  blocked,
  openRequest = 0,
  newChat,
  open,
}: {
  projectId: string
  /** The open conversation's chat id, if it has one yet. */
  activeId: string | undefined
  /** The open conversation's messages since its last save. */
  current: () => SimpleEntry[]
  /** Why the chat can't change now, if it can't. */
  blocked: string | undefined
  /** Incremented by Cmd/Ctrl+K to open the menu focused on the filter input. */
  openRequest?: number
  newChat: () => void
  open: (chat: SavedChat) => void
}) {
  const chats = useChatHistory((s) => s.chats[projectId])
  const error = useChatHistory((s) => s.errors[projectId])
  const [editing, setEditing] = useState<{ chat: SavedChat; title: string }>()
  const [removing, setRemoving] = useState<SavedChat>()
  const [failure, setFailure] = useState<string>()
  useEffect(() => {
    if (projectId) void loadChats(projectId).catch(() => {})
  }, [projectId])
  const saved = chats?.find((c) => c.id === activeId)
  const live = current()
  const now = useClockNow()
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
  const others = (chats ?? [])
    .filter((c) => c.id !== activeId)
    .toSorted((a, b) => b.updatedMs - a.updatedMs)
  const totalUnread = others.reduce((sum, c) => sum + (c.unread?.count ?? 0), 0)
  const attempt = (work: Promise<unknown>) =>
    work.then(
      () => setFailure(undefined),
      (e: unknown) => setFailure(String(e)),
    )
  const shortcut = isMac ? '⌘K' : 'Ctrl+K'
  return (
    <>
      <Popover
        role="menu"
        openRequest={openRequest}
        label={
          <span className="chat-history-trigger-label">
            History
            {totalUnread > 0 && <span className="chat-history-dot" aria-hidden />}
          </span>
        }
        title={`Chat history (${shortcut})`}
        triggerLabel={totalUnread > 0 ? `Chat history (${totalUnread} unread)` : 'Chat history'}
        align="right"
        portal
        listClassName="chat-history-list"
        initialFocus={(list) => list.querySelector<HTMLElement>('.chat-history-filter') ?? list}
      >
        <ChatHistoryBody
          active={active}
          saved={saved}
          others={others}
          now={now}
          blocked={blocked}
          shortcut={shortcut}
          failure={failure ?? error}
          newChat={newChat}
          open={open}
          onRename={(chat) => setEditing({ chat, title: chat.title ?? chatTitle(chat) })}
          onRemove={(chat) => setRemoving(chat)}
        />
      </Popover>
      {editing && (
        <Dialog
          title="Rename chat"
          className="centered confirm-dialog"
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
          className="centered confirm-dialog"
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
    </>
  )
}

function ChatHistoryBody({
  active,
  saved,
  others,
  now,
  blocked,
  shortcut,
  failure,
  newChat,
  open,
  onRename,
  onRemove,
}: {
  active: SavedChat | undefined
  saved: SavedChat | undefined
  others: SavedChat[]
  now: number
  blocked: string | undefined
  shortcut: string
  failure: string | undefined
  newChat: () => void
  open: (chat: SavedChat) => void
  onRename: (chat: SavedChat) => void
  onRemove: (chat: SavedChat) => void
}) {
  const close = useContext(CloseMenu)
  const opens = useContext(MenuOpens)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [prevOpens, setPrevOpens] = useState(opens)
  if (prevOpens !== opens) {
    setPrevOpens(opens)
    setQuery('')
    setSelectedIndex(0)
  }

  const needle = query.trim().toLowerCase()
  const matches = (chat: SavedChat) => !needle || chatTitle(chat).toLowerCase().includes(needle)
  const filteredActive = active && matches(active) ? active : undefined
  const filteredOthers = others.filter(matches)

  // All entries navigable via keyboard arrows in the switcher.
  type Choice = { kind: 'new' } | { kind: 'chat'; chat: SavedChat; current: boolean }
  const choices: Choice[] = [
    ...(!needle ? [{ kind: 'new' as const }] : []),
    ...(filteredActive ? [{ kind: 'chat' as const, chat: filteredActive, current: true }] : []),
    ...filteredOthers.map((chat) => ({ kind: 'chat' as const, chat, current: false })),
  ]
  const clampedIndex = choices.length ? Math.min(selectedIndex, choices.length - 1) : -1

  const activate = (choice: Choice | undefined) => {
    if (!choice) return
    if (choice.kind === 'new') {
      if (blocked) return
      close()
      newChat()
      return
    }
    if (choice.current) {
      close()
      return
    }
    if (blocked) return
    close()
    open(choice.chat)
  }

  const row = (chat: SavedChat, isCurrent: boolean, index: number) => {
    const highlighted = index === clampedIndex
    const unreadCount = !isCurrent ? (chat.unread?.count ?? 0) : 0
    return (
      <MenuRow key={chat.id || 'current'}>
        <MenuItem
          radio
          checked={isCurrent}
          className={`menu-item chat-history-item${highlighted ? ' selected' : ''}`}
          disabled={!isCurrent && !!blocked}
          title={
            !isCurrent && blocked
              ? blocked
              : `${new Date(chat.updatedMs).toLocaleString()}${chat.lead ? ` · ${chat.lead.presetName}` : ''}`
          }
          onMouseEnter={() => setSelectedIndex(index)}
          onClick={() => {
            if (!isCurrent) open(chat)
          }}
        >
          <span className="chat-history-title">{chatTitle(chat)}</span>
          {unreadCount > 0 && (
            <span
              className="chat-history-unread"
              aria-label={`${unreadCount} unread`}
              title={`${unreadCount} unread task ${unreadCount === 1 ? 'result' : 'results'}`}
            >
              {unreadCount}
            </span>
          )}
          <span className="menu-shortcut">{ago(chat.updatedMs, now)}</span>
        </MenuItem>
        {(saved?.id === chat.id || !isCurrent) && (
          <MenuSideButton
            title="Rename"
            aria-label={`Rename ${chatTitle(chat)}`}
            onClick={() => onRename(chat)}
          >
            ✎
          </MenuSideButton>
        )}
        {!isCurrent && (
          <MenuSideButton
            title="Delete from Chat history"
            aria-label={`Delete ${chatTitle(chat)}`}
            onClick={() => onRemove(chat)}
          >
            ×
          </MenuSideButton>
        )}
      </MenuRow>
    )
  }

  let choiceCursor = 0
  const newChoiceIndex = !needle ? choiceCursor++ : -1
  const activeChoiceIndex = filteredActive ? choiceCursor++ : -1

  return (
    <>
      <div className="chat-history-search">
        <input
          type="search"
          className="chat-history-filter"
          aria-label="Filter chats"
          placeholder={`Switch chat… (${shortcut})`}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSelectedIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              e.stopPropagation()
              if (choices.length) setSelectedIndex((i) => (i + 1) % choices.length)
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              e.stopPropagation()
              if (choices.length) setSelectedIndex((i) => (i - 1 + choices.length) % choices.length)
            } else if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              activate(choices[clampedIndex])
            }
          }}
        />
      </div>
      {!needle && (
        <>
          <MenuItem
            className={`menu-item${newChoiceIndex === clampedIndex ? ' selected' : ''}`}
            disabled={!!blocked}
            title={blocked}
            onMouseEnter={() => setSelectedIndex(newChoiceIndex)}
            onClick={newChat}
          >
            New chat
          </MenuItem>
          <MenuSeparator />
        </>
      )}
      {filteredActive && row(filteredActive, true, activeChoiceIndex)}
      {filteredOthers.map((chat) => row(chat, false, choiceCursor++))}
      {!filteredActive && !filteredOthers.length && (
        <p className="menu-note">{needle ? 'No matching chats.' : 'No saved chats yet.'}</p>
      )}
      <p className="menu-note">Worktrees, agents and their results belong to the project.</p>
      {failure && (
        <p className="menu-note" role="alert">
          {failure}
        </p>
      )}
    </>
  )
}
