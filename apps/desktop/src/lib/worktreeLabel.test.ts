import { expect, test } from 'vitest'
import { worktreeChip } from './worktreeLabel'

const tasks = [{ id: 'abc', title: 'Fix login', branch: 'feat/login' }]
const worktrees = [
  { path: '/repo', branch: 'main' },
  { path: '/trees/release', branch: 'release/2' },
  { path: '/trees/detached' },
]
const label = (task: string | null) => worktreeChip(tasks, task, 'main', worktrees).label

test('a worktree without a task is named by its folder and branch', () => {
  expect(label('/trees/release')).toBe('release · release/2')
  expect(label('/trees/detached')).toBe('detached')
})

test('tasks and the project folder keep their own names', () => {
  expect(label('abc')).toBe('Fix login · feat/login')
  expect(label(null)).toBe('Project folder · main')
  expect(label('unknown')).toBe('unknown')
  expect(worktreeChip(tasks, 'abc').label).toBe('Fix login · feat/login')
})
