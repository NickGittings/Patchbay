import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import type { ChatOutputFile } from '../types'
import ChatFiles, { TaskResponse } from './ChatFiles'

vi.mock('../store', () => ({ useStore: vi.fn() }))
vi.mock('./Dialog', () => ({ default: () => null }))
vi.mock('../lib/platform', () => ({ isMac: true }))
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => 'asset://' + path }))

function output(extension: string, kind: ChatOutputFile['kind'], preview?: string): ChatOutputFile {
  const name = 'result.' + extension
  return { name, path: '/tmp/' + name, extension, kind, size: 32, exists: true, preview }
}

function render(files: ChatOutputFile[], summary?: string, entryId?: string) {
  return renderToStaticMarkup(createElement(TaskResponse, { files, summary, atMs: 1000, entryId }))
}

test('mixed task outputs share one reply with rendered markdown and inline media in order', () => {
  const html = render(
    [
      output('md', 'text', '# Report\n\n**Ready**'),
      output('png', 'image'),
      output('mov', 'video'),
      output('pdf', 'pdf'),
    ],
    'Results',
  )
  expect(html.match(/class="simple-reply/g)).toHaveLength(1)
  expect(html).not.toContain('chat-file-card')
  expect(html).toContain('markdown-heading')
  expect(html).toContain('chat-media-bundle')
  expect(html).toContain('Media bundle (3 items)')
  expect(html).toMatch(/Results.*Report.*<strong>Ready<\/strong>.*<img .*<video .*<iframe /s)
  expect(html).toContain('Quick Look')
  expect(html).toContain('Copy path')
})

test('text is literal, duplicate summaries are omitted and long reports can expand', () => {
  const html = render(
    [
      output('txt', 'text', '**literal**'),
      output('json', 'text', '<script>'),
      output('markdown', 'text', 'line\n'.repeat(45)),
    ],
    '**literal**',
  )
  expect(html.match(/\*\*literal\*\*/g)).toHaveLength(1)
  expect(html).toContain('<pre class="chat-file-data">&lt;script&gt;</pre>')
  expect(html).toContain('Show full file')
})

test('unsupported files open by name and missing files only offer path copying', () => {
  expect(render([output('zip', 'other')])).toContain('chat-file-link')
  const missing = render([{ ...output('png', 'image'), exists: false }])
  expect(missing).toContain('File unavailable')
  expect(missing).toContain('Copy path')
  expect(missing).not.toContain('Quick Look')
  expect(missing).not.toContain('<img')
})

test('40-line text with trailing newline stays uncollapsed, fenced markdown truncates cleanly, and entryId anchors replies', () => {
  const exact = render([output('txt', 'text', 'line\n'.repeat(40))], undefined, 'files:task-1')
  expect(exact).toContain('data-chat-entry="files:task-1"')
  expect(exact).not.toContain('Show full file')

  const fenced = [
    '# Code',
    '```ts',
    ...Array.from({ length: 45 }, (_, i) => `const n${i} = ${i}`),
    '```',
  ].join('\n')
  const html = render([output('md', 'text', fenced)])
  expect(html).toContain('markdown-code')
  expect(html).not.toContain('markdown-plain')
  expect(html).toContain('Show full file')

  // A single media item stays unbundled, while videos offer Larger preview for lightbox navigation.
  const single = render([output('mov', 'video')])
  expect(single).not.toContain('chat-media-bundle')
  expect(single).toContain('Larger preview')
})

test('a text-only response shows its summary, and unloaded or blank ones show nothing', () => {
  const chatFiles = (paths: string[], summary?: string) =>
    renderToStaticMarkup(createElement(ChatFiles, { paths, summary, atMs: 1000 }))
  const html = chatFiles([], 'The answer is **42**.')
  expect(html).toContain('aria-label="Task response"')
  expect(html).toContain('<strong>42</strong>')
  expect(html).not.toContain('chat-output')
  expect(chatFiles([], '  ')).toBe('')
  expect(chatFiles(['/tmp/result.png'], 'Loading')).toBe('')
})
