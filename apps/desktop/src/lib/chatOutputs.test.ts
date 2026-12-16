import { expect, test } from 'vitest'
import {
  formatFileSize,
  groupOutputFiles,
  outputKindByExtension,
  stepMediaIndex,
  summarizeOutputPaths,
  truncateOutputText,
} from './chatOutputs'
import type { ChatOutputFile } from '../types'

test('detects chat output kinds by extension', () => {
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'PNG']) {
    expect(outputKindByExtension(`/tmp/shot.${ext}`)).toBe('image')
  }
  for (const ext of ['mp4', 'mov', 'm4v', 'webm', 'MOV']) {
    expect(outputKindByExtension(`/tmp/clip.${ext}`)).toBe('video')
  }
  expect(outputKindByExtension('/tmp/onboarding.pdf')).toBe('pdf')
  for (const ext of ['txt', 'md', 'markdown', 'csv', 'json', 'log']) {
    expect(outputKindByExtension(`/tmp/data.${ext}`)).toBe('text')
  }
  for (const ext of ['xlsx', 'docx', 'pptx', 'zip', 'bin']) {
    expect(outputKindByExtension(`/tmp/export.${ext}`)).toBe('other')
  }
  expect(outputKindByExtension('/tmp/README')).toBe('other')
})

test('formats file sizes and summarizes output paths', () => {
  expect(formatFileSize(512)).toBe('512 B')
  expect(formatFileSize(1536)).toBe('1.5 KB')
  expect(formatFileSize(2 * 1024 * 1024)).toBe('2.0 MB')
  expect(summarizeOutputPaths([])).toBe('')
  expect(summarizeOutputPaths(['/a/home.png'])).toBe('1 image')
  expect(summarizeOutputPaths(['/a/1.png', '/a/2.webp', '/a/demo.mp4'])).toBe('2 images, 1 video')
  expect(summarizeOutputPaths(['/a/report.pdf', '/a/foods.xlsx'])).toBe('1 PDF, 1 file')
})

test('truncates long output text without trailing-newline off-by-one, broken surrogates, or unclosed fences', () => {
  const exact40 = 'line\n'.repeat(40)
  expect(truncateOutputText(exact40)).toEqual({ text: exact40, truncated: false })

  const fortyOne = 'line\n'.repeat(41)
  const cutLines = truncateOutputText(fortyOne)
  expect(cutLines.truncated).toBe(true)
  expect(cutLines.text.split('\n')).toHaveLength(40)

  // Emoji (surrogate pair) straddling the character limit must not produce a lone surrogate.
  const emoji = 'a'.repeat(9) + '🚀' + 'b'.repeat(5)
  const cutEmoji = truncateOutputText(emoji, { maxChars: 10 })
  expect(cutEmoji).toEqual({ text: 'a'.repeat(9), truncated: true })

  // Truncating inside a Markdown fenced code block closes the fence cleanly.
  const md = [
    '# Code',
    '```ts',
    ...Array.from({ length: 45 }, (_, i) => `const n${i} = ${i}`),
    '```',
  ].join('\n')
  const cutMd = truncateOutputText(md, { markdown: true })
  expect(cutMd.truncated).toBe(true)
  expect(cutMd.text.endsWith('\n```')).toBe(true)

  // If the opening fence itself lands on the last truncated line, drop it instead of emitting an empty block.
  const trailingFence = [
    ...Array.from({ length: 39 }, (_, i) => `line ${i}`),
    '```ts',
    'code',
    '```',
  ].join('\n')
  const cutTrailing = truncateOutputText(trailingFence, { markdown: true })
  expect(cutTrailing.truncated).toBe(true)
  expect(cutTrailing.text).not.toContain('```')
})

test('groups consecutive available media outputs into bundles and steps media indices with arrow keys', () => {
  const file = (name: string, kind: ChatOutputFile['kind'], exists = true): ChatOutputFile => ({
    name,
    path: `/tmp/${name}`,
    extension: name.split('.').pop() ?? '',
    exists,
    size: 10,
    kind,
  })
  const groups = groupOutputFiles([
    file('notes.md', 'text'),
    file('a.png', 'image'),
    file('b.mov', 'video'),
    file('c.pdf', 'pdf'),
    file('gone.png', 'image', false),
    file('solo.png', 'image'),
  ])
  expect(
    groups.map((g) => (g.kind === 'media' ? g.files.map((f) => f.name) : g.file.name)),
  ).toEqual(['notes.md', ['a.png', 'b.mov', 'c.pdf'], 'gone.png', 'solo.png'])

  expect(stepMediaIndex(0, 3, 'ArrowRight')).toBe(1)
  expect(stepMediaIndex(2, 3, 'ArrowRight')).toBe(2)
  expect(stepMediaIndex(2, 3, 'ArrowLeft')).toBe(1)
  expect(stepMediaIndex(0, 3, 'ArrowLeft')).toBe(0)
  expect(stepMediaIndex(1, 3, 'Home')).toBe(0)
  expect(stepMediaIndex(1, 3, 'End')).toBe(2)
  expect(stepMediaIndex(0, 3, 'Enter')).toBeUndefined()
  expect(stepMediaIndex(0, 1, 'ArrowRight')).toBeUndefined()
})
