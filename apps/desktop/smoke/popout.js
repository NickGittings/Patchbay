// Pop-out window smoke test. `npm run smoke` evaluates this in every window via the
// debug-only hook in src-tauri/src/smoke.rs; the app exits 0 on PASS and 1 on FAIL.
//
// Main window: open the repo, start a shell, print a marker, pop the component out.
// Pop-out: check the marker was replayed from the backlog, live input works, and the
// file tree, terminal tiles and Changes tab render.
;(async () => {
  // The runner prohibits activation. Model visible windows so incidental WebKit visibility
  // changes do not release authority in the middle of input; test hiding explicitly below.
  let visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (what, check, timeout = 20000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      const value = await check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await sleep(100)
    }
  }
  const smoke = await until('smoke hooks', () => window.__patchbaySmoke)
  const popout = new URLSearchParams(location.search).get('component')
  const shellOf = (node) => node.data.terminals.find((t) => t.kind === 'shell')
  const textOf = (sid) => smoke.terminalText(sid).text

  try {
    if (popout === null) {
      const { project } = await smoke.openProject()
      smoke.store.getState().loadProject(project)
      const node = smoke.store.getState().nodes.find(shellOf)
      if (!node) throw new Error('no component with a shell terminal')
      const shell = shellOf(node)
      const sid = smoke.sessionId(node.id, shell.id)
      await smoke.startTerminal(node.id, shell.id)
      await until('shell to start', () => smoke.store.getState().sessions[sid]?.running)
      // Input typed before the shell prints its prompt can be swallowed by its startup.
      await until('shell prompt', () => textOf(sid).trim())
      // Arithmetic so the typed command never matches the expected output.
      await smoke.terminalWrite(sid, 'echo backlog-$((40+2))\r')
      await until('marker output', () => textOf(sid).includes('backlog-42')).catch((e) => {
        throw new Error(`${e.message}; terminal showed ${JSON.stringify(textOf(sid).slice(-400))}`)
      })
      const state = smoke.store.getState()
      state.clearHighlights()
      state.select(node.id)
      state.setView('implementation')
      state.setBuildTab('all')
      await until('implementation tile', () =>
        document.querySelector(
          `.implementation-view [data-component="${node.id}"] button[aria-label^="Maximize"]`,
        ),
      )
      document
        .querySelector(
          `.implementation-view [data-component="${node.id}"] button[aria-label^="Maximize"]`,
        )
        .click()
      await until('maximized tile', () =>
        document.querySelector('.implementation-view .terminal-tile.maximized'),
      )
      const button = document.querySelector(
        '.implementation-view .terminal-tile:not([hidden]) .group-popout',
      )
      if (!button || button.getBoundingClientRect().width === 0)
        throw new Error('maximizing the only component hides its pop-out button')
      button.click()
      return
    }

    const node = await until('project sync', () =>
      smoke.store.getState().nodes.find((n) => n.id === popout),
    )
    const sid = smoke.sessionId(popout, shellOf(node).id)
    const search = document.querySelector('.top-bar input[aria-label="Search files"]')
    if (!search || search.placeholder.includes('commands') || search.placeholder.includes('⇧'))
      throw new Error('Pop-out search lacks styling or promises unavailable commands')
    await until('replayed backlog', () => textOf(sid).includes('backlog-42'))
    await smoke.terminalWrite(sid, 'echo live-$((1+1))\r')
    await until('live output', () => textOf(sid).includes('live-2'))
    const { terminalPrompt } = smoke
    const generation = smoke.store.getState().sessions[sid].generation
    visibility = 'hidden'
    document.dispatchEvent(new Event('visibilitychange'))
    await until('hidden window releases terminal authority', async () => {
      try {
        await terminalPrompt(sid, generation, '\r')
        return false
      } catch (e) {
        if (e?.uncertain || !String(e?.message ?? e).includes('terminal authority')) throw e
        return true
      }
    })
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    await smoke.terminalWrite(sid, 'echo visible-$((2+2))\r')
    await until('visible window reclaims terminal', () => textOf(sid).includes('visible-4'))
    await until('file tree entries', () => document.querySelector('.file-tree-entry'))
    await until(
      'terminal tiles',
      () => document.querySelectorAll('.terminal-tile').length === node.data.terminals.length,
    )
    const changesTab = Array.from(document.querySelectorAll('.side-tabs [role="tab"]')).find(
      (button) => button.textContent.startsWith('Changes'),
    )
    if (!changesTab) throw new Error('missing Changes tab')
    changesTab.click()
    await until('component changes', () => {
      const panel = document.querySelector('.component-window .changes-panel')
      if (!panel) return false
      const error = panel.querySelector('.file-tree-error, .diff-error')
      if (error) throw new Error(error.textContent)
      return panel.querySelector('.change-list') || panel.querySelector('.empty-state')
    })
    if (document.querySelector('.changes-panel .change-list')) {
      await until('component diff', () => {
        const error = document.querySelector('.changes-panel .diff-error')
        if (error) throw new Error(error.textContent)
        const diff = document.querySelector('.changes-panel .diff-view')
        return diff && !diff.classList.contains('diff-loading')
      })
    } else {
      const title = document.querySelector('.changes-panel .empty-state-title')?.textContent
      if (title !== 'No uncommitted changes')
        throw new Error(`incorrect component changes empty state: ${title}`)
    }
    if (!document.querySelector('.component-window .terminal-tile'))
      throw new Error('Changes tab hides the terminals')
    const preferences = await smoke.editorPreferences()
    try {
      await smoke.editorSavePreferences({ ...preferences, fileOpenMode: 'patchbay' })
      const projectId = smoke.store.getState().project.id
      const files = await smoke.fileSearch('', projectId, null)
      const file = files.find((entry) => /\.(json|md|toml|txt|rs|ts|js)$/.test(entry.path))
      if (!file) throw new Error('fixture has no text file')
      await smoke.openInEditor({ path: file.path }, { projectId, task: null })
      const editor = await until('pop-out editor', () =>
        document.querySelector('.file-editor textarea'),
      )
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(editor, `${editor.value}\nunsaved smoke draft`)
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      await until('dirty pop-out draft', () =>
        document.querySelector('.file-editor [role="tab"]').textContent.includes('•'),
      )
      const closing = smoke.guardEditorClose()
      const prompt = await until('pop-out close guard', () =>
        document.querySelector('[role="alertdialog"]'),
      )
      ;[...prompt.querySelectorAll('button')]
        .find((button) => button.textContent === 'Cancel')
        .click()
      if (await closing) throw new Error('cancel allowed pop-out closure')
      await until('cancel prompt dismissed', () => !document.querySelector('[role="alertdialog"]'))
      document.querySelector('button[aria-label="Close File editor"]').click()
      const discard = await until('discard draft', () =>
        document.querySelector('[role="alertdialog"]'),
      )
      ;[...discard.querySelectorAll('button')]
        .find((button) => button.textContent === 'Don’t Save')
        .click()
      await until('pop-out editor closed', () => !document.querySelector('.file-editor'))
    } finally {
      await smoke.editorSavePreferences(preferences)
    }
    await smoke.report(
      `PASS ${node.data.name}: maximized pop-out, backlog replayed, live input, hidden authority release, file tree, tiles, changes`,
    )
  } catch (e) {
    await smoke.report(`FAIL ${popout ?? 'main'}: ${e?.message ?? e}`)
  }
})()
