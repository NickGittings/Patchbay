// A failed view must leave navigation, drafts and background work alive.
;(async () => {
  if (new URLSearchParams(location.search).has('component')) return
  const until = async (what, check) => {
    const deadline = Date.now() + 12000
    while (Date.now() < deadline) {
      const result = check()
      if (result) return result
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error('Timed out waiting for ' + what)
  }
  const smoke = await until('hooks', () => window.__patchbaySmoke)
  const query = (selector) => document.querySelector(selector)
  const single = () => {
    if (smoke.activeDriverSets() !== 1) throw new Error('Expected one active driver set')
  }
  const edit = (field, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const exercise = async (name) => {
    single()
    smoke.crash(name)
    const card = await until(name, () =>
      [...document.querySelectorAll('.interface-error')].find((el) =>
        el.textContent.includes(name + ' stopped working'),
      ),
    )
    if (name === 'Dialog' && card.parentElement.querySelector('.settings-footer'))
      throw new Error('Dialog actions survived a body failure')
    if (name === 'Sessions' && !card.closest('.utility-scroll'))
      throw new Error('Sessions error outside its panel')
    single()
    const teams = smoke.chatTeams.getState().teams
    // An idle poll resends nothing, so drop the cached revision to make the next tick visible.
    smoke.forgetCoordination()
    await until('provider tick during ' + name, () => smoke.chatTeams.getState().teams !== teams)
    single()
    if (!card.querySelector('[aria-label="Copy details"]')) throw new Error('Missing Copy details')
    if (name === 'Patchbay') {
      if (!card.textContent.includes('Reload')) throw new Error('Missing Reload')
      return
    }
    const expanded = smoke.rail.getState().expanded
    query('.workspace-rail [aria-label$="navigation labels"]').click()
    await until('rail toggle', () => smoke.rail.getState().expanded !== expanded)
    const input = query('.unified-search input')
    edit(input, name)
    await until('toolbar search', () => query('.search-results'))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    smoke.crash(null)
    ;[...card.querySelectorAll('button')].find((b) => b.textContent === 'Try again').click()
    await until(name + ' recovery', () => !query('.interface-error'))
    single()
  }
  try {
    smoke.acceptOpened(await smoke.openProject())
    await smoke.syncCurrentRoots()
    smoke.selectRailView('navigation')
    const projectId = smoke.store.getState().project.id
    await smoke.editorSavePreferences({
      ...(await smoke.editorPreferences()),
      fileOpenMode: 'patchbay',
    })
    await smoke.openInEditor({ path: 'README.md' }, { projectId, task: null })
    const editor = () => query('.file-editor textarea')
    edit(await until('editor', editor), 'unsaved draft')
    await exercise('Canvas')
    if (editor()?.value !== 'unsaved draft') throw new Error('Lost draft')
    query('.workspace-rail [aria-label="Chat mode"]').click()
    await exercise('Chat')
    smoke.selectRailView('plan')
    await exercise('Plan')
    smoke.selectPanel('sessions')
    await exercise('Sessions')
    smoke.selectPanel('git')
    await exercise('Panel')
    smoke.selectPanel(null)
    smoke.rail.setState({ settings: 'appearance' })
    await exercise('Dialog')
    smoke.rail.setState({ settings: null })
    smoke.crash('Hints')
    const hints = await until('hint failure', () => query('#interface-errors .floating'))
    smoke.crash('Search')
    const search = await until('search failure', () =>
      query('#interface-errors .floating + .floating'),
    )
    if (search.getBoundingClientRect().top < hints.getBoundingClientRect().bottom)
      throw new Error('Overlapping error cards')
    smoke.crash(null)
    for (const card of [hints, search])
      [...card.querySelectorAll('button')].find((b) => b.textContent === 'Dismiss').click()
    await until('dismissal', () => !query('.interface-error'))
    await exercise('Patchbay')
    await smoke.report('PASS crash recovery, drafts and drivers')
  } catch (error) {
    await smoke.report('FAIL crash ' + String(error))
  }
})()
