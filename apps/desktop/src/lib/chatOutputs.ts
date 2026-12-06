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
  if (['txt', 'md', 'csv', 'json', 'log'].includes(ext)) return 'text'
  return 'other'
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
