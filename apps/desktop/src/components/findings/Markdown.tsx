import { Fragment, useMemo, useState } from 'react'
import { openUrl } from '@tauri-apps/plugin-opener'
import CopyButton from '../CopyButton'
import { webLink, parseBlocks, parseInline, pathParts, wideColumns } from '../../lib/markdown'
import './markdown.css'

function WebLink({ href, text }: { href: string; text: string }) {
  const [error, setError] = useState(false)
  return (
    <>
      <a
        href={href}
        onClick={(event) => {
          event.preventDefault()
          if (webLink(href))
            void openUrl(href).then(
              () => setError(false),
              () => setError(true),
            )
        }}
      >
        {text}
      </a>
      {error && <span role="alert">Couldn’t open link. Try again or copy the URL.</span>}
    </>
  )
}

function BreakablePath({ text }: { text: string }) {
  return pathParts(text).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ))
}

/** `breakPaths` lets long paths wrap after a separator, for table cells that never split words. */
function Inline({ text, breakPaths }: { text: string; breakPaths?: boolean }) {
  return parseInline(text).map((run, i) => {
    if (run.kind === 'link') return <WebLink key={i} href={run.href} text={run.text} />
    const content = breakPaths ? <BreakablePath text={run.text} /> : run.text
    switch (run.kind) {
      case 'code':
        return <code key={i}>{content}</code>
      case 'strong':
        return <strong key={i}>{content}</strong>
      case 'em':
        return <em key={i}>{content}</em>
      case 'text':
        return <Fragment key={i}>{content}</Fragment>
    }
  })
}

/** Agent-written Markdown, rendered as elements (never as HTML); `inline` renders one line. */
export default function Markdown({ text, inline }: { text: string; inline?: boolean }) {
  const blocks = useMemo(() => (inline ? [] : parseBlocks(text)), [text, inline])
  if (inline) return <Inline text={text} />
  return (
    <div className="markdown">
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'heading':
            return (
              <p key={i} className={`markdown-heading level-${Math.min(b.level, 4)}`}>
                <Inline text={b.text} />
              </p>
            )
          case 'plain':
            return (
              <p key={i} className="markdown-plain">
                {b.text}
              </p>
            )
          case 'paragraph':
            return (
              <p key={i}>
                <Inline text={b.text} />
              </p>
            )
          case 'quote':
            return (
              <blockquote key={i}>
                <Inline text={b.text} />
              </blockquote>
            )
          case 'code':
            return (
              <div className="markdown-code" key={i}>
                <CopyButton text={b.text} label="Copy code" />
                <pre>
                  <code>{b.text}</code>
                </pre>
              </div>
            )
          case 'table': {
            const wide = wideColumns(b.header, b.rows).map((w) => (w ? 'markdown-wide' : undefined))
            return (
              <div
                className="markdown-table"
                key={i}
                tabIndex={0}
                role="region"
                aria-label="Markdown table"
              >
                <table>
                  <thead>
                    <tr>
                      {b.header.map((cell, j) => (
                        <th scope="col" key={j} className={wide[j]}>
                          <Inline text={cell} breakPaths />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, j) => (
                      <tr key={j}>
                        {row.map((cell, k) => (
                          <td key={k} className={wide[k]}>
                            <Inline text={cell} breakPaths />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          }
          case 'list': {
            const List = b.ordered ? 'ol' : 'ul'
            return (
              <List key={i}>
                {b.items.map((item, j) => (
                  <li key={j}>
                    <Inline text={item} />
                  </li>
                ))}
              </List>
            )
          }
        }
      })}
    </div>
  )
}
