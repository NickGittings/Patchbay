import { expect, test } from 'vitest'
import { agentInWorktree, discardConfirmation, discardLabel } from './discardChange'
import type { SessionRecord } from '../types'

test('only a new untracked path is labelled Delete file', () => {
  expect(discardLabel({ kind: 'untracked', path: 'file' })).toBe('Delete file')
  expect(discardLabel({ kind: 'added', path: 'file' })).toBe('Undo addition')
  const request = discardConfirmation(
    { kind: 'renamed', path: 'after', oldPath: 'before' },
    '/repo/main',
    true,
  )
  expect(request.detail).toBe('before → after\n/repo/main')
  expect(request.message).toContain('agent is running')
  expect(
    discardConfirmation({ kind: 'modified', path: 'file' }, '/repo', false).message,
  ).not.toContain('agent')
})
test('agent warning respects worktree boundaries, nested launch paths and stopped sessions', () => {
  const record = {
    metadata: { kind: 'agent', projectId: 'p', task: 'a' },
    spec: { cwd: '/t/one/app' },
    snapshot: { running: true },
  } as SessionRecord
  expect(agentInWorktree([record], '/t/one', 'p', undefined)).toBe(true)
  expect(agentInWorktree([record], '/t/on', 'p', null)).toBe(false)
  expect(agentInWorktree([record], '/t/other', 'p', 'a')).toBe(true)
  record.snapshot!.running = false
  expect(agentInWorktree([record], '/t/one', 'p', 'a')).toBe(false)
})
