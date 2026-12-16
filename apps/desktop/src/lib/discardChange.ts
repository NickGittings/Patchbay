import type { ChangedFile, SessionRecord } from '../types'

export function discardLabel(file: ChangedFile) {
  switch (file.kind) {
    case 'untracked':
      return 'Delete file'
    case 'added':
      return 'Undo addition'
    case 'renamed':
      return 'Undo rename'
    default:
      return 'Undo changes'
  }
}
export function discardConfirmation(file: ChangedFile, worktree: string, running: boolean) {
  const action = discardLabel(file)
  const remove = file.kind === 'added' || file.kind === 'untracked'
  return {
    title: action + '?',
    confirmLabel: action,
    message:
      (remove
        ? 'Permanently delete this file and discard any staged content?'
        : 'Restore the last committed version and discard staged and unstaged changes?') +
      (running ? ' An agent is running in this worktree and may edit the file.' : ''),
    detail: (file.oldPath ? file.oldPath + ' → ' : '') + file.path + '\n' + worktree,
  }
}

export function agentInWorktree(
  records: SessionRecord[],
  path: string,
  projectId: string,
  task: string | null | undefined,
) {
  const normalized = (p: string) => p.replaceAll('\\', '/').replace(/\/$/, '')
  const root = normalized(path)
  return records.some(
    (r) =>
      r.metadata.kind === 'agent' &&
      r.snapshot?.running &&
      ((task !== undefined &&
        r.metadata.projectId === projectId &&
        (r.metadata.task ?? null) === task) ||
        [r.spec.cwd, r.spec.merge_source, r.snapshot.launchDirectory].some(
          (p) => p && (normalized(p) === root || normalized(p).startsWith(root + '/')),
        )),
  )
}
