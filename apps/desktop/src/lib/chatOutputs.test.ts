import { expect, test } from 'vitest'
import { formatFileSize, outputKindByExtension, summarizeOutputPaths } from './chatOutputs'

test('detects chat output kinds by extension', () => {
  for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'PNG']) {
    expect(outputKindByExtension(`/tmp/shot.${ext}`)).toBe('image')
  }
  for (const ext of ['mp4', 'mov', 'm4v', 'webm', 'MOV']) {
    expect(outputKindByExtension(`/tmp/clip.${ext}`)).toBe('video')
  }
  expect(outputKindByExtension('/tmp/onboarding.pdf')).toBe('pdf')
  for (const ext of ['txt', 'md', 'csv', 'json', 'log']) {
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
