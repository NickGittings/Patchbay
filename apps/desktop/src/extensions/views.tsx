import { useEffect, useMemo, useRef } from 'react'
import { useStore } from '../store'
import { activateView, bindViewFrame } from './host'
import { THEME_CHANGE_EVENT, viewThemeCss } from '../lib/themes'
export function ExtensionView({ id }: { id: string }) {
  const registry = useStore((s) => s.extensions)
  const project = useStore((s) => s.project)
  const task = useStore((s) => s.activeTask)
  const html = useStore((s) => s.extensionViews[id])
  const frame = useRef<HTMLIFrameElement | null>(null)
  // Fixed per document, so a theme change restyles the view through a message, not a reload.
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  const themeCss = useMemo(() => viewThemeCss(), [html])
  useEffect(() => {
    const send = () =>
      frame.current?.contentWindow?.postMessage({ patchbayTheme: viewThemeCss() }, '*')
    window.addEventListener(THEME_CHANGE_EVENT, send)
    return () => window.removeEventListener(THEME_CHANGE_EVENT, send)
  }, [])
  useEffect(() => {
    void activateView(id).catch((e) =>
      useStore.getState().setMessage(String(e), undefined, undefined, 'error'),
    )
    return () => bindViewFrame(id, null)
  }, [id, registry, project, task])
  if (!html)
    return (
      <div className="hint" data-extension-view={id}>
        Waiting for extension view…
      </div>
    )
  const document = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"><style id="patchbay-theme">${themeCss}</style><script>addEventListener('message',e=>{if(e.source===parent&&typeof e.data?.patchbayTheme==='string')document.getElementById('patchbay-theme').textContent=e.data.patchbayTheme})</script><script>window.patchbayView={postMessage:value=>parent.postMessage({patchbay:1,value},'*'),onMessage:fn=>addEventListener('message',e=>{if(e.source===parent&&e.data?.patchbay===1)fn(e.data.value)})}</script>${html}`
  return (
    <iframe
      className="extension-webview"
      title={id}
      data-extension-view={id}
      sandbox="allow-scripts"
      srcDoc={document}
      ref={(element) => {
        frame.current = element
        bindViewFrame(id, element)
      }}
    />
  )
}
