import type { ReactNode } from 'react'
import CopyButton from './CopyButton'

export default function MessageMeta({
  atMs,
  text,
  children,
}: {
  atMs: number | undefined
  text: string
  children?: ReactNode
}) {
  const date = atMs === undefined ? undefined : new Date(atMs)
  return (
    <div className="message-meta">
      {date && (
        <time dateTime={date.toISOString()} title={date.toLocaleString()}>
          {date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
        </time>
      )}
      <CopyButton text={text} label="Copy message" icon />
      {children}
    </div>
  )
}
