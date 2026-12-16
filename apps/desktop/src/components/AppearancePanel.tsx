import { useState } from 'react'
import SettingsDialog, { SettingsSection } from './SettingsDialog'
import { useStore } from '../store'
import {
  BUILT_IN_THEMES,
  extensionThemes,
  setTheme,
  useTheme,
  type ThemeChoice,
} from '../lib/themes'

export default function AppearancePanel({ onClose }: { onClose: () => void }) {
  const [original] = useState(() => useTheme.getState().choice)
  const [choice, edit] = useState(original)
  const loaded = useTheme((s) => s.extensionsLoaded)
  const extensions = useStore((s) => s.extensions.extensions)
  const contributed = extensionThemes(extensions)
  // Until the registry loads, the theme shows from its published colors: not missing yet.
  const pending = choice.startsWith('ext:') && !contributed.some((theme) => theme.choice === choice)
  const missing = pending && loaded
  return (
    <SettingsDialog
      title="Appearance"
      subtitle="Theme for every window"
      behavior="Extensions can add themes; they appear here once enabled."
      onClose={onClose}
      dirty={choice !== original}
      onSave={() => setTheme(choice)}
    >
      <SettingsSection title="Theme">
        <label className="settings-field">
          Theme
          <select value={choice} onChange={(e) => edit(e.target.value as ThemeChoice)}>
            {BUILT_IN_THEMES.map((theme) => (
              <option key={theme.choice} value={theme.choice}>
                {theme.label}
              </option>
            ))}
            {contributed.length > 0 && (
              <optgroup label="From extensions">
                {contributed.map((theme) => (
                  <option key={theme.choice} value={theme.choice}>
                    {theme.label} — {theme.source}
                  </option>
                ))}
              </optgroup>
            )}
            {pending && (
              <option value={choice}>
                {missing
                  ? 'Unavailable extension theme (using System)'
                  : 'Extension theme (loading…)'}
              </option>
            )}
          </select>
        </label>
        <p className="hint">System follows your operating system’s light or dark setting.</p>
      </SettingsSection>
    </SettingsDialog>
  )
}
