import { useStore } from '../store'
import ErrorBoundary from './ErrorBoundary'
import { useSyncExternalStore } from 'react'
import Dialog from './Dialog'
import { pendingConfirm, settleConfirm, subscribeConfirm } from '../lib/confirm'

/** Renders the window's pending `confirmAction` request: Cancel first and focused, the verb last. */
export default function ConfirmHost() {
  const request = useSyncExternalStore(subscribeConfirm, pendingConfirm)
  if (!request) return null
  return (
    <ErrorBoundary
      key={request.id}
      name="Confirmation"
      variant="floating"
      onError={() => failPrompt(request.id)}
    >
      <ConfirmDialog request={request} />
    </ErrorBoundary>
  )
}

function ConfirmDialog({ request }: { request: NonNullable<ReturnType<typeof pendingConfirm>> }) {
  const cancel = () => settleConfirm(request.id, false)
  return (
    <Dialog
      onBodyError={() => failPrompt(request.id)}
      key={request.id}
      title={request.title}
      role="alertdialog"
      returnFocus={request.returnFocus}
      className="confirm-dialog"
      onClose={cancel}
      footer={
        <>
          <button autoFocus onClick={cancel}>
            Cancel
          </button>
          <button
            className={request.destructive === false ? 'primary' : 'danger'}
            onClick={() => settleConfirm(request.id, true)}
          >
            {request.confirmLabel}
          </button>
        </>
      }
    >
      <p>{request.message}</p>
      {request.detail && <p className="confirm-detail">{request.detail}</p>}
    </Dialog>
  )
}

function failPrompt(id: number) {
  settleConfirm(id, false)
  useStore.getState().setMessage('Could not display the prompt', undefined, undefined, 'error')
}
