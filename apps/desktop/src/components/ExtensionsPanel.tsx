import SettingsDialog, { SettingsFeedback, SettingsSection } from './SettingsDialog'
import { useStore } from '../store'
import ExtensionApproval, { PERMISSION_LABELS } from './ExtensionApproval'
import {
  approveExtension,
  installExtension,
  reloadExtensions,
  revealExtensionsDir,
  setExtensionEnabled,
  setExtensionHosts,
} from '../lib/ipc'
import type { Extension } from '../types'
import { refreshExtensions } from '../extensions/host'
import { useState } from 'react'

/** The user's extra origins for an extension that uses the network, such as an on-prem server. */
function ApprovedHosts({
  extension,
  busy,
  perform,
}: {
  extension: Extension
  busy: boolean
  perform: (work: () => Promise<unknown>) => Promise<void>
}) {
  const [draft, setDraft] = useState('')
  const save = (hosts: string[], onSaved?: () => void) =>
    perform(async () => {
      const registry = await setExtensionHosts(extension.id, hosts)
      onSaved?.()
      await refreshExtensions(registry)
    })
  return (
    <div className="extension-hosts">
      <small>
        Servers: {[...extension.manifest.network, ...extension.approvedHosts].join(', ') || 'none'}
      </small>
      {extension.approvedHosts.map((host) => (
        <div className="row" key={host}>
          <code>{host}</code>
          <button
            disabled={busy}
            aria-label={`Remove ${host}`}
            onClick={() => void save(extension.approvedHosts.filter((h) => h !== host))}
          >
            Remove
          </button>
        </div>
      ))}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          const submitted = draft
          if (!submitted.trim()) return
          void save([...extension.approvedHosts, submitted.trim()], () =>
            setDraft((current) => (current === submitted ? '' : current)),
          )
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="https://tracker.example.com"
          aria-label={`Approve another server for ${extension.id}`}
          spellCheck={false}
        />
        <button type="submit" disabled={busy || !draft.trim()}>
          Approve server
        </button>
      </form>
    </div>
  )
}

export default function ExtensionsPanel() {
  const open = useStore((s) => s.extensionsPanelOpen)
  const registry = useStore((s) => s.extensions)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  /** The extension whose approval screen is showing. */
  const [reviewing, setReviewing] = useState<string | null>(null)
  const pending = registry.extensions.find((e) => e.id === reviewing && e.approval)
  const perform = async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  if (!open) return null
  return (
    <SettingsDialog
      title="Extensions"
      subtitle="Local extensions across projects"
      behavior="Enablement changes apply immediately. Installation and reload run when selected."
      onClose={() => useStore.getState().setExtensionsPanelOpen(false)}
      footer={
        <>
          <button
            disabled={busy}
            onClick={() => void perform(async () => refreshExtensions(await reloadExtensions()))}
          >
            Reload
          </button>

          <button disabled={busy} onClick={() => void perform(revealExtensionsDir)}>
            Open extensions folder
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                const installed = await installExtension()
                if (!installed) return
                await refreshExtensions(installed.registry)
                setReviewing(installed.id)
              })
            }
          >
            Install from folder…
          </button>
        </>
      }
    >
      {error && <SettingsFeedback error>{error}</SettingsFeedback>}
      {busy && <SettingsFeedback>Updating extensions…</SettingsFeedback>}
      {pending && (
        <ExtensionApproval
          extension={pending}
          busy={busy}
          onCancel={() => setReviewing(null)}
          onApprove={() =>
            void perform(async () => {
              await refreshExtensions(
                await approveExtension(pending.id, pending.approvalDigest ?? ''),
              )
              setReviewing(null)
            })
          }
        />
      )}
      <SettingsSection title="Installed extensions">
        {registry.errors.map((message) => (
          <SettingsFeedback error key={message}>
            {message}
          </SettingsFeedback>
        ))}
        {!registry.extensions.length && (
          <p className="panel-empty">No local extensions installed.</p>
        )}
        {registry.extensions.map((extension, i) => (
          <div className="extension-entry" key={`${extension.dir}-${i}`}>
            <div className="row">
              <strong title={`${extension.id} · ${extension.dir}`}>
                {extension.manifest.displayName || extension.id}
              </strong>
              <span>{extension.manifest.version}</span>
              <span className="spacer" />
              <label className="settings-toggle">
                <input
                  type="checkbox"
                  aria-label={`Enable ${extension.id}`}
                  checked={extension.enabled}
                  disabled={busy || !!extension.errors.length || !!extension.approval}
                  onChange={(e) =>
                    void perform(async () =>
                      refreshExtensions(await setExtensionEnabled(extension.id, e.target.checked)),
                    )
                  }
                />
                Enabled
              </label>
            </div>
            <div>{extension.id}</div>
            {extension.approval && !extension.errors.length && (
              <div className="row">
                <SettingsFeedback>Needs approval: {extension.approval}</SettingsFeedback>
                <button disabled={busy} onClick={() => setReviewing(extension.id)}>
                  Review…
                </button>
              </div>
            )}
            <small title={extension.dir}>Local folder: {extension.dir}</small>
            {extension.manifest.permissions.length > 0 && (
              <small>
                Can:{' '}
                {extension.manifest.permissions.map((p) => PERMISSION_LABELS[p] ?? p).join(' · ')}
              </small>
            )}
            {extension.manifest.permissions.includes('network') && !extension.errors.length && (
              <ApprovedHosts extension={extension} busy={busy} perform={perform} />
            )}
            {extension.errors.map((message) => (
              <SettingsFeedback error key={message}>
                {message}
              </SettingsFeedback>
            ))}
          </div>
        ))}
      </SettingsSection>
    </SettingsDialog>
  )
}
