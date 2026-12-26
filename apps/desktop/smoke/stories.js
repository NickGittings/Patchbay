// Story board → trusted planner briefing → implementation worktree.
;(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (what, check, timeout = 15000) => {
    const deadline = Date.now() + timeout
    for (;;) {
      const value = await check()
      if (value) return value
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
      await sleep(50)
    }
  }
  const smoke = await until('smoke hooks', () => window.__patchbaySmoke)
  if (new URLSearchParams(location.search).has('component')) return
  const state = () => smoke.store.getState()
  const query = (selector) => document.querySelector(selector)
  const assert = (value, message) => {
    if (!value) throw new Error(message)
  }
  const click = (el) => {
    if (!el) throw new Error('missing click target')
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }
  const button = (selector, title) =>
    [...document.querySelectorAll(`${selector} button`)].find((b) => b.textContent.trim() === title)
  // The board's filter bar shows only while an epic or feature narrows it.
  const showAll = (required = false) => {
    const all = button('.story-scope', 'Show all')
    if (required && !all) throw new Error('missing Show all while the board is narrowed')
    if (all) click(all)
  }
  const edit = (el, value) => {
    if (!el) throw new Error('missing form control')
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value)
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  }
  const field = (name) =>
    [...document.querySelectorAll('.story-editor label')]
      .find((l) => l.firstChild?.textContent === name)
      ?.querySelector('input, textarea, select')
  // The popup's ×. Unsaved edits ask before closing; `discard` answers that confirmation.
  const closeEditor = async (discard = false) => {
    click(query('.story-editor .utility-header button[title="Close"]'))
    if (discard)
      click(await until('discard confirmation', () => button('.confirm-dialog', 'Discard')))
    await until('story editor closed', () => !query('.story-editor'))
  }
  try {
    const opened = await smoke.openProject()
    state().loadProject(opened.project)
    state().setChatMode(false)
    await smoke.resizeWindow(1600, 1000)
    await until('project components', () => state().nodes.length)
    const component = state().nodes[0]
    const projectId = state().project.id
    const fake = {
      id: 'smoke-story',
      name: 'Story planner',
      kind: 'agent',
      category: 'agent',
      source: 'builtin',
      command:
        'cat "$PATCHBAY_CONTEXT_FILE"; if [ -n "$PATCHBAY_PLAN_FILE" ]; then printf "# Story implementation\\nBuild the story and verify acceptance." > "$PATCHBAY_PLAN_FILE"; fi; printf "story-agent-ready\\n"; exec cat',
    }
    state().setDevices([fake])
    state().setAgentRoles({ plan: [fake.id], implement: [fake.id] })
    click(
      await until('component on map', () => query(`.react-flow__node[data-id="${component.id}"]`)),
    )
    await until('component selected', () => state().selectedId === component.id)
    state().onNodesChange([{ id: component.id, type: 'select', selected: true }])
    const nodeIds = state()
      .nodes.map((n) => n.id)
      .join()
    const wasDirty = state().dirty
    const viewport = query('.react-flow__viewport')?.style.transform
    const mapNode = query(`.react-flow__node[data-id="${component.id}"]`)
    const mapNodeVisible = () =>
      mapNode.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    await until('map component visible', mapNodeVisible)
    click(await until('Stories toggle', () => button('.navigation-map .view-tabs', 'Stories')))
    await until('story board', () => query('[aria-label="Story board"]'))
    assert(!mapNodeVisible(), 'map component is still visible over Stories')
    assert(mapNode.getClientRects().length === 0, 'hidden map node still participates in layout')
    const boardBounds = query('[aria-label="Story board"]').getBoundingClientRect()
    assert(
      !document
        .elementFromPoint(boardBounds.x + boardBounds.width / 2, boardBounds.y + 30)
        ?.closest('.navigation-map'),
      'hidden map intercepts story board input',
    )
    assert(
      state().selectedId === null && state().view === 'navigation',
      'board became a fifth view',
    )
    assert(state().dirty === wasDirty, 'board toggle dirtied the map')
    // The map stays mounted; its global deletion shortcut must be disabled here.
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true }),
    )
    await sleep(200)
    document.dispatchEvent(
      new KeyboardEvent('keyup', { key: 'Backspace', code: 'Backspace', bubbles: true }),
    )
    await sleep(100)
    assert(
      state()
        .nodes.map((n) => n.id)
        .join() === nodeIds,
      'hidden canvas deleted components',
    )
    const boardTab = (label) =>
      [...document.querySelectorAll('.story-tabs [role="tab"]')].find((el) =>
        (el.textContent ?? '').startsWith(label),
      )
    assert(
      boardTab('Active')?.getAttribute('aria-selected') === 'true',
      'Active tab should be default',
    )
    const create = async (kind, title, parent) => {
      click(query(`[aria-label="Add ${kind}"]`))
      await until(
        'editor',
        () => query('.story-editor h2')?.textContent === `New ${kind}` && field('Title'),
      )
      const rect = query('.story-editor .dialog-shell').getBoundingClientRect()
      assert(
        Math.abs(rect.left + rect.right - innerWidth) <= 2 &&
          Math.abs(rect.top + rect.bottom - innerHeight) <= 2,
        'story editor should center in the window independently of board size',
      )
      assert(!query('.story-editor .story-status'), 'new draft shows derived progress')
      assert(field('Status'), 'new draft lost its Status select')
      edit(field('Title'), title)
      if (parent) edit(field(kind === 'feature' ? 'Epic' : 'Feature'), parent)
      if (kind === 'story') {
        edit(field('Description'), 'As a user, I can shape work before planning it.')
        click(button('.story-editor', '+ Add criterion'))
        edit(
          await until('acceptance input', () => query('[aria-label="Acceptance criterion 1"]')),
          'The board retains my story',
        )
        click(button('.story-editor .scope-chips', component.data.name))
      }
      await until('save enabled', () => {
        const save = button('.story-editor', 'Save')
        return save && !save.disabled
      })
      await sleep(50)
      click(button('.story-editor', 'Save'))
      return until(`${kind} saved`, () => state().stories.find((s) => s.title === title))
    }
    const epic = await create('epic', 'Story smoke epic')
    const feature = await create('feature', 'Story smoke feature', epic.id)
    const story = await create('story', 'Story smoke story', feature.id)
    await until('unlinked editor status', () => field('Status')?.value === 'backlog')
    assert(!query('.story-editor .story-status'), 'unlinked story shows a second status')
    const chooseCard = (title) =>
      click(
        [...document.querySelectorAll('.story-card')].find((b) => b.textContent.includes(title)),
      )
    const removeSelected = async (item) => {
      chooseCard(item.title)
      click(await until('Delete story button', () => button('.story-editor', 'Delete…')))
      click(await until('Confirm story deletion', () => button('.story-delete', 'Delete')))
      await until('story removed', () => !state().stories.some((s) => s.id === item.id))
    }
    const saveSelected = async () => {
      const before = state().stories
      click(button('.story-editor', 'Save'))
      await until(
        'story save complete',
        // The store updates before the editor clears its edits, and closing until then asks to
        // discard them. A disabled fieldset leaves its buttons' own `disabled` false.
        () => state().stories !== before && !button('.story-editor', 'Save')?.matches(':disabled'),
      )
    }
    const { storyCreate, storyRemove, storyCompleteAuto, storyList, planRead } =
      await import('/src/lib/ipc.ts')
    const { updateStory, refreshStories, completeAutoStories } = await import('/src/lib/stories.ts')
    const savedStory = () => state().stories.find((s) => s.id === story.id)
    assert(
      [...field('Status').options].map((o) => o.value).join() ===
        'backlog,planned,building,reviewing,merging,done',
      'story editor stage choices changed',
    )
    // A saved intermediate status agrees on the card and in the editor.
    edit(field('Status'), 'building')
    click(button('.story-editor', 'Save'))
    await until('saved building status', () => savedStory().status === 'building')
    click(boardTab('Active'))
    await until(
      'saved building remains editable',
      () =>
        savedStory().status === 'building' &&
        field('Status')?.value === 'building' &&
        query('.story-card.selected .story-status.building'),
    )
    edit(field('Status'), 'done')
    await saveSelected()
    click(await until('Reopen saved Building', () => button('.story-editor', 'Reopen')))
    await until('reopened building status', () => savedStory().status === 'building')
    click(boardTab('Active'))
    await until(
      'Reopen restores Building consistently',
      () =>
        savedStory().status === 'building' &&
        field('Status')?.value === 'building' &&
        query('.story-card.selected .story-status.building'),
    )
    edit(field('Status'), 'backlog')
    click(button('.story-editor', 'Save'))
    await until('saved building cleared', () => savedStory().status === 'backlog')
    edit(field('Status'), 'planned')
    click(button('.story-editor', 'Save'))
    await until('planned saved', () => savedStory().status === 'planned')
    edit(field('Status'), 'done')
    await saveSelected()
    await until('manual completion saved', () => savedStory().status === 'done')
    await closeEditor()
    click(boardTab('Completed'))
    await until('completed story visible', () =>
      [...document.querySelectorAll('.story-card')].some((b) =>
        b.textContent.includes(story.title),
      ),
    )
    chooseCard(story.title)
    click(await until('Reopen after reopening editor', () => button('.story-editor', 'Reopen')))
    await until(
      'Reopen restores planned',
      () => savedStory().status === 'planned' && field('Status')?.value === 'planned',
    )
    click(boardTab('Active'))
    // Child completion rolls up to Closed, and manual closure survives child cleanup.
    const statusEpic = await create('epic', 'Status regression epic')
    assert(
      [...field('Status').options].map((o) => o.text).join() === 'Active,Closed',
      'parent editor status choices changed',
    )
    const statusFeature = await storyCreate(projectId, {
      kind: 'feature',
      title: 'Status regression feature',
      parent: statusEpic.id,
    })
    await refreshStories(projectId)
    await until(
      'epic with active children',
      () =>
        field('Status')?.value === 'active' && query('.story-card.selected .story-status.active'),
    )
    await updateStory(projectId, statusFeature.id, { status: 'done' })
    await until(
      'closed children close the epic',
      () =>
        field('Status')?.value === 'active' && query('.story-card.selected .story-status.closed'),
    )
    edit(field('Status'), 'closed')
    await saveSelected()
    await storyRemove(projectId, statusFeature.id, true)
    await refreshStories(projectId)
    await until(
      'parent completion survives child cleanup',
      () =>
        field('Status')?.value === 'closed' && query('.story-card.selected .story-status.closed'),
    )
    edit(field('Status'), 'active')
    await saveSelected()
    await until('empty epic reopened', () => query('.story-card.selected .story-status.active'))
    await removeSelected(statusEpic)
    const temporaryFeature = await create('feature', 'Temporary feature', epic.id)
    await removeSelected(temporaryFeature)
    const unassigned = await create('story', 'Unassigned regression')
    assert(unassigned.parent === null, 'Add story retained a deleted feature id')
    const temporaryEpic = await create('epic', 'Temporary epic')
    await removeSelected(temporaryEpic)
    const fallbackFeature = await create('feature', 'Fallback feature regression')
    assert(fallbackFeature.parent === epic.id, 'Add feature retained a deleted epic id')
    // Active, Backlog, and Completed tabs separate stories without empty groups.
    click(boardTab('Active'))
    const activeStageFilter = () => query('[aria-label="Stories"] .story-filter')
    await until(
      'Active tab shown',
      () => boardTab('Active')?.getAttribute('aria-selected') === 'true',
    )
    assert(
      boardTab('Active')?.getAttribute('aria-selected') === 'true',
      'Active tab should be selected',
    )
    assert(
      document.querySelectorAll('.story-filter').length === 1,
      'expected one stage filter on Active',
    )
    assert(activeStageFilter()?.value === 'all', 'Active stage filter did not default to All')
    assert(
      [...activeStageFilter().options].map((o) => o.text).join() ===
        'All,Planned,Building,Review,Merge',
      'Active stage filter choices changed',
    )
    const filterEpic = await storyCreate(projectId, { kind: 'epic', title: 'Filter epic' })
    const filterFeature = await storyCreate(projectId, {
      kind: 'feature',
      title: 'Filter feature',
      parent: filterEpic.id,
    })
    const filterStory = await storyCreate(projectId, {
      kind: 'story',
      title: 'Filter planned story',
      parent: filterFeature.id,
    })
    const filterSibling = await storyCreate(projectId, {
      kind: 'story',
      title: 'Filter backlog sibling',
      parent: filterFeature.id,
    })
    const filterUnassigned = await storyCreate(projectId, {
      kind: 'story',
      title: 'Filter unassigned story',
    })
    await refreshStories(projectId)
    await updateStory(projectId, filterEpic.id, { status: 'done' })
    await updateStory(projectId, filterStory.id, { status: 'planned' })
    await updateStory(projectId, filterUnassigned.id, { status: 'planned' })
    const card = (title) =>
      [...document.querySelectorAll('.story-card')].find(
        (b) => b.querySelector('.story-card-title')?.textContent.trim() === title,
      )
    // A narrowed header reads 'shown of total'; the shown count leads.
    const counts = () =>
      [...document.querySelectorAll('.story-column h3 span')]
        .map((el) => Number.parseInt(el.textContent, 10))
        .join()
    const filteredDirty = state().dirty
    showAll()
    await until(
      'Active shows planned stories only',
      () => card(filterStory.title) && !card(filterSibling.title),
    )
    edit(activeStageFilter(), 'planned')
    await until(
      'Active stage narrowed to planned',
      () => card(filterStory.title) && card(filterUnassigned.title),
    )
    assert(card(filterEpic.title)?.querySelector('.story-status.closed'), 'epic badge changed')
    assert(
      card(filterFeature.title)?.querySelector('.story-status.active'),
      'feature badge changed',
    )
    assert(button('.story-column', 'Unassigned stories · 1'), 'Unassigned count was not filtered')
    click(boardTab('Backlog'))
    await until(
      'Backlog shows backlog stories only',
      () => card(filterSibling.title) && !card(filterStory.title),
    )
    assert(!query('.story-filter'), 'Backlog tab should not show stage filter')
    click(boardTab('Active'))
    await until('Active restored', () => card(filterStory.title))
    edit(activeStageFilter(), 'all')
    chooseCard(filterEpic.title)
    await until('epic navigation', () => counts() === '2,1,1')
    chooseCard(filterFeature.title)
    click(button('.story-column', 'Unassigned stories · 1'))
    await until('Unassigned navigation', () => counts() === '2,2,1')
    assert(card(filterUnassigned.title) && !card(story.title), 'Unassigned selection failed')
    assert(
      query('.story-scope')?.textContent.includes('Unassigned stories'),
      'board filter bar did not name Unassigned stories',
    )
    showAll(true)
    await until('all active stories restored', () => card(filterStory.title))
    chooseCard(filterStory.title)
    await until('filtered story editor', () => field('Title')?.value === filterStory.title)
    const editor = query('.story-editor')
    edit(field('Title'), 'Unsaved filtered title')
    edit(field('Description'), 'Unsaved filtered description')
    edit(field('Status'), 'done')
    edit(activeStageFilter(), 'merging')
    await until('Active merging empty without changing editor', () => counts() === '0,0,0')
    assert(
      query('.story-editor') === editor &&
        field('Title').value === 'Unsaved filtered title' &&
        field('Description').value === 'Unsaved filtered description' &&
        field('Status').value === 'done',
      'status filter discarded the hidden editor or unsaved fields',
    )
    assert(state().dirty === filteredDirty, 'status filters dirtied the map')
    await closeEditor(true)
    click(query('[aria-label="Add story"]'))
    await until('new filtered draft', () => query('.story-editor h2')?.textContent === 'New story')
    edit(field('Title'), 'Unsaved new filtered story')
    const draftEditor = query('.story-editor')
    edit(activeStageFilter(), 'all')
    await until('All selected', () => activeStageFilter()?.value === 'all')
    assert(
      query('.story-editor') === draftEditor &&
        field('Title').value === 'Unsaved new filtered story',
      'status filter discarded a new draft',
    )
    await closeEditor(true)
    // Search narrows every column by text and pauses drag sorting while it does.
    click(boardTab('Backlog'))
    await until('Backlog visible for search', () => card(filterSibling.title))
    const search = query('[aria-label="Search stories"]')
    edit(search, 'BACKLOG  filter')
    await until(
      'search narrows the backlog tab',
      () => card(filterSibling.title) && !card(filterUnassigned.title),
    )
    assert(!card(filterSibling.title).draggable, 'searched cards stayed sortable')
    edit(search, '')
    await until('cleared search restores sorting', () => card(filterSibling.title)?.draggable)
    // Only card lists scroll; headers and their filters remain visible in all three columns.
    const beforeScrollStories = state().stories
    const scrollItems = ['epic', 'feature', 'story'].flatMap((kind) =>
      Array.from({ length: 40 }, (_, index) => ({
        ...story,
        id: `scroll-${kind}-${index}`,
        kind,
        title: `Scroll ${kind} ${index}`,
        status: 'backlog',
        parent:
          kind === 'feature'
            ? `scroll-epic-${index}`
            : kind === 'story'
              ? `scroll-feature-${index}`
              : null,
      })),
    )
    smoke.store.setState({ stories: [...beforeScrollStories, ...scrollItems] })
    try {
      await until('scroll fixtures', () => {
        if (!state().stories.some((s) => s.id === scrollItems[0].id))
          smoke.store.setState({ stories: [...state().stories, ...scrollItems] })
        return document.querySelectorAll('.story-card').length > 100
      })
      for (const column of document.querySelectorAll('.story-column')) {
        const header = column.querySelector('header')
        const cards = column.querySelector('.story-cards')
        const headerTop = header.getBoundingClientRect().top
        cards.scrollTop = cards.scrollHeight
        assert(cards.scrollTop > 0, 'card list did not scroll')
        assert(
          Math.abs(header.getBoundingClientRect().top - headerTop) < 1,
          'column header moved when scrolling',
        )
      }
    } finally {
      smoke.store.setState({ stories: beforeScrollStories })
    }
    click(boardTab('Active'))
    await storyRemove(projectId, filterEpic.id, true)
    await storyRemove(projectId, filterUnassigned.id, true)
    await refreshStories(projectId)
    // A newer refresh replaces this one's result, so the list can settle a moment later.
    await until(
      'filter fixture cleanup',
      () => !state().stories.some((s) => s.id === filterSibling.id),
    )
    assert(
      story.acceptance[0] === 'The board retains my story' &&
        story.components.join() === component.id,
      `story fields were lost: ${JSON.stringify(story)}`,
    )
    assert(
      smoke.workspaceDocument().projects.find((p) => p.id === projectId).layout.storyBoard === true,
      'board mode was not saved in layout',
    )
    // Map toggles retain the mounted React Flow instance and viewport.
    click(boardTab('Completed'))
    click(button('.story-board-header', 'Map'))
    await until('map visible', () => !state().storyBoard)
    await until('map component visible again', mapNodeVisible)
    assert(
      query(`.react-flow__node[data-id="${component.id}"]`) === mapNode,
      'toggle remounted the map component',
    )
    assert(
      query('.react-flow__viewport')?.style.transform === viewport,
      'toggle changed the map viewport',
    )
    // Chat mode shows the board in place of its map, keeping the chat open.
    state().setChatMode(true)
    click(await until('Chat Stories toggle', () => button('.navigation-map .view-tabs', 'Stories')))
    await until('board beside chat', () => query('.story-board'))
    assert(
      boardTab('Active')?.getAttribute('aria-selected') === 'true',
      'Active tab did not reset when reopened',
    )
    assert(activeStageFilter()?.value === 'all', 'Active stage filter did not reset when reopened')
    assert(state().chatMode && state().view === 'navigation', 'Stories left Chat mode')
    click(button('.story-board-header', 'Map'))
    await until('Chat map visible', () => !state().storyBoard && mapNodeVisible())
    state().setChatMode(false)
    click(button('.navigation-map .view-tabs', 'Stories'))
    await until('board restored', () => query('.story-board'))
    click(
      [...document.querySelectorAll('.story-card')].find((b) =>
        b.textContent.includes(story.title),
      ),
    )
    click(await until('Plan story button', () => button('.story-editor', 'Plan →')))
    const sid = smoke.sessionId('@plan', fake.id, null)
    await until('planner ready', () => smoke.terminalText(sid).text.includes('story-agent-ready'))
    assert(state().view === 'plan', 'Plan did not switch views')
    assert(state().highlighted.join() === component.id, 'Plan did not replace highlights')
    const text = smoke.terminalText(sid).text
    for (const part of [
      '## Story',
      epic.title,
      feature.title,
      story.title,
      '- [ ] The board retains my story',
      `Components: ${component.id}`,
    ])
      assert(text.includes(part), `briefing lacks ${part}`)
    await until(
      'Planned status',
      () => state().stories.find((s) => s.id === story.id)?.status === 'planned',
    )
    assert(
      state().planStory === story.id && state().planStoryTerminal === fake.id,
      'story Restart context was not retained',
    )
    // A plain start begins general planning and clears the pending story.
    await smoke.terminalStop(sid)
    await until('planner stopped', () => !state().sessions[sid]?.running)
    await smoke.startTerminal('@plan', fake.id, null, projectId)
    assert(
      state().planStory === null && state().planStoryTerminal === null,
      'plain planner start retained the old story',
    )
    state().setView('navigation')
    await until('board for worktree creation', () => query('.story-board'))
    chooseCard(story.title)
    click(await until('New worktree story action', () => button('.story-editor', 'New worktree')))
    await until('story worktree dialog', () => state().newTask?.title === story.title)
    const task = await smoke.createTask({
      title: 'Story smoke build',
      branch: 'story-smoke-build',
      components: [component.id],
    })
    state().setNewTask(null)
    // An idle worktree link keeps the dropdown and the unsaved choice.
    click(boardTab('Backlog'))
    await until('unassigned card on Backlog', () => card(unassigned.title))
    chooseCard(unassigned.title)
    await until('unassigned editor before worktree linkage', () => field('Status'))
    edit(field('Status'), 'done')
    await updateStory(projectId, unassigned.id, { task: task.id })
    await until(
      'idle worktree keeps saved status',
      () =>
        field('Status')?.value === 'done' && query('.story-card.selected .story-status.backlog'),
    )
    await updateStory(projectId, unassigned.id, { task: '' })
    await until('worktree removal restores choice', () => field('Status')?.value === 'done')
    edit(field('Status'), 'backlog')
    await saveSelected()
    // Persisted Auto completion can be reopened without the old run completing it again.
    await updateStory(projectId, unassigned.id, {
      task: task.id,
      autoRunId: 'smoke-completed-run',
      status: 'planned',
    })
    await completeAutoStories(projectId, task.id, 'smoke-completed-run')
    click(await until('Reopen completed Auto story', () => button('.story-editor', 'Reopen')))
    await until('Auto identity cleared on Reopen', () => {
      const item = state().stories.find((s) => s.id === unassigned.id)
      return item.status === 'planned' && !item.autoRunId
    })
    await refreshStories(projectId)
    // Call IPC directly so the frontend identity guard cannot make this pass vacuously.
    const staleCompletion = await storyCompleteAuto(projectId, task.id, 'smoke-completed-run')
    assert(!staleCompletion.length, 'backend accepted an old Auto completion after Reopen')
    assert(
      (await storyList(projectId)).find((s) => s.id === unassigned.id).status === 'planned',
      'old Auto run completed the reopened story again',
    )
    // An unfinished run in a background worktree must survive manual Done -> Reopen.
    const pendingRun = {
      runId: 'smoke-unfinished-run',
      status: 'paused',
      stage: 'implement',
      goal: 'Finish the story',
      effort: 'standard',
      device: fake.id,
      round: 0,
      log: [],
      merge: { mode: 'ask', destinationBranch: 'main' },
    }
    state().setActiveTask(null)
    state().patchTask(projectId, task.id, { auto: pendingRun })
    await updateStory(projectId, unassigned.id, { autoRunId: pendingRun.runId })
    click(await until('Mark done with unfinished Auto', () => button('.story-editor', 'Mark done')))
    click(await until('Reopen with unfinished Auto', () => button('.story-editor', 'Reopen')))
    await until('unfinished Auto link preserved', () => {
      const item = state().stories.find((s) => s.id === unassigned.id)
      return item.status !== 'done' && item.autoRunId === pendingRun.runId
    })
    await completeAutoStories(projectId, task.id, pendingRun.runId)
    assert(
      state().stories.find((s) => s.id === unassigned.id).status === 'done',
      'unfinished Auto run could not complete the reopened story',
    )
    // A background Auto run updates filters immediately without disturbing unsaved edits.
    await updateStory(projectId, unassigned.id, { status: 'planned' })
    click(boardTab('Active'))
    await until('Active stage filter shown', activeStageFilter)
    edit(activeStageFilter(), 'building')
    await until('background Building included', () => card(unassigned.title))
    edit(field('Title'), 'Unsaved live filtered title')
    const liveEditor = query('.story-editor')
    state().patchTask(projectId, task.id, { auto: { ...pendingRun, stage: 'review' } })
    await until(
      'background Review leaves Building',
      () => !card(unassigned.title) && query('.story-editor .story-status.reviewing'),
    )
    edit(activeStageFilter(), 'reviewing')
    await until('background Review included', () =>
      card(unassigned.title)?.querySelector('.story-status.reviewing'),
    )
    state().patchTask(projectId, task.id, { auto: { ...pendingRun, stage: 'mergeGate' } })
    await until(
      'background Merge leaves Review',
      () => !card(unassigned.title) && query('.story-editor .story-status.merging'),
    )
    edit(activeStageFilter(), 'merging')
    await until('background Merge included', () =>
      card(unassigned.title)?.querySelector('.story-status.merging'),
    )
    edit(activeStageFilter(), 'all')
    await until('Active includes background Merge', () => card(unassigned.title))
    assert(
      query('.story-editor') === liveEditor &&
        field('Title').value === 'Unsaved live filtered title',
      'live status updates discarded the editor or unsaved fields',
    )
    await closeEditor(true)
    await updateStory(projectId, unassigned.id, { status: 'done' })
    await until('done story leaves Active tab', () => !card(unassigned.title))
    click(boardTab('Completed'))
    await until('done story appears on Completed tab', () => card(unassigned.title))
    click(boardTab('Active'))
    state().patchTask(projectId, task.id, { auto: null })
    state().setActiveTask(task.id)
    await smoke.report(
      'INFO stories: status filter selection, counts, navigation, empty results, editor preservation, reopening reset and live background Auto changes passed',
    )
    chooseCard(story.title)

    await until(
      'story linked at worktree creation',
      () => state().stories.find((s) => s.id === story.id)?.task === task.id,
    )
    // New worktrees have their own plan; finish it before handing off implementation.
    click(await until('Plan linked story', () => button('.story-editor', 'Plan →')))
    const taskPlanner = smoke.sessionId('@plan', fake.id, task.id)
    await until('worktree planner ready', () =>
      smoke.terminalText(taskPlanner).text.includes('story-agent-ready'),
    )
    await until('worktree plan written', async () =>
      (await planRead(projectId, task.id)).text.includes('# Story implementation'),
    )
    // Without provider hooks, Build only retires a planner once its output goes quiet.
    await until(
      'worktree planner quiet',
      () => state().sessions[taskPlanner]?.status?.active === false,
    )
    click(
      await until('Implement in worktree', () =>
        [...document.querySelectorAll('.plan-implement button')].find((b) =>
          b.textContent.includes('Implement in'),
        ),
      ),
    )
    await until(
      'story linked to implementation',
      () => state().stories.find((s) => s.id === story.id)?.task === task.id,
    )
    await until('implementation session recorded', async () => {
      await smoke.reconcileSessions()
      return state().sessionRecords.some(
        (r) => r.metadata.task === task.id && r.metadata.componentId === '@task',
      )
    })
    await until('Build after implementation handoff', () => state().view === 'implementation')
    state().setView('navigation')
    await until('board after Plan', () => query('.story-board'))
    await until('Building card', () =>
      [...document.querySelectorAll('.story-card')].find(
        (b) =>
          b.textContent.includes(story.title) &&
          b.textContent.includes('building') &&
          b.textContent.includes(task.title),
      ),
    )
    chooseCard(story.title)
    await until(
      'Building editor progress',
      () =>
        query('.story-editor .story-status.building') &&
        !field('Status') &&
        query('.story-editor .story-hint')?.textContent.includes(
          `Following worktree ${task.title}`,
        ),
    )
    edit(activeStageFilter(), 'building')
    await until(
      'Building filter includes linked story',
      () => activeStageFilter()?.value === 'building' && card(story.title),
    )
    // Keep the review in sessiond so background reconciliation preserves it.
    await smoke.startReviewAgents(
      state().toProject(),
      { worktree: task.worktree, branch: task.branch, base: 'main' },
      [fake],
    )
    await until(
      'live Review leaves Building filter',
      () => !card(story.title) && query('.story-editor .story-status.reviewing'),
    )
    assert(field('Title')?.value === story.title, 'live filter change closed the editor')
    edit(activeStageFilter(), 'reviewing')
    await until('Review card', () =>
      [...document.querySelectorAll('.story-card')].find(
        (b) =>
          b.textContent.includes(story.title) &&
          b.querySelector('.story-status.reviewing')?.textContent === 'review',
      ),
    )
    await until(
      'Review editor progress',
      () => query('.story-editor .story-status.reviewing')?.textContent === 'review',
    )
    chooseCard(feature.title)
    await until(
      'feature stays Active during story review',
      () =>
        query('.story-card.selected .story-status.active') && field('Status')?.value === 'active',
    )
    click(
      [...document.querySelectorAll('.story-card')].find((b) =>
        b.textContent.includes(story.title),
      ),
    )
    await until('story editor after rollup', () => field('Title')?.value === story.title)
    edit(activeStageFilter(), 'all')
    click(await until('Auto story button', () => button('.story-editor', 'Auto…')))
    const goal = await until('Auto goal prefilled', () => {
      const el = query('.auto-content textarea')
      return el?.value.includes('The board retains my story') && el
    })
    assert(
      goal.value.includes(story.title) && goal.value.includes(story.description),
      'Auto lost the story title or description',
    )
    // The popup closes so it doesn't cover the Auto panel.
    await until('editor closed for Auto', () => !query('.story-editor'))
    chooseCard(story.title)
    click(await until('Mark done after Auto', () => button('.story-editor', 'Mark done')))
    await until(
      'saved Done status',
      () => state().stories.find((s) => s.id === story.id)?.status === 'done',
    )
    click(boardTab('Completed'))
    await until(
      'saved Done overrides worktree progress',
      () =>
        query('.story-card.selected .story-status.done') &&
        query('.story-editor .story-status.done') &&
        !field('Status') &&
        button('.story-editor', 'Reopen'),
    )
    click(
      await until('Reopen enabled after completion', () => {
        const reopen = button('.story-editor', 'Reopen')
        return reopen && !reopen.matches(':disabled') && reopen
      }),
    )
    await until(
      'reopened status',
      () => state().stories.find((s) => s.id === story.id)?.status !== 'done',
    )
    click(boardTab('Active'))
    await until(
      'reopening resumes worktree status',
      () =>
        query('.story-card.selected .story-status.reviewing') &&
        query('.story-editor .story-status.reviewing') &&
        button('.story-editor', 'Mark done'),
    )
    // Exercise the real merge poll on a separate worktree, including repeated old outcomes.
    const mergeTask = await smoke.taskCreate({
      title: 'Story reopen merge',
      branch: 'story-reopen-merge',
      components: [],
    })
    await smoke.refreshTasks()
    const mergeStory = await storyCreate(projectId, {
      kind: 'story',
      title: 'Merged reopen regression',
    })
    // A concurrent refresh can supersede this one, and `updateStory` only replaces listed stories.
    await until('merge story listed', async () => {
      await refreshStories(projectId)
      return state().stories.some((s) => s.id === mergeStory.id)
    })
    await updateStory(projectId, mergeStory.id, { task: mergeTask.id, status: 'planned' })
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'"
    state().setActiveTask(mergeTask.id)
    await smoke.startTerminal('@task', 'shell', mergeTask.id, projectId)
    const mergeSid = smoke.sessionId('@task', 'shell', mergeTask.id)
    await smoke.terminalWrite(
      mergeSid,
      `git -C ${quote(mergeTask.worktree)} -c user.name=Smoke -c user.email=smoke@example.com -c commit.gpgsign=false commit --allow-empty -qm 'Story work' && ` +
        `git -C ${quote(opened.project.root)} -c merge.gpgsign=false merge --ff-only ${quote(mergeTask.branch)} && ` +
        'printf "\\nstory-merge-ready\\n"\r',
    )
    await until('real story merge', () =>
      smoke.terminalText(mergeSid).text.includes('\nstory-merge-ready\n'),
    )
    const destination = (await smoke.gitWorktrees(projectId)).find(
      (w) => w.path === opened.project.root,
    )
    await smoke.reconcileSessions()
    const mergeRecord = state().sessionRecords.find((r) => r.id === mergeSid)
    assert(mergeRecord, 'missing merge fixture session')
    const showMergeRecord = () => {
      const others = state().sessionRecords.filter((r) => r.id !== 'story-reopen-merge-record')
      smoke.store.setState({
        sessionRecords: [
          ...others,
          {
            ...mergeRecord,
            id: 'story-reopen-merge-record',
            metadata: { ...mergeRecord.metadata, componentId: '@merge' },
            spec: { ...mergeRecord.spec, cwd: destination.path, merge_source: mergeTask.worktree },
          },
        ],
      })
    }
    const { storyProgressPoll } = await import('/src/lib/storyProgress.ts')
    const progressPoll = storyProgressPoll(projectId)
    try {
      // The real two-second reconcile replaces the records, dropping the fixture's, so each poll
      // shows it again.
      await until('merged story saved Done', async () => {
        if (state().stories.find((s) => s.id === mergeStory.id).status === 'done') return true
        showMergeRecord()
        await progressPoll.poll()
        return state().stories.find((s) => s.id === mergeStory.id).status === 'done'
      })
      // The merge has finished, so its session no longer supplies a live stage.
      smoke.store.setState({
        sessionRecords: state().sessionRecords.map((r) =>
          r.id === 'story-reopen-merge-record'
            ? { ...r, snapshot: { ...r.snapshot, running: false } }
            : r,
        ),
      })
      // Clear the board filters and switch to Completed so the merged story is selectable.
      showAll()
      click(boardTab('Completed'))
      click(
        await until('merged story card', () =>
          [...document.querySelectorAll('.story-card')].find((b) =>
            b.textContent.includes(mergeStory.title),
          ),
        ),
      )
      click(await until('Reopen merged story', () => button('.story-editor', 'Reopen')))
      await until(
        'merged story reopened',
        () => state().stories.find((s) => s.id === mergeStory.id).status === 'planned',
      )
      for (let i = 0; i < 2; i++) {
        smoke.store.setState({ gitChanges: {} })
        await progressPoll.poll()
        const outcome = await smoke.mergeOutcome(state().toProject(), {
          source: mergeTask.worktree,
          sourceBranch: mergeTask.branch,
          destination: destination.path,
          destinationBranch: destination.branch,
        })
        assert(
          ['merged', 'alreadyIntegrated'].includes(outcome),
          'fixture branch is not integrated',
        )
        assert(
          (await storyList(projectId)).find((s) => s.id === mergeStory.id).status === 'planned',
          'merge poll completed the reopened story again',
        )
      }
    } finally {
      progressPoll.dispose()
    }
    click(button('.story-board-header', 'Map'))
    await until(
      'map returned',
      () => !state().storyBoard && query('.navigation-map:not(.story-map-hidden) .canvas'),
    )
    await smoke.report(
      'PASS stories: hierarchy creation, status filters, counts, independent column filters, fixed headers, navigation, empty results, live status filtering, editor preservation, filter reset, acceptance, component links, layout persistence, viewport, trusted planner briefing, Plan handoff, Building status, saved status editing, Reopen, retained status choices, child completion, running Auto linkage, stale Auto rejection, merged-branch Reopen, Auto goal, map visibility and toggle',
    )
  } catch (e) {
    await smoke.report(`FAIL stories: ${e?.message ?? e} ${e?.stack ?? ''}`)
  }
})()
