import { hunkRange, type DiffLine, type ParsedDiff } from './diff'
import type { DiffComment, DiffSide } from '../types'

/** Match white-space: pre with eight-space tab stops, relative to the code cell. */
export function diffTextWidth(text: string, measure: (text: string) => number): number {
  if (!text.includes('\t')) return measure(text)
  const tabWidth = 8 * measure(' ')
  const parts = text.split('\t')
  let width = measure(parts[0])
  for (let i = 1; i < parts.length; i++) {
    width = (Math.floor(width / tabWidth) + 1) * tabWidth + measure(parts[i])
  }
  return width
}

export interface DiffCommentTarget {
  side: DiffSide
  line: number
  code?: string
  editing?: DiffComment
}

export type WindowedRow =
  | {
      kind: 'hunk'
      offset: number
      height: number
      label: string
      line: undefined
    }
  | {
      kind: 'line'
      offset: number
      height: number
      label: ''
      line: DiffLine
    }
  | {
      kind: 'comment'
      offset: number
      height: number
      label: ''
      line: undefined
      comment: DiffComment
    }
  | {
      kind: 'composer'
      offset: number
      height: number
      label: ''
      line: undefined
      target: DiffCommentTarget
    }

export function lineCommentTarget(line: DiffLine): { side: DiffSide; line: number } | null {
  if (line.new !== undefined) return { side: 'new', line: line.new }
  if (line.old !== undefined) return { side: 'old', line: line.old }
  return null
}

export function diffRows(
  parsed: ParsedDiff,
  comments: DiffComment[] = [],
  composer?: DiffCommentTarget | null,
): WindowedRow[] {
  const byAnchor = new Map<string, DiffComment[]>()
  for (const comment of comments) {
    const key = `${comment.side}:${comment.line}`
    const list = byAnchor.get(key)
    if (list) list.push(comment)
    else byAnchor.set(key, [comment])
  }
  let offset = 0
  const out: WindowedRow[] = []
  for (const hunk of parsed.hunks) {
    out.push({
      kind: 'hunk',
      offset,
      height: 30,
      label: `${hunkRange(hunk)} ${hunk.context}`,
      line: undefined,
    })
    offset += 30
    for (const line of hunk.lines) {
      out.push({ kind: 'line', offset, height: 19.2, label: '', line })
      offset += 19.2
      const anchors: { side: DiffSide; line: number }[] = []
      if (line.old !== undefined && line.new === undefined)
        anchors.push({ side: 'old', line: line.old })
      else {
        if (line.old !== undefined) anchors.push({ side: 'old', line: line.old })
        if (line.new !== undefined) anchors.push({ side: 'new', line: line.new })
      }
      for (const anchor of anchors) {
        const list = byAnchor.get(`${anchor.side}:${anchor.line}`)
        if (list) {
          for (const comment of list) {
            if (composer?.editing?.id === comment.id) continue
            const extraLines = Math.max(0, comment.text.split('\n').length - 1)
            const height = 56 + extraLines * 18
            out.push({ kind: 'comment', offset, height, label: '', line: undefined, comment })
            offset += height
          }
        }
        if (composer && composer.side === anchor.side && composer.line === anchor.line) {
          out.push({
            kind: 'composer',
            offset,
            height: 108,
            label: '',
            line: undefined,
            target: composer,
          })
          offset += 108
        }
      }
    }
  }
  return out
}

/** First intersecting row, found without scanning the full patch on every scroll. */
export function firstDiffRow(rows: { offset: number; height: number }[], top: number) {
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid].offset + rows[mid].height < top) low = mid + 1
    else high = mid
  }
  return Math.min(low, Math.max(0, rows.length - 1))
}
