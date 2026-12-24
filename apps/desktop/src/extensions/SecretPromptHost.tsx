import { useStore } from '../store'
import ErrorBoundary from '../components/ErrorBoundary'
import { useState, useSyncExternalStore } from 'react'
import Dialog from '../components/Dialog'
import { extensionSecretSet } from '../lib/ipc'
import {
  cancelSecret,
  pendingSecret,
  saveSecret,
  subscribeSecret,
  type PendingSecret,
} from './secretPrompt'

function SecretForm({ request }: { request: PendingSecret }) {
  const [value, setValue] = useState('')
  const busy = request.saving
  const [error, setError] = useState<string | null>(null)
  const cancel = () => cancelSecret(request.id)
  const save = async () => {
    setError(null)
    try {
      await saveSecret(request.id, () =>
        extensionSecretSet(request.extensionId, request.name, value, request.hosts),
      )
    } catch (e) {
      if (pendingSecret()?.id === request.id) setError(String(e))
      else
        useStore
          .getState()
          .setMessage(
            `Could not save the credential for ${request.extensionName}`,
            undefined,
            undefined,
            'error',
          )
    }
  }
  return (
    <Dialog
      onBodyError={() => failPrompt(request.id)}
      title={`${request.extensionName}: ${request.label}`}
      subtitle="Saved in your system keychain"
      className="secret-dialog"
      dismissible={!busy}
      onClose={cancel}
      footer={
        <>
          <button onClick={cancel} disabled={busy}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !value.trim()} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (value.trim() && !busy) void save()
        }}
      >
        {request.description && <p>{request.description}</p>}
        <p className="hint">
          Approve this credential for requests to {request.hosts.join(', ')}. Changes to these
          servers require you to enter the credential again.
        </p>
        <label>
          {request.label}
          <input
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-label={request.label}
          />
        </label>
        {error && <p className="error">{error}</p>}
      </form>
    </Dialog>
  )
}

/** Renders the pending extension credential prompt in the main window. */
export default function SecretPromptHost() {
  const request = useSyncExternalStore(subscribeSecret, pendingSecret)
  if (!request) return null
  return (
    <ErrorBoundary
      key={request.id}
      name="Credential prompt"
      variant="floating"
      onError={() => failPrompt(request.id)}
    >
      <SecretForm request={request} />
    </ErrorBoundary>
  )
}

function failPrompt(id: number) {
  cancelSecret(id)
  useStore.getState().setMessage('Could not display the prompt', undefined, undefined, 'error')
}
