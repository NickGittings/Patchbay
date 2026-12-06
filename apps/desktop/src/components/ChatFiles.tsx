import { convertFileSrc } from '@tauri-apps/api/core'
import { useEffect, useState } from 'react'
import { useStore } from '../store'
import type { ChatOutputFile } from '../types'
import {
  chatOutputFiles,
  fileExtension,
  formatFileSize,
  openOutputFile,
  outputKindByExtension,
  quickLookOutput,
  revealOutputFile,
} from '../lib/chatOutputs'
import { isMac } from '../lib/platform'
import Dialog from './Dialog'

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

/** Compact image thumbnails shown inside a collapsed Quick task summary row. */
export function ChatFileThumbnails({ paths }: { paths: readonly string[] }) {
  const imagePaths = paths.filter((p) => outputKindByExtension(p) === 'image').slice(0, 4)
  const files = useOutputFiles(imagePaths)
  const existing = files.filter((f) => f.exists && f.kind === 'image')
  if (!existing.length) return null
  return (
    <span className="quick-task-thumbs" aria-hidden>
      {existing.map((file) => (
        <img
          key={file.path}
          className="quick-task-thumb"
          src={assetUrl(file)}
          alt=""
          loading="lazy"
        />
      ))}
    </span>
  )
}

/** Inline previews and file action cards for structured quick-task outputs. */
export default function ChatFiles({ paths }: { paths: readonly string[] }) {
  const files = useOutputFiles(paths)
  const [expanded, setExpanded] = useState<ChatOutputFile>()
  const [copiedPath, setCopiedPath] = useState<string>()
  const [actionError, setActionError] = useState<string>()

  if (!paths.length) return null

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      setCopiedPath(path)
      setActionError(undefined)
      setTimeout(() => setCopiedPath((cur) => (cur === path ? undefined : cur)), 1500)
    } catch (e) {
      setActionError(`Couldn’t copy path: ${String(e)}`)
    }
  }

  const runAction = (work: Promise<unknown>) => {
    setActionError(undefined)
    void work.catch((e: unknown) => setActionError(String(e)))
  }

  return (
    <div className="chat-files" role="region" aria-label="Task output files">
      {files.map((file) => {
        const sizeLabel = formatFileSize(file.size)
        const src = file.exists ? assetUrl(file) : ''
        const badge = (file.extension || 'file').toUpperCase()
        return (
          <div
            key={file.path}
            className={`chat-file-card chat-file-${file.exists ? file.kind : 'missing'}`}
          >
            {!file.exists ? (
              <div className="chat-file-missing-body">
                <span className="chat-file-badge">{badge}</span>
                <div className="chat-file-meta">
                  <strong className="chat-file-name" title={file.path}>
                    {file.name}
                  </strong>
                  <span className="chat-file-missing-note">File moved or deleted</span>
                </div>
              </div>
            ) : file.kind === 'image' ? (
              <button
                type="button"
                className="chat-file-image-trigger"
                title={`View ${file.name}`}
                onClick={() => setExpanded(file)}
              >
                <img className="chat-file-image" src={src} alt={file.name} loading="lazy" />
              </button>
            ) : file.kind === 'video' ? (
              <video
                className="chat-file-video"
                src={src}
                controls
                preload="metadata"
                aria-label={file.name}
              />
            ) : file.kind === 'pdf' ? (
              <div className="chat-file-pdf-wrap">
                <iframe
                  className="chat-file-pdf"
                  src={`${src}#page=1&toolbar=0&navpanes=0`}
                  title={file.name}
                />
                <button
                  type="button"
                  className="chat-file-pdf-expand"
                  onClick={() => setExpanded(file)}
                >
                  Larger preview
                </button>
              </div>
            ) : file.kind === 'text' && file.preview !== undefined ? (
              <pre className="chat-file-text-preview">{file.preview}</pre>
            ) : (
              <div className="chat-file-other-body">
                <span className="chat-file-badge" data-ext={file.extension}>
                  {badge}
                </span>
                <div className="chat-file-meta">
                  <strong className="chat-file-name" title={file.path}>
                    {file.name}
                  </strong>
                  {sizeLabel && <span className="chat-file-size">{sizeLabel}</span>}
                </div>
              </div>
            )}

            <div className="chat-file-footer">
              {file.exists && file.kind !== 'other' && (
                <span className="chat-file-caption" title={file.path}>
                  <span className="chat-file-name">{file.name}</span>
                  {sizeLabel && <span className="chat-file-size"> · {sizeLabel}</span>}
                </span>
              )}
              <div className="chat-file-actions">
                {file.exists && (
                  <>
                    <button type="button" onClick={() => runAction(openOutputFile(file.path))}>
                      Open
                    </button>
                    {isMac && (
                      <button type="button" onClick={() => runAction(quickLookOutput(file.path))}>
                        Quick Look
                      </button>
                    )}
                    <button type="button" onClick={() => runAction(revealOutputFile(file.path))}>
                      {isMac ? 'Reveal in Finder' : 'Reveal'}
                    </button>
                  </>
                )}
                <button type="button" onClick={() => void copyPath(file.path)}>
                  {copiedPath === file.path ? 'Copied' : 'Copy path'}
                </button>
              </div>
            </div>
          </div>
        )
      })}
      {actionError && (
        <p className="chat-file-error" role="alert">
          {actionError}
        </p>
      )}
      {expanded && (
        <Dialog
          title={expanded.name}
          className="centered chat-file-lightbox"
          onClose={() => setExpanded(undefined)}
          footer={
            <>
              <button type="button" onClick={() => runAction(openOutputFile(expanded.path))}>
                Open
              </button>
              {isMac && (
                <button type="button" onClick={() => runAction(quickLookOutput(expanded.path))}>
                  Quick Look
                </button>
              )}
              <button type="button" onClick={() => runAction(revealOutputFile(expanded.path))}>
                {isMac ? 'Reveal in Finder' : 'Reveal'}
              </button>
              <button type="button" onClick={() => void copyPath(expanded.path)}>
                {copiedPath === expanded.path ? 'Copied' : 'Copy path'}
              </button>
              <button type="button" className="primary" onClick={() => setExpanded(undefined)}>
                Close
              </button>
            </>
          }
        >
          {expanded.kind === 'image' ? (
            <img
              className="chat-file-lightbox-image"
              src={assetUrl(expanded)}
              alt={expanded.name}
            />
          ) : expanded.kind === 'pdf' ? (
            <iframe
              className="chat-file-lightbox-pdf"
              src={assetUrl(expanded)}
              title={expanded.name}
            />
          ) : null}
        </Dialog>
      )}
    </div>
  )
}
