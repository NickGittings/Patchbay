import { expect, test } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import MergeFields from './MergeFields'

const mergeFields = (inPlaceBase: { branch: string; head: string } | null, decides = false) =>
  renderToStaticMarkup(
    createElement(MergeFields, {
      inPlaceBase,
      mode: 'ask',
      onMode: () => {},
      cleanup: decides ? '' : 'keep',
      decides,
      destination: 'main',
      destinations: [{ branch: 'main', worktree: undefined }],
      onDestination: () => {},
    }),
  )

test('a run in place offers no merge choices and names the commit it reviews against', () => {
  const html = mergeFields({ branch: 'main', head: 'abc1234def5678' })
  expect(html).toContain('Runs in place on main, reviewing against abc1234, no')
  expect(html).not.toContain('Merge automatically after review')
  expect(html).not.toContain('After merge')
  expect(html).not.toContain('Destination branch')
})

test('a worktree with a review base keeps its merge choices', () => {
  const html = mergeFields(null)
  expect(html).not.toContain('Runs in place')
  expect(html).toContain('Merge automatically after review')
  expect(html).toContain('After merge')
  expect(html).toContain('Remembered for new Auto runs in all projects.')
  expect(html).toContain('Destination branch')
})

test('with Auto deciding cleanup, After merge offers to decide beside per-run overrides', () => {
  const html = mergeFields(null, true)
  expect(html).toContain('<option value="" selected="">Decide automatically</option>')
  expect(html).not.toContain('value="ask"')
  expect(html).toContain('value="keep"')
  expect(html).toContain('value="delete"')
  expect(html).toContain('Keep and Delete apply to this run only.')
})
