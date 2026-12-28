;(async () => {
  if (new URLSearchParams(location.search).has('component')) return
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (name, check, timeout = 90000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const value = await check()
      if (value) return value
      await sleep(50)
    }
    throw new Error(`Timed out: ${name}`)
  }
  const assert = (ok, text) => {
    if (!ok) throw new Error(text)
  }
  const smoke = await until('smoke handles', () => window.__patchbaySmoke)
  const state = () => smoke.store.getState()
  try {
    await until('restore', () => !state().restoring && state().serviceConnected)
    state().setPaletteOpen(true)
    const notifications = await until('Notifications command without a project', () =>
      document.querySelector('[data-command-id="notifications"]'),
    )
    assert(!notifications.disabled, 'Notifications requires a project')
    notifications.click()
    const panel = await until('Notifications panel', () =>
      document.querySelector('[role="dialog"][aria-label="Notifications"]'),
    )
    const toggles = [...panel.querySelectorAll('input[type="checkbox"]')]
    assert(toggles.length === 10, 'Missing notification settings')
    toggles[0].click()
    await until('notifications disabled', () => !toggles[0].checked)
    assert(
      toggles
        .slice(1)
        .filter((input) => input !== toggles[4])
        .every((input) => input.matches(':disabled')),
      'Event controls remain enabled',
    )
    toggles[0].click()
    await until('notifications enabled', () => toggles[0].checked)
    for (const [index, key] of ['needsInput', 'autoRuns', 'merged', 'actionProblems'].entries()) {
      toggles[index + 1].click()
      await until(`${key} disabled`, () => !toggles[index + 1].checked)
      assert(
        smoke.workspaceDocument().settings.notifications[key] === true,
        'Unsaved setting was persisted',
      )
      toggles[index + 1].click()
      await until(`${key} enabled`, () => toggles[index + 1].checked)
    }
    ;[...panel.querySelectorAll('button')]
      .find((b) => b.textContent === 'Send test notification')
      .click()
    await until('test notification recorded', () => smoke.notificationLog.length > 0)
    panel.querySelector('[aria-label="Close Notifications"]').click()
    state().setNotifications({
      ...state().notifications,
      finished: true,
      failed: true,
      usageLimits: true,
      confirmations: true,
    })
    smoke.notificationLog.length = 0
    await smoke.agentHooksConfigure('codex', true)
    smoke.acceptOpened(await smoke.openProject())
    const projectId = state().project.id
    state().setMessage('Notification regression: keep this error')
    // Only agents notify (commands' links are pruned), so the links name the fixture's agent.
    const notificationSid = smoke.sessionId('root', 'notifier')
    state().setNotificationToast({
      message: 'Agent finished — notification fixture',
      sessions: [{ sid: notificationSid, label: 'Root' }],
    })
    await until('independent notification toast', () =>
      document.querySelector('[aria-label="Dismiss notification"]'),
    )
    assert(
      document.querySelector('.toast-region').textContent.includes('keep this error'),
      'Notification replaced the persistent error',
    )
    // A tracked link whose session no longer shows that event drops out; an untracked one stays.
    state().setNotificationToast({
      message: 'Agent finished — stale fixture',
      sessions: [{ sid: 'stale-session', label: 'Stale', kind: 'finished', atMs: Date.now() }],
    })
    await until(
      'stale notification link dropped',
      () =>
        state().notificationToast?.sessions.length === 1 &&
        state().notificationToast.sessions[0].sid === notificationSid,
    )
    document.querySelector('[aria-label="Dismiss notification"]').click()

    await until('notification card dismissed', () => !state().toastCards.some((c) => c.link))
    assert(
      !state().notificationHistory.some((n) => n.link?.sid === notificationSid),
      'Dismissed link retained',
    )
    await until('notification dismissed', () => !state().notificationToast)
    assert(
      state().message === 'Notification regression: keep this error',
      'Dismissing notification cleared the persistent error',
    )
    const plannerNotificationSid = smoke.sessionId(
      '@plan',
      state().devices.find((d) => d.kind === 'agent')?.id ?? 'claude',
    )
    const rootNotificationMessage = `Root needs input — ${'LongUnbrokenDetail'.repeat(12)}`
    state().setNotificationToast({
      message: rootNotificationMessage,
      sessions: [{ sid: notificationSid, label: 'Root', message: rootNotificationMessage }],
    })
    // A later batch must retain the first unread link even if native delivery was suppressed.
    state().setNotificationToast({
      message: 'Planner finished',
      sessions: [{ sid: plannerNotificationSid, label: 'Planner', message: 'Planner finished' }],
    })
    await until(
      'both unread notification links',
      () => document.querySelectorAll('.toast-text button').length === 2,
    )
    const notificationRows = [...document.querySelectorAll('.notification-row')]
    assert(
      notificationRows
        .map((row) => row.querySelector('.notification-message').textContent)
        .join('|') === `${rootNotificationMessage}|Planner finished`,
      'Notifications lost their separate cards',
    )
    assert(
      notificationRows.every((row) => row.querySelector('button').textContent === 'View'),
      'Notification buttons repeat their labels',
    )
    assert(
      notificationRows.every((row) => row.scrollWidth <= row.clientWidth),
      'Notification rows scroll horizontally',
    )
    const rootNotificationText = notificationRows[0].querySelector('.notification-message')
    assert(
      rootNotificationText.getBoundingClientRect().height >
        parseFloat(getComputedStyle(rootNotificationText).lineHeight),
      'Long notification text does not wrap',
    )
    assert(rootNotificationText.title === rootNotificationMessage, 'Full notification title lost')
    const viewNotification = await until('notification session link', () =>
      document.querySelector('.notification-row button[aria-label="View Root"]'),
    )
    viewNotification.click()
    await until(
      'notification reveals its session',
      () => state().view === 'implementation' && state().activeSession === notificationSid,
    )
    await until(
      'viewing one notification retains the other link',
      () =>
        state().notificationToast?.sessions.length === 1 &&
        document.querySelector('.notification-row button[aria-label="View Planner"]'),
    )
    assert(
      state().notificationToast.sessions[0].sid === plannerNotificationSid,
      'Viewing Root cleared the Planner notification',
    )
    assert(
      state().message === 'Notification regression: keep this error',
      'Following notification cleared the persistent error',
    )
    document.querySelector('[aria-label="Dismiss notification"]').click()
    await until(
      'remaining notification card dismissed',
      () => !state().toastCards.some((c) => c.link),
    )
    state().setNotificationToast(null)
    await until('remaining notification dismissed', () => !state().notificationToast)
    // An alert left with no links hides itself.
    state().setNotificationToast({
      message: 'Agent finished — stale fixture',
      sessions: [{ sid: 'stale-session', label: 'Stale', kind: 'finished', atMs: Date.now() }],
    })
    await until('alert without current links hidden', () => !state().notificationToast)
    state().setMessage('')
    const trees = await smoke.gitWorktrees()
    const source = trees.find((w) => w.branch === 'feature')
    const task = await smoke.taskAttach(source.path, 'Auto fixture', [])
    await smoke.refreshTasks()
    state().setActiveTask(task.id)
    state().setView('review')
    const fixtureDir = state().project.root.replace(/\/project$/, '')
    smoke.store.setState({ devices: [] })
    const autoButton = await until('Auto button', () =>
      document.querySelector('.workspace-rail [aria-label="Auto mode"]'),
    )
    autoButton.click()
    await until('Auto dialog before presets load', () =>
      document.querySelector('.auto-content select'),
    )
    const awakeToggle = await until('keep-awake toggle', () =>
      document.querySelector('.auto-check input'),
    )
    assert(!awakeToggle.checked, 'Keep awake must default off')
    awakeToggle.click()
    await until(
      'global keep-awake preference',
      () => smoke.workspaceDocument().settings.autoKeepAwake === true,
    )
    await until('idle power status', () =>
      document.querySelector('.auto-check[data-power="inactive"]'),
    )
    awakeToggle.click()
    await until(
      'keep-awake disabled',
      () => smoke.workspaceDocument().settings.autoKeepAwake === false,
    )
    smoke.store.setState({
      devices: [
        {
          id: 'auto-fixture',
          name: 'Auto fixture',
          command: `'${fixtureDir}/codex'`,
          kind: 'agent',
          adapter: 'codex',
          category: 'agent',
          source: 'user',
        },
      ],
    })
    await until('Start enabled after presets arrive', () => {
      const start = [...document.querySelectorAll('.auto-content button')].find(
        (b) => b.textContent === 'Start',
      )
      return start && !start.disabled
    })
    const rounds = document.querySelector('.auto-content input[type="number"]')
    const start = document.querySelector('.auto-content .auto-start')
    const setRounds = (value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(rounds, value)
      rounds.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const previousRounds = rounds.value
    setRounds('')
    await until('Start disabled while Fix rounds is empty', () => start.disabled)
    rounds.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    assert(rounds.value === '' && start.disabled, 'Leaving an empty Fix rounds enabled Start')
    setRounds('0')
    await until('Start enabled with zero Fix rounds', () => !start.disabled)
    setRounds(previousRounds)
    assert(
      [...document.querySelectorAll('.auto-content select')].some(
        (s) => s.value === 'auto-fixture',
      ),
      'Loaded preset was not selected',
    )
    autoButton.click()
    const stages = []
    const firstRun = (s = state()) =>
      s.activeTask === task.id ? s.auto : s.taskWorkspaces[task.id]?.auto
    const unsubscribe = smoke.store.subscribe((s) => {
      const run = firstRun(s)
      if (run && stages.at(-1) !== run.stage) stages.push(run.stage)
    })
    await smoke.startAuto(projectId, task.id, {
      background: true,
      goal: 'Finish the fixture task',
      effort: 'light',
      device: 'auto-fixture',
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    await until(
      'Auto progress with panel closed',
      () =>
        !document.querySelector('.auto-content') &&
        !document.querySelector('.workspace-status') &&
        document.querySelector('.workspace-rail [aria-label="Auto mode"] .rail-status') &&
        document
          .querySelector('.workspace-rail [aria-label="Auto mode"]')
          ?.getAttribute('aria-description')
          ?.includes('Running'),
    )
    state().setActiveTask(null, true)
    await until('background fix to merge approval', () => {
      assert(state().activeTask === null, 'Background fix switched the active worktree')
      assert(state().view === 'review', 'Background fix changed the current view')
      const run = firstRun()
      if (['failed', 'paused'].includes(run?.status)) throw new Error(run.reason)
      return run?.stage === 'mergeGate' && run.status === 'waitingOnYou'
    })
    assert(stages.join(',') === 'review,fix,review,mergeGate', `Wrong stage sequence ${stages}`)
    assert(firstRun().round === 1, 'Fix budget counter did not advance')
    assert(
      smoke.attentionItems(state()).some((item) => item.auto),
      'Auto merge approval missing from attention',
    )
    state().setActiveTask(task.id)
    smoke.selectPanel('auto')
    const merge = await until('Merge now button', () =>
      [...document.querySelectorAll('button')].find((b) => b.textContent === 'Merge now'),
    )
    const trigger = await until('Change stage button', () =>
      document.querySelector('.auto-redirect-trigger'),
    )
    trigger.click()
    const items = await until('Change stage menu', () => {
      const list = [...document.querySelectorAll('.auto-redirect-menu [role^="menuitem"]')]
      return list.length ? list : undefined
    })
    assert(
      !items.some((el) => /\b(Done|Merge)\b(?! approval)/.test(el.textContent ?? '')),
      'Unsafe Auto stage menu',
    )
    const reviewItem = items.find((el) => (el.textContent ?? '').includes('Review'))
    assert(reviewItem, 'Review stage missing from Change stage menu')
    reviewItem.click()
    const cancelChange = await until('Change stage confirmation', () =>
      [...document.querySelectorAll('.confirm-dialog button')].find(
        (b) => b.textContent === 'Cancel',
      ),
    )
    cancelChange.click()
    await until('Cancel stage change', () => !document.querySelector('.confirm-dialog'))
    assert(firstRun().stage === 'mergeGate', 'Cancel changed Auto')
    merge.click()
    await until('done', () => {
      if (['failed', 'paused'].includes(state().auto?.status)) throw new Error(state().auto.reason)
      return state().auto?.status === 'done'
    })
    unsubscribe()
    const outcome = await smoke.mergeOutcome(state().toProject(), {
      source: source.path,
      sourceBranch: 'feature',
      destination: state().project.root,
      destinationBranch: 'main',
    })
    assert(outcome === 'merged', `Wrong outcome ${outcome}`)
    assert(
      stages.join(',') === 'review,fix,review,mergeGate,merge,done',
      `Wrong full sequence ${stages}`,
    )
    const layout = smoke.workspaceDocument().projects[0].layout
    assert(smoke.restoredLayout(layout).auto.status === 'done', 'Restored Auto lost its finish')
    const unfinished = smoke.restoredLayout({
      ...layout,
      auto: { ...layout.auto, status: 'running' },
    })
    assert(unfinished.auto.status === 'paused', 'Restored Auto continued without approval')
    const description = await smoke.taskCreate({
      title: 'Description fixture',
      branch: 'auto-description',
      base: 'main',
      components: [],
    })
    await smoke.refreshTasks()
    state().setActiveTask(task.id)
    const backgroundRun = () => state().taskWorkspaces[description.id]?.auto
    const descriptionStages = []
    const unsubscribeDescription = smoke.store.subscribe((s) => {
      const run = s.taskWorkspaces[description.id]?.auto
      if (run && descriptionStages.at(-1) !== run.stage) descriptionStages.push(run.stage)
    })
    await smoke.startAuto(projectId, description.id, {
      autonomous: true,
      goal: 'Finish the fixture task',
      effort: 'standard',
      device: 'auto-fixture',
      merge: { mode: 'auto', destinationBranch: 'main' },
    })
    await until('background description to automatic merge', () => {
      assert(state().activeTask === task.id, 'Background Auto switched the active worktree')
      assert(state().view === 'review', 'Background Auto changed the current view')
      const run = backgroundRun()
      if (['failed', 'paused', 'waitingOnYou'].includes(run?.status)) throw new Error(run.reason)
      return run?.status === 'done'
    })
    unsubscribeDescription()
    assert(backgroundRun().autonomous === true, 'Autonomous execution preference was lost')
    assert(
      backgroundRun().log.some((l) => l.text.startsWith('Recovery 1/3:')),
      'Missing autonomous recovery decision',
    )
    assert(
      descriptionStages.join(',') === 'plan,implement,validate,review,mergeGate,merge,done',
      `Wrong description sequence ${descriptionStages}`,
    )
    assert(
      backgroundRun().validation.length === 1 &&
        backgroundRun().validation[0].results.every((r) => r.outcome === 'passed'),
      'Affected validation did not run and pass',
    )
    const backgroundLayout = smoke.workspaceDocument().projects[0].layout
    const restoredBackground =
      smoke.restoredLayout(backgroundLayout).taskWorkspaces[description.id].auto
    assert(restoredBackground.autonomous === true, 'Restore lost autonomous execution')
    assert(unfinished.auto.pauseKind === 'restored', 'Restore lost its pause kind')
    // The project folder on main has no branch to review against, so Auto runs there in place.
    const root = state().project.root
    const startHead = (await smoke.gitWorktrees()).find((w) => w.path === root).head
    const folderRun = (s = state()) => (s.activeTask === null ? s.auto : s.taskWorkspaces['']?.auto)
    const inPlaceStages = []
    const unsubscribeInPlace = smoke.store.subscribe((s) => {
      const run = folderRun(s)
      if (run && inPlaceStages.at(-1) !== run.stage) inPlaceStages.push(run.stage)
    })
    await smoke.startAuto(projectId, null, {
      autonomous: true,
      goal: 'Finish the fixture task',
      effort: 'light',
      device: 'auto-fixture',
      merge: { mode: 'ask', destinationBranch: 'main' },
    })
    assert(folderRun()?.baseCommit === startHead, 'In-place run did not pin its Start commit')
    await until('in-place run to Done', () => {
      assert(state().activeTask === task.id, 'In-place Auto switched the active worktree')
      const run = folderRun()
      if (['failed', 'paused', 'waitingOnYou'].includes(run?.status)) throw new Error(run.reason)
      return run?.status === 'done'
    })
    unsubscribeInPlace()
    assert(
      inPlaceStages.join(',') === 'plan,implement,review,done',
      `Wrong in-place sequence ${inPlaceStages}`,
    )
    assert(folderRun().reason === 'Review is clean', `In-place run ended: ${folderRun().reason}`)
    const endHead = (await smoke.gitWorktrees()).find((w) => w.path === root).head
    assert(endHead !== startHead, 'In-place implementation did not commit on main')
    // A future schedule holds power without launching an agent or changing scheduler rules.
    const completedAuto = state().auto
    smoke.store.setState({
      auto: {
        ...completedAuto,
        status: 'paused',
        pauseKind: 'scheduled',
        resumeTrigger: { kind: 'time', atMs: Date.now() + 3600000 },
      },
      workspaceSettings: { ...state().workspaceSettings, autoKeepAwake: true },
    })
    if (!document.querySelector('.auto-check input'))
      document.querySelector('.workspace-rail [aria-label="Auto mode"]').click()
    const powerStatus = await until('scheduled power status', () => {
      const status = document.querySelector('.auto-check')?.dataset.power
      return status && status !== 'inactive' && status
    })
    if (powerStatus === 'unavailable') throw new Error('Native sleep prevention unavailable')
    console.log(
      `Power smoke: ${powerStatus === 'active' ? 'active on AC' : 'inactive on battery/unknown power'}`,
    )
    smoke.store.setState({ auto: completedAuto })
    await until('power released after completed run', () =>
      document.querySelector('.auto-check[data-power="inactive"]'),
    )
    smoke.store.setState({
      workspaceSettings: { ...state().workspaceSettings, autoKeepAwake: false },
    })
    const autoControl = (label, root = document) =>
      [...root.querySelectorAll('button')].find((button) => button.textContent.trim() === label)
    const stopDialog = (label) => document.querySelector(`[role="dialog"][aria-label="${label}"]`)
    const replacementTask = state().activeTask
    const pausedRun = {
      ...completedAuto,
      status: 'paused',
      goal: 'Previous Auto goal',
      round: 2,
      overrides: { maxRounds: 4 },
      sessionId: undefined,
      laneSessions: undefined,
    }
    smoke.store.setState({ auto: pausedRun })
    const replace = await until('paused Auto offers replacement setup', () =>
      autoControl('Stop and configure new run'),
    )
    assert(autoControl('Resume').classList.contains('primary'), 'Resume lost primary position')
    replace.click()
    const configure = await until('replacement-stop confirmation', () =>
      stopDialog('Stop and configure new run'),
    )
    assert(configure.textContent.includes('Previous Auto goal'), 'Stop did not name its run')
    assert(
      configure.textContent.includes('zero fix rounds'),
      'Stop did not explain the budget reset',
    )
    autoControl('Stop run', configure).click()
    const goal = await until('prefilled replacement setup', () => {
      const field = document.querySelector('.auto-goal-field textarea')
      return field?.value === pausedRun.goal && field
    })
    assert(state().activeTask === replacementTask, 'Replacement setup switched worktrees')
    assert(document.activeElement === goal, 'Replacement setup did not focus the goal')
    assert(
      document.querySelector('.auto-content select').selectedOptions[0].value === '',
      'Replacement fixed the starting stage',
    )
    assert(
      document.querySelector('.auto-content input[type="number"]').value === '4',
      'Replacement lost its fix budget',
    )
    assert(
      state().auto.status === 'stopped' && autoControl('Start'),
      'Recovery launched a replacement',
    )

    // Chat's composer has no Auto control; the rail's Auto panel stops a run beside Chat.
    smoke.store.setState({ auto: { ...pausedRun, runId: 'chat-stop-auto' } })
    state().setChatMode(true)
    const chat = await until('Chat with paused Auto', () => document.querySelector('.simple-chat'))
    await until('Chat composer', () => chat.querySelector('.simple-composer'))
    assert(
      !chat.querySelector('.simple-composer [data-switch="auto"]'),
      'Chat composer still shows an Auto switch',
    )
    smoke.selectPanel('auto')
    const stopButton = await until('Auto panel Stop beside Chat', () =>
      document.querySelector('.auto-stop'),
    )
    stopButton.click()
    const stop = await until('Stop Auto run confirmation in Chat', () =>
      stopDialog('Stop Auto run'),
    )
    autoControl('Stop run', stop).click()
    await until('Auto stopped beside Chat', () => state().auto?.status === 'stopped')
    assert(state().chatMode, 'Stopping Auto from its panel left Chat')
    await smoke.report(
      'PASS Auto: review → fix → review → approval → merge → done; native Codex P-tag conversion and process exit, authoritative turns, scoped commit, attention, verified Git outcome, delayed presets, paused restore, autonomous recovery from a missing plan, background description planning/implementation/affected validation and automatic merge without switching worktrees or views, an in-place run on main from plan to Done against its Start commit, paused-run replacement setup, and stopping Auto from its panel beside Chat',
    )
  } catch (e) {
    await smoke.report(
      `FAIL Auto: ${e.message ?? e} ${e.stack ?? ''} ${JSON.stringify(state().auto)}`,
    )
  }
})()
