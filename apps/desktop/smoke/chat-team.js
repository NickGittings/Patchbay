// Real session transport and authenticated team commands, with disposable provider stand-ins.
;(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const until = async (name, check) => {
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      const value = await check()
      if (value) return value
      await sleep(80)
    }
    throw new Error(`Timed out: ${name}`)
  }
  const smoke = await until('smoke hooks', () => window.__patchbaySmoke)
  if (new URLSearchParams(location.search).has('component')) return
  const state = () => smoke.store.getState()
  const assert = (value, text) => {
    if (!value) throw new Error(text)
  }
  const button = (text, root = document) =>
    [...root.querySelectorAll('button')].find(
      (b) => b.textContent.trim() === text || b.getAttribute('aria-label') === text,
    )
  // React commits a click's update in a microtask; checking right after it skips a polling round.
  const soon = async (label, check) => {
    await Promise.resolve()
    return check() || until(label, check)
  }
  // Chat's ••• menu renders its items only while open.
  const chatMenu = async (text) => {
    const trigger = document.querySelector('[aria-label="Chat menu"]')
    if (trigger?.getAttribute('aria-expanded') !== 'true') trigger?.click()
    return soon(`chat menu: ${text}`, () =>
      button(text, document.querySelector('[role="menu"]') ?? document),
    )
  }
  // The agent team's power switch in Chat's composer, and its options caret's items.
  const teamSwitch = () => document.querySelector('.simple-composer [data-switch="team"]')
  const teamPower = () => teamSwitch()?.querySelector('.coordination-power')
  const teamOption = async (text) => {
    const trigger = teamSwitch()?.querySelector('[aria-label="Agent team options"]')
    if (trigger?.getAttribute('aria-expanded') !== 'true') trigger?.click()
    return soon(`team option: ${text}`, () =>
      button(text, document.querySelector('[role="menu"]') ?? document),
    )
  }
  const confirmDialog = (title) => document.querySelector(`[role="dialog"][aria-label="${title}"]`)
  const agentsTab = () =>
    [...document.querySelectorAll('.view-tabs button')].find((b) =>
      b.textContent.startsWith('Agents '),
    )
  // The tab is always present in Chat; its count shows whether this worktree has agents.
  const agentCount = () => Number(agentsTab()?.textContent.match(/^Agents (\d+)/)?.[1] ?? 0)
  const openAgents = async () => {
    ;(await until('Agents tab', agentsTab)).click()
    return until('Agents canvas', () => document.querySelector('.agent-canvas'))
  }
  const agentCard = (pane, text) =>
    [...pane.querySelectorAll('.agent-card')].find((card) => card.textContent.includes(text))
  const dismissCard = async (pane, text) => {
    agentCard(pane, text).querySelector('.agent-card-name').click()
    button(
      'Dismiss',
      await until('agent details', () => pane.querySelector('.agent-details')),
    ).click()
    await until('dismissed card', () => !agentCard(pane, text))
  }
  const input = (el, value, event = 'input') => {
    assert(el, 'missing input')
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new Event(event, { bubbles: true }))
  }
  try {
    await smoke.resizeWindow(1440, 900)
    smoke.acceptOpened(await smoke.openProject())
    const projectId = state().project.id
    const parent = state().project.root.replace(/\/project$/, '')
    state().setDevices([
      {
        id: 'team-agent',
        name: 'Team agent',
        kind: 'agent',
        category: 'agent',
        source: 'builtin',
        adapter: 'codex',
        command: `'${parent}/codex'`,
      },
    ])
    state().setAgentRoles({ worker: ['team-agent'] })
    await smoke.agentHooksConfigure('codex', true)
    await smoke.syncCurrentRoots()
    state().setChatMode(true)
    smoke.store.setState({
      workspaceSettings: { ...state().workspaceSettings, chatAgent: 'team-agent' },
    })
    const team = () => smoke.chatTeams.getState().teams[projectId]?.find((t) => t.task === null)
    await until('composer', () => document.querySelector('[aria-label="Message agent"]'))
    input(document.querySelector('[aria-label="Message agent"]'), 'delegate-fixture')
    await until('send enabled', () => button('Send') && !button('Send').disabled)
    button('Send').click()
    await until('bootstrap status', () =>
      document.querySelector('.simple-composer').textContent.includes('Starting Lead · Codex…'),
    )
    await until('persistent agent', () => team()?.lead.sessionId)
    const lead = team().lead.sessionId
    assert(
      document.querySelector('.chat-lead-pill')?.getAttribute('aria-label') === 'Lead: Team agent',
      'Composer does not identify the durable lead',
    )
    const jobs = () =>
      smoke.chatTeams
        .getState()
        .runs[projectId]?.filter((r) => r.chatTeam === team()?.id)
        .flatMap((r) => r.jobs) ?? []
    await until(
      'isolated workers',
      () => jobs().length === 2 && jobs().every((j) => j.task && j.sessionId),
    )
    assert(
      state().simple.log.filter((e) => e.kind === 'prompt' && e.text === 'delegate-fixture')
        .length === 1,
      'First user draft was duplicated',
    )
    assert(
      !state().simple.log.some((e) => e.kind === 'reply' && e.text === 'Ready'),
      'Internal bootstrap entered chat history',
    )
    const round = smoke.chatTeams.getState().runs[projectId].find((r) => r.chatTeam === team().id)
    for (const control of [
      { kind: 'pause' },
      { kind: 'stop' },
      { kind: 'retry', job: jobs()[0].id },
    ]) {
      let rejected = false
      try {
        await smoke.controlProviderRun(projectId, round.id, control)
      } catch (error) {
        rejected = String(error).includes('Chat Sub-builder controls')
      }
      assert(rejected, `Manual provider ${control.kind} bypassed chat team ownership`)
    }
    assert(document.querySelector('.agent-canvas'), 'Chat should open on the Agents tab')
    const workers = await openAgents()
    const workerButton = await until('worker terminal action', () => {
      const b = workers.querySelector('.agent-card[data-row="worker"] footer button')
      return b && !b.disabled && b
    })
    assert(
      workerButton.closest('.agent-card').textContent.includes('Sub-builder'),
      'Chat team assignment is missing its Sub-builder label',
    )
    workerButton.click()
    await until('worker drawer', () => document.querySelector('.simple-terminal-drawer'))
    assert(state().simple.selectedAgent === lead, 'opening worker changed composer recipient')
    assert(
      document.querySelector('.chat-lead-pill')?.getAttribute('aria-label') === 'Lead: Team agent',
      'worker replaced lead identity',
    )
    button('Close terminal', document.querySelector('.simple-terminal-drawer')).click()
    await until('worker drawer closed', () => !document.querySelector('.simple-terminal-drawer'))
    // Clear lead context runs immediately (recoverable via History + undo tray row) and stays
    // guarded while another composer action is pending.
    const unchangedGeneration = team().lead.generation
    const teamKey = smoke.simpleKey(projectId, null)
    smoke.simpleUi.getState().patch(teamKey, { pendingAction: true })
    const guardedClear = await chatMenu('Clear lead context')
    await until('fresh action guarded', () => guardedClear.disabled)
    guardedClear.click()
    assert(team().lead.generation === unchangedGeneration, 'pending action bypassed fresh guard')
    document.querySelector('[aria-label="Chat menu"]')?.click()
    await until('chat menu closed', () => !document.querySelector('[role="menu"]'))
    smoke.simpleUi.getState().patch(teamKey, { pendingAction: false })
    const originalGeneration = team().lead.generation
    ;(await chatMenu('Clear lead context')).click()
    assert(!confirmDialog('Clear lead context'), 'Clear lead context opened a confirmation dialog')
    await until('new lead conversation', () => team()?.lead.generation > originalGeneration)
    await until(
      'clear undo tray row',
      () =>
        document.querySelector('.chat-status-tray')?.textContent.includes('Context cleared') &&
        button('Reopen previous chat', document.querySelector('.chat-status-tray')),
    )
    state().setChatMode(false)
    state().setView('implementation')
    await until('worker results retained in background', () => jobs().every((j) => j.summary))
    await until('Build view mounted', () => document.querySelector('.implementation-view'))
    assert(!document.querySelector('[aria-label="Sub-builders"]'), 'Build showed chat assignments')
    state().setChatMode(true)
    await until('chat restored', () => agentsTab())
    assert(state().simple.selectedAgent === team().lead.sessionId, 'lead selection lost')
    assert(
      !document.querySelector('.simple-thread').textContent.includes('WORKER-SIDE-THREAD-ONLY'),
      'worker reply entered main transcript',
    )
    const results = await openAgents()
    await until('Agents minimap', () => results.querySelector('.react-flow__minimap'))
    await until('completed assignment in Agents', () =>
      agentCard(results, 'Inspected the committed baseline'),
    )
    // The worker may still be finishing a turn; its card then shows that before its summary.
    await until('code awaiting integration', () => agentCard(results, 'Implemented worker file'))
    agentCard(results, 'Inspected the committed baseline')
      .querySelector('[aria-label^="Dismiss "]')
      .click()
    await until(
      'dismissed from card',
      () => !agentCard(results, 'Inspected the committed baseline'),
    )
    assert(jobs().length === 2, 'Dismissal removed a coordination record')
    button('Undo', results).click()
    await until('undone dismissal', () => agentCard(results, 'Inspected the committed baseline'))
    await dismissCard(results, 'Inspected the committed baseline')
    await until('dismissed again', () => button('Restore', results))
    button('Map', results).click()
    await until('Agents canvas closed', () => !document.querySelector('.agent-canvas'))
    assert(!button('Open side thread'), 'Side-thread controls remain in Chat')
    const pause = await until('team switch on', () => {
      const power = teamPower()
      return power?.getAttribute('aria-pressed') === 'true' && !power.disabled && power
    })
    assert(
      pause.getAttribute('aria-label') === 'Agent team on. Click to pause it.',
      'Running team switch did not offer Pause',
    )
    assert(
      !button('Continue work', document.querySelector('[role="menu"]') ?? document) &&
        !button('Pause work', document.querySelector('[role="menu"]') ?? document),
      "Chat's menu still offered team work controls",
    )
    pause.click()
    await until('paused team', () => team().state === 'paused')
    const send = async (text) => {
      input(document.querySelector('[aria-label="Message agent"]'), text)
      const submit = await until('message enabled', () => {
        const b = button('Send') ?? button('Queue')
        return b && !b.disabled && b
      })
      submit.click()
      await until('message delivered', () =>
        state().simple.log.some((e) => e.kind === 'prompt' && e.text === text),
      )
    }
    smoke.store.setState({
      simple: {
        ...state().simple,
        log: [
          ...state().simple.log,
          {
            kind: 'action',
            action: 'merge',
            stage: 'merge',
            id: 'previous-merge',
            atMs: Date.now(),
          },
        ],
      },
    })
    await send('ask-fixture')
    assert(
      state().simple.log.find((e) => e.kind === 'prompt' && e.text === 'ask-fixture')?.stage ===
        'build',
      'Lead message inherited the prior merge stage',
    )
    await until('durable information request', () => team().informationRequests?.length === 1)
    assert(!team().informationRequests[0].response, 'Paused scheduling delivered a worker request')
    assert(team().state === 'paused', 'Lead messaging resumed worker scheduling')
    ;(
      await until('team switch off', () => {
        const power = teamPower()
        return power?.getAttribute('aria-pressed') === 'false' && !power.disabled && power
      })
    ).click()
    await until('resumed team', () => team().state === 'running')
    await until('existing agent response', () => team().informationRequests[0].response)
    await until('lead synthesis', () =>
      document
        .querySelector('.simple-thread')
        .textContent.includes('I gathered the existing agent'),
    )
    assert(jobs().length === 2, 'Gathering information launched a duplicate worker')
    const leadBlock = await until('Lead reply block', () =>
      document.querySelector(`.simple-agent[data-session="${team().lead.sessionId}"][data-lead]`),
    )
    assert(
      !leadBlock.querySelector('.chat-role') &&
        !leadBlock.querySelector('.chat-role-detail') &&
        button('View Lead terminal', leadBlock),
      'Lead reply still rendered non-lead pill/detail or missed hover Terminal control',
    )
    assert(
      document.querySelector('.chat-lead-pill')?.textContent.includes('Team agent'),
      'Composer omitted the selected preset',
    )
    // `/clear` is Clear lead context: runs immediately without a dialog, and nothing reaches the
    // lead's terminal; while another action is pending, it refuses and keeps the draft.
    const composer = document.querySelector('[aria-label="Message agent"]')
    input(composer, '/c')
    const commands = await until('command list', () =>
      document.querySelector('[role="listbox"][aria-label="Command"]'),
    )
    // This lead runs on Codex, which reports no compaction, so `/compact` isn't offered.
    assert(
      !commands.querySelector('[aria-label^="/compact"]'),
      'the command list offered /compact for a Codex lead',
    )
    const generationBeforeClear = team().lead.generation
    commands.querySelector('[aria-label^="/clear"]').click()
    await until('/clear left the draft', () => !composer.value)
    await until('clear command reset lead', () => team()?.lead.generation > generationBeforeClear)
    assert(
      jobs().every((j) => j.summary),
      '/clear dropped sub-builder results',
    )
    const chatRoot = document.querySelector('.simple-chat')
    await smoke.createTask({ title: 'Other chat', branch: 'other-chat', components: ['app'] })
    await until('other worktree', () => state().activeTask !== null)
    // One lead per project: another worktree's focus keeps the project's conversation and lead,
    // and Agents still shows the whole project.
    await until('another worktree shows the project lead', () => agentsTab() && agentCount() > 0)
    assert(
      state().taskWorkspaces['']?.simple?.selectedAgent === team().lead.sessionId,
      "the focus moved the conversation's lead",
    )
    assert(!state().simple?.selectedAgent, 'another worktree got a lead of its own')
    assert(
      !smoke.chatTeams.getState().teams[projectId]?.some((t) => t.task === state().activeTask),
      'another worktree started a team of its own',
    )
    // Moving the focus leaves Chat alone: the same conversation stays mounted, Team switch included.
    assert(document.querySelector('.simple-chat') === chatRoot, 'the focus remounted Chat')
    assert(teamPower(), 'another worktree hid the Team switch')
    state().setActiveTask(null)
    await until('original worktree team', () => agentCount() > 0)
    ;(await teamOption('Stop work…')).click()
    const stop = await until('stop confirmation', () => confirmDialog('Stop work'))
    assert(
      stop.textContent.includes('Chat coordination and its Sub-builder sessions'),
      'Stop did not name its Chat target',
    )
    assert(!stop.textContent.includes('Auto run'), 'Stop listed an ineligible Auto run')
    button('Stop work', stop).click()
    await until('stopped team', () => team().state === 'stopped')
    // A stopped team's switch starts it, and its options offer no Stop.
    await until(
      'stopped team switch',
      () => teamPower()?.getAttribute('aria-label') === 'Agent team stopped. Click to start.',
    )
    await teamOption('Pause after every restart')
    assert(
      !button('Stop work…', document.querySelector('[role="menu"]')),
      'Stopped team still offered Stop work',
    )
    teamSwitch()?.querySelector('[aria-label="Agent team options"]')?.click()
    assert(
      jobs().every((j) => j.task && j.summary),
      'Stop discarded worktrees or completed results',
    )
    // Send recovers the missing durable lead without requiring an intentional agent switch.
    const transcript = state().simple.log.map((e) => e.id)
    const missingLead = team().lead.sessionId
    await smoke.terminalStop(missingLead)
    await until('lead stopped', async () => !(await smoke.terminalSnapshot(missingLead))?.running)
    await smoke.sessionForget(missingLead)
    await smoke.reconcileSessions()
    await until(
      'lead record forgotten',
      () => !state().sessionRecords.some((r) => r.id === missingLead),
    )
    await send('Continue after the forgotten lead')
    await until('reconstructed lead', () => team().lead.sessionId !== missingLead && !team().reset)
    const replacement = state().sessionRecords.find((r) => r.id === team().lead.sessionId)
    assert(replacement, 'Recovered lead has no session record')
    assert(
      state().rootTerminals.some((t) => t.id === replacement.metadata.terminalId),
      'Recovered terminal was not registered',
    )
    assert(team().state === 'stopped', 'Recovery discarded the explicit stop decision')
    assert(
      transcript.every((id) => state().simple.log.some((e) => e.id === id)),
      'Recovery cleared the conversation',
    )
    assert(
      state().simple.log.some(
        (e) => e.text === 'Context restored from the saved conversation and team state.',
      ),
      'Recovery notice missing',
    )
    const generation = team().lead.generation
    const conversation = team().lead.conversation
    await smoke.terminalStop(replacement.id)
    await until(
      'replacement stopped',
      async () => !(await smoke.terminalSnapshot(replacement.id))?.running,
    )
    await smoke.reconcileSessions()
    await send('Resume the exact conversation')
    assert(team().lead.sessionId === replacement.id, 'Exact resume changed the session')
    assert(team().lead.generation > generation, 'Stopped lead was not resumed')
    await until('exact provider identity', () => team().lead.conversation === conversation)
    const resumedGeneration = team().lead.generation
    await send('erase-history-fixture')
    await until('history erased', () =>
      document
        .querySelector('.simple-thread')
        .textContent.includes('History removed for recovery verification.'),
    )
    await smoke.terminalStop(replacement.id)
    await until(
      'stopped without provider history',
      async () => !(await smoke.terminalSnapshot(replacement.id))?.running,
    )
    await smoke.reconcileSessions()
    await send('Continue without provider history')
    assert(
      team().lead.sessionId === replacement.id,
      'Missing-history reconstruction changed the retained session',
    )
    assert(
      team().lead.generation > resumedGeneration,
      'Missing history did not reconstruct context',
    )
    for (const text of [
      'Continue after the forgotten lead',
      'Resume the exact conversation',
      'Continue without provider history',
    ]) {
      assert(
        state().simple.log.filter((e) => e.kind === 'prompt' && e.text === text).length === 1,
        `Duplicate or missing message: ${text}`,
      )
    }
    smoke.simpleUi
      .getState()
      .patch(smoke.simpleKey(projectId, null), { draft: 'Draft preserved across app restart' })
    await smoke.flushWorkspace()
    await smoke.report(
      'PASS coordinated chat: continuous lead, existing-agent information requests, isolated workers, chat-menu controls, retained history/results, automatic forgotten-lead recovery, exact resume, missing-history reconstruction and single delivery',
    )
  } catch (e) {
    await smoke.report(
      `FAIL coordinated chat: ${e.message} ${e.stack ?? ''} message=${state().message}`,
    )
  }
})()
