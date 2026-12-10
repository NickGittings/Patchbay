import type { Extension } from '../types'
import { SettingsFeedback, SettingsSection } from './SettingsDialog'

/** Plain-language names for manifest permissions, so people can see what they grant. */
export const PERMISSION_LABELS: Record<string, string> = {
  terminals: 'Run the commands it declares, and start task terminals',
  'terminals:any': 'Run any command as you',
  'project:read': 'Read the map and Git status',
  'files:read': 'Read project files',
  'files:pick': 'Read files you choose',
  'files:write': 'Propose file changes you review first',
  'project:write': 'Propose map changes you review first',
  'auto:read': 'Follow Auto runs and add review checks',
  'sessions:read': 'See terminal URLs',
  'urls:open': 'Open links in your browser',
  'stories:read': 'Read the story board',
  'stories:write': 'Import items into the story board',
  network: 'Reach approved servers',
  secrets: 'Use credentials you save in the keychain',
}

/** Permissions that let an extension step outside its sandbox. */
const BROAD = new Set(['terminals:any'])

function activationLabel(event: string) {
  if (event === 'onStartup') return 'When Patchbay starts'
  if (event === 'onProjectOpen') return 'When a project opens'
  if (event === 'onAutoRun') return 'When an Auto run moves to a new stage'
  const [kind, value] = [event.slice(0, event.indexOf(':')), event.slice(event.indexOf(':') + 1)]
  if (kind === 'onCommand') return `When you run ${value}`
  if (kind === 'onView') return `When you open the view ${value}`
  if (kind === 'workspaceContains') return `When a project contains ${value}`
  return event
}

/**
 * What the person approves before an extension runs: its permissions, servers, start events,
 * commands and agent context. Only this screen calls `approve_extension`.
 */
export default function ExtensionApproval({
  extension,
  busy,
  onApprove,
  onCancel,
}: {
  extension: Extension
  busy: boolean
  onApprove: () => void
  onCancel: () => void
}) {
  const { manifest } = extension
  const c = manifest.contributes
  const runs = c.commands.filter((command) => command.run)
  const detectorTerminals = c.detectors.flatMap((detector) =>
    detector.terminals.map((terminal) => ({ detector: detector.id, terminal })),
  )
  const broad = manifest.permissions.filter((p) => BROAD.has(p))
  return (
    <div className="extension-approval">
      <SettingsSection title={`Approve ${manifest.displayName || extension.id}?`}>
        <p>
          {extension.id} {manifest.version} · <small>{extension.dir}</small>
        </p>
        {extension.approval && <SettingsFeedback>{extension.approval}</SettingsFeedback>}
        {broad.length > 0 && (
          <SettingsFeedback error>
            This extension asks to run any command as you. That lets it read any file, reach any
            server and use credentials stored on this computer. Only approve extensions you trust.
          </SettingsFeedback>
        )}
        <h4>It can</h4>
        {manifest.permissions.length ? (
          <ul>
            {manifest.permissions.map((p) => (
              <li key={p} className={BROAD.has(p) ? 'is-broad' : undefined}>
                {PERMISSION_LABELS[p] ?? p}
              </li>
            ))}
          </ul>
        ) : (
          <p>Add declarative contributions only.</p>
        )}
        {manifest.network.length > 0 && (
          <>
            <h4>Servers</h4>
            <ul>
              {manifest.network.map((host) => (
                <li key={host}>
                  <code>{host}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        {(manifest.fileWrites?.length ?? 0) > 0 && (
          <>
            <h4>Files it may propose to write</h4>
            <ul>
              {manifest.fileWrites?.map((pattern) => (
                <li key={pattern}>
                  <code>{pattern}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        {(c.terminalCommands?.length ?? 0) +
          runs.length +
          c.devices.length +
          detectorTerminals.length >
          0 && (
          <>
            <h4>Commands</h4>
            <ul>
              {runs.map((command) => (
                <li key={`run:${command.id}`}>
                  <code>{command.run?.command}</code>
                </li>
              ))}
              {c.terminalCommands?.map((command) => (
                <li key={`cmd:${command.id}`}>
                  <code>{command.command}</code>
                </li>
              ))}
              {c.devices.map((device) => (
                <li key={`device:${device.id}`}>
                  Preset {device.name} (<code>{device.id}</code>)
                  {device.command ? (
                    <>
                      : <code>{device.command}</code>
                    </>
                  ) : (
                    ' (shell)'
                  )}
                </li>
              ))}
              {detectorTerminals.map(({ detector, terminal }) => (
                <li key={`detector:${detector}:${terminal.id}`}>
                  Detector {detector} — {terminal.name}
                  {terminal.command ? (
                    <>
                      : <code>{terminal.command}</code>
                    </>
                  ) : (
                    ' (shell)'
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {(c.reviewChecks?.length ?? 0) > 0 && (
          <>
            <h4>Review checks Auto runs (findings go to the fix agent)</h4>
            <ul>
              {c.reviewChecks?.map((check) => (
                <li key={check.id}>{check.title}</li>
              ))}
            </ul>
          </>
        )}
        {(c.themes?.length ?? 0) > 0 && (
          <>
            <h4>Themes it adds to Appearance</h4>
            <ul>
              {c.themes?.map((theme) => (
                <li key={theme.id}>
                  {theme.label} ({theme.kind === 'light' ? 'light' : 'dark'})
                </li>
              ))}
            </ul>
          </>
        )}
        {c.context.length > 0 && (
          <>
            <h4>Files it adds to agent briefings</h4>
            <ul>
              {c.context.map((section) => (
                <li key={section.file}>
                  <code>{section.file}</code>
                </li>
              ))}
            </ul>
          </>
        )}
        {manifest.main && manifest.activationEvents.length > 0 && (
          <>
            <h4>Its code starts</h4>
            <ul>
              {manifest.activationEvents.map((event) => (
                <li key={event}>{activationLabel(event)}</li>
              ))}
            </ul>
          </>
        )}
        <div className="row">
          <span className="spacer" />
          <button disabled={busy} onClick={onCancel}>
            Not now
          </button>
          <button
            className="primary"
            disabled={busy || !extension.approvalDigest}
            onClick={onApprove}
          >
            Approve and enable
          </button>
        </div>
      </SettingsSection>
    </div>
  )
}
