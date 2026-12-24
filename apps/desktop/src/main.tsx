import { flushMapSaves } from './lib/mapSave'
import { flushWorkspace } from './lib/workspace'
import ErrorBoundary from './components/ErrorBoundary'
import AppDrivers from './components/AppDrivers'
import { useProviderSetup } from './lib/providerAuth'
import { installErrorLog } from './lib/errorLog'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import '@xterm/xterm/css/xterm.css'
import './index.css'
import App from './App'
import ComponentWindow from './components/ComponentWindow'
import ProviderSetupDialog from './components/ProviderSetupDialog'
import ConfirmHost from './components/ConfirmHost'
import SecretPromptHost from './extensions/SecretPromptHost'
import ExtensionReviewHost from './extensions/ExtensionReviewHost'
import { trackActiveWindow } from './lib/windows'
import { installTheme } from './lib/themes'

// The main window takes file drops in the page (`dragDropEnabled: false`) so Chat's composer
// receives dropped images. A file dropped anywhere else must not replace the app with that file.
for (const type of ['dragover', 'drop'])
  window.addEventListener(type, (e) => {
    if ((e as DragEvent).dataTransfer?.types.includes('Files')) e.preventDefault()
  })

const component = new URLSearchParams(window.location.search).get('component')

async function reload() {
  if (component === null) {
    await Promise.race([
      Promise.allSettled([flushMapSaves(), flushWorkspace()]),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]).catch(() => {})
  }
  window.location.reload()
}

installErrorLog()
installTheme()
trackActiveWindow()

// Hooks for `npm run smoke`; the dead branch keeps them out of production bundles.
if (import.meta.env.DEV) void import('./lib/smoke').then((m) => m.installSmokeHooks())

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary name="Patchbay" variant="root" onReload={reload}>
      {component !== null ? <ComponentWindow id={component} /> : <App />}
    </ErrorBoundary>
    <ErrorBoundary
      name="Provider setup"
      variant="floating"
      onClose={() => useProviderSetup.setState({ pending: null })}
    >
      <ProviderSetupDialog />
    </ErrorBoundary>
    <ConfirmHost />
    {component === null && <SecretPromptHost />}
    {component === null && <ExtensionReviewHost />}
    {component === null && (
      <ErrorBoundary name="Background services" variant="floating" onReload={reload}>
        <AppDrivers />
      </ErrorBoundary>
    )}
  </StrictMode>,
)
