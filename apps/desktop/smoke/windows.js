// This script runs in both webviews. Signal across reloads through isolated smoke storage.
;(async () => {
  const until = async (name, check) => {
    const end = Date.now() + 30000
    while (Date.now() < end) {
      const value = await check()
      if (value) return value
      await new Promise((r) => setTimeout(r, 100))
    }
    throw Error('Timed out waiting for ' + name)
  }
  const smoke = await until('hooks', () => window.__patchbaySmoke)
  const state = smoke.store.getState
  const own = new URLSearchParams(location.search).get('projectWindow')
  const key = 'patchbay.windowsSmoke'
  try {
    await until('workspace', () => !state().restoring && state().serviceConnected)
    if (own) {
      if (state().projectOrder.length !== 1 || state().project.id !== own)
        throw Error('wrong project')
      state().setView('review')
      const sid = await until(
        'moved session',
        () =>
          state().sessionRecords.find(
            (r) => r.metadata.projectId === own && r.metadata.terminalId === 'echo',
          )?.id,
      )
      await smoke.terminalWrite(sid, 'project\r')
      if (!sessionStorage.getItem(key)) {
        sessionStorage.setItem(key, '1')
        location.reload()
        return
      }
      localStorage.setItem(key, 'ready')
      await until('close signal', () => localStorage.getItem(key) === 'close')
      await smoke.closeWindow()
      return
    }
    const start = async (opened) => {
      smoke.acceptOpened(opened)
      const id = state().nodes[0].id
      state().updateComponent(id, {
        terminals: [{ id: 'echo', name: 'Echo', kind: 'task', command: 'cat' }],
      })
      await smoke.startTerminal(id, 'echo')
      const sid = smoke.sessionId(id, 'echo')
      await until('running', () => state().sessions[sid]?.running)
      return sid
    }
    const a = await smoke.openProject()
    const first = await start(a)
    state().setView('plan')
    const b = await smoke.openSecondProject()
    const second = await start(b)
    smoke.selectPanel('project')
    const button = await until('open button', () =>
      document.querySelector('.project-list .active [title="Open in new window"]'),
    )
    button.click()
    await until('project restored after reload', () => localStorage.getItem(key) === 'ready')
    if (state().project.id !== a.id || state().view !== 'plan') throw Error('main view changed')
    await smoke.terminalWrite(first, 'main\r')
    await smoke.showProject(b.id, true)
    if ((await smoke.windowLabels()).filter((l) => l === 'project-' + b.id).length !== 1)
      throw Error('duplicate window')
    localStorage.setItem(key, 'close')
    await until(
      'project returned',
      () => state().projects[b.id] && state().sessions[second]?.running,
    )
    if (state().project.id !== a.id || !state().sessions[first]?.running)
      throw Error('main project interrupted')
    await smoke.report('PASS windows: isolated views, live sessions, reload, refocus and return')
  } catch (e) {
    await smoke.report('FAIL windows: ' + e)
  }
})()
