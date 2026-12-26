import { openUrl } from '@tauri-apps/plugin-opener'
import { useStore } from '../store'
import {
  dismissUpdate,
  safeReleaseNotesUrl,
  shouldShowUpdateNotice,
  useUpdates,
} from '../lib/updates'

/** Quiet footer link to GitHub release notes when a newer version is available. */
export default function UpdateNotice() {
  const settings = useStore((s) => s.workspaceSettings)
  const result = useUpdates((s) => s.result)
  const dismissedVersion = useUpdates((s) => s.dismissedVersion)
  if (!shouldShowUpdateNotice(settings, { result, dismissedVersion }) || !result) return null
  const url = safeReleaseNotesUrl(result.notesUrl)
  return (
    <span className="update-notice" role="status">
      <button
        type="button"
        className="update-notice-link"
        title={`View release notes for v${result.latest} on GitHub\n${url}`}
        onClick={() => {
          void openUrl(url).catch((e) =>
            useStore
              .getState()
              .setMessage(
                `Could not open release notes: ${String(e)}`,
                undefined,
                undefined,
                'error',
              ),
          )
        }}
      >
        Update v{result.latest}
      </button>
      <button
        type="button"
        className="update-notice-dismiss"
        aria-label={`Dismiss update v${result.latest}`}
        title="Dismiss until a newer release is available"
        onClick={() => dismissUpdate(result.latest)}
      >
        ×
      </button>
    </span>
  )
}
