// Settings shell, keyboard access, responsive layout, and persistence semantics.
;(async () => {
  if (new URLSearchParams(location.search).has('component')) return
  const until = async (name, check) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const result = check()
      if (result) return result
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`Timed out waiting for ${name}`)
  }
  const assert = (value, message) => {
    if (!value) throw new Error(message)
  }
  const assertCentered = (card, title) => {
    const { left, right, top, bottom } = card.getBoundingClientRect()
    const margin = innerWidth <= 560 || innerHeight <= 600 ? 12 : 24
    assert(
      Math.abs(left + right - innerWidth) <= 2 && Math.abs(top + bottom - innerHeight) <= 2,
      title + ' should be centered in the window',
    )
    assert(
      Math.min(left, top, innerWidth - right, innerHeight - bottom) >= margin - 1,
      title + ' should fit inside the window margins',
    )
  }
  const smoke = await until('smoke hooks', () => window.__patchbaySmoke)
  const dialog = () => document.querySelector('.settings-dialog [role="dialog"]')
  const key = (element, key, shiftKey = false) =>
    element.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }))
  try {
    smoke.acceptOpened(await smoke.openProject())
    await smoke.resizeWindow(1000, 800)
    for (const [setting, title] of [
      ['appearance', 'Appearance'],
      ['auto', 'Auto'],
      ['local-models', 'Local models and presets'],
      ['roles', 'Agent roles'],
      ['notifications', 'Notifications'],
      ['profiles', 'Agent profiles'],
      ['integrations', 'Agent providers'],
      ['extensions', 'Extensions'],
      ['editor', 'Preferred editor'],
    ]) {
      const trigger = document.querySelector('.workspace-rail button')
      trigger.focus()
      if (setting === 'extensions') smoke.store.getState().setExtensionsPanelOpen(true)
      else if (setting === 'editor')
        window.dispatchEvent(new CustomEvent('patchbay:editor-settings'))
      else smoke.rail.setState({ settings: setting })
      const card = await until(
        title,
        () => dialog()?.getAttribute('aria-label') === title && dialog(),
      )
      assertCentered(card, title)
      assert(card.querySelector('.settings-description'), `${title}: missing save behavior`)
      await until('initial focus', () => card.contains(document.activeElement))
      if (setting === 'roles') {
        const mode = card.querySelector('[aria-label="When an agent runs out of usage"]')
        assert(mode?.value === 'ask', 'Backups should ask before switching by default')
        assert(
          card.querySelector('[aria-label="Backup order"]')?.value === 'automatic',
          'Backups should need no order by default',
        )
      }
      const close = card.querySelector(`button[aria-label="Close ${title}"]`)
      assert(close, `${title}: missing close button`)
      close.focus()
      key(close, 'Tab', true)
      assert(
        card.contains(document.activeElement) && document.activeElement !== close,
        `${title}: reverse focus trap failed`,
      )
      key(document.activeElement, 'Tab')
      assert(document.activeElement === close, `${title}: forward focus trap failed`)
      await smoke.resizeWindow(520, 700)
      await new Promise((resolve) => setTimeout(resolve, 100))
      assertCentered(card, title)
      const body = card.querySelector('.dialog-body')
      assert(
        body.scrollWidth <= body.clientWidth + 1,
        `${title}: horizontal overflow (${body.scrollWidth}/${body.clientWidth}): ${[
          ...body.querySelectorAll('*'),
        ]
          .filter(
            (el) => el.getBoundingClientRect().right > body.getBoundingClientRect().right - 24,
          )
          .map(
            (el) =>
              el.tagName + '.' + el.className + ':' + Math.round(el.getBoundingClientRect().width),
          )
          .join(', ')}`,
      )
      const footer = card.querySelector('.settings-footer')
      const save = footer?.querySelector('button.primary')
      assert(
        save?.disabled &&
          save.textContent === 'Save' &&
          footer.querySelector('button').textContent === 'Cancel',
        title + ' needs a clean Save and Cancel footer',
      )
      if (footer) {
        body.scrollTop = body.scrollHeight
        assert(
          footer.getBoundingClientRect().bottom <= innerHeight,
          `${title}: footer outside window`,
        )
      }
      if (setting === 'notifications') {
        const enabled = card.querySelector('input[type="checkbox"]')
        const before = smoke.store.getState().notifications.enabled
        enabled.click()
        await until('draft edit', () => !save.disabled)
        assert(smoke.store.getState().notifications.enabled === before, 'Draft leaked')
        key(card, 'Escape')
        const cancel = await until('discard prompt', () =>
          document.querySelector('.confirm-dialog .settings-footer button'),
        )
        assertCentered(cancel.closest('.dialog-shell'), 'Discard prompt')
        cancel.click()
        await until(
          'draft retained',
          () => !document.querySelector('.confirm-dialog') && !save.disabled,
        )
        save.click()
        await until(
          'notifications saved',
          () => smoke.store.getState().notifications.enabled !== before,
        )
      } else key(card, 'Escape')
      await until('closed dialog', () => !dialog())
      assert(document.activeElement === trigger, `${title}: focus was not restored`)
      await smoke.resizeWindow(1000, 800)
    }
    smoke.report('PASS settings dialogs: shared shell, focus, narrow layout, draft and save')
  } catch (e) {
    smoke.report(`FAIL ${e?.message ?? e}`)
  }
})()
