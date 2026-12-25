import { expect, test } from 'vitest'
import {
  findTerminalFileReferences,
  findWebUrls,
  isMarkdownFileRef,
  webLink,
} from './links'

test('webLink accepts only credential-free http and https URLs', () => {
  expect(webLink('https://example.com/a?b=1')).toBe('https://example.com/a?b=1')
  expect(webLink('http://localhost:3000')).toBe('http://localhost:3000')
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///tmp/a',
    'vbscript:msgbox(1)',
    'mailto:a@b.com',
    'ssh://host/path',
    'https://user:pass@example.com',
    'https://',
    'https://example.com/a b',
  ]) {
    expect(webLink(bad), bad).toBeUndefined()
  }
})

test('findWebUrls trims trailing punctuation while keeping balanced parens', () => {
  const urls = findWebUrls(
    'See (https://en.wikipedia.org/wiki/Rust_(programming_language)) and https://example.com/path.',
  )
  expect(urls.map((u) => u.href)).toEqual([
    'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    'https://example.com/path',
  ])
})

test('findTerminalFileReferences finds located and bare paths without matching URLs or ratios', () => {
  const text =
    'Open https://example.com/a/b.ts or src/App.tsx:42:3 and ./README.md and C:\\repo\\main.rs; skip CI/CD, 2026/12/25, a/b.'
  const urls = findWebUrls(text)
  const files = findTerminalFileReferences(text, urls)
  expect(files.map((f) => f.text)).toEqual([
    'src/App.tsx:42:3',
    './README.md',
    'C:\\repo\\main.rs',
  ])
})

test('isMarkdownFileRef recognizes project paths and compiler locations only', () => {
  expect(isMarkdownFileRef('apps/desktop/src/App.tsx:42')).toBe(true)
  expect(isMarkdownFileRef('crates/patchbay-core/src/reviews.rs')).toBe(true)
  expect(isMarkdownFileRef('a_b.ts:3')).toBe(true)
  expect(isMarkdownFileRef('https://example.com/a.ts')).toBe(false)
  expect(isMarkdownFileRef('run cargo test')).toBe(false)
})
