import { discardSettings } from '../lib/confirm'
import { useState, useId, type ReactNode } from 'react'
import Dialog from './Dialog'

export default function SettingsDialog({
  title,
  subtitle,
  behavior,
  onClose,
  children,
  footer,
  dirty,
  onSave,
  busy = false,
  invalid = false,
}: {
  title: string
  subtitle: string
  behavior: string
  onClose: () => void
  children: ReactNode
  dirty: boolean
  onSave: () => void | Promise<void>
  busy?: boolean
  invalid?: boolean
  footer?: ReactNode
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const locked = busy || saving
  const save = async () => {
    if (locked || !dirty || invalid) return
    setSaving(true)
    setError('')
    try {
      await onSave()
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog
      title={title}
      subtitle={subtitle}
      dismissible={!saving}
      onClose={async () => {
        if (!dirty || (await discardSettings())) onClose()
      }}
      className="settings-dialog"
      footer={
        <>
          {error && <SettingsFeedback error>{error}</SettingsFeedback>}
          <button disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={locked || !dirty || invalid}
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <p className="settings-description">{behavior}</p>
      <fieldset disabled={saving} className="settings-form">
        {children}
        {footer && <div className="settings-actions">{footer}</div>}
      </fieldset>
    </Dialog>
  )
}

export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <section className="settings-section" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  )
}

export function SettingsFeedback({
  error = false,
  children,
}: {
  error?: boolean
  children: ReactNode
}) {
  return (
    <p className={`settings-feedback${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}>
      {children}
    </p>
  )
}
