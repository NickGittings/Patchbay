import { convertFileSrc } from '@tauri-apps/api/core'
import { useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { useStore } from '../store'
import type { ChatOutputFile } from '../types'
import {
  chatOutputFiles,
  fileExtension,
  formatFileSize,
  groupOutputFiles,
  isPreviewableMedia,
  openOutputFile,
  outputKindByExtension,
  quickLookOutput,
  revealOutputFile,
  stepMediaIndex,
  summarizeOutputPaths,
  truncateOutputText,
} from '../lib/chatOutputs'
import { isMac } from '../lib/platform'
import { ChatMediaContext, type ChatMediaItem } from './chatMediaContext'
import Dialog from './Dialog'
import Markdown from './findings/Markdown'
import MessageMeta from './MessageMeta'

function assetUrl(file: ChatOutputFile) {
  return convertFileSrc(file.assetPath ?? file.path)
}

/** Shared hook to stat output paths and allow them on Tauri's asset protocol scope. */
function useOutputFiles(paths: readonly string[]) {
  const projectId = useStore((s) => s.project?.id)
  const key = JSON.stringify([projectId ?? '', [...new Set(paths)]])
  const [state, setState] = useState<{ key: string; files: ChatOutputFile[] }>({
    key: '',
    files: [],
  })
  useEffect(() => {
    const [pid, list] = JSON.parse(key) as [string, string[]]
    if (!pid || !list.length) return
    let active = true
    void chatOutputFiles(pid, list)
      .then((files) => {
        if (active) setState({ key, files })
      })
      .catch(() => {
        if (active)
          setState({
            key,
            files: list.map((path) => ({
              path,
              name: path.split(/[/\\]/).pop() ?? path,
              extension: fileExtension(path),
              exists: false,
              size: null,
              kind: outputKindByExtension(path),
            })),
          })
      })
    return () => {
      active = false
    }
  }, [key])
  return state.key === key ? state.files : []
}

function useFileActions() {
  const [copiedPath, setCopiedPath] = useState<string>()
  const [actionError, setActionError] = useState<{ path: string; message: string }>()

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      setCopiedPath(path)
      setActionError(undefined)
      setTimeout(() => setCopiedPath((cur) => (cur === path ? undefined : cur)), 1500)
    } catch (e) {
      setActionError({ path, message: `Couldn’t copy path: ${String(e)}` })
    }
  }

  const runAction = (path: string, work: Promise<unknown>) => {
    setActionError(undefined)
    void work.catch((e: unknown) => setActionError({ path, message: String(e) }))
  }

  const actions = (file: ChatOutputFile) => (
    <>
      {file.exists && (
        <>
          <button type="button" onClick={() => runAction(file.path, openOutputFile(file.path))}>
            Open
          </button>
          {isMac && (
            <button type="button" onClick={() => runAction(file.path, quickLookOutput(file.path))}>
              Quick Look
            </button>
          )}
          <button type="button" onClick={() => runAction(file.path, revealOutputFile(file.path))}>
            {isMac ? 'Reveal in Finder' : 'Reveal'}
          </button>
        </>
      )}
      <button type="button" onClick={() => void copyPath(file.path)}>
        {copiedPath === file.path ? 'Copied' : 'Copy path'}
      </button>
    </>
  )

  return { actions, runAction, actionError }
}

function ChatMediaLightbox({
  media,
  activeKey,
  onSelect,
}: {
  media: readonly ChatMediaItem[]
  activeKey: string | undefined
  onSelect: (key: string | undefined) => void
}) {
  const { actions, actionError } = useFileActions()
  const index = activeKey ? media.findIndex((item) => item.key === activeKey) : -1
  const current = index >= 0 ? media[index] : undefined
  const total = media.length

  useEffect(() => {
    if (index < 0 || total <= 1) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      const target = e.target
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      )
        return
      // Let a focused <video> keep arrow/Home/End keys for playback seeking.
      if (target instanceof HTMLVideoElement) return
      const next = stepMediaIndex(index, total, e.key)
      if (next === undefined) return
      e.preventDefault()
      e.stopPropagation()
      if (next !== index) onSelect(media[next].key)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [index, total, media, onSelect])

  if (!current) return null
  const atStart = index === 0
  const atEnd = index === total - 1
  const step = (delta: number) => {
    const next = index + delta
    if (next >= 0 && next < total) onSelect(media[next].key)
  }

  return (
    <Dialog
      title={current.file.name}
      subtitle={total > 1 ? `${index + 1} of ${total}` : undefined}
      className="chat-file-lightbox"
      onClose={() => onSelect(undefined)}
      footer={
        <>
          {actions(current.file)}
          <button type="button" className="primary" onClick={() => onSelect(undefined)}>
            Close
          </button>
        </>
      }
    >
      <div className="chat-file-lightbox-stage">
        {total > 1 && (
          <button
            type="button"
            className="chat-file-lightbox-nav chat-file-lightbox-prev"
            aria-label="Previous media"
            aria-disabled={atStart || undefined}
            title="Previous (←)"
            onClick={() => !atStart && step(-1)}
          >
            ‹
          </button>
        )}
        <div className="chat-file-lightbox-media">
          {current.file.kind === 'image' ? (
            <img
              className="chat-file-lightbox-image"
              src={assetUrl(current.file)}
              alt={current.file.name}
            />
          ) : current.file.kind === 'video' ? (
            <video
              key={current.key}
              className="chat-file-lightbox-video"
              src={`${assetUrl(current.file)}#t=0.001`}
              controls
              preload="metadata"
              aria-label={current.file.name}
            />
          ) : current.file.kind === 'pdf' ? (
            <iframe
              key={current.key}
              className="chat-file-lightbox-pdf"
              src={assetUrl(current.file)}
              title={current.file.name}
            />
          ) : null}
        </div>
        {total > 1 && (
          <button
            type="button"
            className="chat-file-lightbox-nav chat-file-lightbox-next"
            aria-label="Next media"
            aria-disabled={atEnd || undefined}
            title="Next (→)"
            onClick={() => !atEnd && step(1)}
          >
            ›
          </button>
        )}
      </div>
      {actionError?.path === current.file.path && (
        <p className="chat-file-error" role="alert">
          {actionError.message}
        </p>
      )}
    </Dialog>
  )
}

/** Shares previewable media across a chat timeline so arrow keys navigate every media item in order. */
export function ChatMediaProvider({
  order,
  children,
}: {
  order: readonly string[]
  children: ReactNode
}) {
  const [groups, setGroups] = useState<Record<string, ChatOutputFile[]>>({})
  const [activeKey, setActiveKey] = useState<string>()

  const register = useCallback((groupId: string, files: ChatOutputFile[]) => {
    setGroups((prev) => {
      const existing = prev[groupId]
      if (!files.length) {
        if (!existing) return prev
        const next = { ...prev }
        delete next[groupId]
        return next
      }
      if (
        existing &&
        existing.length === files.length &&
        existing.every(
          (f, i) =>
            f.path === files[i].path &&
            f.assetPath === files[i].assetPath &&
            f.kind === files[i].kind &&
            f.exists === files[i].exists,
        )
      )
        return prev
      return { ...prev, [groupId]: files }
    })
  }, [])

  const open = useCallback((key: string) => setActiveKey(key), [])
  const value = useMemo(() => ({ register, open }), [register, open])

  const media = useMemo<ChatMediaItem[]>(() => {
    const items: ChatMediaItem[] = []
    const seen = new Set<string>()
    for (const id of order) {
      seen.add(id)
      for (const file of groups[id] ?? []) items.push({ key: `${id}:${file.path}`, file })
    }
    for (const [id, files] of Object.entries(groups)) {
      if (seen.has(id)) continue
      for (const file of files) items.push({ key: `${id}:${file.path}`, file })
    }
    return items
  }, [order, groups])

  return (
    <ChatMediaContext.Provider value={value}>
      {children}
      <ChatMediaLightbox media={media} activeKey={activeKey} onSelect={setActiveKey} />
    </ChatMediaContext.Provider>
  )
}

function OutputText({ text, extension }: { text: string; extension: string }) {
  const [full, setFull] = useState(false)
  const isMarkdown = extension === 'md' || extension === 'markdown'
  const { text: preview, truncated } = truncateOutputText(text, { markdown: isMarkdown })
  const visible = truncated && !full ? preview : text
  return (
    <>
      {isMarkdown ? (
        <Markdown text={visible} />
      ) : extension === 'txt' ? (
        <div className="chat-file-prose">{visible}</div>
      ) : (
        <pre className="chat-file-data">{visible}</pre>
      )}
      {truncated && (
        <button
          type="button"
          className="message-meta-action chat-file-expand"
          aria-expanded={full}
          onClick={() => setFull(!full)}
        >
          {full ? 'Show less' : 'Show full file'}
        </button>
      )}
    </>
  )
}

type OutputProps = { atMs: number; summary?: string; entryId?: string }

export default function ChatFiles({ paths, ...props }: OutputProps & { paths: readonly string[] }) {
  const files = useOutputFiles(paths)
  // A text-only result has no paths to wait for.
  const ready = files.length || (!paths.length && props.summary?.trim())
  return ready ? <TaskResponse files={files} {...props} /> : null
}

export function TaskResponse({
  files,
  atMs,
  summary,
  entryId,
}: OutputProps & { files: ChatOutputFile[] }) {
  const fallbackId = useId()
  const groupId = entryId ?? fallbackId
  const mediaContext = useContext(ChatMediaContext)
  const [localExpandedKey, setLocalExpandedKey] = useState<string>()
  const { actions, runAction, actionError } = useFileActions()

  const previewableMedia = useMemo(() => files.filter(isPreviewableMedia), [files])
  const localMedia = useMemo<ChatMediaItem[]>(
    () => previewableMedia.map((file) => ({ key: `${groupId}:${file.path}`, file })),
    [groupId, previewableMedia],
  )
  const groups = useMemo(() => groupOutputFiles(files), [files])

  useEffect(() => {
    if (!mediaContext) return
    mediaContext.register(groupId, previewableMedia)
    return () => mediaContext.register(groupId, [])
  }, [mediaContext, groupId, previewableMedia])

  const openMedia = (file: ChatOutputFile) => {
    const key = `${groupId}:${file.path}`
    if (mediaContext) mediaContext.open(key)
    else setLocalExpandedKey(key)
  }

  const intro = files.some((file) => file.preview?.trim() === summary?.trim())
    ? undefined
    : summary?.trim()
  const message = [intro, ...files.map((file) => file.preview || file.name)]
    .filter(Boolean)
    .join('\n\n')

  const renderMedia = (file: ChatOutputFile) => {
    const src = assetUrl(file)
    if (file.kind === 'image') {
      return (
        <button
          type="button"
          className="chat-file-image-trigger"
          title={`View ${file.name}`}
          onClick={() => openMedia(file)}
        >
          <img className="chat-file-image" src={src} alt={file.name} />
        </button>
      )
    }
    if (file.kind === 'video') {
      return (
        <div className="chat-file-media-wrap">
          <video
            className="chat-file-video"
            // WebKit paints no poster frame for preload="metadata" until a time fragment asks for one.
            src={`${src}#t=0.001`}
            controls
            preload="metadata"
            aria-label={file.name}
          />
          <button type="button" className="chat-file-media-expand" onClick={() => openMedia(file)}>
            Larger preview
          </button>
        </div>
      )
    }
    return (
      <div className="chat-file-media-wrap">
        <iframe
          className="chat-file-pdf"
          src={`${src}#page=1&toolbar=0&navpanes=0`}
          title={file.name}
        />
        <button type="button" className="chat-file-media-expand" onClick={() => openMedia(file)}>
          Larger preview
        </button>
      </div>
    )
  }

  const renderOptions = (file: ChatOutputFile, inline: boolean) => (
    <details className="chat-file-options">
      <summary aria-label={`File actions for ${file.name}`} title={file.path}>
        {inline && file.name} {formatFileSize(file.size)} ⋯
      </summary>
      <div className="chat-file-actions">{actions(file)}</div>
    </details>
  )

  return (
    <div
      className="simple-reply chat-files"
      data-chat-entry={entryId}
      role="group"
      aria-label="Task response"
    >
      {intro && <Markdown text={intro} />}
      {groups.map((group) => {
        if (group.kind === 'media') {
          const bundle = group.files
          const bundleSummary = summarizeOutputPaths(bundle.map((f) => f.path))
          return (
            <div
              key={`bundle:${bundle.map((f) => f.path).join('|')}`}
              className="chat-output chat-media-bundle"
              role="group"
              aria-label={`Media bundle (${bundle.length} items)`}
              onKeyDown={(e) => {
                if (
                  e.defaultPrevented ||
                  e.nativeEvent.isComposing ||
                  e.nativeEvent.keyCode === 229 ||
                  e.metaKey ||
                  e.ctrlKey ||
                  e.altKey ||
                  e.shiftKey
                )
                  return
                const target = e.target
                if (target instanceof HTMLVideoElement) return
                const tile =
                  target instanceof HTMLElement
                    ? target.closest<HTMLElement>('[data-media-tile]')
                    : null
                if (!tile) return
                const idx = Number(tile.dataset.mediaTile)
                const next = stepMediaIndex(idx, bundle.length, e.key)
                if (next === undefined) return
                e.preventDefault()
                if (next === idx) return
                const tiles = e.currentTarget.querySelectorAll<HTMLElement>('[data-media-tile]')
                const focusTarget = tiles[next]?.querySelector<HTMLElement>(
                  '.chat-file-image-trigger, .chat-file-media-expand, video, button',
                )
                focusTarget?.focus()
                tiles[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
              }}
            >
              <div className="chat-media-bundle-header">
                <span>{bundleSummary}</span>
                <span className="chat-media-bundle-hint">← → to browse</span>
              </div>
              <div className="chat-media-grid">
                {bundle.map((file, idx) => (
                  <div key={file.path} className="chat-media-tile" data-media-tile={idx}>
                    {renderMedia(file)}
                    {renderOptions(file, true)}
                  </div>
                ))}
              </div>
            </div>
          )
        }
        const { file } = group
        const inline =
          file.exists && (isPreviewableMedia(file) || (file.kind === 'text' && !!file.preview))
        return (
          <div key={file.path} className="chat-output">
            {!file.exists ? (
              <span className="chat-file-missing-note">{file.name} · File unavailable</span>
            ) : isPreviewableMedia(file) ? (
              renderMedia(file)
            ) : file.kind === 'text' && file.preview ? (
              <OutputText text={file.preview} extension={file.extension} />
            ) : (
              <button
                type="button"
                className="chat-file-link"
                title={file.path}
                onClick={() => runAction(file.path, openOutputFile(file.path))}
              >
                {file.name}
              </button>
            )}
            {renderOptions(file, inline)}
          </div>
        )
      })}
      <MessageMeta atMs={atMs} text={message} />
      {actionError && (
        <p className="chat-file-error" role="alert">
          {actionError.message}
        </p>
      )}
      {!mediaContext && (
        <ChatMediaLightbox
          media={localMedia}
          activeKey={localExpandedKey}
          onSelect={setLocalExpandedKey}
        />
      )}
    </div>
  )
}
