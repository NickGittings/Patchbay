// Chat panel controls and layout persistence, without starting agent sessions.
;(async () => {
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
  const until = async (label, check, timeout = 25000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      // Let React commit store and panel updates before reading the next UI state.
      await sleep(16)
      const value = await check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
      await sleep(50)
    }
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
  const click = (el) => {
    assert(el, 'missing click target')
    el.click()
  }
  const chatText = () => document.querySelector('.simple-thread')?.textContent ?? ''
  const inChat = () => assert(state().chatMode && state().view === 'navigation', 'flow left Chat')
  try {
    await smoke.resizeWindow(1440, 900)
    smoke.acceptOpened(await smoke.openProject())
    const projectId = state().project.id
    await smoke.syncCurrentRoots()
    state().setChatMode(true)
    await until('chat', () => document.querySelector('.simple-chat'))
    // Explicit identity stays stable when another agent asks a question.
    await until('chat agent indicator', () => document.querySelector('.chat-agent-picker'))
    assert(!state().simple?.selectedAgent, 'opening chat started an agent')
    assert(!document.querySelector('[aria-label="Chat lead"]'), 'legacy lead picker remains')
    const originalRecords = state().sessionRecords
    const originalSessions = state().sessions
    const originalSimple = state().simple
    const agent = (id, name) => ({
      id,
      metadata: {
        projectId,
        kind: 'agent',
        componentId: '@task',
        task: null,
        name,
        terminalId: id,
        adapter: 'codex',
      },
      spec: { cwd: state().project.root, command: 'codex' },
      snapshot: null,
      history: [],
    })
    const first = agent('chat-smoke-first', 'First agent')
    const asking = agent('chat-smoke-second', 'Second agent')
    smoke.store.setState({
      sessionRecords: [...originalRecords, first, asking],
      sessions: {
        ...originalSessions,
        [first.id]: {
          running: true,
          generation: 1,
          status: { agent: { state: 'idle', authoritative: true, provider: 'codex', sinceMs: 1 } },
        },
        [asking.id]: {
          running: true,
          generation: 1,
          status: {
            agent: {
              state: 'needsInput',
              authoritative: true,
              provider: 'codex',
              sinceMs: 2,
              message: 'Which behavior?',
            },
          },
        },
      },
    })
    state().patchTask(projectId, null, { simple: { ...state().simple, selectedAgent: first.id } })
    await until('selected identity', () =>
      document.querySelector('.chat-lead-pill')?.textContent.includes('First agent'),
    )
    assert(
      document.querySelector('.chat-lead-pill').textContent.includes('First agent'),
      'question changed selected agent',
    )
    await until('question names its originating agent', () =>
      document.querySelector('.chat-question-title')?.textContent.includes('Second agent'),
    )
    // The ••• menu holds chat actions only: Auto opens from its panel, and Agent settings from
    // the Agents canvas's status bar.
    click(document.querySelector('[aria-label="Chat menu"]'))
    const menu = await until('chat menu open', () => document.querySelector('[role="menu"]'))
    for (const gone of ['Hand off to Auto…', 'Agent settings', 'Clear chat'])
      assert(!button(gone, menu), `Chat menu still offers ${gone}`)
    click(document.querySelector('[aria-label="Chat menu"]'))
    await until('chat menu closed', () => !document.querySelector('[role="menu"]'))
    assert(
      !document.querySelector('[data-switch="team"]'),
      'Team switch still rendered in composer',
    )
    click(
      await until('Agents status bar offers Agent settings', () =>
        button('Agent settings', document.querySelector('.agent-team-status') ?? document),
      ),
    )
    await until('Agent settings opened', () => smoke.rail.getState().settings === 'roles')
    smoke.rail.setState({ settings: null })
    // Follow the latest on mount, but preserve a reader's position when replies arrive.
    const now = Date.now()
    const source =
      '# Saved Markdown\n\n[Docs](https://example.com) and [local](/tmp/a)\n\n| Severity | File | Problem |\n| --- | --- | --- |\n| Medium | `AgentCanvas.tsx:170` | The canvas drops the selected agent when the window is resized while a reply is streaming. |\n\n```ts\n  exact\tcode \n```\n\n' +
      Array.from({ length: 80 }, (_, i) => `Paragraph ${i}\n\n`).join('')
    const prompt = {
      id: 'scroll-prompt',
      kind: 'prompt',
      stage: 'build',
      sessionId: first.id,
      generation: 1,
      text: 'Inspect this',
      mentions: [],
      atMs: now,
    }
    const reply = {
      id: 'scroll-reply',
      kind: 'reply',
      stage: 'build',
      sessionId: first.id,
      generation: 1,
      sequence: 1,
      text: source,
      atMs: now + 1,
    }
    state().patchTask(projectId, null, {
      simple: { ...state().simple, startedMs: now, log: [prompt, reply] },
    })
    const thread = await until('rendered reply', () =>
      document.querySelector('.simple-thread:has(.simple-reply)'),
    )
    await until(
      'following latest',
      () => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 5,
    )
    assert(
      document.querySelector('.simple-reply time')?.title,
      'message timestamp missing full date',
    )
    assert(document.querySelector('.markdown-table table th'), 'table not rendered semantically')
    const table = document.querySelector('.markdown-table')
    const severity = document.createRange()
    severity.selectNodeContents(table.querySelector('th'))
    const assertUnsplit = (width) => {
      assert(severity.getClientRects().length === 1, `table header split at ${width} width`)
      assert(
        table.querySelector('td code').getClientRects().length === 1,
        `table file name split at ${width} width`,
      )
    }
    assertUnsplit('full')
    table.style.width = '280px'
    assertUnsplit('narrow')
    assert(table.scrollWidth > table.clientWidth, 'narrow table does not scroll')
    assert(thread.scrollWidth <= thread.clientWidth, 'narrow table scrolls the thread')
    table.style.width = ''
    assert(
      document.querySelector('.simple-reply a')?.getAttribute('href') === 'https://example.com',
      'web link missing',
    )
    assert(
      document.querySelectorAll('.simple-reply a').length === 1,
      'local path became interactive',
    )
    thread.scrollTop = 0
    thread.dispatchEvent(new Event('scroll'))
    await until('jump control', () => button('Jump to latest'))
    const before = thread.scrollTop
    const incoming = {
      ...reply,
      id: 'scroll-reply-2',
      sequence: 2,
      text: 'A newly received reply',
      atMs: Date.now() + 1,
    }
    state().patchTask(projectId, null, {
      simple: { ...state().simple, log: [prompt, reply, incoming] },
    })
    await until('unread reply', () => button('Jump to latest (1 new reply)'))
    assert(Math.abs(thread.scrollTop - before) < 2, 'new reply moved reader')
    state().patchTask(projectId, null, {
      simple: { ...state().simple, log: [prompt, reply, incoming] },
    })
    await sleep(100)
    assert(button('Jump to latest (1 new reply)'), 'reconciliation counted duplicate reply')
    thread.scrollTop = 220
    thread.dispatchEvent(new Event('scroll'))
    // The browser's own scroll event for this position, which re-anchors the reader, arrives
    // later; wait for it rather than a fixed sleep, which can end first under load. Hidden smoke
    // windows may never deliver it (nor animation frames), so a timer bounds the wait.
    await new Promise((done) => {
      thread.addEventListener('scroll', done, { once: true })
      setTimeout(done, 500)
    })
    await sleep(50)
    const visibleReply = thread.querySelector('.simple-reply:has(.markdown-code)')
    const offset = visibleReply.getBoundingClientRect().top - thread.getBoundingClientRect().top
    const historical = {
      ...reply,
      id: 'reconciled-history',
      sequence: 3,
      atMs: now,
      text: 'Older reconciled reply\n\n'.repeat(15),
    }
    state().patchTask(projectId, null, {
      simple: { ...state().simple, log: [prompt, historical, reply, incoming] },
    })
    await until('historical reconciliation', () => chatText().includes('Older reconciled reply'))
    assert(
      Math.abs(
        visibleReply.getBoundingClientRect().top - thread.getBoundingClientRect().top - offset,
      ) < 2,
      `historical reconciliation moved the visible reply (offset ${offset} → ${
        visibleReply.getBoundingClientRect().top - thread.getBoundingClientRect().top
      }, scrollTop ${thread.scrollTop} of ${thread.scrollHeight}, client ${thread.clientHeight})`,
    )
    assert(
      button('Jump to latest (1 new reply)'),
      'historical reconciliation created unread replies',
    )
    click(button('Jump to latest (1 new reply)'))
    await until(
      'jump resumes following',
      () =>
        !document.querySelector('.simple-jump') &&
        thread.scrollHeight - thread.scrollTop - thread.clientHeight < 5,
    )
    thread.scrollTop = 0
    thread.dispatchEvent(new Event('scroll'))
    await until('away again', () => document.querySelector('.simple-jump'))
    thread.scrollTop = thread.scrollHeight
    thread.dispatchEvent(new Event('scroll'))
    await until('manual bottom clears jump', () => !document.querySelector('.simple-jump'))
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    let copied
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => {
          copied = text
        },
      },
    })
    try {
      click(button('Copy code', thread))
      await until('code copied', () => copied === '  exact\tcode \n')
      click(button('Copy message', thread.querySelector('.simple-reply:has(.markdown-code)')))
      await until('saved message copied', () => copied === source)
      navigator.clipboard.writeText = async () => {
        throw new Error('clipboard fixture')
      }
      click(thread.querySelector('.simple-reply:has(.markdown-code) .copy-control button'))
      await until(
        'actionable clipboard failure',
        () => button('Retry copy') && chatText().includes('select and copy'),
      )
    } finally {
      if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
      else delete navigator.clipboard
    }
    const composer = document.querySelector('[aria-label="Message agent"]')
    composer.focus()
    smoke.fillComposer('@')
    const popup = await until('component mentions', () =>
      document.querySelector('[role="listbox"]'),
    )
    const press = (key, extra = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
      composer.dispatchEvent(event)
      return event
    }
    assert(
      composer.getAttribute('role') === 'combobox' &&
        composer.getAttribute('aria-controls') === popup.id,
      'mention semantics missing',
    )
    press('ArrowUp')
    await sleep(50)
    const options = popup.querySelectorAll('[role="option"]')
    assert(
      options[options.length - 1].getAttribute('aria-selected') === 'true',
      'Up did not wrap selection',
    )
    assert(
      composer.getAttribute('aria-activedescendant') === options[options.length - 1].id,
      'active descendant mismatch',
    )
    press('ArrowDown')
    await sleep(50)
    assert(options[0].getAttribute('aria-selected') === 'true', 'Down did not wrap selection')
    assert(press('Enter', { shiftKey: true }).defaultPrevented, 'Shift+Enter lost newline')
    await until('inserted newline', () => composer.textContent === '@\n')
    smoke.fillComposer('@')
    await until('reopened mentions', () => document.querySelector('[role="option"]'))
    assert(!press('Enter', { isComposing: true }).defaultPrevented, 'IME Enter was intercepted')
    press('Escape')
    await until('mention dismissed', () => !document.querySelector('[role="listbox"]'))
    await sleep(50)
    assert(!document.querySelector('[role="listbox"]'), 'dismissal did not last for query')
    smoke.fillComposer('@a')
    await until('changed mention query', () => document.querySelector('[role="option"]'))
    press('Enter')
    await until(
      'mention inserted',
      () =>
        smoke.simpleUi.getState().worktrees[smoke.simpleKey(projectId, null)]?.mentions.length ===
        1,
    )
    assert(document.activeElement === composer, 'mention stole editor focus')
    smoke.fillComposer('@')
    click(await until('mouse mention', () => document.querySelector('[role="option"]')))
    assert(document.activeElement === composer, 'mouse mention stole editor focus')
    const chip = await until('inline capsule', () => composer.querySelector('.simple-mention'))
    const removeKey = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    chip.dispatchEvent(removeKey)
    assert(!removeKey.defaultPrevented, 'Remove key intercepted by Send')
    click(chip)
    await until('removed capsule', () => !composer.textContent)
    const title = 'A long story title that goes well beyond the short slug shown in saved drafts'
    const stories = state().stories
    smoke.store.setState({
      stories: [...stories, { id: 'inline', title, kind: 'epic', parent: null }],
    })
    smoke.fillComposer('Please review @long')
    click(
      await until('epic result', () =>
        [...document.querySelectorAll('[role="option"]')].find((el) =>
          el.textContent.includes(title),
        ),
      ),
    )
    await until(
      'full epic title inline',
      () =>
        composer.querySelector('.simple-mention .story-dot.epic') &&
        composer.textContent === 'Please review ' + title + ' ×',
    )
    assert(!document.querySelector('.simple-mentions'), 'duplicate mention row')
    const mod = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
    press('a', mod)
    press('Delete')
    await until('delete selected text and capsule', () => !composer.textContent)
    press('z', mod)
    await until('undo restores capsule', () => composer.querySelector('.simple-mention'))
    smoke.fillComposer('')
    smoke.store.setState({ stories })
    await smoke.resizeWindow(900, 700)
    await sleep(100)
    assert(
      document.querySelector('.simple-chat').scrollWidth <=
        document.querySelector('.simple-chat').clientWidth + 1,
      'narrow chat overflows',
    )
    await smoke.resizeWindow(1440, 900)
    thread.scrollTop = 0
    thread.dispatchEvent(new Event('scroll'))
    await until('away before remount', () => document.querySelector('.simple-jump'))
    assert(!document.querySelector('[aria-label="Hide chat"]'), 'Chat can still be hidden')
    state().setChatMode(false)
    await until('unmounted before remount', () => !document.querySelector('.simple-chat'))
    state().setChatMode(true)
    await until('remount keeps the reading position', () => document.querySelector('.simple-jump'))
    smoke.fillComposer('First project draft')
    const second = await smoke.openSecondProject()
    smoke.acceptOpened(second)
    state().setChatMode(true)
    await until(
      'second project mounted',
      () => state().project?.id === second.id && document.querySelector('.simple-chat'),
    )
    const draft = () => document.querySelector('[aria-label="Message agent"]')?.textContent
    assert(!draft()?.includes('First project draft'), 'draft leaked across projects')
    smoke.fillComposer('Second project draft')
    const switchChat = async (id, expected) => {
      state().activateProject(id)
      for (let i = 0; i < 6; i++) {
        // Hidden smoke windows may never run animation frames.
        await new Promise((done) => {
          requestAnimationFrame(done)
          setTimeout(done, 100)
        })
        assert(document.querySelector('.simple-chat'), 'missing Chat frame')
        assert(draft() === expected, 'stale or missing draft on switch')
      }
    }
    await switchChat(projectId, 'First project draft')
    await switchChat(second.id, 'Second project draft')
    await switchChat(projectId, 'First project draft')
    assert(document.querySelector('.simple-thread').scrollTop < 5, 'lost reading anchor')
    smoke.fillComposer('')
    const remountedThread = document.querySelector('.simple-thread')
    remountedThread.scrollTop = 0
    remountedThread.dispatchEvent(new Event('scroll'))
    await until('away before focus change', () => document.querySelector('.simple-jump'))
    // Chat is one conversation whichever worktree is in focus: moving the focus keeps the
    // reader's place.
    await smoke.createTask({ title: 'Follow scope', branch: 'follow-scope', components: ['app'] })
    await until(
      'other worktree in focus',
      () => state().activeTask && document.querySelector('.simple-chat'),
    )
    assert(document.querySelector('.simple-jump'), 'focus change lost the reader’s place')
    state().setActiveTask(null)
    await until('project folder back in focus', () => !state().activeTask)
    click(
      await until('reader’s place kept on return', () =>
        document.querySelector('.simple-jump button'),
      ),
    )
    await until('jump follows latest', () => {
      const el = document.querySelector('.simple-thread')
      return (
        el &&
        !document.querySelector('.simple-jump') &&
        el.scrollHeight - el.scrollTop - el.clientHeight < 5
      )
    })
    smoke.store.setState({ sessionRecords: originalRecords, sessions: originalSessions })
    state().patchTask(projectId, null, { simple: originalSimple })
    await smoke.createTask({
      title: 'Clear confirmation',
      branch: 'clear-confirmation',
      components: ['app'],
    })
    await until(
      'other task chat',
      () => state().activeTask && document.querySelector('.simple-chat'),
    )
    state().setActiveTask(null)
    await until(
      'original task chat',
      () => !state().activeTask && document.querySelector('.simple-chat'),
    )
    // Chat's resize handle must receive pointer hits even while Inspector is hidden.
    const { width: chatWidth, drag: dragChat } = smoke.chatPanel
    // End well above Chat's 28rem minimum, so the narrower group beside Inspector doesn't clamp it.
    await dragChat(-240)
    await dragChat(70)
    const rootChatWidth = chatWidth()
    // Chat can't be hidden: a layout that shuts it (a drag or a restored layout) opens it again.
    smoke.store.setState({ inspector: true })
    await until('Inspector beside chat', () => state().panels['Workspace-panels']['App-pane-5'] > 0)
    assert(Math.abs(chatWidth() - rootChatWidth) < 0.1, 'Inspector changed chat width')
    const besideInspector = { ...state().panels['App-simple'] }
    const workspaceBesideInspector = { ...state().panels['Workspace-panels'] }
    state().setPanelLayout('Workspace-panels', {
      'App-pane-5': 70,
      'file-editor-pane': 0,
      'file-editor-content': 30,
    })
    state().setPanelLayout('App-simple', {
      'App-pane-2': 100,
      'App-simple-chat': 0,
    })
    await until(
      'shut chat reopens above its minimum',
      () => document.querySelector('.simple-chat') && chatWidth() >= 20,
    )
    // Give Chat its room back before its width: a 28rem minimum can't fit beside a 70% Inspector.
    state().setPanelLayout('Workspace-panels', workspaceBesideInspector)
    await until('Inspector restored', () => chatWidth() < 80)
    state().setPanelLayout('App-simple', besideInspector)
    await until(
      'chat width restored after minimum check',
      () => Math.abs(chatWidth() - rootChatWidth) < 0.1,
    )
    smoke.store.setState({ inspector: false })
    await until('Inspector hidden', () => state().panels['Workspace-panels']['App-pane-5'] === 0)
    for (const view of ['navigation', 'plan', 'implementation', 'review']) {
      state().setChatMode(false)
      state().setView(view)
      await until(`Full ${view}`, () => !document.querySelector('.simple-chat'))
      await sleep(100)
      state().setChatMode(true)
      await until(`chat restored from ${view}`, () => document.querySelector('.simple-chat'))
      assert(Math.abs(chatWidth() - rootChatWidth) < 0.1, `${view} lost chat width`)
    }
    // Project tabs show each project's Chat from every Full view.
    state().activateProject(second.id)
    state().setChatMode(true)
    await sleep(100)
    await until('second project Chat', () => document.querySelector('.simple-chat'))
    state().activateProject(projectId)
    await until('original project Chat', () => document.querySelector('.simple-chat'))
    state().activateProject(second.id)
    await until('second project Chat again', () => document.querySelector('.simple-chat'))
    state().activateProject(projectId)
    state().setView('navigation')
    state().setChatMode(true)
    await until('chat restored to Navigation', () => document.querySelector('.simple-chat'))
    await smoke.report(
      'PASS chat controls: chat menu and team options, follow/unread, project drafts and scroll restoration and kept place across focus moves, exact message/code copying and clipboard errors, semantic Markdown, keyboard/IME/mouse mentions, visible clearing, narrow panels, resize/hide/show and project tabs',
    )
  } catch (e) {
    await smoke.report(
      `FAIL chat controls: ${e.message ?? String(e)} ${e.stack ?? ''} message=${state().message}`,
    )
  }
})()
