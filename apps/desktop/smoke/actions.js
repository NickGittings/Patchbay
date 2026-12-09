// Graph actions smoke test, evaluated in the real desktop webview.
;(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (what, check) => {
    const deadline = Date.now() + 20000
    for (;;) {
      const value = check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await sleep(50)
    }
  }
  const assert = (value, message) => {
    if (!value) throw new Error(message)
  }
  const change = (element, value) => {
    const prototype =
      element.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value)
    element.dispatchEvent(
      new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }),
    )
  }
  const button = (container, text) =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent.trim() === text)
  const smoke = await until('smoke hooks', () => window.__patchbaySmoke)
  const state = () => smoke.store.getState()
  if (new URLSearchParams(location.search).has('component')) return
  try {
    const opened = await smoke.openProject()
    smoke.resetSessions(await smoke.terminalReset())
    const task = (id, command, readyWhen = '') => ({
      id,
      name: id,
      kind: 'task',
      command,
      readyWhen,
    })
    const component = (id, terminals, x) => ({
      id,
      name: id.toUpperCase(),
      path: '.',
      kind: 'service',
      notes: '',
      terminals,
      position: { x, y: 100 },
    })
    const project = {
      ...opened.project,
      components: [
        component('web', [task('dev', "printf 'web-start\\n'; cat"), task('check', 'exit 0')], 700),
        component(
          'api',
          [task('dev', "sleep 0.3; printf 'READY\\n'; cat", 'READY'), task('check', 'exit 3')],
          350,
        ),
        component('lib', [], 0),
      ],
      links: [
        { id: 'wa', source: 'web', target: 'api' },
        { id: 'al', source: 'api', target: 'lib' },
        { id: 'wl', source: 'web', target: 'lib' },
      ],
      groups: [],
    }
    state().loadProject(project)
    smoke.selectPanel('stack')
    await until('stack panel', () => document.querySelector('.component-groups'))
    await until(
      'dev servers suggested for a stack',
      () => document.querySelectorAll('.stack-suggestions .validator-suggestion').length === 2,
    )
    assert(
      document.querySelector('[aria-label="API › dev ready when"]')?.value === 'READY',
      'suggestion lost the terminal’s own ready text',
    )
    for (const id of ['api', 'web']) {
      state().select(id)
      await until(
        `inspector for ${id}`,
        () => document.querySelector('.inspector-header h2')?.textContent === id.toUpperCase(),
      )
      const rows = document.querySelectorAll('.inspector .inspector-terminal')
      for (const [index, role] of ['development', 'validation'].entries()) {
        rows[index].querySelector('.inspector-terminal-disclosure').click()
        const settings = await until(`${id} terminal settings`, () =>
          rows[index].querySelector('.inspector-terminal-settings:not([hidden])'),
        )
        const select = Array.from(settings.querySelectorAll('select')).find((el) =>
          Array.from(el.options).some((option) => option.value === 'development'),
        )
        assert(select, 'graph action selector missing')
        change(select, role)
      }
      await until(
        `${id} roles saved`,
        () => state().nodes.find((n) => n.id === id).data.terminals[1].action === 'validation',
      )
    }
    await until(
      'marked servers leave the suggestions',
      () => !document.querySelector('.stack-suggestions'),
    )
    state().onNodesChange(
      ['web', 'api', 'lib'].map((id) => ({ type: 'select', id, selected: true })),
    )
    button(document.querySelector('.component-groups'), '＋ New stack').click()
    const dismissedDialog = await until('new stack dialog to dismiss', () =>
      document.querySelector('.new-stack-dialog'),
    )
    const dismissedField = await until('new stack name field', () =>
      dismissedDialog.querySelector('[aria-label="New stack name"]'),
    )
    change(dismissedField, 'Cancelled stack')
    dismissedField.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await until(
      'Escape closes new stack dialog',
      () => !document.querySelector('.new-stack-dialog'),
    )
    assert(state().groups.length === 0, 'Escape on new stack dialog created a group')
    button(document.querySelector('.component-groups'), '＋ New stack').click()
    const newDialog = await until('new stack dialog', () =>
      document.querySelector('.new-stack-dialog'),
    )
    const nameField = await until('new stack form', () =>
      newDialog.querySelector('[aria-label="New stack name"]'),
    )
    assert(nameField.value === '', 'dismissed new stack draft was not cleared')
    change(nameField, 'Smoke stack')
    await until(
      'group form enabled',
      () => !newDialog.querySelector('form button[type="submit"]').disabled,
    )
    newDialog
      .querySelector('form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await until('group created', () => state().groups.length === 1)
    assert(state().groups[0].componentIds.length === 3, 'selected members missing')
    const groupId = state().groups[0].id
    // Closing the panel unmounts it, so each use looks the open stack card up again.
    const stackCard = () => document.querySelector('.stack-card')
    button(stackCard(), 'Edit…').click()
    const editor = await until('stack editor dialog', () =>
      document.querySelector('.stack-editor-dialog'),
    )
    const ordered = Array.from(editor.querySelectorAll('label')).find((l) =>
      l.textContent.includes('Start dependencies first'),
    )
    ordered.querySelector('input').click()
    await until('ordering enabled', () => state().groups[0].orderedStartup)
    button(editor, 'Done').click()
    await until('stack editor closed', () => !document.querySelector('.stack-editor-dialog'))
    state().syncProject(JSON.parse(JSON.stringify(state().toProject())))
    assert(
      state().groups.length === 1 && state().nodes[0].data.terminals[0].action === 'development',
      'configuration lost on sync',
    )
    const plan = await smoke.graphActionPlan(state().toProject(), { kind: 'startGroup', groupId })
    assert(
      plan.stages.map((stage) => stage.join(',')).join(';') === 'lib;api;web',
      'incorrect startup order',
    )
    button(stackCard(), 'Start').click()
    smoke.selectPanel(null)
    await until('running stack outside its panel', () =>
      document
        .querySelector('.workspace-rail [aria-label="Stack"]')
        ?.getAttribute('aria-description')
        ?.includes('Starting stack'),
    )
    smoke.selectPanel('stack')
    await until('stack card', stackCard)
    await until(
      'environment startup',
      () => !state().graphActionBusy && state().graphActionReport?.results.length === 2,
    )
    // The report is the command's reply; terminal events arrive on their own channel, maybe later.
    await until(
      'API readiness',
      () => state().sessions[smoke.sessionId('api', 'dev')]?.status?.ready,
    )
    await until(
      'web start',
      () => state().sessions[smoke.sessionId('web', 'dev')]?.startedMs !== undefined,
    )
    assert(
      state().sessions[smoke.sessionId('web', 'dev')].startedMs -
        state().sessions[smoke.sessionId('api', 'dev')].startedMs >=
        200,
      'consumer started before readiness',
    )
    assert(document.querySelector('.action-results'), 'results did not render')
    assert(
      !(await smoke.removeComponents(['lib'])),
      'managed environments must guard members without terminals',
    )
    assert(
      state().nodes.some((n) => n.id === 'lib'),
      'refused group-member removal changed the map',
    )
    button(stackCard(), 'Stop').click()
    await until(
      'environment stopped',
      () =>
        !state().sessions[smoke.sessionId('api', 'dev')]?.running &&
        !state().sessions[smoke.sessionId('web', 'dev')]?.running,
    )
    state().select('lib')
    await until(
      'library inspector',
      () => document.querySelector('.inspector-header h2')?.textContent === 'LIB',
    )
    document.querySelector('.inspector [aria-label="Component actions"]').click()
    const componentMenu = await until('component actions menu', () =>
      document.querySelector('[role="menu"][aria-label="Component actions"]'),
    )
    button(componentMenu, 'Validate affected').click()
    await until(
      'validation results',
      () =>
        !state().graphActionBusy &&
        state().graphActionReport?.plan.request.kind === 'validateAffected',
    )
    const report = state().graphActionReport
    assert(
      report.results.map((r) => `${r.sessionId}:${r.outcome}`).join(',') ===
        `${smoke.sessionId('api', 'check')}:failed,${smoke.sessionId('web', 'check')}:passed`,
      'validation scope or outcomes incorrect',
    )
    assert(report.plan.skipped.join(',') === 'lib', 'unconfigured validator was not reported')
    document.querySelector('.action-results').open = true
    await until('failed result rendered', () => document.querySelector('.action-result .failed'))
    Array.from(document.querySelectorAll('.action-result'))
      .find((el) => el.dataset.session === smoke.sessionId('api', 'check'))
      .click()
    await until(
      'result terminal selected',
      () =>
        state().activeSession === smoke.sessionId('api', 'check') && state().selectedId === 'api',
    )
    stackCard().querySelector('.menu-trigger').click()
    const stackMenu = await until('stack menu', () => document.querySelector('[role="menu"]'))
    button(stackMenu, 'Use as plan scope').click()
    await until(
      'group planner scope',
      () => state().view === 'plan' && state().highlighted.length === 3,
    )
    state().setView('navigation')
    assert(await smoke.removeComponents(['lib']), 'guarded component removal was refused')
    await until('guarded component removal', () => !state().nodes.some((n) => n.id === 'lib'))
    assert(!state().groups[0].componentIds.includes('lib'), 'removed member remained in group')
    await smoke.graphActionPlan(state().toProject(), { kind: 'startGroup', groupId })
    smoke.resetSessions(await smoke.terminalReset())
    // Reopening a closed project starts from its saved map.
    state().closeProject(project.projectId)
    state().loadProject(project)
    assert(
      state().groups.length === 0 && state().graphActionReport === null,
      'project reset retained graph action state',
    )
    await smoke.report(
      'PASS actions: stack suggestions, task roles, saved groups, ordered startup, readiness, stop, affected validation, results, planner scope, removal, reset',
    )
  } catch (e) {
    await smoke.report(`FAIL actions: ${e?.message ?? e} ${e?.stack ?? ''}`)
  }
})()
