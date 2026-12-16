import { useState } from 'react'
import { projectOf, useStore } from '../../store'
import { confirmAction } from '../../lib/confirm'
import { gitDiscardChange, sessionsList } from '../../lib/ipc'
import {
  discardConfirmation,
  discardLabel,
  agentInWorktree,
  worktreeTask,
} from '../../lib/discardChange'
import type { ChangedFile } from '../../types'

export default function DiscardChange({
  file,
  worktree,
  projectId,
  refresh,
}: {
  file: ChangedFile
  worktree?: string
  projectId: string
  refresh: () => void
}) {
  const [busy, setBusy] = useState(false)
  const discard = async () => {
    const project = projectOf(projectId)
    if (!project || busy) return
    setBusy(true)
    try {
      const [token, records] = await Promise.all([
        gitDiscardChange(project, file, worktree),
        sessionsList().catch(() => useStore.getState().sessionRecords),
      ])
      const path = worktree ?? project.root
      const task = worktreeTask(useStore.getState().tasks, path, project.root, worktree)
      const running = agentInWorktree(records, path, projectId, task)
      if (!(await confirmAction(discardConfirmation(file, path, running)))) return
      if (useStore.getState().project?.id !== projectId)
        throw new Error('The active project changed.')
      await gitDiscardChange(project, file, worktree, token)
      refresh()
    } catch (e) {
      useStore
        .getState()
        .setMessage(
          'Could not discard ' + file.path + ': ' + (e instanceof Error ? e.message : String(e)),
          undefined,
          undefined,
          'error',
        )
      refresh()
    } finally {
      setBusy(false)
    }
  }
  const label = discardLabel(file)
  return (
    <button
      disabled={busy}
      className="change-file-action danger"
      title={label}
      aria-label={label + ' ' + file.path}
      onClick={() => void discard()}
    >
      {file.kind === 'untracked' ? '×' : '↶'}
    </button>
  )
}
