import { Component, type ErrorInfo, type ReactNode } from 'react'
import { errorMessage, errorDetails, logError } from '../lib/errorLog'
import { CrashProbe } from '../lib/crashProbe'
import { isMac, titleBarMouseDown } from '../lib/platform'
import CopyButton from './CopyButton'
import WindowControls from './WindowControls'

type Props = {
  children: ReactNode
  name: string
  variant?: 'inline' | 'floating' | 'root'
  resetKey?: string | null
  onClose?: () => void
  onError?: () => void
  onReload?: () => void
}
type State = {
  resetKey?: string | null
  failure?: { error: unknown; componentStack?: string | null }
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { resetKey: this.props.resetKey }
  static getDerivedStateFromProps({ resetKey }: Props, state: State) {
    return resetKey === state.resetKey ? null : { resetKey, failure: undefined }
  }
  static getDerivedStateFromError(error: unknown) {
    return { failure: { error } }
  }
  componentDidCatch(error: unknown, { componentStack }: ErrorInfo) {
    this.setState({ failure: { error, componentStack } })
    void logError({ source: this.props.name, error, componentStack })
    this.props.onError?.()
  }
  render() {
    const { name, variant = 'inline', children, onClose, onReload } = this.props
    const { failure } = this.state
    if (!failure)
      return (
        <>
          {children}
          {import.meta.env.DEV && <CrashProbe name={name} />}
        </>
      )
    const root = variant === 'root'
    return (
      <div role="alert" className={'interface-error ' + variant}>
        {root && (
          <div
            className={'top-bar ' + (isMac ? 'mac-titlebar' : 'custom-titlebar')}
            data-tauri-drag-region
            onMouseDown={titleBarMouseDown}
          >
            {!isMac && <WindowControls />}
          </div>
        )}
        <div className="interface-error-content">
          <strong>{name} stopped working</strong>
          <p>{errorMessage(failure.error)}</p>
          {root && (
            <p>
              Terminals keep running. After a reload, Auto may need to be resumed and queued prompts
              return as drafts.
            </p>
          )}
          {onReload ? (
            <button onClick={onReload}>Reload</button>
          ) : (
            <button onClick={() => this.setState({ failure: undefined })}>Try again</button>
          )}
          <CopyButton
            label="Copy details"
            revealOnError
            text={errorDetails({ source: name, ...failure })}
          />
          {onClose && (
            <button
              onClick={() => {
                onClose()
                this.setState({ failure: undefined })
              }}
            >
              Close
            </button>
          )}
        </div>
      </div>
    )
  }
}
