import { useEffect, useState } from 'react'
import Dialog from './Dialog'
import Menu, { MenuItem, MenuRow, MenuSeparator, MenuSideButton } from './Menu'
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
import type { SimpleEntry } from '../lib/simple'

/**
 * Chat history: the project's saved conversations, newest first, with the open one checked.
 * Opening another saves this one and resumes the other's lead conversation; New chat saves this
 * one and starts a fresh lead conversation. Work, worktrees and sub-builders belong to the project,
 * so they carry on whichever chat is open.
 */
export default function ChatHistoryMenu({
  projectId,
  activeId,
  current,
  blocked,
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
  const attempt = (work: Promise<unknown>) =>
    work.then(
      () => setFailure(undefined),
      (e: unknown) => setFailure(String(e)),
    )
  const row = (chat: SavedChat, current: boolean) => (
    <MenuRow key={chat.id || 'current'}>
      <MenuItem
        radio
        checked={current}
        className="menu-item chat-history-item"
        disabled={!current && !!blocked}
        title={
          !current && blocked
            ? blocked
            : `${new Date(chat.updatedMs).toLocaleString()}${chat.lead ? ` · ${chat.lead.presetName}` : ''}`
        }
        onClick={() => {
          if (!current) open(chat)
        }}
      >
        <span className="chat-history-title">{chatTitle(chat)}</span>
        <span className="menu-shortcut">{ago(chat.updatedMs, now)}</span>
      </MenuItem>
      {(saved?.id === chat.id || !current) && (
        <MenuSideButton
          title="Rename"
          aria-label={`Rename ${chatTitle(chat)}`}
          onClick={() => setEditing({ chat, title: chat.title ?? chatTitle(chat) })}
        >
          ✎
        </MenuSideButton>
      )}
      {!current && (
        <MenuSideButton
          title="Delete from Chat history"
          aria-label={`Delete ${chatTitle(chat)}`}
          onClick={() => setRemoving(chat)}
        >
          ×
        </MenuSideButton>
      )}
    </MenuRow>
  )
  return (
    <>
      <Menu
        label="History"
        title="Chat history"
        triggerLabel="Chat history"
        align="right"
        portal
        listClassName="chat-history-list"
      >
        <MenuItem disabled={!!blocked} title={blocked} onClick={newChat}>
          New chat
        </MenuItem>
        <MenuSeparator />
        {active && row(active, true)}
        {others.map((chat) => row(chat, false))}
        {!active && !others.length && <p className="menu-note">No saved chats yet.</p>}
        <p className="menu-note">Worktrees, agents and their results belong to the project.</p>
        {(failure ?? error) && (
          <p className="menu-note" role="alert">
            {failure ?? error}
          </p>
        )}
      </Menu>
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
