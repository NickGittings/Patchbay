import { useStore } from '../store'
import ErrorBoundary from '../components/ErrorBoundary'
import { useState, useSyncExternalStore } from 'react'
import Dialog from '../components/Dialog'
import { extensionFileWrite, extensionMapApply } from '../lib/ipc'
import { acceptExtensionMap } from '../lib/maintenance'
import { projectOf } from '../store'
import { collapseDiff, lineDiff } from '../lib/textDiff'
import {
  cancelReview,
  pendingReview,
  setReviewAccepting,
  settleReview,
  subscribeReview,
  type PendingReview,
} from './reviewPrompt'

/** Collapsed diff rows shown before offering to expand the rest. */
const SHOWN_ROWS = 2000

function FileDiff({ before, after }: { before: string; after: string }) {
  const [showAll, setShowAll] = useState(false)
  const lines = lineDiff(before, after)
  const changed = lines.filter((l) => l.kind !== 'same').length
  const rows = changed > 0 ? collapseDiff(lines) : []
  const shown = showAll ? rows : rows.slice(0, SHOWN_ROWS)
  const hidden = rows.length - shown.length
  return (
    <>
      <p className="hint">
        {changed === 0 ? 'No changes' : `${changed} changed line${changed === 1 ? '' : 's'}`}
      </p>
      {rows.length > 0 && (
        <pre className="extension-review-diff">
          {shown.map((row, i) =>
            row.kind === 'skip' ? (
              <div key={i} data-kind="skip">
                … {row.count} unchanged line{row.count === 1 ? '' : 's'} …
              </div>
            ) : (
              <div key={i} data-kind={row.kind}>
                {row.kind === 'add' ? '+ ' : row.kind === 'remove' ? '- ' : '  '}
                {row.text}
              </div>
            ),
          )}
          {hidden > 0 && (
            <div>
              <button type="button" onClick={() => setShowAll(true)}>
                Show remaining {hidden} line{hidden === 1 ? '' : 's'}
              </button>
            </div>
          )}
        </pre>
      )}
    </>
  )
}

function Review({ request }: { request: PendingReview }) {
  const busy = request.accepting
  const [error, setError] = useState<string | null>(null)
  const reject = () => settleReview(request.id, false)
  const accept = async () => {
    if (!setReviewAccepting(request.id, true)) return
    setError(null)
    try {
      if (request.kind === 'file')
        await extensionFileWrite(
          request.projectId,
          request.extensionId,
          request.path,
          request.text,
          request.current?.fingerprint ?? null,
          request.taskId ?? undefined,
        )
      else {
        const before = projectOf(request.projectId)
        if (!before) throw new Error('The project closed')
        if (JSON.stringify(before) !== request.beforeSignature)
          throw new Error('The map changed since this proposal was previewed')
        const project = await extensionMapApply(
          request.projectId,
          request.extensionId,
          before,
          request.changes,
        )
        await acceptExtensionMap(before, project)
      }
      settleReview(request.id, true)
    } catch (e) {
      setReviewAccepting(request.id, false)
      if (pendingReview()?.id === request.id) setError(String(e))
      else
        useStore
          .getState()
          .setMessage(
            `Could not apply the ${request.kind} changes from ${request.extensionName}`,
            undefined,
            undefined,
            'error',
          )
    }
  }
  const title =
    request.kind === 'file'
      ? `${request.extensionName} wants to ${request.current ? 'change' : 'create'} ${request.path}`
      : `${request.extensionName} wants to change the map`
  return (
    <Dialog
      onBodyError={() => failPrompt(request.id)}
      title={title}
      subtitle="Nothing changes until you accept"
      className="extension-review"
      dismissible={!busy}
      onClose={reject}
      footer={
        <>
          <button onClick={reject} disabled={busy}>
            Reject
          </button>
          <button className="primary" disabled={busy} onClick={() => void accept()}>
            Accept
          </button>
        </>
      }
    >
      {request.kind === 'file' ? (
        <FileDiff before={request.current?.text ?? ''} after={request.text} />
      ) : (
        <ul>
          {request.descriptions.map((description, i) => (
            <li key={i}>{description}</li>
          ))}
        </ul>
      )}
      {error && <p className="error">{error}</p>}
    </Dialog>
  )
}

/** Renders the pending extension write review in the main window. */
export default function ExtensionReviewHost() {
  const request = useSyncExternalStore(subscribeReview, pendingReview)
  if (!request || request.cancelled) return null
  return (
    <ErrorBoundary
      key={request.id}
      name="Extension review"
      variant="floating"
      onError={() => failPrompt(request.id)}
    >
      <Review request={request} />
    </ErrorBoundary>
  )
}

function failPrompt(id: number) {
  cancelReview(id)
  useStore.getState().setMessage('Could not display the prompt', undefined, undefined, 'error')
}
