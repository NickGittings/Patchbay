import { openUrl } from '@tauri-apps/plugin-opener'
import { terminalReferences } from './navigation'

const MAX_URL_LENGTH = 4096

/** Only explicit, valid HTTP(S) web URLs without credentials or control chars may open. */
export function webLink(value: string): string | undefined {
  if (
    !value ||
    value.length > MAX_URL_LENGTH ||
    !/^https?:\/\//i.test(value) ||
    /[\s<>]/.test(value) ||
    [...value].some((char) => char.charCodeAt(0) < 32)
  )
    return undefined
  try {
    const url = new URL(value)
    if (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname &&
      !url.username &&
      !url.password
    )
      return value
  } catch {
    // Malformed links remain ordinary text.
  }
  return undefined
}

export interface TextLinkMatch {
  start: number
  end: number
  text: string
  href: string
}

function balanceTrailing(raw: string): string {
  let out = raw
  while (out.length > 0) {
    const last = out[out.length - 1]
    if (/[.,;:!?>'"]/.test(last)) {
      out = out.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (out.match(/\(/g) ?? []).length
      const closes = (out.match(/\)/g) ?? []).length
      if (closes > opens) {
        out = out.slice(0, -1)
        continue
      }
    }
    if (last === ']') {
      const opens = (out.match(/\[/g) ?? []).length
      const closes = (out.match(/\]/g) ?? []).length
      if (closes > opens) {
        out = out.slice(0, -1)
        continue
      }
    }
    break
  }
  return out
}

/** Find bare `http://` and `https://` URLs with balanced trailing punctuation stripped. */
export function findWebUrls(text: string): TextLinkMatch[] {
  const out: TextLinkMatch[] = []
  const pattern = /https?:\/\/[^\s<>'"`]+/gi
  for (const m of text.matchAll(pattern)) {
    const start = m.index ?? 0
    const cleaned = balanceTrailing(m[0])
    const href = webLink(cleaned)
    if (!href) continue
    out.push({ start, end: start + cleaned.length, text: cleaned, href })
  }
  return out
}

export interface FileLinkMatch {
  start: number
  end: number
  text: string
}

const BARE_FILE_PATH =
  /(?:^|[\s(`'"[\]{}<>,;])((?:[A-Za-z]:[/\\]|\.{1,2}[/\\]|\/)?(?:[\w.@-]+[/\\])+[\w.@-]*\.[A-Za-z0-9]{1,10})(?=\.?(?:$|[\s)`'"[\]{}<>,;:!?]))/g

/**
 * Network addresses that otherwise read as `file:line`: `localhost`, IPv4 addresses and hostnames
 * whose ending isn't a file extension. `.dev`, `.local` and `.test` also end file names such as
 * `config.local:12`, so those need a port too large to be a likely line number.
 */
const HOST_PORT =
  /^(?:(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z\d-]+\.)+(?:ai|app|cloud|co|com|edu|gov|internal|io|net|org)):\d+|(?:[a-z\d-]+\.)+(?:dev|local|test):\d{4,5})$/

function overlaps(start: number, end: number, ranges: { start: number; end: number }[]) {
  return ranges.some((r) => start < r.end && end > r.start)
}

/**
 * Compiler locations (`path:line[:col]`, `path(line,col)`) plus unambiguous bare file paths
 * containing at least one path separator and an extension, excluding web URLs.
 */
export function findTerminalFileReferences(
  text: string,
  urlRanges: { start: number; end: number }[] = [],
): FileLinkMatch[] {
  const out: FileLinkMatch[] = []
  for (const m of terminalReferences(text)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    if (!HOST_PORT.test(m[0]) && !overlaps(start, end, urlRanges))
      out.push({ start, end, text: m[0] })
  }
  const taken = [...urlRanges, ...out]
  for (const m of text.matchAll(BARE_FILE_PATH)) {
    const raw = m[1]
    if (!raw || raw.includes('://') || /^\d+(?:[/\\]\d+)+$/.test(raw)) continue
    const offset = m[0].indexOf(raw)
    const start = (m.index ?? 0) + offset
    const end = start + raw.length
    if (overlaps(start, end, taken)) continue
    out.push({ start, end, text: raw })
    taken.push({ start, end })
  }
  return out.sort((a, b) => a.start - b.start)
}

const MARKDOWN_LOCATED_REF = /^(?:[A-Za-z]:)?[^\s:"'<>()[\]]+(?::\d+(?::\d+)?|\(\d+,\d+\))$/
const MARKDOWN_BARE_PATH =
  /^(?:[A-Za-z]:[/\\]|\.{1,2}[/\\]|\/)?(?:[\w.@-]+[/\\])+[\w.@-]*\.[A-Za-z0-9]{1,10}$/

/** Whether an inline code span looks like a project file path or `path:line` reference. */
export function isMarkdownFileRef(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.includes('://') || /\s/.test(trimmed)) return false
  if (HOST_PORT.test(trimmed)) return false
  return (
    (MARKDOWN_LOCATED_REF.test(trimmed) && /[/\\]|\.[\w-]+[:(]/.test(trimmed)) ||
    MARKDOWN_BARE_PATH.test(trimmed)
  )
}

/** Open only validated `http://` or `https://` URLs via the cross-platform OS opener. */
export async function openSafeUrl(href: string): Promise<void> {
  const safe = webLink(href)
  if (!safe) throw new Error('Only http and https links can be opened.')
  await openUrl(safe)
}
