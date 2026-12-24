import { useState } from 'react'
import type { Choice, Damage } from '../types'
import { confirmAction } from '../lib/confirm'
import { recoverState } from '../lib/stateRecovery'

export default function DamagedFileNotice({
  damage,
  projectId,
  message,
}: {
  damage: Damage
  projectId?: string
  message?: string
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const recover = async (choice: Choice) => {
    setBusy(true)
    setError('')
    try {
      if (
        choice === 'setAside' &&
        !(await confirmAction({
          title: 'Set aside and start fresh?',
          message: projectId
            ? 'Chat teams and provider runs will start empty for this repository.'
            : 'Terminal session history will start empty for all projects.',
          detail: 'Patchbay will keep the damaged file beside the original path.',
          confirmLabel: 'Set aside and start fresh',
        }))
      )
        return
      await recoverState(choice, projectId)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="recovery-banner" role="alert">
      <span>
        {message ?? `Chat and provider run state is damaged. ${damage.reason}`}
        <br />
        {damage.file}
        {error && (
          <>
            <br />
            {error}
          </>
        )}
      </span>
      {damage.previousMs != null && (
        <button disabled={busy} onClick={() => void recover('restore')}>
          Restore previous copy · {new Date(damage.previousMs).toLocaleString()}
        </button>
      )}
      <button disabled={busy} onClick={() => void recover('setAside')}>
        Set aside and start fresh
      </button>
    </div>
  )
}
