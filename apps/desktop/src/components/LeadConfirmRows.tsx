import { useState } from 'react'
import { answerLeadMerge, PENDING_REQUESTS, type ChatTeam } from '../lib/chatTeams'
import { useLeadConfirm, confirmationKey, needsConfirmation } from '../lib/leadConfirm'
import { useStore } from '../store'
import type { CoordinationTrayRow } from './ChatCoordination'

export function useLeadConfirmRows(team?: ChatTeam): CoordinationTrayRow[] {
  const entries = useLeadConfirm((s) => s.entries)
  const [busy, setBusy] = useState(false)
  if (!team || team.reset || team.state !== 'running') return []
  const rows: CoordinationTrayRow[] = []
  for (const request of team.requests ?? []) {
    if (!PENDING_REQUESTS.includes(request.state) || !needsConfirmation(request)) continue
    const key = confirmationKey(team, request)
    const entry = entries[key]
    if (!entry || entry.confirmed) continue
    const { mergeAnyway, commitSource } = request.settings
    const answer = async (approve: boolean) => {
      setBusy(true)
      try {
        await answerLeadMerge(team, request.id, approve)
      } catch (error) {
        useStore.getState().setMessage(String(error), false, undefined, 'error')
      } finally {
        setBusy(false)
      }
    }
    const changes = Array.isArray(commitSource) ? commitSource : []
    const title = `${mergeAnyway === true ? 'Merge without a clean review' : 'Merge'} ${entry.source} → ${entry.destination}?`
    const announcement = changes.length
      ? `${title} ${changes.length} uncommitted ${changes.length === 1 ? 'change' : 'changes'} will be committed first.`
      : title
    rows.push({
      id: key,
      priority: 18,
      tone: 'warning',
      role: 'status',
      className: 'chat-lead-confirm',
      announcement,
      content: (
        <>
          {title}
          {changes.length > 0 && (
            <div
              className="merge-commit-changes"
              role="group"
              aria-label="Uncommitted source changes"
            >
              <p>
                Commit {changes.length} uncommitted {changes.length === 1 ? 'change' : 'changes'}{' '}
                first:
              </p>
              {/* Every entry stays reachable: confirming commits all of them. */}
              <pre tabIndex={0}>{changes.join('\n')}</pre>
            </div>
          )}
          <div>You wrote “{entry.cited}”</div>
        </>
      ),
      actions: (
        <>
          <button type="button" disabled={busy} onClick={() => void answer(true)}>
            Merge
          </button>
          <button type="button" disabled={busy} onClick={() => void answer(false)}>
            Don't merge
          </button>
        </>
      ),
    })
  }
  return rows
}
