import { expect, test } from 'vitest'
import { findTerminalFileReferences, findWebUrls, isMarkdownFileRef, webLink } from './links'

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

test('web URLs end at a closing backtick', () => {
  const text = 'check `https://example.com/api` ok'
  expect(findWebUrls(text)).toEqual([
    { start: 7, end: 30, text: 'https://example.com/api', href: 'https://example.com/api' },
  ])
})

test('network addresses are not file references', () => {
  for (const address of [
    'localhost:5173',
    '127.0.0.1:5173',
    '0.0.0.0:80',
    'example.com:443',
    'api.example.io:8080',
    'my-mac.local:5173',
  ]) {
    expect(isMarkdownFileRef(address), address).toBe(false)
    expect(findTerminalFileReferences(`Listening on ${address} now`), address).toEqual([])
  }
  for (const file of ['main.rs:42', 'config.local:12', '.env.local:3', 'Dockerfile.dev:9']) {
    expect(isMarkdownFileRef(file), file).toBe(true)
    expect(findTerminalFileReferences(`Error in ${file} now`).map((m) => m.text)).toEqual([file])
  }
})

test('findTerminalFileReferences finds located and bare paths without matching URLs or ratios', () => {
  const text =
    'Open https://example.com/a/b.ts or src/App.tsx:42:3 and ./README.md and C:\\repo\\main.rs; skip CI/CD, 2026/12/25, a/b.'
  const urls = findWebUrls(text)
  const files = findTerminalFileReferences(text, urls)
  expect(files.map((f) => f.text)).toEqual(['src/App.tsx:42:3', './README.md', 'C:\\repo\\main.rs'])
})

test('isMarkdownFileRef recognizes project paths and compiler locations only', () => {
  expect(isMarkdownFileRef('apps/desktop/src/App.tsx:42')).toBe(true)
  expect(isMarkdownFileRef('crates/patchbay-core/src/reviews.rs')).toBe(true)
  expect(findTerminalFileReferences('Updated C:/repo/main.rs.').map((m) => m.text)).toEqual([
    'C:/repo/main.rs',
  ])
  expect(isMarkdownFileRef('C:/repo/main.rs')).toBe(true)
  expect(isMarkdownFileRef('a_b.ts:3')).toBe(true)
  expect(isMarkdownFileRef('https://example.com/a.ts')).toBe(false)
  expect(isMarkdownFileRef('run cargo test')).toBe(false)
})
