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
  update,
  draft,
  setDraft,
}: {
  extension: Extension
  busy: boolean
  draft: string
  setDraft: (value: string) => void
  update: (hosts: string[]) => void
}) {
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
            onClick={() => update(extension.approvedHosts.filter((h) => h !== host))}
          >
            Remove
          </button>
        </div>
      ))}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          const submitted = draft.trim()
          if (!submitted) return
          if (!extension.approvedHosts.includes(submitted))
            update([...extension.approvedHosts, submitted])
          setDraft('')
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="https://tracker.example.com"
          aria-label={`Add another server for ${extension.id}`}
          spellCheck={false}
        />
        <button type="submit" disabled={busy || !draft.trim()}>
          Add server
        </button>
      </form>
    </div>
  )
}

export default function ExtensionsPanel() {
  const open = useStore((s) => s.extensionsPanelOpen)
  if (!open) return null
  return <ExtensionSettings />
}
function ExtensionSettings() {
  const [draft, setDraft] = useState<
    Record<string, Partial<Pick<Extension, 'enabled' | 'approvedHosts'>>>
  >({})
  const [servers, setServers] = useState<Record<string, string>>({})
  const staged = (e: Extension) => {
    const d = draft[e.id]
    const server = servers[e.id]?.trim()
    if (!server) return d
    const hosts = d?.approvedHosts ?? e.approvedHosts
    return hosts.includes(server) ? d : { ...d, approvedHosts: [...hosts, server] }
  }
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
  const edit = (id: string, patch: Partial<Pick<Extension, 'enabled' | 'approvedHosts'>>) =>
    setDraft((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }))
  const changes = registry.extensions.filter((e) => {
    const d = staged(e)
    return (
      d &&
      ((d.enabled ?? e.enabled) !== e.enabled ||
        JSON.stringify(d.approvedHosts ?? e.approvedHosts) !== JSON.stringify(e.approvedHosts))
    )
  })
  const save = async () => {
    for (const e of changes) {
      const d = staged(e)
      if (d.approvedHosts && JSON.stringify(d.approvedHosts) !== JSON.stringify(e.approvedHosts)) {
        const result = await setExtensionHosts(e.id, d.approvedHosts)
        setServers((prev) => ({ ...prev, [e.id]: '' }))
        edit(e.id, {
          approvedHosts:
            result.extensions.find((item) => item.id === e.id)?.approvedHosts ?? d.approvedHosts,
        })
        await refreshExtensions(result)
      }
      if (d.enabled !== undefined && d.enabled !== e.enabled)
        await refreshExtensions(await setExtensionEnabled(e.id, d.enabled))
    }
  }
  return (
    <SettingsDialog
      title="Extensions"
      subtitle="Local extensions across projects"
      dirty={!!changes.length}
      busy={busy}
      onSave={save}
      behavior="Save to apply server and enablement changes. Installation, approval and reload run immediately."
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
        {registry.extensions
          .map((e) => ({ ...e, ...draft[e.id] }))
          .map((extension, i) => (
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
                    onChange={(e) => edit(extension.id, { enabled: e.target.checked })}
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
                <ApprovedHosts
                  extension={extension}
                  draft={servers[extension.id] ?? ''}
                  setDraft={(value) => setServers((prev) => ({ ...prev, [extension.id]: value }))}
                  busy={busy}
                  update={(approvedHosts) => edit(extension.id, { approvedHosts })}
                />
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
