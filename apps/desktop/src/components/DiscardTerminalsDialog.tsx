import { useShallow } from 'zustand/react/shallow'
import { useState } from 'react'
import { useStore } from '../store'
import { useChatTeams } from '../lib/chatTeams'
import { discardFinished, finishedProtection } from '../lib/sessions'
import type { TaskTerminal } from '../lib/taskTerminals'
import Dialog from './Dialog'

export default function DiscardTerminalsDialog({
  entries,
  onClose,
}: {
  entries: TaskTerminal[]
  onClose: () => void
}) {
  const [excluded, setExcluded] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const records = useStore((s) => s.sessionRecords)
  // A restart that finishes while the dialog is open still needs a new confirmation.
  const [generations] = useState(
    () => new Map(entries.map(({ sid }) => [sid, useStore.getState().sessions[sid]?.generation])),
  )
  useChatTeams()
  const reasons = useStore(
    useShallow(() =>
      entries.map(({ sid }) => {
        const record = records.find((r) => r.id === sid)
        if (!record) return 'Waiting for session details'
        const protection = finishedProtection(record)
        if (protection) return protection.reason
        if (generations.get(sid) !== useStore.getState().sessions[sid]?.generation)
          return 'This terminal has restarted'
        return undefined
      }),
    ),
  )
  const selected = entries.flatMap(({ sid }, i) =>
    reasons[i] || excluded.includes(sid) ? [] : records.filter((r) => r.id === sid),
  )
  const confirm = async () => {
    setBusy(true)
    try {
      await discardFinished(selected)
    } catch (e) {
      useStore.getState().setMessage(String(e), undefined, undefined, 'error')
    } finally {
      onClose()
    }
  }
  return (
    <Dialog
      title="Discard finished terminals?"
      className="discard-dialog"
      role="alertdialog"
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button autoFocus disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="danger"
            disabled={busy || !selected.length}
            onClick={() => void confirm()}
          >
            Discard ({selected.length})
          </button>
        </>
      }
    >
      <p>
        Selected terminals will lose their output and the option to resume. Terminals saved on the
        map stay there.
      </p>
      {entries.map(({ sid, label, terminal }, i) => (
        <label key={sid} className="row">
          <input
            type="checkbox"
            disabled={busy || !!reasons[i]}
            checked={!reasons[i] && !excluded.includes(sid)}
            onChange={(e) =>
              setExcluded(
                e.target.checked ? excluded.filter((id) => id !== sid) : [...excluded, sid],
              )
            }
          />
          {label && label + ' · '}
          {terminal.name}
          {records.some((r) => r.handedTo === sid) && ' (Fix holds a reviewer’s conversation)'}
          {reasons[i] && <span className="hint">{reasons[i]}</span>}
        </label>
      ))}
    </Dialog>
  )
}
