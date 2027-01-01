import assert from 'node:assert/strict'
import test from 'node:test'
import { bootClient, jsonAnswer } from './browser-harness.mjs'

const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt', 'vi']
const KEYS = [
  'menu.deleteSession',
  'confirm.title',
  'confirm.description',
  'confirm.descriptionUntitled',
  'confirm.id',
  'confirm.subagents.one',
  'confirm.subagents.other',
  'confirm.action',
  'confirm.cancel',
  'confirm.close',
  'confirm.pending',
  'notice.deleted',
  'notice.partial.one',
  'notice.partial.other',
  'notice.failed',
  'error.unknown',
  'error.network',
]

test('the client bundle registers one namespace with complete dictionaries in nine languages', async () => {
  const h = await bootClient()
  assert.equal(h.entry.id, '@dinhdev666/dsh-purge-session')
  assert.deepEqual(h.mod.inject, ['slots', 'locale', 'contextMenus'])
  assert.deepEqual(h.requestedModules, ['react', '@deepseek-ai/dsh-client-store'])
  const dicts = h.dictionaries.dshPurgeSession
  assert.deepEqual(Object.keys(dicts).sort(), [...LOCALES].sort())
  for (const locale of LOCALES) {
    assert.deepEqual(Object.keys(dicts[locale]).sort(), [...KEYS].sort(), locale)
    for (const key of KEYS) {
      assert.equal(typeof dicts[locale][key], 'string', `${locale}.${key}`)
      assert.ok(dicts[locale][key].trim().length > 0, `${locale}.${key}`)
      assert.doesNotMatch(dicts[locale][key], /phiên chat/i, `${locale}.${key}`)
    }
  }
  assert.equal(dicts.vi['menu.deleteSession'], 'Xóa phiên')
  assert.equal(dicts.vi['confirm.action'], 'Xóa')
  assert.equal(dicts.vi['confirm.cancel'], 'Hủy')
  assert.equal(dicts.vi['notice.deleted'], 'Đã xóa phiên.')
  assert.match(dicts.vi['error.network'], /mạng|kết nối/i)
  assert.equal(h.doc.headChildren.length, 1)
  assert.equal(h.doc.headChildren[0].attributes.get('data-plugin'), '@dinhdev666/dsh-purge-session')
  const style = h.doc.headChildren[0].textContent
  assert.match(style, /\.dsh-purge-session__dialog/)
  // The surface token that exists in the shipped theme; the old guessed token
  // rendered a white slab in dark mode.
  assert.match(style, /--dsw-alias-bg-layer-2/)
  assert.doesNotMatch(style, /--dsw-alias-bg-overlay/)
  for (const effect of h.effects) {
    if (typeof effect.cleanup === 'function') effect.cleanup()
  }
})

test('the menu contribution uses the shared context-menu service and opens the overlay dialog', async () => {
  const h = await bootClient({ locale: 'vi' })
  const contribution = h.menuContribution()
  assert.equal(contribution.id, 'session.delete')
  assert.equal(contribution.target, 'session')
  assert.equal(contribution.order, 550)
  const actions = await h.open({ sessionId: 'session-1', displayTitle: 'Kế hoạch quý' })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].id, 'delete')
  assert.equal(actions[0].label, 'Xóa phiên')
  assert.deepEqual(actions[0].icon, { key: 'workspace.delete' })
  assert.equal(actions[0].danger, true)
  assert.equal(actions[0].separatorBefore, true)
  assert.equal(h.previewCalls().length, 1)
  assert.equal(h.previewCalls()[0].url, 'http://localhost/api/dsh-purge-session/preview?sessionId=session-1')
  assert.equal(h.previewCalls()[0].init.method, 'POST')
  const dialog = h.dialog()
  assert.ok(dialog)
  assert.equal(dialog.props.role, 'dialog')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-labelledby'], 'dsh-purge-session-title')
  assert.equal(dialog.props['aria-describedby'], 'dsh-purge-session-description')
  assert.match(h.text(), /Xóa phiên này\?/)
  assert.match(h.text(), /“Kế hoạch quý” và toàn bộ lịch sử hội thoại/)
  assert.doesNotMatch(h.text(), /ID phiên/)
  assert.doesNotMatch(h.text(), /agent con/)
})

test('an untitled session uses the title-less sentence and shows the session id separately', async () => {
  const h = await bootClient({ locale: 'vi' })
  await h.open({ sessionId: 'session-untitled-id', displayTitle: '   ' })
  assert.match(h.text(), /Phiên này và toàn bộ lịch sử hội thoại/)
  assert.doesNotMatch(h.text(), /“”/)
  assert.match(h.text(), /ID phiên/)
  assert.match(h.text(), /session-untitled-id/)
  const meta = h.rootDom.querySelector('.dsh-purge-session__meta-value')
  assert.equal(meta?.textContent, 'session-untitled-id')
  assert.equal(meta?.props.title, 'session-untitled-id')
})

test('the preview count selects the one/other descendant warning and ignores malformed totals', async () => {
  for (const [total, expected, forbidden] of [
    [1, '1 subagent session started by this session will be deleted with it.', 'subagent sessions'],
    [2, '2 subagent sessions started by this session will be deleted with it.', '1 subagent session'],
  ]) {
    const h = await bootClient({
      locale: 'en',
      fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total }) : jsonAnswer({ ok: true })),
    })
    await h.open({ sessionId: 'session-count', displayTitle: 'Count' })
    assert.ok(h.text().includes(expected), `${total}: ${h.text()}`)
    assert.equal(h.text().includes(forbidden), false, String(total))
  }
  for (const total of [Number.POSITIVE_INFINITY, Number.NaN, -1, 1.5, '2', null]) {
    const h = await bootClient({
      locale: 'en',
      fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total }) : jsonAnswer({ ok: true })),
    })
    await h.open({ sessionId: 'session-bad-total', displayTitle: 'Count' })
    assert.doesNotMatch(h.text(), /subagent/i, String(total))
  }
})

test('a failed preview is silent and never blocks the purge', async () => {
  let purgeCalls = 0
  const h = await bootClient({
    locale: 'vi',
    fetchImpl: (url) => {
      if (url.includes('/preview')) return jsonAnswer(new Error('not json'), { status: 500, ok: false })
      purgeCalls += 1
      return jsonAnswer({ ok: true, descendants: [] })
    },
  })
  await h.open()
  assert.doesNotMatch(h.text(), /agent con/)
  await h.click('Xóa')
  assert.equal(purgeCalls, 1)
  assert.equal(h.dialog(), null)
  assert.deepEqual(h.notices, [{ text: 'Đã xóa phiên.', success: true }])
})

test('confirming calls the exact purge route once, announces success and settles without refreshing the list', async () => {
  const h = await bootClient({ locale: 'vi' })
  await h.open({ sessionId: 'session-1', displayTitle: 'One' })
  await h.click('Xóa')
  assert.equal(h.purgeCalls().length, 1)
  assert.equal(h.purgeCalls()[0].url, 'http://localhost/api/dsh-purge-session/purge?sessionId=session-1')
  assert.equal(h.purgeCalls()[0].init.method, 'POST')
  assert.deepEqual(h.notices, [{ text: 'Đã xóa phiên.', success: true }])
  assert.equal(h.dialog(), null)
  assert.equal(h.store.getSnapshot().sessionId, undefined)
  assert.equal(h.doc.listenerCount('keydown'), 0)
})

test('a partial purge lists at most three failed ids and uses the singular or plural notice', async () => {
  const failedIds = ['a', 'b', 'c', 'd']
  const plural = await bootClient({
    locale: 'en',
    fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 0 }) : jsonAnswer({
      ok: true,
      descendants: failedIds.map((id) => ({ id, ok: false })),
    })),
  })
  await plural.open()
  await plural.click('Delete')
  assert.equal(plural.notices.length, 1)
  assert.equal(plural.notices[0].success, false)
  assert.equal(plural.notices[0].text, 'Session deleted, but 4 subagent sessions could not be removed: a, b, c, …')
  assert.equal(plural.dialog(), null)

  const singular = await bootClient({
    locale: 'en',
    fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 0 }) : jsonAnswer({
      ok: true,
      descendants: [{ id: 'only', ok: false }],
    })),
  })
  await singular.open()
  await singular.click('Delete')
  assert.deepEqual(singular.notices, [{ text: 'Session deleted, but 1 subagent session could not be removed: only', success: false }])
})

test('a host failure keeps the dialog open, shows the reason inline and in a notice, and allows a retry', async () => {
  let attempt = 0
  const h = await bootClient({
    locale: 'vi',
    fetchImpl: (url) => {
      if (url.includes('/preview')) return jsonAnswer({ ok: true, total: 0 })
      attempt += 1
      return attempt === 1
        ? jsonAnswer({ ok: false, error: 'log is locked' })
        : jsonAnswer({ ok: true, descendants: [] })
    },
  })
  await h.open()
  await h.click('Xóa')
  assert.equal(attempt, 1)
  assert.ok(h.dialog())
  assert.equal(h.rootDom.querySelector('.dsh-purge-session__error')?.textContent, 'log is locked')
  assert.equal(h.buttonByText('Xóa').props.disabled, false)
  assert.equal(h.buttonByText('Hủy').props.disabled, false)
  assert.deepEqual(h.notices, [{ text: 'Không thể xóa phiên: log is locked', success: false }])

  await h.click('Xóa')
  assert.equal(attempt, 2)
  assert.equal(h.dialog(), null)
  assert.deepEqual(h.notices.at(-1), { text: 'Đã xóa phiên.', success: true })
})

test('a missing or blank host error is replaced by the translated generic sentence in both places', async () => {
  for (const error of [undefined, '', '   ']) {
    const h = await bootClient({
      locale: 'vi',
      fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 0 }) : jsonAnswer({ ok: false, error })),
    })
    await h.open()
    await h.click('Xóa')
    assert.match(h.text(), /Không thể xóa phiên\./)
    assert.equal(h.notices.length, 1)
    assert.equal(h.notices[0].text, 'Không thể xóa phiên.', `error=${JSON.stringify(error)}`)
    assert.equal(h.notices[0].text.includes('{message}'), false)
    assert.ok(h.dialog())
  }
})

test('a network rejection is shown as the localized network sentence and keeps the dialog retryable', async () => {
  let calls = 0
  const h = await bootClient({
    locale: 'vi',
    fetchImpl: (url) => {
      if (url.includes('/preview')) return jsonAnswer({ ok: true, total: 0 })
      calls += 1
      if (calls === 1) throw new TypeError('Failed to fetch')
      return jsonAnswer({ ok: true, descendants: [] })
    },
  })
  await h.open()
  await h.click('Xóa')
  const expected = h.dictionaries.dshPurgeSession.vi['error.network']
  assert.ok(expected.trim().length > 0)
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0].text, expected)
  assert.equal(h.notices[0].success, false)
  assert.equal(h.notices[0].text.includes('Failed to fetch'), false)
  assert.ok(h.text().includes(expected))
  assert.equal(h.buttonByText('Xóa').props.disabled, false)
  await h.click('Xóa')
  assert.equal(h.dialog(), null)
  assert.deepEqual(h.notices.at(-1), { text: 'Đã xóa phiên.', success: true })
})

test('two clicks in the same tick send only one purge request', async () => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const h = await bootClient({
    locale: 'en',
    fetchImpl: (url) => {
      if (url.includes('/preview')) return jsonAnswer({ ok: true, total: 0 })
      return pending
    },
  })
  await h.open()
  const confirmButton = h.buttonByText('Delete')
  confirmButton.click()
  confirmButton.click()
  await h.flush()
  assert.equal(h.purgeCalls().length, 1)
  assert.ok(h.dialog())
  assert.match(h.text(), /Deleting\.\.\./)
  assert.equal(h.buttonByText('Delete').props.disabled, true)
  assert.equal(h.buttonByText('Cancel').props.disabled, true)
  release(jsonAnswer({ ok: true, descendants: [] }))
  await h.flush()
  assert.equal(h.dialog(), null)
  assert.deepEqual(h.notices, [{ text: 'Session deleted.', success: true }])
})

test('Escape and Cancel settle without purging, a backdrop click does not settle, and Escape is ignored while busy', async () => {
  const first = await bootClient({ locale: 'en' })
  await first.open()
  await first.pressEscape()
  assert.equal(first.dialog(), null)
  assert.equal(first.store.getSnapshot().sessionId, undefined)
  assert.equal(first.purgeCalls().length, 0)

  const second = await bootClient({ locale: 'en' })
  await second.open()
  await second.click('Cancel')
  assert.equal(second.dialog(), null)
  assert.equal(second.store.getSnapshot().sessionId, undefined)
  assert.equal(second.purgeCalls().length, 0)

  const third = await bootClient({ locale: 'en' })
  await third.open()
  const root = third.rootDom.querySelector('.dsh-purge-session__root')
  root.click()
  await third.flush()
  assert.ok(third.dialog())
  assert.equal(third.store.getSnapshot().sessionId, 'session-1')

  let release
  const pending = new Promise((resolve) => { release = resolve })
  const busy = await bootClient({
    locale: 'en',
    fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 0 }) : pending),
  })
  await busy.open()
  busy.buttonByText('Delete').click()
  await busy.flush()
  await busy.pressEscape()
  assert.ok(busy.dialog())
  release(jsonAnswer({ ok: true, descendants: [] }))
  await busy.flush()
  assert.equal(busy.dialog(), null)
})

test('focus starts on Cancel, aria-busy tracks the request, and focus returns to the opener after unmount', async () => {
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const h = await bootClient({
    locale: 'vi',
    fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 0 }) : pending),
  })
  const trigger = {
    isConnected: true,
    focused: 0,
    focus() {
      this.focused += 1
      h.doc.activeElement = this
    },
  }
  h.doc.activeElement = trigger
  await h.open()
  const cancel = h.buttonByText('Hủy')
  assert.equal(h.doc.activeElement, cancel)
  assert.equal(trigger.focused, 0)
  assert.equal(h.dialog().props['aria-busy'], false)

  h.buttonByText('Xóa').click()
  await h.flush()
  assert.equal(h.dialog().props['aria-busy'], true)
  assert.equal(h.doc.activeElement, cancel)

  release(jsonAnswer({ ok: true, descendants: [] }))
  await h.flush()
  assert.equal(h.dialog(), null)
  assert.equal(trigger.focused, 1)
  assert.equal(h.doc.activeElement, trigger)
})

test('a hanging purge request times out into a localized retryable network error', async () => {
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, Math.min(Number(ms) || 0, 20), ...args)
  try {
    const h = await bootClient({
      locale: 'en',
      fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 0 }) : new Promise(() => {})),
    })
    await h.open()
    await h.click('Delete')
    await new Promise((resolve) => realSetTimeout(resolve, 60))
    await h.flush()
    const expected = h.dictionaries.dshPurgeSession.en['error.network']
    assert.ok(h.dialog(), 'dialog must stay open for a retry')
    assert.ok(h.text().includes(expected))
    assert.deepEqual(h.notices.at(-1), { text: expected, success: false })
    assert.equal(h.buttonByText('Delete').props.disabled, false)
    assert.equal(h.purgeCalls()[0].init.signal instanceof AbortSignal, true, 'request carries an abort signal')
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})

test('dialog locks page scroll, traps Tab while busy, and links extra description ids', async () => {
  let release
  const h = await bootClient({
    locale: 'en',
    fetchImpl: (url) => (url.includes('/preview') ? jsonAnswer({ ok: true, total: 1 }) : new Promise((resolve) => { release = resolve })),
  })
  h.doc.body.style.overflow = 'auto'
  await h.open({ sessionId: 'session-a11y', displayTitle: '   ' })
  try {
    const dialog = h.dialog()
    assert.equal(h.doc.body.style.overflow, 'hidden')
    assert.equal(dialog.props.tabIndex, -1)
    const described = dialog.props['aria-describedby']
    assert.ok(described.includes('dsh-purge-session-description'))
    assert.ok(described.includes('dsh-purge-session-id'))
    assert.ok(described.includes('dsh-purge-session-descendants'))

    h.buttonByText('Delete').click()
    await h.flush()
    assert.equal(h.buttonByText('Delete').props.disabled, true)
    const tab = h.doc.dispatchEvent('keydown', { key: 'Tab', shiftKey: false })
    assert.equal(tab.defaultPrevented, true)
    assert.equal(h.doc.activeElement, h.dialog(), 'focus stays inside the busy dialog')

    release(jsonAnswer({ ok: true, descendants: [] }))
    await h.flush()
    assert.equal(h.dialog(), null)
    assert.equal(h.doc.body.style.overflow, 'auto')
  } finally {
    release?.(jsonAnswer({ ok: true, descendants: [] }))
    await h.flush()
  }
})
