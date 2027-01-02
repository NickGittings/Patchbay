import { useEffect, useState } from 'react'
import { useStore } from '../../store'
import type { ChangedFile } from '../../types'
import { componentPaths } from '../../lib/git'
import { gitUncommitted } from '../../lib/ipc'
import {
  BUSY,
  runCommit,
  syncKey,
  useCommitDrafts,
  type SyncScope,
  type SyncEntry,
} from '../../lib/gitSync'
import ChangeRowLabel from '../changes/ChangeRowLabel'

export default function CommitChanges({ scope, entry }: { scope: SyncScope; entry: SyncEntry }) {
  const key = syncKey(scope)
  const draft = useCommitDrafts((s) => s[key]) ?? { message: '', paths: [] }
  const edit = (change: Partial<typeof draft>) =>
    useCommitDrafts.setState({ [key]: { ...draft, ...change } })
  const revision = useStore((s) => s.gitChanges)
  const [files, setFiles] = useState<ChangedFile[] | null>(null)
  const [error, setError] = useState('')
  const { repo, worktree, projectId } = scope
  useEffect(() => {
    let alive = true
    void gitUncommitted(componentPaths(), repo, worktree, projectId)
      .then((result) => {
        if (alive) {
          setFiles(result)
          setError('')
        }
      })
      .catch((e) => {
        if (alive) setError(String(e))
      })
    return () => {
      alive = false
    }
  }, [repo, worktree, projectId, revision])
  const chosen = new Set(draft.paths)
  const selected = files?.filter((f) => chosen.has(f.path)) ?? []
  const all = !!files?.length && selected.length === files.length
  return (
    <section className="git-sync git-commit" aria-label="Commit changes">
      {error && (
        <div role="alert" className="hint git-sync-error">
          {error}
        </div>
      )}
      {files?.length ? (
        <>
          <label>
            <input
              type="checkbox"
              checked={all}
              ref={(el) => {
                if (el) el.indeterminate = !all && selected.length > 0
              }}
              onChange={() => edit({ paths: all ? [] : files.map((f) => f.path) })}
            />
            Select all
          </label>
          <div className="git-commit-files">
            {files.map((file) => (
              <label key={file.path} title={file.path}>
                <input
                  type="checkbox"
                  checked={chosen.has(file.path)}
                  onChange={(e) =>
                    edit({
                      paths: e.target.checked
                        ? [...draft.paths, file.path]
                        : draft.paths.filter((p) => p !== file.path),
                    })
                  }
                />
                <ChangeRowLabel file={file} />
              </label>
            ))}
          </div>
        </>
      ) : (
        !error && (
          <span className="hint">{files ? 'No uncommitted changes.' : 'Loading changes…'}</span>
        )
      )}
      <textarea
        aria-label="Commit message"
        placeholder="Commit message"
        rows={2}
        value={draft.message}
        onChange={(e) => edit({ message: e.target.value })}
      />
      <button
        disabled={!!entry.busy || !!error || !selected.length || !draft.message.trim()}
        onClick={() => void runCommit(scope, selected, draft.message)}
      >
        {entry.busy === 'commit' ? BUSY.commit : `Commit (${selected.length})`}
      </button>
      {entry.commitError && (
        <div role="alert" className="hint git-sync-error">
          {entry.commitError}
        </div>
      )}
    </section>
  )
}
