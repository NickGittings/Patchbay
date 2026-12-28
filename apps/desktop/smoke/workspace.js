// Run with two backend-configured fixtures and an isolated PATCHBAY_STATE_DIR.
;(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (name, check) => {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      const value = await check()
      if (value) return value
      await sleep(100)
    }
    throw new Error(`Timed out: ${name}`)
  }
  const smoke = await until('hooks', () => window.__patchbaySmoke)
  if (new URLSearchParams(location.search).has('component')) return
  const s = () => smoke.store.getState()
  const switcher = () =>
    document.querySelector('.project-list .panel-list-row button[aria-pressed="true"]') ??
    document.querySelector('.project-list .panel-list-row button')
  const projectMenu = async () => {
    smoke.selectPanel('project')
    return until('project panel list', () => document.querySelector('.project-list'))
  }
  try {
    await until('restore', () => !s().restoring && s().serviceConnected)
    await until('open project breadcrumb', () =>
      document.querySelector('.workspace-context button')?.textContent.includes('Open project'),
    )
    await projectMenu()
    if (/mac/i.test(navigator.userAgent)) {
      const menu = await until('native menu without a project', async () => {
        const items = await smoke.inspectNativeMenu()
        return items.some(([id]) => id === 'patchbay:action:open') && items
      })
      for (const title of ['Project', 'Settings', 'Edit', 'Window'])
        if (!menu.some(([, text]) => text === title))
          throw new Error(`Missing native ${title} menu`)
      if (menu.find(([id]) => id === 'patchbay:action:save')?.[2])
        throw new Error('Native Save enabled without a project')
      if (!menu.find(([id]) => id === 'patchbay:action:notifications')?.[2])
        throw new Error('Native Notifications disabled without a project')
    }
    // An unavailable sole project can be restored without an active project identity.
    const missing = {
      id: 'missing-project',
      name: 'Missing project',
      root: '/missing-project',
      fingerprint: 'absent',
      unavailable: 'Folder is unavailable',
    }
    smoke.store.setState({ projects: { [missing.id]: missing }, projectOrder: [missing.id] })
    smoke.selectPanel(null)
    const missingTrigger = await until('saved project panel trigger', () => {
      const trigger = document.querySelector('.workspace-context [aria-label="Project"]')
      return trigger?.getAttribute('aria-expanded') === 'false' && trigger
    })
    if (missingTrigger.disabled || !missingTrigger.getClientRects().length)
      throw new Error('Saved project panel trigger is unavailable')
    if (document.querySelector('.workspace-context [aria-label="Worktree"]'))
      throw new Error('Unavailable project offers a worktree control')
    missingTrigger.click()
    const missingTab = await until('sole unavailable project', () => switcher())
    if (
      !missingTab.textContent.includes('Missing project') ||
      !missingTab.querySelector('.worktree-tag.bad')
    )
      throw new Error('Sole unavailable project lost its name or status')
    missingTab.parentElement.click()
    await until('missing project recovery', () =>
      document.querySelector('.recovery-banner')?.textContent.includes(missing.root),
    )
    smoke.selectPanel(null)
    await until(
      'recovery visible with panel closed',
      () =>
        !document.querySelector('.utility-panel') &&
        document
          .querySelector('.workspace-main .recovery-banner')
          ?.textContent.includes(missing.root),
    )
    missingTrigger.click()
    const missingPanel = await until('reopen unavailable project panel', () =>
      document.querySelector('#workspace-project-popover'),
    )
    missingPanel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await until(
      'unavailable project trigger focus restored',
      () => !document.querySelector('.utility-panel') && document.activeElement === missingTrigger,
    )
    missingTrigger.click()
    ;(
      await until('unavailable project list reopened', () =>
        document.querySelector('.project-list'),
      )
    )
      .querySelector('[aria-label="Close Missing project"]')
      .click()
    await until('missing project closed', () => !s().projects[missing.id])
    await until('empty workspace offers open project', () =>
      document.querySelector('.workspace-context button')?.textContent.includes('Open project'),
    )
    const one = await smoke.openProject()
    smoke.acceptOpened(one)
    const context = await until('workspace breadcrumb', () => {
      const nav = document.querySelector('nav.workspace-context')
      return nav?.textContent.includes(one.project.name) && nav
    })
    // Footer branch context and the session notification inbox.
    const branch = await until('visible footer branch', () =>
      document.querySelector('.workspace-context-branch'),
    )
    if (!branch.textContent.trim() || !branch.title.startsWith('Branch: '))
      throw new Error('Footer branch lacks its name or tooltip')
    const bell = document.querySelector('.notification-bell')
    if (!bell || !bell.closest('.workspace-footer')) throw new Error('Missing footer bell')
    s().setMessage('Notification smoke failure', false, undefined, 'error')
    await until('typed error toast', () => document.querySelector('.toast [data-kind="error"]'))
    const dismiss = document.querySelector('.toast [aria-label="Dismiss"]')
    const toastBounds = dismiss.closest('.toast').getBoundingClientRect()
    const dismissBounds = dismiss.getBoundingClientRect()
    if (
      Math.abs(toastBounds.right - dismissBounds.right - 6) > 1 ||
      Math.abs(dismissBounds.top - toastBounds.top - 6) > 1
    )
      throw new Error('Notification dismiss button is not in the top-right corner')
    dismiss.click()
    await until(
      'toast dismissed, history removed',
      () =>
        !document
          .querySelector('.toast-region')
          ?.textContent.includes('Notification smoke failure') &&
        !s().notificationHistory.some((entry) => entry.message === 'Notification smoke failure'),
    )
    s().setNotifications({ ...s().notifications, confirmations: true })
    s().setMessage('Notification smoke failure', false, undefined, 'error')
    bell.click()
    const inbox = await until('notification inbox', () =>
      document.querySelector('#notification-inbox'),
    )
    await until('read history', () => s().notificationHistory.every((entry) => entry.read))
    if (
      !inbox.textContent.includes('Notification smoke failure') ||
      !inbox.textContent.includes('Action failed')
    )
      throw new Error('Inbox lost dismissed error or heading')
    s().setMessage('Notification smoke confirmation', true, undefined, 'success')
    await until('arrival while inbox open', () => inbox.querySelector('[data-kind="success"]'))
    s().setNotificationToast({
      message: 'Notification smoke warning',
      sessions: [],
      kind: 'warning',
      heading: 'Usage limit',
    })
    s().setNotificationToast({
      message: 'Unrelated agent alert',
      sessions: [{ sid: 'smoke-notification', label: 'Smoke agent' }],
    })
    // Match by message: a real usage warning on this machine can share the heading.
    const warning = await until('standalone notice in inbox', () =>
      Array.from(inbox.querySelectorAll('.notification-entry'))
        .find((entry) => entry.textContent.includes('Notification smoke warning'))
        ?.querySelector('[aria-label="Dismiss Usage limit"]'),
    )
    warning.click()
    await until(
      'matching standalone notice dismissed',
      () =>
        !s().notificationHistory.some((entry) => entry.message === 'Notification smoke warning') &&
        !s().notificationToast?.notice,
    )
    if (s().notificationToast?.sessions[0]?.sid !== 'smoke-notification')
      throw new Error('Dismissing a standalone notice removed an unrelated agent link')
    inbox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await until(
      'inbox Escape returns focus',
      () => !document.querySelector('#notification-inbox') && document.activeElement === bell,
    )
    if (document.querySelector('.toast-region').textContent.includes('Notification smoke warning'))
      throw new Error('Dismissed standalone notice reappeared after closing the inbox')
    s().setNotificationToast(null)
    s().setNotifications({ ...s().notifications, confirmations: true })
    s().setMessage('Notification smoke failure', false, undefined, 'error')
    bell.click()
    await until('reopened inbox', () => document.querySelector('#notification-inbox'))
    Array.from(document.querySelectorAll('#notification-inbox button'))
      .find((button) => button.textContent === 'Clear history')
      .click()
    await until('empty inbox', () =>
      document.querySelector('#notification-inbox').textContent.includes('No notifications yet.'),
    )
    document.querySelector('[aria-label="Close notifications"]').click()
    s().setMessage('')
    if (
      document.querySelector(
        '.workspace-rail [aria-label="Project"], .workspace-rail [aria-label="Worktree"]',
      )
    )
      throw new Error('Project and Worktree still have duplicate rail entry points')
    for (const label of ['Project', 'Worktree']) {
      smoke.selectPanel(null)
      await until('panel closed', () => !document.querySelector('.utility-panel'))
      const trigger = context.querySelector(`[aria-label="${label}"]`)
      if (!trigger.getClientRects().length) throw new Error(`${label} footer control is hidden`)
      const before = document.querySelector('.workspace-main').getBoundingClientRect()
      trigger.click()
      const panel = await until(`${label} breadcrumb opens panel`, () =>
        document.querySelector(`#workspace-${label.toLowerCase()}-popover`),
      )
      const after = document.querySelector('.workspace-main').getBoundingClientRect()
      const bounds = panel.getBoundingClientRect()
      if (
        document.querySelector('.utility-panel, .utility-resize') ||
        before.width !== after.width ||
        before.left !== after.left ||
        bounds.bottom > document.querySelector('.workspace-footer').getBoundingClientRect().top ||
        bounds.left < 0 ||
        bounds.right > innerWidth ||
        bounds.top < 0
      )
        throw new Error(`${label} popover shifts the workspace or clips`)
      if (trigger.getAttribute('aria-expanded') !== 'true')
        throw new Error(`${label} breadcrumb does not reflect the open panel`)
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await until(
        `${label} focus restored`,
        () => !document.querySelector('.utility-panel') && document.activeElement === trigger,
      )
    }
    smoke.selectPanel('project')
    if (/mac/i.test(navigator.userAgent)) {
      await until(
        'native Save enabled with project',
        async () =>
          (await smoke.inspectNativeMenu()).find(([id]) => id === 'patchbay:action:save')?.[2],
      )
      await smoke.nativeMenuAction('action:notifications')
      const settings = await until('native action opens settings', () =>
        document.querySelector('[aria-label="Notifications"][role="dialog"]'),
      )
      settings.querySelector('[aria-label="Close Notifications"]').click()
    }
    const first = s().nodes[0]
    s().updateComponent(first.id, {
      terminals: [
        {
          id: 'counter',
          name: 'Counter',
          kind: 'task',
          command: 'echo process:$$; i=0; while :; do echo number:$i; i=$((i+1)); sleep 0.1; done',
        },
      ],
    })
    s().select(first.id)
    s().setView('plan')
    s().toggleHighlight(first.id)
    await smoke.startTerminal(first.id, 'counter')
    const sidOne = smoke.sessionId(first.id, 'counter')
    await until('first counter', () => s().sessions[sidOne]?.running)
    const projectButton = await until('sole project name and running count', () => {
      const tab = switcher()
      return (
        tab?.textContent.includes(one.project.name) &&
        tab.parentElement.querySelector('.worktree-tag.running')?.textContent === '1 running' &&
        tab
      )
    })
    if (
      projectButton.textContent.trim() !== one.project.name ||
      projectButton.title !== one.project.root
    )
      throw new Error('Running count changed the project button name or path tooltip')
    const dot = projectButton.parentElement.querySelector('.worktree-tag.running .status-dot')
    if (getComputedStyle(dot).animationName !== 'none')
      throw new Error('Project running count dot must remain static')
    // Both Project close entry points must confirm while work is running.
    const confirmations = []
    const stopAnswering = smoke.answerConfirms((message) => {
      confirmations.push(message)
      return false
    })
    try {
      ;(await projectMenu()).querySelector(`[aria-label="Close ${one.project.name}"]`).click()
      await until('rail close confirmation', () => confirmations.length === 1)
      document.querySelector('[aria-label="Project actions"]').click()
      const closeAction = await until('Close project menu item', () =>
        [...document.querySelectorAll('[role="menuitem"]')].find(
          (button) => button.textContent === 'Close project',
        ),
      )
      closeAction.click()
      await until('Project action close confirmation', () => confirmations.length === 2)
      if (!s().projects[one.id] || !s().sessions[sidOne]?.running)
        throw new Error('Canceling project close changed running work')
    } finally {
      stopAnswering()
    }
    // Rail and dock remain usable down to the native minimum window size.
    const originalSize = { width: innerWidth, height: innerHeight }
    const originalPanelWidth = localStorage.getItem('patchbay.utilityPanelWidth')
    const originalProjects = s().projects
    const originalOrder = s().projectOrder
    try {
      smoke.store.setState({
        projects: {
          ...originalProjects,
          [one.id]: {
            ...originalProjects[one.id],
            name: 'A deliberately long project name '.repeat(5),
          },
        },
      })
      const rail = document.querySelector('.workspace-rail')
      const labels = [...rail.querySelectorAll(':scope > button[aria-pressed]')].map((b) =>
        b.getAttribute('aria-label'),
      )
      if (
        labels.join(',') !==
        'Navigation,Plan,Build,Review,Chat mode,Git,Auto mode,Stack,Sessions,Usage'
      )
        throw new Error('Rail order changed')
      for (const width of [1440, 1200, 900]) {
        await smoke.resizeWindow(width, width === 900 ? 600 : originalSize.height)
        await until(`viewport ${width}`, () => Math.abs(innerWidth - width) <= 1)
        await sleep(100)
        const breadcrumb = document.querySelector('.workspace-context')
        const footer = document.querySelector('.workspace-footer').getBoundingClientRect()
        const projectButton = breadcrumb.querySelector('[aria-label="Project"]')
        const worktreeButton = breadcrumb.querySelector('[aria-label="Worktree"]')
        const searchBox = document.querySelector('.top-bar input').getBoundingClientRect()
        if (
          projectButton.getBoundingClientRect().width < 32 ||
          worktreeButton.getBoundingClientRect().width < 32 ||
          breadcrumb.getBoundingClientRect().bottom > footer.bottom ||
          breadcrumb.getBoundingClientRect().top < footer.top ||
          breadcrumb.getBoundingClientRect().right > innerWidth ||
          Math.abs(footer.bottom - innerHeight) > 1 ||
          searchBox.width < 160 ||
          Math.abs(searchBox.left + searchBox.width / 2 - innerWidth / 2) > 1
        )
          throw new Error(`Footer controls clip or search is off center at ${width}px`)
        for (const button of rail.querySelectorAll(':scope > button')) {
          const box = button.getBoundingClientRect()
          // Rail tooltips render on hover or focus (RailTooltip), so check the name they show.
          if (
            box.width < 30 ||
            box.height < 30 ||
            box.bottom > innerHeight ||
            !button.getAttribute('aria-label')
          )
            throw new Error('Rail clips a hit target or lacks a name')
        }
        smoke.selectPanel('usage')
        const panel = await until('docked usage panel', () =>
          document.querySelector('.utility-panel'),
        )
        const workspace = document.querySelector('.workspace-main')
        if (panel.getBoundingClientRect().right > workspace.getBoundingClientRect().left + 1)
          throw new Error('Panel overlaps workspace')
        if (workspace.clientWidth < 400) throw new Error('Panel leaves no usable workspace')
        const resize = document.querySelector('[aria-label="Resize utility panel"]')
        resize.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        await sleep(50)
        if (!localStorage.getItem('patchbay.utilityPanelWidth'))
          throw new Error('Panel width not persisted')
      }
      // Every utility fits the narrow dock, including expanded configuration.
      for (const id of ['project', 'worktree', 'auto', 'stack', 'usage']) {
        smoke.selectPanel(id)
        const panel = await until(`${id} panel`, () =>
          document.querySelector(`:is(.utility-panel, .workspace-popover)[data-panel="${id}"]`),
        )
        panel.style.width = '240px'
        await sleep(100)
        const scroll = panel.querySelector('.utility-scroll, .workspace-popover-content')
        if (scroll.scrollWidth > scroll.clientWidth + 1)
          throw new Error(`${id} panel overflows at minimum width`)
        if (id === 'project') {
          const savedEntry = s().projects[one.id]
          try {
            for (const status of [
              { mapSave: { status: 'error', error: 'Smoke save failure' } },
              { mapSave: { status: 'conflict' } },
              { conflict: one.project, unavailable: 'Folder is unavailable' },
            ]) {
              smoke.store.setState({
                projects: { ...s().projects, [one.id]: { ...savedEntry, ...status } },
              })
              await sleep(100)
              const row = switcher().parentElement
              const warning = row.querySelector('.project-status .worktree-tag.bad')
              if (!warning || !row.querySelector('.worktree-tag.running'))
                throw new Error('Project warning or running count missing')
              if (scroll.scrollWidth > scroll.clientWidth + 1)
                throw new Error('Project warning and running count overflow at minimum width')
              const bounds = row.getBoundingClientRect()
              const close = row.querySelector('.panel-row-actions').getBoundingClientRect()
              if (
                row.querySelector('.project-name').getBoundingClientRect().width < 32 ||
                close.right > bounds.right ||
                close.top < bounds.top ||
                close.bottom > bounds.bottom
              )
                throw new Error('Project status collapses the name or displaces the close button')
            }
          } finally {
            smoke.store.setState({ projects: { ...s().projects, [one.id]: savedEntry } })
          }
        }
        for (const details of panel.querySelectorAll('.rail-details')) {
          if (details.open) throw new Error(`${id} configuration starts expanded`)
          details.open = true
        }
        await sleep(100)
        if (scroll.scrollWidth > scroll.clientWidth + 1)
          throw new Error(`${id} expanded configuration overflows at minimum width`)
      }
      smoke.selectPanel('project')
      await until('Project panel restored', () =>
        document.querySelector('#workspace-project-popover'),
      )
      const planButton = document.querySelector('.workspace-rail [aria-label="Plan"]')
      planButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      planButton.click()
      await until(
        'outside click closes project popover',
        () => s().view === 'plan' && !document.querySelector('#workspace-project-popover'),
      )
      document.querySelector('.workspace-rail [aria-label="Sessions"]').click()
      await until(
        'exclusive Sessions panel',
        () =>
          document.querySelector('[aria-label="Sessions panel"]') &&
          !document.querySelector('#workspace-project-popover'),
      )
      const sessions = await until('portalled Sessions content', () =>
        document.querySelector('[aria-label="Workspace sessions"]'),
      )
      const filter = sessions.querySelector('select')
      filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      if (s().utilityPanel !== 'sessions') throw new Error('Escape in a select closed Sessions')
      sessions.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await until(
        'Escape closes portalled Sessions',
        () => !document.querySelector('.utility-panel'),
      )
      // A failed map save must remain visible with the Project panel closed.
      const savedEntry = s().projects[one.id]
      smoke.store.setState({
        projects: {
          ...s().projects,
          [one.id]: { ...savedEntry, mapSave: { status: 'error', error: 'Smoke save failure' } },
        },
      })
      await until('visible save failure', () =>
        document
          .querySelector('.workspace-main [role="alert"]')
          ?.textContent.includes('Map save failed'),
      )
      const projectButton = document.querySelector('.workspace-context [aria-label="Project"]')
      if (!projectButton.title.includes('Map save failed'))
        throw new Error('Project breadcrumb lost the save failure indicator')
      smoke.store.setState({ projects: { ...s().projects, [one.id]: savedEntry } })
      const search = document.querySelector('.top-bar input')
      if (
        search.getBoundingClientRect().height !== 28 ||
        search.getBoundingClientRect().width > 520
      )
        throw new Error('Search is no longer compact')
      if (/mac/i.test(navigator.userAgent) && search.getBoundingClientRect().left < 88)
        throw new Error('Search overlaps native window controls')
      search.focus()
      await until('combined search', () => document.querySelector('.search-results'))
      if (
        !document.querySelector('[role="group"][aria-label="Files"]') ||
        !document.querySelector('[role="group"][aria-label="Commands"]')
      )
        throw new Error('Search groups missing')
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await until('search dismissed', () => !document.querySelector('.search-results'))
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'p', metaKey: true, shiftKey: true, bubbles: true }),
      )
      await until(
        'commands prioritized and focused',
        () =>
          document.activeElement === search &&
          document.querySelector('.search-results h3')?.textContent === 'Commands',
      )
      // Closing results by an outside click can leave focus on the search input.
      const type = (value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(search, value)
        search.dispatchEvent(new Event('input', { bubbles: true }))
      }
      type('Notifications')
      await until('notification command selected', () =>
        document.querySelector('[data-command-id="notifications"][aria-selected="true"]'),
      )
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      await until('outside click closes search', () => !document.querySelector('.search-results'))
      if (document.activeElement !== search)
        throw new Error('Outside click unexpectedly moved focus')
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await sleep(100)
      if (document.querySelector('[aria-label="Notifications"][role="dialog"]'))
        throw new Error('Enter executed a hidden search result')
      let storeWrites = 0
      const unsubscribe = smoke.store.subscribe(() => storeWrites++)
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      unsubscribe()
      if (storeWrites) throw new Error('A closed search wrote to the store on an outside click')
      type('Notification')
      await until('typing reopens results', () => document.querySelector('.search-results'))
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    } finally {
      smoke.store.setState({ projects: originalProjects, projectOrder: originalOrder })
      smoke.selectPanel(null)
      if (originalPanelWidth === null) localStorage.removeItem('patchbay.utilityPanelWidth')
      else localStorage.setItem('patchbay.utilityPanelWidth', originalPanelWidth)
      await smoke.resizeWindow(originalSize.width, originalSize.height)
      s().setView('plan')
    }
    await smoke.openComponentWindow(first.id, first.data.name)
    const two = await smoke.openSecondProject()
    smoke.acceptOpened(two)
    // Identical component/terminal identifiers must remain isolated.
    const project = s().toProject()
    s().syncProject({
      ...project,
      components: [
        {
          ...one.project.components[0],
          id: first.id,
          path: '.',
          terminals: [
            { id: 'counter', name: 'Counter', kind: 'task', command: 'echo second-only; sleep 30' },
          ],
        },
      ],
      links: [],
    })
    smoke.store.setState({ dirty: true })
    s().select(first.id)
    await smoke.startTerminal(first.id, 'counter')
    const sidTwo = smoke.sessionId(first.id, 'counter')
    if (sidOne === sidTwo) throw new Error('Project session IDs collided')
    await until('second counter', () => s().sessions[sidTwo]?.running)
    if (!s().sessions[sidOne]?.running) throw new Error('Switching stopped the first project')
    const projectsPanel = await projectMenu()
    const firstCard = [...projectsPanel.querySelectorAll('.panel-list-row')].find(
      (row) => row.querySelector('button[aria-pressed]')?.title === one.project.root,
    )
    firstCard.querySelector('.project-status').click()
    await until('project selected from status background', () => s().activeProjectId === one.id)
    if (s().view !== 'plan' || !s().highlighted.includes(first.id))
      throw new Error('Project layout/scope was lost')
    await until('continued output', () => smoke.terminalText(sidOne).text.includes('number:3'))
    s().activateProject(two.id)
    if (s().view !== 'navigation' || s().highlighted.length)
      throw new Error('Layouts leaked across projects')
    if (!(await smoke.flushMapSaves())) throw new Error('Disposable map saves failed')
    for (const opened of [await smoke.openProject(), await smoke.openSecondProject()]) {
      if (!opened.project.components.some((c) => c.terminals.some((t) => t.id === 'counter')))
        throw new Error('Synthetic counter preset was not persisted to its disposable map')
    }
    s().closeProject(one.id)
    await smoke.reconcileSessions()
    if (!s().sessionRecords.some((r) => r.id === sidOne && r.snapshot.running))
      throw new Error('Detached work is absent from Sessions')
    await smoke.report(
      'PASS workspace: project recovery/name/running count, rail order and hit targets, dock resizing/persistence, minimum viewport, grouped search and shortcuts, two project identities, live pop-out, tab switches, independent planner/layout, detached session discovery',
    )
  } catch (e) {
    await smoke.report(`FAIL workspace: ${e.message ?? e}`)
  }
})()
