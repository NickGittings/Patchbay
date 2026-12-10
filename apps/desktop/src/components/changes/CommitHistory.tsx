import type { ChangedFile } from '../../types'
import { KIND_LABEL, ago } from '../../lib/review'
import { shortSha } from '../../lib/commitId'
import { Fragment, useEffect, useEffectEvent, useState } from 'react'
import {
  graphRows,
  historyRequest,
  type HistoryPage,
  type HistorySelection,
} from '../../lib/history'
import { useStore } from '../../store'
import './history.css'
import PanelStatus from '../PanelStatus'
import ChangeRowLabel from './ChangeRowLabel'

/** Lane colors from the theme (`--graph-1`…`--graph-5` in index.css). */
const colors = [1, 2, 3, 4, 5].map((n) => `var(--graph-${n})`)
const OPEN_KEY = 'patchbay.commitHistoryOpen'
/** The key used before storage keys took the `patchbay.` prefix. */
const LEGACY_OPEN_KEY = 'commit-history-open'

function savedOpen() {
  try {
    return (localStorage.getItem(OPEN_KEY) ?? localStorage.getItem(LEGACY_OPEN_KEY)) !== 'false'
  } catch {
    return true
  }
}

function saveOpen(open: boolean) {
  try {
    localStorage.setItem(OPEN_KEY, String(open))
    localStorage.removeItem(LEGACY_OPEN_KEY)
  } catch {
    /* Keep the toggle usable when storage is unavailable. */
  }
}

function HistoryBrowser({
  worktree,
  selected,
  onSelect,
  initialRepo,
  repoPicker = true,
}: {
  worktree?: string
  selected: HistorySelection | null
  onSelect: (value: HistorySelection | null) => void
  /** The repository to show first when it is one of the listed ones. */
  initialRepo?: string
  /** Whether the list offers its own repository picker; the Git panel has its own. */
  repoPicker?: boolean
}) {
  const project = useStore((s) => s.project?.id)
  const revision = useStore((s) => s.gitChanges)
  const paths = useStore((s) => s.nodes.map((n) => n.data.path).join('\0'))
  const [repos, setRepos] = useState<string[] | null>(null)
  const [repo, setRepo] = useState('')
  const [limit, setLimit] = useState(50)
  const [page, setPage] = useState<HistoryPage>()
  const [error, setError] = useState('')
  const [repoRetry, setRepoRetry] = useState(0)
  const [tick, setTick] = useState(0)
  const [open, setOpen] = useState(savedOpen)
  // Keep polling scoped to a mounted, expanded history browser.
  useEffect(() => {
    if (!open) return
    const timer = setInterval(() => setTick((n) => n + 1), 5000)
    return () => clearInterval(timer)
  }, [open])
  const resetSelection = useEffectEvent(() => onSelect(null))
  const firstRepo = useEffectEvent((result: string[]) =>
    initialRepo && result.includes(initialRepo) ? initialRepo : (result[0] ?? ''),
  )
  useEffect(() => {
    let alive = true
    resetSelection()
    void historyRequest<string[]>(worktree)
      .then((result) => {
        if (alive) {
          setRepos(result)
          setRepo(firstRepo(result))
        }
      })
      .catch((e) => {
        if (alive) setError(String(e))
      })
    return () => {
      alive = false
    }
    // Selection callback is intentionally excluded: only scope changes reset selection.
  }, [project, worktree, paths, repoRetry])
  useEffect(() => {
    if (!repo || !open) return
    let alive = true
    void historyRequest<HistoryPage>(worktree, repo, limit)
      .then((result) => {
        if (alive) {
          setPage(result)
          setError('')
        }
      })
      .catch((e) => {
        if (alive) setError(String(e))
      })
    return () => {
      alive = false
    }
  }, [project, worktree, repo, limit, revision, tick, open])
  const retry = () => {
    if (!repo) setRepoRetry((n) => n + 1)
    else setTick((n) => n + 1)
  }
  const rows = graphRows(page?.commits ?? [])
  return (
    <section className="commit-history" aria-label="Recent commits">
      <header>
        <button
          aria-expanded={open}
          onClick={() => {
            setOpen(!open)
            saveOpen(!open)
          }}
        >
          {open ? '▾' : '▸'} Recent commits
        </button>
        <button aria-label="Refresh history" title="Refresh history" onClick={retry}>
          ↻
        </button>
      </header>
      {open && (
        <>
          {repoPicker && (repos?.length ?? 0) > 1 && (
            <select
              aria-label="History repository"
              value={repo}
              onChange={(e) => {
                setRepo(e.target.value)
                setLimit(50)
                setPage(undefined)
                onSelect(null)
              }}
            >
              {repos?.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          )}
          {error ? (
            <div className="hint" role="alert">
              {error} <button onClick={retry}>Retry</button>
            </div>
          ) : !repos ? (
            <PanelStatus compact kind="loading" message="Loading repositories…" />
          ) : !repos.length ? (
            <div className="hint">No Git repository.</div>
          ) : !page ? (
            <PanelStatus compact kind="loading" message="Loading commits…" />
          ) : !page.commits.length ? (
            <p className="panel-empty panel-empty-start">No commits yet.</p>
          ) : (
            page.commits.map((commit, i) => {
              const row = rows[i]
              const width = Math.max(row.before.length, row.after.length, 1) * 12 + 12
              const x = (lane: number) => lane * 12 + 10
              return (
                <Fragment key={commit.hash}>
                  <button
                    className={`commit-row ${selected?.repo === repo && selected.commit.hash === commit.hash ? 'active' : ''}`}
                    key={commit.hash}
                    aria-pressed={selected?.repo === repo && selected.commit.hash === commit.hash}
                    title={`${commit.message}\n${commit.author} · ${new Date(commit.timestamp * 1000).toLocaleString()}\n${commit.hash}`}
                    onClick={() => onSelect({ repo, commit })}
                  >
                    <svg width={width} height="48" aria-hidden="true">
                      {row.before.map((hash, lane) => (
                        <path
                          key={hash}
                          style={{ stroke: colors[lane % colors.length] }}
                          fill="none"
                          d={
                            hash === commit.hash
                              ? `M ${x(lane)} 0 V 18`
                              : `M ${x(lane)} 0 L ${x(row.after.indexOf(hash))} 48`
                          }
                        />
                      ))}
                      {row.parents.map((hash) => (
                        <path
                          key={hash}
                          fill="none"
                          style={{ stroke: colors[row.lane % colors.length] }}
                          d={`M ${x(row.lane)} 18 L ${x(row.after.indexOf(hash))} 48`}
                        />
                      ))}
                      <circle
                        cx={x(row.lane)}
                        cy="18"
                        r={commit.hash === page.head ? 5 : 3.5}
                        style={{ fill: colors[row.lane % colors.length] }}
                      />
                    </svg>
                    <span className="commit-text">
                      <span className="commit-subject">{commit.message.split('\n')[0]}</span>
                      <span className="commit-meta">
                        {commit.hash === page.head && <b>HEAD </b>}
                        {commit.refs && <b>{commit.refs} </b>}
                        {shortSha(commit.hash)} · {commit.author} · {ago(commit.timestamp * 1000)}
                      </span>
                    </span>
                  </button>
                  {selected?.repo === repo && selected.commit.hash === commit.hash && (
                    <CommitFiles selection={selected} worktree={worktree} onSelect={onSelect} />
                  )}
                </Fragment>
              )
            })
          )}
          {page?.more && (
            <button disabled={limit >= 5000} onClick={() => setLimit((n) => n + 50)}>
              Load more
            </button>
          )}
        </>
      )}
    </section>
  )
}

function CommitFiles({
  selection,
  worktree,
  onSelect,
}: {
  selection: HistorySelection
  worktree?: string
  onSelect: (value: HistorySelection) => void
}) {
  const [files, setFiles] = useState<ChangedFile[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    void historyRequest<ChangedFile[]>(worktree, selection.repo, undefined, selection.commit.hash)
      .then((result) => {
        if (alive) setFiles(result)
      })
      .catch((e) => {
        if (alive) setError(String(e))
      })
    return () => {
      alive = false
    }
  }, [worktree, selection.repo, selection.commit.hash])
  return (
    <div className="commit-files">
      {error ? (
        <div className="hint">{error}</div>
      ) : !files ? (
        <PanelStatus compact kind="loading" message="Loading files…" />
      ) : !files.length ? (
        <div className="hint">No changed files.</div>
      ) : (
        files.map((file, index) => {
          const active = selection.path === file.path || (!selection.path && index === 0)
          return (
            <button
              key={file.path}
              className={`change-row kind-${file.kind} ${active ? 'active' : ''}`}
              aria-pressed={active}
              title={`${KIND_LABEL[file.kind]}: ${file.oldPath ? `${file.oldPath} → ` : ''}${file.path}`}
              onClick={() => onSelect({ ...selection, path: file.path })}
            >
              <ChangeRowLabel file={file} />
            </button>
          )
        })
      )}
    </div>
  )
}

export default function CommitHistory(props: Parameters<typeof HistoryBrowser>[0]) {
  const project = useStore((s) => s.project?.id)
  const paths = useStore((s) => s.nodes.map((n) => n.data.path).join('\0'))
  return <HistoryBrowser key={JSON.stringify([project, paths, props.worktree])} {...props} />
}
