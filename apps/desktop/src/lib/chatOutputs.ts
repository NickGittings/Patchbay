import { invoke } from '@tauri-apps/api/core'
import type { ChatOutputFile, ChatOutputKind } from '../types'

/** Stat structured task output paths for a project and allow existing files on Tauri's asset protocol scope. */
export const chatOutputFiles = (projectId: string, paths: string[]) =>
  invoke<ChatOutputFile[]>('chat_output_files', { projectId, paths })

/** Preview an allowed task output file natively with macOS Quick Look. */
export const quickLookOutput = (path: string) => invoke<void>('quick_look', { path })

/** Open an allowed task output file in its default application. */
export const openOutputFile = (path: string) => invoke<void>('chat_output_open', { path })

/** Reveal an allowed task output file in Finder / the file manager. */
export const revealOutputFile = (path: string) => invoke<void>('chat_output_reveal', { path })

/** Extension of a path in lowercase without its leading dot. */
export function fileExtension(path: string): string {
  const base = path.split(/[/\\]/).pop() ?? path
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Display kind by extension (mirrors `classify_output_extension` in `src-tauri/src/lib.rs`). */
export function outputKindByExtension(pathOrExt: string): ChatOutputKind {
  const ext =
    pathOrExt.includes('.') || pathOrExt.includes('/') || pathOrExt.includes('\\')
      ? fileExtension(pathOrExt)
      : pathOrExt.toLowerCase()
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'].includes(ext)) return 'image'
  if (['mp4', 'mov', 'm4v', 'webm'].includes(ext)) return 'video'
  if (ext === 'pdf') return 'pdf'
  if (['txt', 'md', 'markdown', 'csv', 'json', 'log'].includes(ext)) return 'text'
  return 'other'
}

/** Maximum lines shown before collapsing a text task output in place. */
export const OUTPUT_TEXT_MAX_LINES = 40
/** Maximum UTF-16 code units shown before collapsing a text task output in place. */
export const OUTPUT_TEXT_MAX_CHARS = 4000

const MARKDOWN_FENCE = /^ {0,3}(`{3,}|~{3,})[^`]*$/

/**
 * Truncate long text output for inline display without counting a single trailing newline as an
 * extra line, without splitting UTF-16 surrogate pairs, and (for Markdown) without leaving an
 * unclosed code fence.
 */
export function truncateOutputText(
  text: string,
  { markdown = false, maxLines = OUTPUT_TEXT_MAX_LINES, maxChars = OUTPUT_TEXT_MAX_CHARS } = {},
): { text: string; truncated: boolean } {
  const body = text.replace(/\r?\n$/, '')
  const lines = body.split('\n')
  if (lines.length <= maxLines && body.length <= maxChars) return { text, truncated: false }
  let cut = lines.length > maxLines ? lines.slice(0, maxLines).join('\n') : body
  if (cut.length > maxChars) {
    let end = maxChars
    const code = cut.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
    cut = cut.slice(0, end)
  }
  if (markdown) {
    const cutLines = cut.split('\n')
    let open: { marker: string; line: number } | undefined
    for (let i = 0; i < cutLines.length; i++) {
      const line = cutLines[i].replace(/\r$/, '')
      if (!open) {
        const match = MARKDOWN_FENCE.exec(line)
        if (match) open = { marker: match[1], line: i }
      } else {
        const close = new RegExp(`^ {0,3}${open.marker[0]}{${open.marker.length},}\\s*$`)
        if (close.test(line)) open = undefined
      }
    }
    if (open) {
      if (open.line === cutLines.length - 1 && open.line > 0) cut = cutLines.slice(0, -1).join('\n')
      else cut = `${cut}\n${open.marker}`
    }
  }
  return { text: cut, truncated: true }
}

/** Whether a task output file can be bundled and previewed in the media lightbox. */
export function isPreviewableMedia(file: ChatOutputFile): boolean {
  return file.exists && (file.kind === 'image' || file.kind === 'video' || file.kind === 'pdf')
}

export type OutputGroup =
  { kind: 'single'; file: ChatOutputFile } | { kind: 'media'; files: ChatOutputFile[] }

/**
 * Group consecutive available media outputs (2 or more images, videos, or PDFs) into bundles
 * while preserving reported order for all files.
 */
export function groupOutputFiles(files: readonly ChatOutputFile[]): OutputGroup[] {
  const groups: OutputGroup[] = []
  let run: ChatOutputFile[] = []
  const flush = () => {
    if (run.length >= 2) groups.push({ kind: 'media', files: run })
    else if (run.length === 1) groups.push({ kind: 'single', file: run[0] })
    run = []
  }
  for (const file of files) {
    if (isPreviewableMedia(file)) run.push(file)
    else {
      flush()
      groups.push({ kind: 'single', file })
    }
  }
  flush()
  return groups
}

/** Next media index for ArrowLeft / ArrowRight / Home / End navigation, or undefined for other keys. */
export function stepMediaIndex(index: number, total: number, key: string): number | undefined {
  if (total <= 1 || index < 0 || index >= total) return undefined
  switch (key) {
    case 'ArrowLeft':
      return Math.max(0, index - 1)
    case 'ArrowRight':
      return Math.min(total - 1, index + 1)
    case 'Home':
      return 0
    case 'End':
      return total - 1
    default:
      return undefined
  }
}

/** Human-readable file size. */
export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** Concise count summary of output files, e.g. "1 image", "2 videos, 1 PDF". */
export function summarizeOutputPaths(paths: readonly string[]): string {
  if (!paths.length) return ''
  const counts: Record<ChatOutputKind, number> = {
    image: 0,
    video: 0,
    pdf: 0,
    text: 0,
    other: 0,
  }
  for (const path of paths) counts[outputKindByExtension(path)]++
  const labels: [ChatOutputKind, string, string][] = [
    ['image', 'image', 'images'],
    ['video', 'video', 'videos'],
    ['pdf', 'PDF', 'PDFs'],
    ['text', 'text file', 'text files'],
    ['other', 'file', 'files'],
  ]
  return labels
    .flatMap(([kind, one, many]) =>
      counts[kind] ? [`${counts[kind]} ${counts[kind] === 1 ? one : many}`] : [],
    )
    .join(', ')
}
