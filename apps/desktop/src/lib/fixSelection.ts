import { useEffect } from 'react'
import { create } from 'zustand'
import { parseFindings } from './findings'
import { onFixSelectionChanged, reviewFixSelectionRead, reviewFixSelectionWrite } from './ipc'
import type { DiffComment, FindingChoice, FixSelection, ReviewFindings } from '../types'

interface SelectionEntry {
  selection: FixSelection | null
  dirty?: boolean
  loaded: boolean
  error: string
}

interface SelectionStore {
  entries: Record<string, SelectionEntry>
  setEntry: (key: string, entry: SelectionEntry) => void
}

const useFixSelectionStore = create<SelectionStore>((set) => ({
  entries: {},
  setEntry: (key, entry) => set((state) => ({ entries: { ...state.entries, [key]: entry } })),
}))

const writeChains = new Map<string, Promise<void>>()
let listenerCount = 0
let listenerPending = false
let unlisten: (() => void) | null = null
let nextSubId = 1
const activeSubscriptions = new Map<
  number,
  { projectId: string; branch: string; commit: string; round: string; reload: () => void }
>()

/** Return the reviewed commit only when it matches the diff currently on screen without later edits. */
export function commentableCommit(
  findings: ReviewFindings | null | undefined,
  source: { head?: string } | undefined,
  reviewing = false,
): string | null {
  const reviewedHead = findings?.reviewedHead
  if (reviewing || !reviewedHead || !source?.head) return null
  if (reviewedHead !== source.head || findings.editedSinceStart) return null
  return reviewedHead
}

/** Subscribe a consumer to live fix-selection changes; reference-counted across hooks sharing a key. */
export function subscribeFixSelection(
  projectId: string,
  branch: string,
  commit: string,
  round: string,
  reload = () => reloadSelection(projectId, branch, commit, round),
): () => void {
  const subId = nextSubId++
  activeSubscriptions.set(subId, { projectId, branch, commit, round, reload })
  listenerCount++
  if (!unlisten && !listenerPending) {
    listenerPending = true
    void onFixSelectionChanged((payload) => {
      for (const sub of activeSubscriptions.values()) {
        if (sub.projectId === payload.projectId && sub.branch === payload.branch) {
          sub.reload()
        }
      }
    })
      .then((fn) => {
        listenerPending = false
        if (listenerCount === 0) fn()
        else unlisten = fn
      })
      .catch(() => {
        listenerPending = false
      })
  }
  return () => {
    activeSubscriptions.delete(subId)
    listenerCount = Math.max(0, listenerCount - 1)
    if (listenerCount === 0 && unlisten) {
      unlisten()
      unlisten = null
    }
  }
}

export function selectionKey(
  projectId: string | undefined,
  branch: string | null | undefined,
  commit: string | null | undefined,
  round: string | undefined,
) {
  return `${projectId ?? ''}\0${branch ?? ''}\0${commit ?? ''}\0${round ?? ''}`
}

export function emptyFixSelection(commit: string, round = ''): FixSelection {
  return { commit, round, findings: [], comments: [] }
}

export function normalizeFixSelection(selection: FixSelection): FixSelection {
  const byIndex = new Map<number, FindingChoice>()
  for (const choice of selection.findings) {
    if (!Number.isInteger(choice.index) || choice.index < 1) continue
    const note = choice.note.trim()
    if (!choice.skip && !note) byIndex.delete(choice.index)
    else byIndex.set(choice.index, { index: choice.index, skip: choice.skip, note })
  }
  const byId = new Map<string, DiffComment>()
  for (const comment of selection.comments) {
    const path = comment.path.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    const text = comment.text.trim()
    if (!path || !text || !Number.isInteger(comment.line) || comment.line < 1) continue
    const id = comment.id.trim() || crypto.randomUUID()
    const code = comment.code?.replace(/[\r\n]+$/, '')
    byId.set(id, {
      id,
      path,
      side: comment.side,
      line: comment.line,
      text,
      ...(code && code.trim() ? { code: code.slice(0, 500) } : {}),
    })
  }
  const comments = [...byId.values()].sort(
    (a, b) =>
      a.path.localeCompare(b.path) ||
      a.line - b.line ||
      a.side.localeCompare(b.side) ||
      a.id.localeCompare(b.id),
  )
  return {
    commit: selection.commit.trim(),
    round: selection.round.trim(),
    findings: [...byIndex.values()].sort((a, b) => a.index - b.index),
    comments,
  }
}

export function findingChoiceMap(selection: FixSelection | null): Map<number, FindingChoice> {
  const map = new Map<number, FindingChoice>()
  for (const choice of selection?.findings ?? []) map.set(choice.index, choice)
  return map
}

export function withFindingChoice(
  current: FixSelection | null,
  commit: string,
  round: string,
  index: number,
  patch: Partial<Pick<FindingChoice, 'skip' | 'note'>>,
): FixSelection {
  const base = current ?? emptyFixSelection(commit, round)
  const existing = base.findings.find((f) => f.index === index)
  const next: FindingChoice = {
    index,
    skip: patch.skip ?? existing?.skip ?? false,
    note: patch.note ?? existing?.note ?? '',
  }
  return normalizeFixSelection({
    commit,
    round,
    findings: [...base.findings.filter((f) => f.index !== index), next],
    comments: base.comments,
  })
}

export function withComment(
  current: FixSelection | null,
  commit: string,
  round: string,
  comment: DiffComment,
): FixSelection {
  const base = current ?? emptyFixSelection(commit, round)
  return normalizeFixSelection({
    commit,
    round,
    findings: base.findings,
    comments: [...base.comments.filter((c) => c.id !== comment.id), comment],
  })
}

export function withoutComment(
  current: FixSelection | null,
  commit: string,
  round: string,
  id: string,
): FixSelection {
  const base = current ?? emptyFixSelection(commit, round)
  return normalizeFixSelection({
    commit,
    round,
    findings: base.findings,
    comments: base.comments.filter((c) => c.id !== id),
  })
}

export interface SelectionSummary {
  total: number
  included: number
  skipped: number
  /** Reports without tagged findings, which can't be skipped. */
  untagged: number
  notes: number
  comments: number
  hasSelection: boolean
  allSkippedNoComments: boolean
}

export function selectionSummary(
  findings: ReviewFindings | null | undefined,
  selection: FixSelection | null,
): SelectionSummary {
  const total =
    findings?.items !== undefined
      ? findings.items.length
      : parseFindings(findings?.text ?? '').reduce((n, s) => n + s.items.length, 0)
  const choices = findingChoiceMap(selection)
  let skipped = 0
  let notes = 0
  for (let i = 1; i <= total; i++) {
    const choice = choices.get(i)
    if (choice?.skip) skipped++
    if (choice?.note.trim()) notes++
  }
  const included = Math.max(0, total - skipped)
  const comments = selection?.comments.length ?? 0
  const untagged = findings?.untagged ?? 0
  return {
    total,
    included,
    skipped,
    untagged,
    notes,
    comments,
    hasSelection: skipped > 0 || notes > 0 || comments > 0,
    allSkippedNoComments: total > 0 && included === 0 && untagged === 0 && comments === 0,
  }
}

export function fixButtonLabel(summary: SelectionSummary, starting: boolean): string {
  if (starting) return 'Starting…'
  const { total, included, skipped, untagged, comments } = summary
  if (!skipped && !comments) return 'Fix in Build →'
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
  const parts: string[] = []
  if (!skipped) {
    if (total || untagged) parts.push('findings')
  } else {
    if (included || (!untagged && !comments)) parts.push(`${included} of ${total}`)
    if (untagged) parts.push(count(untagged, 'untagged report'))
  }
  if (comments) parts.push(count(comments, 'comment'))
  return `Fix ${parts.join(' + ')} in Build →`
}

const reads = new Map<string, Promise<void>>()

function reloadSelection(projectId: string, branch: string, commit: string, round: string) {
  const key = selectionKey(projectId, branch, commit, round)
  const store = useFixSelectionStore.getState()
  if (store.entries[key]?.dirty) return
  if (!store.entries[key]?.loaded && reads.has(key)) return reads.get(key)
  const run = reviewFixSelectionRead(projectId, branch, commit, round)
    .then((selection) => {
      if (reads.get(key) === run) store.setEntry(key, { selection, loaded: true, error: '' })
    })
    .catch((e) => {
      if (reads.get(key) === run)
        store.setEntry(key, {
          selection: store.entries[key]?.selection ?? null,
          loaded: false,
          error: String(e),
        })
    })
    .finally(() => {
      if (reads.get(key) === run) reads.delete(key)
    })
  reads.set(key, run)
  return run
}

export async function flushFixSelection(
  projectId: string,
  branch: string,
  commit: string,
  round = '',
) {
  const queueKey = JSON.stringify([projectId, branch])
  const key = selectionKey(projectId, branch, commit, round)
  while (reads.has(key)) await reads.get(key)
  while (writeChains.has(queueKey)) await writeChains.get(queueKey)
  const entry =
    useFixSelectionStore.getState().entries[selectionKey(projectId, branch, commit, round)]
  if (entry?.error) throw new Error(entry.error)
}

export function updateFixSelection(
  projectId: string,
  branch: string,
  commit: string,
  round: string,
  patch: (current: FixSelection | null) => FixSelection,
): Promise<void> {
  const key = selectionKey(projectId, branch, commit, round)
  const queueKey = JSON.stringify([projectId, branch])
  const store = useFixSelectionStore.getState()
  const current = store.entries[key]
  if (!current?.loaded) {
    // Edits submitted during initial hydration must build on the persisted choices.
    const load = reads.get(key) ?? reloadSelection(projectId, branch, commit, round)
    return Promise.resolve(load).then(() => {
      if (useFixSelectionStore.getState().entries[key]?.loaded)
        return updateFixSelection(projectId, branch, commit, round, patch)
    })
  }
  reads.delete(key)
  const next = patch(current.selection)
  const pending = { selection: next, loaded: true, dirty: true, error: '' }
  store.setEntry(key, pending)
  const prev = writeChains.get(queueKey) ?? Promise.resolve()
  const run = prev
    .then(async () => {
      try {
        const saved = await reviewFixSelectionWrite(projectId, branch, next)
        if (useFixSelectionStore.getState().entries[key] === pending)
          store.setEntry(key, {
            selection: saved.findings.length || saved.comments.length ? saved : null,
            loaded: true,
            error: '',
          })
      } catch (e) {
        if (useFixSelectionStore.getState().entries[key] === pending)
          store.setEntry(key, { ...pending, error: String(e) })
      }
    })
    .finally(() => {
      if (writeChains.get(queueKey) === run) writeChains.delete(queueKey)
    })
  writeChains.set(queueKey, run)
  return run
}

/** Shared hook keeping Fix selection and diff comments synchronized across Review and Chat. */
export function useFixSelection(
  projectId: string | undefined,
  branch: string | null | undefined,
  commit: string | null | undefined,
  round = '',
) {
  const enabled = !!projectId && !!branch && !!commit
  const key = selectionKey(projectId, branch, commit, round)
  const entry = useFixSelectionStore((s) => (enabled ? s.entries[key] : undefined))

  useEffect(() => {
    if (!enabled || !projectId || !branch || !commit) return
    reloadSelection(projectId, branch, commit, round)
    return subscribeFixSelection(projectId, branch, commit, round)
  }, [enabled, projectId, branch, commit, round, key])

  return {
    selection: entry?.selection ?? null,
    loaded: !enabled || !!entry?.loaded,
    error: entry?.error ?? '',
    retry: () => {
      if (!projectId || !branch || !commit) return
      if (entry?.dirty)
        void updateFixSelection(
          projectId,
          branch,
          commit,
          round,
          (current) => current ?? emptyFixSelection(commit, round),
        )
      else void reloadSelection(projectId, branch, commit, round)
    },
    setFindingChoice: (index: number, patch: Partial<Pick<FindingChoice, 'skip' | 'note'>>) => {
      if (!enabled || !projectId || !branch || !commit) return Promise.resolve()
      return updateFixSelection(projectId, branch, commit, round, (current) =>
        withFindingChoice(current, commit, round, index, patch),
      )
    },
    saveComment: (comment: DiffComment) => {
      if (!enabled || !projectId || !branch || !commit) return Promise.resolve()
      return updateFixSelection(projectId, branch, commit, round, (current) =>
        withComment(current, commit, round, comment),
      )
    },
    deleteComment: (id: string) => {
      if (!enabled || !projectId || !branch || !commit) return Promise.resolve()
      return updateFixSelection(projectId, branch, commit, round, (current) =>
        withoutComment(current, commit, round, id),
      )
    },
    resetSelection: () => {
      if (!enabled || !projectId || !branch || !commit) return Promise.resolve()
      return updateFixSelection(projectId, branch, commit, round, (current) => ({
        ...emptyFixSelection(commit, round),
        comments: current?.comments ?? [],
      }))
    },
  }
}
