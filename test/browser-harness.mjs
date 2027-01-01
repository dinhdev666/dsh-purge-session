// A tiny browser stand-in for the compiled classic-script bundle. It implements
// only the React hooks, DOM nodes and browser globals src/client.ts actually
// uses, so the dialog can be driven end-to-end in plain Node without jsdom.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const CLIENT = join(ROOT, 'dist', 'client.js')

let entryPromise

async function loadEntry() {
  if (entryPromise === undefined) {
    entryPromise = (async () => {
      let captured
      globalThis.window = {
        __ModuleLoader__: {
          load(entry) {
            captured = entry
          },
        },
      }
      const source = await readFile(CLIENT, 'utf8')
      // Importing the classic script executes its top-level loader call.
      await import(`${pathToFileURL(CLIENT).href}?raw=${encodeURIComponent(source.length)}`)
      if (captured === undefined) throw new Error('dist/client.js did not call __ModuleLoader__.load')
      return captured
    })()
  }
  return entryPromise
}

export function createFakeDocument() {
  const globalListeners = new Map()
  const headChildren = []
  const doc = {
    baseURI: 'http://localhost/',
    activeElement: null,
    body: { style: {} },
    documentElement: { lang: '' },
    head: {
      append(node) {
        headChildren.push(node)
      },
    },
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        attributes: new Map(),
        textContent: '',
        setAttribute(name, value) {
          this.attributes.set(name, String(value))
        },
        remove() {},
      }
    },
    addEventListener(type, listener) {
      const list = globalListeners.get(type) ?? []
      list.push(listener)
      globalListeners.set(type, list)
    },
    removeEventListener(type, listener) {
      const list = globalListeners.get(type) ?? []
      globalListeners.set(type, list.filter((entry) => entry !== listener))
    },
    dispatchEvent(type, event) {
      const full = {
        type,
        target: null,
        currentTarget: null,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() {},
        ...event,
      }
      for (const listener of [...(globalListeners.get(type) ?? [])]) listener(full)
      return full
    },
    listenerCount(type) {
      return (globalListeners.get(type) ?? []).length
    },
    headChildren,
  }
  return doc
}

class FakeText {
  constructor(text, doc) {
    this.nodeType = 3
    this.textContent = text
    this.parentNode = null
    this.ownerDocument = doc
    this.isConnected = true
  }
}

class FakeElement {
  constructor(tag, props, doc) {
    this.nodeType = 1
    this.tagName = tag.toUpperCase()
    this.props = props
    this.ownerDocument = doc
    this.children = []
    this.parentNode = null
    this.listeners = new Map()
    this.isConnected = true
  }

  get textContent() {
    return this.children.map((child) => child.textContent).join('')
  }

  appendChild(child) {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  replaceChildren(...children) {
    for (const child of this.children) {
      child.parentNode = null
      child.isConnected = false
    }
    this.children = []
    for (const child of children) {
      if (child !== null && child !== undefined) this.appendChild(child)
    }
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  removeEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((entry) => entry !== listener))
  }

  dispatchEvent(type, event) {
    const full = {
      type,
      target: this,
      currentTarget: this,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
      stopPropagation() {},
      ...event,
    }
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(full)
    return full
  }

  focus() {
    this.ownerDocument.activeElement = this
  }

  click() {
    this.props.onClick?.({ target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} })
  }

  querySelectorAll(selector) {
    const results = []
    const visit = (node) => {
      for (const child of node.children ?? []) {
        if (child.nodeType !== 1) continue
        if (matches(child, selector)) results.push(child)
        visit(child)
      }
    }
    visit(this)
    return results
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function matches(node, selector) {
  if (selector === 'button') return node.tagName === 'BUTTON'
  if (selector === 'button:not([disabled])') return node.tagName === 'BUTTON' && node.props.disabled !== true
  if (selector.startsWith('.')) return String(node.props.className ?? '').split(/\s+/).includes(selector.slice(1))
  return node.tagName === selector.toUpperCase()
}

function sameDeps(previous, next) {
  if (previous === undefined || next === undefined) return false
  if (previous.length !== next.length) return false
  return previous.every((value, index) => Object.is(value, next[index]))
}

/** Minimal hooks renderer for the single function component the overlay mounts. */
export function createFakeReact(doc) {
  let hooks = []
  let hookIndex = 0
  let pendingEffects = []
  let mounted = false
  let container = null
  let getElement = () => null
  let scheduled = false

  const schedule = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      renderNow()
    })
  }

  function createElement(type, props, ...children) {
    const next = { ...(props ?? {}) }
    if (children.length === 1) next.children = children[0]
    else if (children.length > 1) next.children = children
    return { type, props: next }
  }

  function useState(initial) {
    const index = hookIndex++
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      const value = typeof next === 'function' ? next(hooks[index]) : next
      if (Object.is(value, hooks[index])) return
      hooks[index] = value
      schedule()
    }
    return [hooks[index], set]
  }

  function useRef(initial) {
    const index = hookIndex++
    if (!(index in hooks)) hooks[index] = { current: initial }
    return hooks[index]
  }

  function useEffect(effect, deps) {
    const index = hookIndex++
    const previous = hooks[index]
    if (previous === undefined || !sameDeps(previous.deps, deps)) {
      pendingEffects.push({ index, effect, deps, previous })
    }
  }

  function useCallback(callback, deps) {
    const index = hookIndex++
    const previous = hooks[index]
    if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.callback
    hooks[index] = { callback, deps }
    return callback
  }

  function buildDom(element) {
    if (element === null || element === undefined || typeof element === 'boolean') return []
    if (Array.isArray(element)) return element.flatMap((child) => buildDom(child))
    if (typeof element === 'string' || typeof element === 'number') return [new FakeText(String(element), doc)]
    if (typeof element.type === 'function') return buildDom(element.type(element.props))
    const node = new FakeElement(element.type, element.props, doc)
    if (element.props !== null && typeof element.props === 'object' && element.props.ref !== undefined && element.props.ref !== null) {
      element.props.ref.current = node
    }
    for (const child of buildDom(element.props.children)) node.appendChild(child)
    return [node]
  }

  function runEffects() {
    const effects = pendingEffects
    pendingEffects = []
    for (const { index, effect, deps, previous } of effects) {
      if (typeof previous?.cleanup === 'function') {
        try { previous.cleanup() } catch { /* cleanup errors must not stop the render */ }
      }
      const cleanup = effect()
      hooks[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  }

  function unmount() {
    for (const hook of hooks) {
      if (typeof hook?.cleanup === 'function') {
        try { hook.cleanup() } catch { /* ignore */ }
      }
    }
    hooks = []
    mounted = false
    container?.replaceChildren()
  }

  function renderNow() {
    const element = getElement()
    if (element === null || element === undefined) {
      if (mounted) unmount()
      return
    }
    if (!mounted) {
      hooks = []
      mounted = true
      pendingEffects = []
    }
    hookIndex = 0
    pendingEffects = []
    let output
    if (typeof element.type === 'function') output = element.type(element.props)
    else output = element
    const nodes = buildDom(output)
    container.replaceChildren(...nodes)
    runEffects()
  }

  return {
    createElement,
    useState,
    useRef,
    useEffect,
    useCallback,
    Fragment: Symbol.for('react.fragment'),
    /** Attach the renderer to a container and a render callback. */
    mount(rootContainer, renderElement) {
      container = rootContainer
      getElement = renderElement
      renderNow()
    },
    rerender: schedule,
  }
}

/** JSON response stand-in for the two exact routes. */
export function jsonAnswer(body, { status = 200, ok } = {}) {
  return {
    ok: ok ?? (status >= 200 && status < 300),
    status,
    async json() {
      if (body instanceof Error) throw body
      return body
    },
  }
}

/**
 * Load the compiled browser half, apply it to a fake client context and return
 * the handles a test needs to drive the menu action, the overlay and fetch.
 */
export async function bootClient({ locale = 'vi', fetchImpl } = {}) {
  const entry = await loadEntry()
  const doc = createFakeDocument()
  globalThis.document = doc
  const fetchCalls = []
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), init }
    fetchCalls.push(call)
    if (fetchImpl) return fetchImpl(call.url, init, fetchCalls.length)
    if (call.url.includes('/preview')) return jsonAnswer({ ok: true, total: 0 })
    return jsonAnswer({ ok: true, descendants: [] })
  }

  const react = createFakeReact(doc)
  const requestedModules = []
  const requireFake = (id) => {
    requestedModules.push(id)
    if (id === 'react') return react
    if (id === '@deepseek-ai/dsh-client-store') {
      return {
        defineStore(definition) {
          return {
            spec: definition,
            create() {
              const state = definition.init()
              const listeners = new Set()
              const actions = {}
              for (const [name, action] of Object.entries(definition.actions)) {
                actions[name] = (...args) => {
                  action(state, ...args)
                  for (const listener of [...listeners]) listener()
                }
              }
              return {
                actions,
                getSnapshot: () => state,
                subscribe(listener) {
                  listeners.add(listener)
                  return () => listeners.delete(listener)
                },
              }
            },
          }
        },
      }
    }
    throw new Error(`unexpected module request: ${id}`)
  }

  const mod = entry.factory(requireFake)
  const dictionaries = {}
  const notices = []
  const effects = []
  let menuContribution
  let slotRegistration
  let activeLocale = locale

  const ctx = {
    locale: {
      register(namespace, dicts) {
        dictionaries[namespace] = dicts
        return () => {}
      },
      bind(namespace) {
        return (key, args) => {
          const dicts = dictionaries[namespace] ?? {}
          const template = dicts[activeLocale]?.[key] ?? dicts.en?.[key] ?? key
          if (!args) return template
          return template.replace(/\{(\w+)\}/g, (match, name) => (name in args ? String(args[name]) : match))
        }
      },
    },
    effect(callback, label) {
      const cleanup = callback()
      effects.push({ label, cleanup })
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    contextMenus: {
      register(contribution) {
        menuContribution = contribution
        return () => {}
      },
      notify(text, success = false) {
        notices.push({ text, success })
      },
    },
    slots: {
      inject(name, callback) {
        if (name === 'shell.overlay') callback()
      },
      register(options, render) {
        slotRegistration = { options, render }
        return () => {}
      },
    },
  }

  mod.apply(ctx)
  if (slotRegistration === undefined) throw new Error('client did not register the shell.overlay dialog')
  const store = slotRegistration.options.store.create()
  const rootDom = new FakeElement('div', {}, doc)
  const t = ctx.locale.bind('dshPurgeSession')
  const props = {
    ...slotRegistration.options.inject(),
    useStore: (select) => select(store.getSnapshot()),
    t,
  }
  react.mount(rootDom, () => slotRegistration.render(props))
  store.subscribe(() => react.rerender())

  const flush = async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
  }

  const harness = {
    entry,
    mod,
    ctx,
    doc,
    react,
    store,
    dictionaries,
    notices,
    effects,
    requestedModules,
    fetchCalls,
    menuContribution: () => menuContribution,
    slotRegistration: () => slotRegistration,
    rootDom,
    flush,
    setLocale(next) { activeLocale = next },
    t,
    resolveMenu(target) {
      return menuContribution.resolve(target, new AbortController().signal)
    },
    async open(target = { sessionId: 'session-1', displayTitle: 'My session' }) {
      const actions = harness.resolveMenu(target)
      actions[0].run()
      await flush()
      return actions
    },
    dialog() {
      return rootDom.querySelector('.dsh-purge-session__dialog')
    },
    text() {
      return rootDom.textContent
    },
    buttons() {
      return rootDom.querySelectorAll('button')
    },
    buttonByText(text) {
      return harness.buttons().find((button) => button.textContent.includes(text))
    },
    async click(text) {
      const button = harness.buttonByText(text)
      if (button === undefined) throw new Error(`button not found: ${text}. Have: ${harness.buttons().map((b) => b.textContent).join(', ')}`)
      button.click()
      await flush()
    },
    async pressEscape() {
      doc.dispatchEvent('keydown', { key: 'Escape' })
      await flush()
    },
    previewCalls() {
      return fetchCalls.filter((call) => call.url.includes('/preview'))
    },
    purgeCalls() {
      return fetchCalls.filter((call) => call.url.includes('/purge'))
    },
  }
  return harness
}
