import PanelSection, { PanelDetails } from './PanelSection'
import { useState } from 'react'
import { useStore } from '../store'
import { useClockTick } from '../lib/clock'
import type { UsageProvider, UsageSettings, UsageWindow } from '../types'
import { usageStatusLineConfigure } from '../lib/ipc'
import {
  parseThreshold,
  providerName,
  readMinimizedProviders,
  refreshUsage,
  resetLabel,
  resetsIn,
  saveMinimizedProviders,
  usageAge,
  usageErrorText,
  usageLevel,
  usageWarnings,
  useUsage,
  USAGE_PROVIDERS,
  USAGE_SOURCES,
  USAGE_WINDOWS,
  windowName,
} from '../lib/usage'

/** Commits on blur or Enter, so a half-typed value never warns, uses up an alert or gates Auto. */
function ThresholdInput({ value, onCommit }: { value: number; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    const parsed = parseThreshold(draft)
    setDraft(null)
    if (parsed !== null && parsed !== value) onCommit(parsed)
  }
  return (
    <input
      type="number"
      min={1}
      max={100}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        else if (e.key === 'Escape') setDraft(null)
      }}
    />
  )
}

function windowLabel(windowKey: 'fiveHour' | 'weekly') {
  const name = windowName(windowKey)
  return name[0].toUpperCase() + name.slice(1)
}

/** One window's bar; `scope` names the provider and any quota group for the label. */
function WindowRow({
  scope,
  windowKey,
  window: w,
  settings,
  now,
}: {
  scope: string
  windowKey: 'fiveHour' | 'weekly'
  window: UsageWindow | null | undefined
  settings: UsageSettings
  now: number
}) {
  const valid = w && w.resetsAtMs > now
  const label = windowLabel(windowKey)
  return (
    <div className="usage-window" data-level={valid ? usageLevel(w, settings) : 'ok'}>
      <div className="usage-window-label">
        <span>{label}</span>
        <strong>{valid ? `${Math.round(w.usedPercent)}%` : '—'}</strong>
      </div>
      <progress
        aria-label={`${scope} ${label} usage`}
        max={100}
        value={valid ? w.usedPercent : 0}
      />
      <small>
        {valid
          ? `Resets in ${resetsIn(w.resetsAtMs, now)} · ${resetLabel(w.resetsAtMs, now)}`
          : 'No current window reported'}
      </small>
    </div>
  )
}

export default function UsagePanel() {
  useClockTick()
  const usage = useUsage((s) => s.usage)
  const error = useUsage((s) => s.error)
  const [refreshing, setRefreshing] = useState(false)
  const settings = useStore((s) => s.usageSettings)
  const setSettings = useStore((s) => s.setUsageSettings)
  const [busy, setBusy] = useState(false)
  const [minimized, setMinimized] = useState(readMinimizedProviders)
  const capture = usage?.claudeCapture
  // Relative reset times intentionally advance with the shared clock tick.
  // oxlint-disable-next-line react/purity
  const now = Date.now()
  const warnings = usageWarnings(usage, settings, now)
  const toggleMinimized = (provider: UsageProvider) => {
    setMinimized((prev) => {
      const next = prev.includes(provider)
        ? prev.filter((item) => item !== provider)
        : [...prev, provider]
      saveMinimizedProviders(next)
      return next
    })
  }
  return (
    <div className="usage-panel">
      <PanelSection
        title="Provider usage"
        actions={
          <>
            <button
              onClick={async () => {
                setRefreshing(true)
                try {
                  await refreshUsage({ force: true })
                } finally {
                  setRefreshing(false)
                }
              }}
              disabled={busy || refreshing}
            >
              {refreshing ? 'Refreshing usage…' : 'Refresh usage'}
            </button>
          </>
        }
      >
        <p className="usage-note">Limits across all projects.</p>
      </PanelSection>
      {error && <p role="alert">{error}</p>}
      {!usage && !error && <p role="status">Reading local usage…</p>}
      {USAGE_PROVIDERS.map((provider) => {
        const data = usage?.[provider]
        const source = USAGE_SOURCES[provider]
        const groups = data?.groups ?? []
        const hasWindows = [data, ...groups].some((reading) =>
          USAGE_WINDOWS.some((key) => (reading?.[key]?.resetsAtMs ?? 0) > now),
        )
        const providerError = usage?.errors[provider]
        const name = providerName(provider)
        const isMinimized = minimized.includes(provider)
        const providerWarnings = warnings.filter((w) => w.provider === provider)
        return (
          <section
            className="panel-section"
            key={provider}
            aria-label={`${name} usage`}
            data-minimized={isMinimized || undefined}
          >
            <div className="usage-provider-header">
              <h3>
                <button
                  type="button"
                  className="usage-provider-toggle"
                  aria-expanded={!isMinimized}
                  onClick={() => toggleMinimized(provider)}
                >
                  <span className="usage-provider-caret" aria-hidden="true">
                    {isMinimized ? '▸' : '▾'}
                  </span>
                  {name}
                </button>
              </h3>
              {isMinimized && (providerWarnings.length > 0 || providerError) && (
                <div className="usage-badges">
                  {providerWarnings.map((warning) => (
                    <span key={warning.key} className="usage-badge" data-level={warning.level}>
                      {windowLabel(warning.key)} {Math.round(warning.window.usedPercent)}%
                    </span>
                  ))}
                  {providerError && (
                    <span
                      className="usage-badge"
                      data-level="limit"
                      role="alert"
                      title={providerError}
                    >
                      <span aria-hidden="true">Error</span>
                      <span className="usage-badge-text">
                        {usageErrorText(name, providerError)}
                      </span>
                    </span>
                  )}
                </div>
              )}
            </div>
            {!isMinimized && (
              <>
                {providerError && <p role="alert">{providerError}</p>}
                {!source.read ? (
                  <p className="usage-note">{source.note}</p>
                ) : groups.length > 1 ? (
                  groups.map((group) => (
                    <div className="usage-group" key={group.name}>
                      <h4>{group.name}</h4>
                      {USAGE_WINDOWS.map((key) => (
                        <WindowRow
                          key={key}
                          scope={`${name} ${group.name}`}
                          windowKey={key}
                          window={group[key]}
                          settings={settings}
                          now={now}
                        />
                      ))}
                    </div>
                  ))
                ) : (
                  USAGE_WINDOWS.map((key) => (
                    <WindowRow
                      key={key}
                      scope={name}
                      windowKey={key}
                      window={data?.[key]}
                      settings={settings}
                      now={now}
                    />
                  ))
                )}
                {data && (
                  <p className="usage-note" title={new Date(data.observedMs).toLocaleString()}>
                    {usageAge(data.observedMs, now)}
                  </p>
                )}
                {usage && source.read && !hasWindows && !providerError && (
                  <p className="usage-note">
                    {provider === 'claude' && !capture?.installed
                      ? 'Install capture to read Claude usage.'
                      : source.empty}
                  </p>
                )}
                {provider === 'claude' && capture && (
                  <PanelDetails
                    title={capture.installed ? 'Capture settings' : 'Set up Claude capture'}
                  >
                    <button
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true)
                        try {
                          const result = await usageStatusLineConfigure(!capture.installed)
                          useUsage.setState((s) => ({
                            usage: s.usage ? { ...s.usage, claudeCapture: result } : null,
                          }))
                          await refreshUsage({ fresh: true })
                        } catch (e) {
                          useStore.getState().setMessage(String(e), undefined, undefined, 'error')
                        } finally {
                          setBusy(false)
                        }
                      }}
                    >
                      {busy
                        ? 'Updating capture…'
                        : capture.installed
                          ? 'Remove Claude capture'
                          : 'Capture Claude usage'}
                    </button>
                    <p className="usage-note">
                      Capture reports Claude context usage and account limits while an interactive
                      session runs. It wraps any existing status line and restores it on removal.
                    </p>
                    {capture.chained && (
                      <p className="usage-note">
                        {capture.installed
                          ? 'Wrapping your existing status line.'
                          : 'Your existing status line will keep running.'}
                      </p>
                    )}
                    <small className="usage-source" title={capture.source}>
                      {capture.source}
                    </small>
                  </PanelDetails>
                )}
              </>
            )}
          </section>
        )
      })}
      <PanelDetails title="Thresholds and Auto limits">
        <section className="panel-section usage-controls" aria-label="Usage thresholds">
          <h3>Thresholds</h3>
          {(
            [
              ['warnPercent', 'Warn at'],
              ['pausePercent', 'Switch or pause at'],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              {label}
              <span>
                <ThresholdInput
                  value={settings[key]}
                  onCommit={(value) =>
                    setSettings({ ...useStore.getState().usageSettings, [key]: value })
                  }
                />{' '}
                %
              </span>
            </label>
          ))}
          <label className="usage-check">
            <input
              type="checkbox"
              checked={settings.gateAuto}
              onChange={(e) =>
                setSettings({ ...useStore.getState().usageSettings, gateAuto: e.target.checked })
              }
            />{' '}
            Switch agent or pause before a stage when a provider reaches this threshold
          </label>
          <p className="usage-note">
            Missing or expired windows allow work to continue. Working agents are never interrupted.
            Choose what happens in Settings → Agent roles → Backups.
          </p>
        </section>
      </PanelDetails>
    </div>
  )
}
