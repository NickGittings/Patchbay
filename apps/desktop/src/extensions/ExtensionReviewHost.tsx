import { useState, useSyncExternalStore } from 'react'
import Dialog from '../components/Dialog'
import { extensionFileWrite, extensionMapApply } from '../lib/ipc'
import { acceptExtensionMap } from '../lib/maintenance'
import { projectOf } from '../store'
import { lineDiff } from '../lib/textDiff'
import { pendingReview, settleReview, subscribeReview, type PendingReview } from './reviewPrompt'

/** Lines shown before the diff is cut short; the person can still read the whole new file. */
const SHOWN_LINES = 2000

function FileDiff({ before, after }: { before: string; after: string }) {
  const lines = lineDiff(before, after)
  const changed = lines.filter((l) => l.kind !== 'same').length
  return (
    <>
      <p className="hint">
        {changed} changed line{changed === 1 ? '' : 's'}
      </p>
      <pre className="extension-review-diff">
        {lines.slice(0, SHOWN_LINES).map((line, i) => (
          <div key={i} data-kind={line.kind}>
            {line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  '}
            {line.text}
          </div>
        ))}
        {lines.length > SHOWN_LINES && <div>… {lines.length - SHOWN_LINES} more lines</div>}
      </pre>
    </>
  )
}

function Review({ request }: { request: PendingReview }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reject = () => settleReview(request.id, false)
  const accept = async () => {
    setBusy(true)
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
      setError(String(e))
      setBusy(false)
    }
  }
  const title =
    request.kind === 'file'
      ? `${request.extensionName} wants to ${request.current ? 'change' : 'create'} ${request.path}`
      : `${request.extensionName} wants to change the map`
  return (
    <Dialog
      title={title}
      subtitle="Nothing changes until you accept"
      className="centered extension-review"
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
  return request ? <Review key={request.id} request={request} /> : null
}
