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
        useStore.getState().setMessage(String(error))
      } finally {
        setBusy(false)
      }
    }
    rows.push({
      id: key,
      priority: 18,
      tone: 'warning',
      role: 'status',
      className: 'chat-lead-confirm',
      content: (
        <>
          {mergeAnyway === true ? 'Merge without a clean review' : 'Merge'} {entry.source} →{' '}
          {entry.destination}?
          {Array.isArray(commitSource) && commitSource.length > 0 && (
            <div>Commit first: {commitSource.join(', ')}</div>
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
