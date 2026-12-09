export type DiffLine = { kind: 'same' | 'add' | 'remove'; text: string }

/** Lines beyond which a diff shows the new text whole instead of comparing (LCS is n·m). */
const MAX_CELLS = 4_000_000

/**
 * A line diff of `before` → `after`, for reviewing a proposed write. Very large inputs fall back
 * to removing every old line and adding every new one.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  // Common head and tail first, so typical edits compare only what changed.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const head = a.slice(0, start).map((text): DiffLine => ({ kind: 'same', text }))
  const tail = a.slice(endA).map((text): DiffLine => ({ kind: 'same', text }))
  const x = a.slice(start, endA)
  const y = b.slice(start, endB)
  let middle: DiffLine[]
  if (x.length * y.length > MAX_CELLS) {
    middle = [
      ...x.map((text): DiffLine => ({ kind: 'remove', text })),
      ...y.map((text): DiffLine => ({ kind: 'add', text })),
    ]
  } else {
    // lengths[i][j]: longest common subsequence of x[i..] and y[j..].
    const lengths = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1))
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lengths[i][j] =
          x[i] === y[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1])
    middle = []
    let i = 0
    let j = 0
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        middle.push({ kind: 'same', text: x[i++] })
        j++
      } else if (i < x.length && (j === y.length || lengths[i + 1][j] >= lengths[i][j + 1]))
        // Removals before additions, as in a unified diff.
        middle.push({ kind: 'remove', text: x[i++] })
      else middle.push({ kind: 'add', text: y[j++] })
    }
  }
  return [...head, ...middle, ...tail]
}
