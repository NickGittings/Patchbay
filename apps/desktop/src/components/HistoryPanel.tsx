import { useState } from 'react'
import { HISTORY_DAYS_SETTING, historyDayOptions, historyDays } from '../lib/historySettings'
import { saveHistorySettings } from '../lib/workspace'
import { useStore } from '../store'
import SettingsDialog, { SettingsSection } from './SettingsDialog'

export default function HistoryPanel({ onClose }: { onClose: () => void }) {
  const [initial] = useState(() => historyDays(useStore.getState().workspaceSettings))
  const [days, setDays] = useState(initial)
  return (
    <SettingsDialog
      title="Chat and run history"
      subtitle="All projects on this machine"
      behavior="Shortening this period permanently removes older history when cleanup runs."
      dirty={days !== initial}
      onClose={onClose}
      onSave={() => saveHistorySettings(days)}
    >
      <SettingsSection title="History cleanup">
        <label>
          Keep history for{' '}
          <select
            name={HISTORY_DAYS_SETTING}
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {historyDayOptions(initial).map((value) => (
              <option key={value} value={value}>
                {value} {value === 1 ? 'day' : 'days'}
              </option>
            ))}
            <option value={0}>Keep forever</option>
          </select>
        </label>
        <p className="hint">
          Patchbay removes older delivered Chat messages and archived agent runs while a project is
          open. Open work and saved chats stay.
        </p>
      </SettingsSection>
    </SettingsDialog>
  )
}
