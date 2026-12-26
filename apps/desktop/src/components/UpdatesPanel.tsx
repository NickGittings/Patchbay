import { openUrl } from '@tauri-apps/plugin-opener'
import { useState } from 'react'
import { useStore } from '../store'
import {
  runUpdateCheck,
  safeReleaseNotesUrl,
  UPDATE_CHECK_SETTING,
  updateCheckEnabled,
  useUpdates,
} from '../lib/updates'
import { saveUpdateSettings } from '../lib/workspace'
import SettingsDialog, { SettingsFeedback, SettingsSection } from './SettingsDialog'

export default function UpdatesPanel({ onClose }: { onClose: () => void }) {
  const [original] = useState(() => useStore.getState().workspaceSettings)
  const initialEnabled = updateCheckEnabled(original)
  const [enabled, setEnabled] = useState(initialEnabled)
  const result = useUpdates((s) => s.result)
  const checking = useUpdates((s) => s.checking)
  const error = useUpdates((s) => s.error)

  const notesUrl = result ? safeReleaseNotesUrl(result.notesUrl) : undefined
  const lastChecked = result?.checkedMs
    ? new Date(result.checkedMs).toLocaleString()
    : 'Never checked'

  return (
    <SettingsDialog
      title="Updates"
      subtitle="Release check across all projects"
      behavior="Nothing is downloaded or installed automatically. Check now runs immediately."
      dirty={enabled !== initialEnabled}
      onClose={onClose}
      onSave={() => saveUpdateSettings(enabled)}
    >
      <SettingsSection title="Release notifications">
        <label className="settings-toggle">
          <input
            type="checkbox"
            name={UPDATE_CHECK_SETTING}
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />{' '}
          Check GitHub daily for new releases
        </label>
        <p className="hint">
          Sends only a plain request to GitHub’s latest release endpoint. Nothing about you, your
          projects, or your current version is sent, and nothing is installed automatically.
        </p>
      </SettingsSection>
      <SettingsSection title="Status">
        <p className="hint">
          {result
            ? `Current version: v${result.current} · Latest release: v${result.latest} · Last checked: ${lastChecked}`
            : `Last checked: ${lastChecked}`}
        </p>
        {result?.available && notesUrl && (
          <p>
            A newer release (v{result.latest}) is available.{' '}
            <button
              type="button"
              className="link-button"
              title={notesUrl}
              onClick={() =>
                void openUrl(notesUrl).catch((e) => useUpdates.setState({ error: String(e) }))
              }
            >
              View release notes →
            </button>
          </p>
        )}
        {result && !result.available && <p className="hint">You are up to date.</p>}
        {error && <SettingsFeedback error>{error}</SettingsFeedback>}
        <div>
          <button
            type="button"
            disabled={checking}
            onClick={() => void runUpdateCheck({ manual: true })}
          >
            {checking ? 'Checking…' : 'Check now'}
          </button>
        </div>
      </SettingsSection>
    </SettingsDialog>
  )
}
