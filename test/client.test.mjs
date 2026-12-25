import assert from 'node:assert/strict'
import fs from 'node:fs'
import { after, describe, it } from 'node:test'

/**
 * The browser half registers through the page's module loader and renders with
 * the page's React. These tests keep both dependencies at their seam:
 *  - a recording loader captures the factory;
 *  - a minimal React shim lets components be rendered and re-rendered;
 *  - a tiny hook/commit harness drives effects, state, nested components,
 *    portals, and unmount cleanups without a browser or network.
 * Every /api/gemini/* call goes through a stubbed global fetch.
 */

function createElement(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat(Infinity) }
}

const createPortal = (node, container) => ({ type: 'portal', props: { container }, children: [node] })

const loaderWindow = { __ModuleLoader__: { load(spec) { captured = spec } } }
let captured
globalThis.window = loaderWindow
after(() => {
  delete globalThis.window
  delete globalThis.document
  delete globalThis.fetch
})
await import('../client.js')
const factory = captured.factory

/** Stateless React look-alike for single-pass renders. */
function createBaseReact() {
  return {
    Fragment: Symbol.for('gemini-test.fragment'),
    createElement,
    useId: () => 'id-1',
    useRef: initial => ({ current: initial }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
  }
}

/**
 * Minimal stateful React look-alike: persistent hooks per component instance
 * (keyed by tree path), dependency-aware effects, nested function components,
 * portals, and unmount cleanups. State setters mutate the hook and bump a
 * version; `render()` re-reads it and `settle()` flushes microtasks/timers.
 */
function createHarness(options = {}) {
  const react = {
    Fragment: Symbol.for('gemini-test.fragment'),
    createElement,
    useId: () => current.id,
    useRef(initial) {
      const index = current.cursor++
      if (current.hooks[index] === undefined) current.hooks[index] = { kind: 'ref', current: initial }
      return current.hooks[index]
    },
    useState(initial) {
      const index = current.cursor++
      if (current.hooks[index] === undefined) {
        current.hooks[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      }
      const hook = current.hooks[index]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(hook.value) : next
        if (Object.is(value, hook.value)) return
        hook.value = value
        stateVersion += 1
      }
      return [hook.value, setState]
    },
    useEffect: (fn, deps) => queueEffect(fn, deps),
    useLayoutEffect: (fn, deps) => queueEffect(fn, deps),
    useCallback: (fn, deps) => useMemoValue(() => fn, deps),
    useMemo: (fn, deps) => useMemoValue(fn, deps),
  }
  const instances = new Map()
  let Component = null
  let rootProps = {}
  let idCounter = 0
  let stateVersion = 0
  let lastEffectCount = 0
  let current = null
  let visited = new Set()
  let pendingCommit = []

  function depsChanged(previous, next) {
    if (previous === undefined || next === undefined) return true
    if (previous.length !== next.length) return true
    for (let index = 0; index < next.length; index += 1) {
      if (!Object.is(previous[index], next[index])) return true
    }
    return false
  }

  function useMemoValue(fn, deps) {
    const index = current.cursor++
    const hook = current.hooks[index]
    if (hook === undefined || hook.kind !== 'memo' || depsChanged(hook.deps, deps)) {
      const value = fn()
      current.hooks[index] = { kind: 'memo', value, deps }
      return value
    }
    return hook.value
  }

  function queueEffect(fn, deps) {
    const index = current.cursor++
    const hook = current.hooks[index]
    if (hook !== undefined && hook.kind === 'effect' && !depsChanged(hook.deps, deps)) return
    current.pendingEffects.push({ index, fn, deps })
  }

  function renderChildren(children, basePath) {
    const output = []
    children.forEach((child, index) => {
      if (Array.isArray(child)) {
        output.push(...renderChildren(child, `${basePath}[${index}]`))
        return
      }
      if (child === null || child === undefined || typeof child === 'boolean') {
        output.push(null)
        return
      }
      const key = typeof child === 'object' && child !== null ? child.props?.key : undefined
      const slot = key !== undefined ? `k:${String(key)}` : `i:${index}`
      output.push(renderNode(child, `${basePath}/${slot}`))
    })
    return output
  }

  function renderNode(node, path) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return renderChildren(node, path)
    if (typeof node !== 'object') return null
    if (node.type === react.Fragment) {
      return { type: 'fragment', props: {}, children: renderChildren(node.children ?? [], `${path}/frag`) }
    }
    if (node.type === 'portal') {
      return { type: 'portal', props: node.props ?? {}, children: renderChildren(node.children ?? [], `${path}/portal`) }
    }
    if (typeof node.type === 'function') return renderComponent(node.type, node.props ?? {}, path)
    const hostNode = {
      type: node.type,
      props: node.props ?? {},
      children: renderChildren(node.children ?? [], `${path}/${String(node.type)}`),
    }
    // Optional host-ref handles let focus-management tests observe focus()
    // calls without a DOM. Off by default so position/ref probes stay null.
    if (options.hostRefs === true) {
      const ref = node.props?.ref
      if (ref !== null && ref !== undefined && typeof ref === 'object') {
        ref.current = {
          type: node.type,
          props: hostNode.props,
          focus(arg) {
            options.onFocus?.({ type: node.type, className: hostNode.props?.className, arg })
          },
          blur() {},
          contains() { return false },
          getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } },
        }
      }
    }
    return hostNode
  }

  function renderComponent(component, props, path) {
    let instance = instances.get(path)
    if (instance === undefined) {
      instance = { id: `h${++idCounter}`, hooks: [], cursor: 0, pendingEffects: [] }
      instances.set(path, instance)
    }
    visited.add(path)
    instance.cursor = 0
    instance.pendingEffects = []
    const previous = current
    current = instance
    let output
    try {
      output = component(props)
    } finally {
      current = previous
    }
    const effects = instance.pendingEffects
    instance.pendingEffects = []
    pendingCommit.push({ instance, effects, depth: path.split('/').length })
    return renderNode(output, `${path}/>`)
  }

  function cleanupInstance(instance) {
    for (const hook of instance.hooks) {
      if (hook !== null && hook !== undefined && hook.kind === 'effect' && typeof hook.cleanup === 'function') {
        try {
          hook.cleanup()
        } catch {
          // Teardown failures must not mask the test outcome.
        }
        hook.cleanup = undefined
      }
    }
  }

  function render(props) {
    if (typeof Component !== 'function') throw new Error('harness: mount a component first')
    if (props !== undefined) rootProps = props
    visited = new Set()
    pendingCommit = []
    lastEffectCount = 0
    const tree = renderNode(createElement(Component, rootProps), 'root')
    for (const [path, instance] of [...instances]) {
      if (visited.has(path)) continue
      cleanupInstance(instance)
      instances.delete(path)
    }
    // React runs child effects before parent effects; deeper paths first.
    for (const entry of [...pendingCommit].sort((a, b) => b.depth - a.depth)) {
      for (const effect of entry.effects) {
        const existing = entry.instance.hooks[effect.index]
        if (existing !== undefined && existing.kind === 'effect' && typeof existing.cleanup === 'function') {
          try {
            existing.cleanup()
          } catch {
            // Re-running effects must not fail on stale cleanup.
          }
        }
        const cleanup = effect.fn()
        entry.instance.hooks[effect.index] = {
          kind: 'effect',
          deps: effect.deps,
          cleanup: typeof cleanup === 'function' ? cleanup : undefined,
        }
        lastEffectCount += 1
      }
    }
    return tree
  }

  async function settle(maxSteps = 10) {
    let tree = null
    for (let step = 0; step < maxSteps; step += 1) {
      await new Promise(resolve => setTimeout(resolve, 0))
      const before = stateVersion
      tree = render()
      if (stateVersion === before && lastEffectCount === 0) break
    }
    return tree
  }

  function unmount() {
    for (const instance of instances.values()) cleanupInstance(instance)
    instances.clear()
  }

  function mount(component, props = {}) {
    Component = component
    rootProps = props
    return harness
  }

  const harness = { react, mount, render, settle, unmount }
  return harness
}

/** Load a fresh module instance bound to the supplied React implementation. */
function loadClient(react = createBaseReact()) {
  return factory((name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal }
    throw new Error(`unexpected require: ${name}`)
  })
}

/** Minimal Cordis client root that records registrations and dictionaries. */
function applyWith(module, options = {}) {
  const calls = { locale: [], registers: [] }
  const context = {
    get: name => (typeof options.get === 'function' ? options.get(name) : undefined),
    effect(fn) {
      const cleanup = fn()
      return cleanup
    },
    locale: {
      register(ns, dicts) {
        calls.locale.push({ ns, dicts })
        return () => {}
      },
      bind(ns) {
        if (typeof options.bind === 'function') return options.bind(ns, calls)
        return (key, params) => {
          const dicts = calls.locale.find(entry => entry.ns === ns)?.dicts
          const lang = options.active === 'en' ? 'en' : 'zh'
          let template = dicts?.[lang]?.[key] ?? key
          if (params !== undefined) {
            template = template.replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match))
          }
          return template
        }
      },
      getSnapshot: () => ({ active: options.active ?? 'zh' }),
      getLocale: () => ({ active: options.active ?? 'zh' }),
    },
    slots: {
      inject(_name, callback) {
        const result = callback()
        if (result !== undefined && typeof result[Symbol.iterator] === 'function') {
          for (const dispose of result) if (typeof dispose === 'function') calls.disposers?.push(dispose)
        }
      },
      register(entryOptions, component) {
        calls.registers.push({ slot: entryOptions.name, options: entryOptions, component })
        return () => {}
      },
    },
  }
  module.apply(context)
  return calls
}

/** Translate through a registered dictionary the way the locale seat would. */
function translatorFor(calls, lang = 'zh') {
  const dict = calls.locale[0]?.dicts?.[lang] ?? {}
  return (key, params) => {
    let template = dict[key] ?? key
    if (params !== undefined) {
      template = template.replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match))
    }
    return template
  }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function collect(tree, predicate) {
  const found = []
  walk(tree, (node) => { if (predicate(node)) found.push(node) })
  return found
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(child => textOf(child)).join('')
  if (node.type === 'style' || node.type === 'script') return ''
  return (node.children ?? []).map(child => textOf(child)).join('')
}

function classesOf(node) {
  const value = node?.props?.className
  return typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : []
}

function byClass(tree, className) {
  return collect(tree, node => classesOf(node).includes(className))
}

function buttonsByText(tree, label) {
  return collect(tree, node => node.type === 'button' && textOf(node).trim() === label)
}

function buttonByText(tree, label) {
  const found = buttonsByText(tree, label)
  assert.ok(found.length > 0, `expected a button labelled "${label}"`)
  return found[0]
}

function roles(tree, role) {
  return collect(tree, node => node.props?.role === role)
}

function inputById(tree, id) {
  return collect(tree, node => (node.type === 'input' || node.type === 'select') && node.props?.id === id)[0]
}

function formByButtonText(tree, label) {
  const button = buttonByText(tree, label)
  const forms = collect(tree, node => node.type === 'form')
  const form = forms.find(candidate => {
    let found = false
    walk(candidate, (node) => { if (node === button) found = true })
    return found
  })
  assert.ok(form !== undefined, `expected a form containing "${label}"`)
  return form
}

async function tick() {
  await new Promise(resolve => setTimeout(resolve, 0))
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

function createFetchStub(handler) {
  const calls = []
  const stub = async (url, init) => {
    const record = {
      url: String(url),
      method: init?.method ?? 'GET',
      init: init ?? {},
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.push(record)
    return handler(record, calls)
  }
  stub.calls = calls
  return stub
}

async function withFetch(stub, fn) {
  const previous = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete globalThis.fetch
    else globalThis.fetch = previous
  }
}

/** Capture interval creation and clearing so no real timer outlives a test. */
async function withTimers(fn) {
  const originalSet = globalThis.setInterval
  const originalClear = globalThis.clearInterval
  const created = []
  const cleared = []
  globalThis.setInterval = (callback, ms) => {
    const handle = { callback, ms, cleared: false, id: created.length + 1 }
    created.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => {
    if (handle !== null && typeof handle === 'object') handle.cleared = true
    cleared.push(handle)
  }
  try {
    return await fn({
      created,
      cleared,
      fire: async (index = 0) => {
        const handle = created[index]
        assert.ok(handle !== undefined, `expected interval #${index}`)
        await handle.callback()
      },
    })
  } finally {
    globalThis.setInterval = originalSet
    globalThis.clearInterval = originalClear
  }
}

/** Minimal window/document stubs with event-listener ledgers. */
function createDomStub() {
  const windowListeners = new Map()
  const documentListeners = new Map()
  const add = map => (type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const remove = map => (type, fn) => {
    map.get(type)?.delete(fn)
  }
  const body = {}
  const windowStub = {
    __ModuleLoader__: loaderWindow.__ModuleLoader__,
    open: null,
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: add(windowListeners),
    removeEventListener: remove(windowListeners),
  }
  const documentStub = {
    body,
    visibilityState: 'visible',
    addEventListener: add(documentListeners),
    removeEventListener: remove(documentListeners),
  }
  return { window: windowStub, document: documentStub, windowListeners, documentListeners }
}

async function withDom(dom, fn) {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = dom.window
  globalThis.document = dom.document
  try {
    return await fn()
  } finally {
    globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
}

// ---------------------------------------------------------------------------
// State fixtures matching the Browser API contract
// ---------------------------------------------------------------------------

const ZERO_BUCKET = {
  requests: 0,
  textRequests: 0,
  imageRequests: 0,
  inputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  images: 0,
}

function usageBucket(overrides = {}) {
  return { ...ZERO_BUCKET, ...overrides }
}

function makeSeries(counts) {
  const start = Date.UTC(2026, 11, 12)
  return counts.map((requests, index) => ({
    date: new Date(start + index * 86_400_000).toISOString().slice(0, 10),
    requests,
    inputTokens: requests * 100,
    outputTokens: requests * 50,
    images: index === counts.length - 1 && requests > 0 ? 1 : 0,
  }))
}

const EMPTY_SERIES = makeSeries([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])

const PENDING_LOGIN = {
  pending: true,
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc',
  manualOnly: false,
  callbackPort: 51121,
  startedAt: 1766000000000,
  expiresAt: 1766000600000,
  error: null,
}

function baseModels() {
  return {
    chat: [
      { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', contextWindow: 1048576, maxTokens: 65536 },
      { id: 'gemini-3.1-flash', name: 'Gemini 3.1 Flash', contextWindow: 1048576, maxTokens: 65536 },
    ],
    image: [
      { id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' },
      { id: 'gemini-3-pro-image', name: 'Gemini 3 Pro Image' },
    ],
    imageModel: 'gemini-3.1-flash-image',
    imageModelSource: 'catalog',
    fetchedAt: 1766000000000,
    source: 'live',
  }
}

function basePreferences(overrides = {}) {
  return {
    proxy: '',
    proxySource: 'none',
    envProxySet: false,
    imageModel: 'gemini-3.1-flash-image',
    imageModelSource: 'catalog',
    ...overrides,
  }
}

function loggedOutState(overrides = {}) {
  return {
    version: '1.0.0',
    loggedIn: false,
    account: null,
    login: {
      pending: false,
      authorizeUrl: null,
      manualOnly: false,
      callbackPort: 51121,
      startedAt: null,
      expiresAt: null,
      error: null,
    },
    quota: null,
    usage: {
      today: usageBucket(),
      last7Days: usageBucket(),
      last30Days: usageBucket(),
      total: usageBucket(),
      series: EMPTY_SERIES,
    },
    models: baseModels(),
    preferences: basePreferences(),
    warnings: [],
    ...overrides,
  }
}

function pendingState(loginOverrides = {}, overrides = {}) {
  return loggedOutState({
    login: { ...PENDING_LOGIN, ...loginOverrides },
    ...overrides,
  })
}

function richQuota() {
  return {
    available: true,
    fetchedAt: 1766000000000,
    stale: false,
    error: null,
    groups: [
      {
        name: 'Gemini Models',
        description: 'Shared subscription windows',
        buckets: [
          {
            id: 'gemini-5h',
            name: '5-hour limit',
            description: 'Rolling window',
            window: '5h',
            remaining: 0.85,
            usedPercent: 15,
            resetAt: 1766003600000,
            disabled: false,
          },
          {
            id: 'gemini-weekly',
            name: 'Weekly limit',
            description: '',
            window: 'weekly',
            remaining: 0.32,
            usedPercent: 68,
            resetAt: 1766600000000,
            disabled: false,
          },
        ],
      },
      {
        name: 'Gemini 3 Pro',
        description: '',
        buckets: [
          {
            id: 'gemini-3-pro-weekly',
            name: 'Gemini 3 Pro weekly',
            description: '',
            window: 'weekly',
            remaining: 0.25,
            usedPercent: 75,
            resetAt: 1766600000000,
            disabled: false,
          },
          {
            id: 'gemini-3-pro-5h',
            name: 'Gemini 3 Pro 5h',
            description: '',
            window: '5h',
            remaining: 0.05,
            usedPercent: 95,
            resetAt: 1766003600000,
            disabled: false,
          },
          {
            id: 'legacy',
            name: 'Legacy bucket',
            description: '',
            window: '',
            remaining: null,
            usedPercent: null,
            resetAt: null,
            disabled: true,
          },
        ],
      },
    ],
  }
}

function richLoggedInState(overrides = {}) {
  const series = makeSeries([0, 1, 0, 2, 0, 0, 1, 3, 0, 1, 0, 2, 0, 2])
  return {
    version: '1.0.0',
    loggedIn: true,
    account: {
      email: 'user@example.com',
      name: 'User',
      tier: 'g1-pro-tier',
      tierLabel: 'Google AI Pro',
      project: 'project-id',
      signedInAt: 1766000000000,
      expiresAt: 1766003600000,
    },
    login: {
      pending: false,
      authorizeUrl: null,
      manualOnly: false,
      callbackPort: 51121,
      startedAt: null,
      expiresAt: null,
      error: null,
    },
    quota: richQuota(),
    usage: {
      today: usageBucket({
        requests: 2,
        textRequests: 1,
        imageRequests: 1,
        inputTokens: 1200,
        outputTokens: 300,
        reasoningTokens: 40,
        images: 1,
      }),
      last7Days: usageBucket({
        requests: 5,
        textRequests: 4,
        imageRequests: 1,
        inputTokens: 12000,
        outputTokens: 2400,
        reasoningTokens: 40,
        images: 1,
      }),
      last30Days: usageBucket({
        requests: 10,
        textRequests: 8,
        imageRequests: 2,
        inputTokens: 120000,
        outputTokens: 24000,
        reasoningTokens: 100,
        images: 2,
      }),
      total: usageBucket({
        requests: 10,
        textRequests: 8,
        imageRequests: 2,
        inputTokens: 120000,
        outputTokens: 24000,
        reasoningTokens: 100,
        images: 2,
      }),
      series,
    },
    models: {
      ...baseModels(),
      imageModel: 'gemini-3-pro-image',
      imageModelSource: 'settings',
    },
    preferences: basePreferences({
      proxy: 'http://127.0.0.1:7890',
      proxySource: 'settings',
      imageModel: 'gemini-3-pro-image',
      imageModelSource: 'settings',
    }),
    warnings: ['模型目录：network unreachable'],
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Bundle shape and registrations
// ---------------------------------------------------------------------------

describe('client bundle', () => {
  it('loads as a lazy factory under the package id with the required injects', () => {
    assert.equal(captured.id, 'dsh-plugin-gemini')
    assert.equal(typeof factory, 'function')
    const module = loadClient()
    assert.deepEqual(module.inject, ['slots', 'locale'])
    assert.equal(typeof module.apply, 'function')
  })

  it('registers complete zh/en dictionaries plus the page, pill, and toolview', () => {
    const module = loadClient()
    const calls = applyWith(module, { active: 'zh' })
    assert.equal(calls.locale.length, 1)
    assert.equal(calls.locale[0].ns, 'gemini')
    assert.deepEqual(Object.keys(calls.locale[0].dicts).sort(), ['en', 'zh'])
    assert.ok(Object.keys(calls.locale[0].dicts.zh).length > 100)

    const settings = calls.registers.find(entry => entry.slot === 'settings.section')
    assert.ok(settings !== undefined, 'expected a settings.section registration')
    assert.equal(settings.options.id, 'gemini')
    assert.equal(settings.options.order, 13)
    assert.equal(settings.options.locale, 'gemini')
    assert.equal(typeof settings.options.label, 'function')
    assert.equal(settings.options.label(), 'Gemini')
    assert.equal(typeof settings.component, 'function')
    assert.equal(typeof settings.options.inject, 'function')
    const settingsFace = settings.options.inject()
    assert.equal(typeof settingsFace.api.getState, 'function')
    assert.equal(settingsFace.getLang(), 'zh')

    const badge = calls.registers.find(entry => entry.slot === 'conversation.composer.dock')
    assert.ok(badge !== undefined, 'expected a conversation.composer.dock registration')
    assert.equal(badge.options.id, 'gemini-quota')
    assert.equal(badge.options.order, 10)
    assert.equal(badge.options.locale, 'gemini')
    assert.equal(typeof badge.options.inject, 'function')
    assert.equal(typeof badge.component, 'function')

    const toolview = calls.registers.find(entry => entry.slot === 'tool.call.toolview')
    assert.ok(toolview !== undefined, 'expected a tool.call.toolview registration')
    assert.equal(toolview.options.key, 'image_generate')
    assert.equal(toolview.options.locale, 'gemini')
    assert.equal(typeof toolview.component, 'function')
    // DSH's built-in read_image toolview already declares `tool.call.images`;
    // a second declarer throws, so this entry must not claim the child slot.
    for (const entry of calls.registers) {
      assert.equal(entry.options.children, undefined, `registration ${entry.slot} must not declare child slots`)
    }
    assert.equal(calls.registers.length, 3)
  })

  it('follows the active locale for the nav label and login language', () => {
    const module = loadClient()
    const english = applyWith(module, { active: 'en' })
    const englishSettings = english.registers.find(entry => entry.slot === 'settings.section')
    assert.equal(englishSettings.options.label(), 'Gemini')
    assert.equal(englishSettings.options.inject().getLang(), 'en')
    const zh = translatorFor(english, 'zh')
    const en = translatorFor(english, 'en')
    assert.equal(zh('pageTitle'), '简单 Gemini')
    assert.equal(en('pageTitle'), 'Simple Gemini')
    assert.equal(zh('loginButton'), '使用 Google 登录')
    assert.equal(en('loginButton'), 'Sign in with Google')
    // Locales without a dictionary fall back to English copy, so the login
    // callback language follows English too.
    const other = applyWith(module, { active: 'ja' })
    assert.equal(other.registers.find(entry => entry.slot === 'settings.section').options.inject().getLang(), 'en')
  })

  it('keeps zh/en dictionaries complete with matching placeholders and every t() key defined', () => {
    const module = loadClient()
    const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    const calls = applyWith(module)
    const { zh, en } = calls.locale[0].dicts
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
    for (const key of Object.keys(zh)) {
      assert.equal(typeof zh[key], 'string', `zh.${key} must be a string`)
      assert.equal(typeof en[key], 'string', `en.${key} must be a string`)
      assert.ok(zh[key].length > 0, `zh.${key} must not be empty`)
      assert.ok(en[key].length > 0, `en.${key} must not be empty`)
    }
    const placeholders = value => [...String(value).matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort().join(',')
    for (const key of Object.keys(zh)) {
      assert.equal(placeholders(zh[key]), placeholders(en[key]), `placeholder mismatch in ${key}`)
    }
    const referenced = new Set()
    for (const match of source.matchAll(/\b(?:t|labelT|tRef\.current)\('([A-Za-z0-9_]+)'/g)) referenced.add(match[1])
    assert.ok(referenced.size > 100, 'expected the scan to find the page copy')
    for (const key of referenced) {
      assert.ok(Object.hasOwn(zh, key), `t('${key}') has no Chinese dictionary entry`)
      assert.ok(Object.hasOwn(en, key), `t('${key}') has no English dictionary entry`)
    }
  })

  it('keeps Chinese copy inside the dictionary and never uses unsafe sinks', () => {
    const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    const zhStart = source.indexOf('const ZH = {')
    const enStart = source.indexOf('const EN = {')
    assert.ok(zhStart > 0 && enStart > zhStart, 'expected the dictionary section')
    const cjk = /[\u3400-\u9fff]/
    assert.ok(cjk.test(source.slice(zhStart, enStart)), 'expected Chinese copy in ZH')
    assert.doesNotMatch(source.slice(0, zhStart), cjk)
    assert.doesNotMatch(source.slice(enStart), cjk)

    assert.doesNotMatch(source, /\b(innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML|document\.write|localStorage|sessionStorage|postMessage)\b/)
    assert.doesNotMatch(source, /\beval\s*\(|new Function\b/)
    assert.doesNotMatch(source, /@deepseek-ai\//)
    assert.doesNotMatch(source, /document\.createElement|document\.head|document\.body\s*\.\s*(append|prepend|insert|replace|query|innerHTML|outerHTML|style|setAttribute|remove)/)
    const requires = [...source.matchAll(/require\('([^']+)'\)/g)].map(match => match[1])
    assert.deepEqual([...new Set(requires)].sort(), ['react', 'react-dom'])
    const opens = [...source.matchAll(/window\.open\(([^)]*)\)/g)]
    assert.equal(opens.length, 1, 'window.open is reserved for the OAuth link')
    assert.match(opens[0][1], /authorizeUrl/)
    assert.match(source, /window\.open\(result\.authorizeUrl, '_blank', 'noopener'\)/)

    const tokens = new Set([...source.matchAll(/--[a-zA-Z][a-zA-Z0-9-]*/g)].map(match => match[0]))
    for (const token of tokens) assert.ok(token.startsWith('--dsw-alias-'), `unexpected CSS custom property ${token}`)
    for (const token of ['--dsw-alias-brand-primary', '--dsw-alias-label-primary', '--dsw-alias-state-error-primary', '--dsw-alias-state-warn-primary', '--dsw-alias-bg-overlay']) {
      assert.ok(tokens.has(token), `expected theme token ${token}`)
    }
    assert.equal([...source.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].length, 0, 'theme colors must come from tokens, not hex literals')
  })

  it('reads the session provider through the optional modelDirectories service and tolerates absence', async () => {
    const unsubscribed = []
    const subscribers = []
    let loadCalls = 0
    let current = { provider: 'gemini', model: 'gemini-3.1-pro' }
    const directory = {
      async load() {
        loadCalls += 1
        // Like ModelDirectory.load(), republish the store even when nothing changed.
        for (const listener of [...subscribers]) listener()
        return { current }
      },
      store: {
        getSnapshot: () => ({ current }),
        subscribe(listener) {
          subscribers.push(listener)
          return () => {
            const index = subscribers.indexOf(listener)
            if (index >= 0) subscribers.splice(index, 1)
            unsubscribed.push(listener)
          }
        },
      },
    }
    const directories = {
      directoryFor(sessionId) {
        if (sessionId === 'session-bad') throw new Error('incoming session')
        return directory
      },
    }
    const module = loadClient()
    const calls = applyWith(module, { get: name => (name === 'modelDirectories' ? directories : undefined) })
    const badge = calls.registers.find(entry => entry.slot === 'conversation.composer.dock')
    const face = badge.options.inject('session-1')
    // Snapshot-first reads never trigger a catalog load (and thus never loop).
    assert.deepEqual(await face.readModel(), { provider: 'gemini', model: 'gemini-3.1-pro' })
    assert.equal(loadCalls, 0)
    assert.deepEqual(await face.readModel({ load: false }), { provider: 'gemini', model: 'gemini-3.1-pro' })
    assert.equal(loadCalls, 0)
    current = { provider: 'deepseek-official', model: 'deepseek-flash' }
    assert.deepEqual(await face.readModel({ load: false }), { provider: 'deepseek-official', model: 'deepseek-flash' })
    assert.equal(loadCalls, 0)
    const listener = () => {}
    const unsubscribe = face.subscribeModel(listener)
    assert.equal(typeof unsubscribe, 'function')
    assert.equal(subscribers.includes(listener), true)
    unsubscribe()
    assert.equal(subscribers.includes(listener), false)
    assert.equal(unsubscribed.length, 1)

    const missing = badge.options.inject('session-bad')
    assert.equal(await missing.readModel(), undefined)
    assert.equal(missing.subscribeModel(listener), undefined)

    const withoutService = applyWith(module, { get: () => undefined })
    const plainBadge = withoutService.registers.find(entry => entry.slot === 'conversation.composer.dock')
    const plainFace = plainBadge.options.inject('session-1')
    assert.equal(await plainFace.readModel(), undefined)
    assert.equal(plainFace.subscribeModel(listener), undefined)

    // A cold directory (catalog not loaded, no snapshot selection) loads on
    // demand when loading is allowed, but never on a snapshot-only read.
    const coldLoads = []
    const coldDirectory = {
      directoryFor: () => ({
        async load() {
          coldLoads.push(1)
          return { current: { provider: 'gemini', model: 'gemini-3.1-pro' } }
        },
        store: { getSnapshot: () => ({ current: null }), subscribe: () => () => {} },
      }),
    }
    const coldCalls = applyWith(module, { get: name => (name === 'modelDirectories' ? coldDirectory : undefined) })
    const coldFace = coldCalls.registers.find(entry => entry.slot === 'conversation.composer.dock').options.inject('session-1')
    assert.equal(await coldFace.readModel({ load: false }), undefined)
    assert.equal(coldLoads.length, 0)
    assert.deepEqual(await coldFace.readModel(), { provider: 'gemini', model: 'gemini-3.1-pro' })
    assert.equal(coldLoads.length, 1)

    const nullDirectory = { directoryFor: () => ({ load: async () => ({ current: null }), store: null }) }
    const nullCalls = applyWith(module, { get: name => (name === 'modelDirectories' ? nullDirectory : undefined) })
    const nullBadge = nullCalls.registers.find(entry => entry.slot === 'conversation.composer.dock')
    assert.equal(await nullBadge.options.inject('session-1').readModel(), undefined)
  })
})

// ---------------------------------------------------------------------------
// Settings page
// ---------------------------------------------------------------------------

describe('Settings → Gemini', () => {
  async function mountSettings(options = {}) {
    const harness = createHarness()
    const module = loadClient(harness.react)
    const calls = applyWith(module, { active: options.active ?? 'zh', get: options.get })
    const entry = calls.registers.find(registered => registered.slot === 'settings.section')
    const t = translatorFor(calls, options.active ?? 'zh')
    harness.mount(entry.component, { t, api: options.api })
    return { calls, entry, t, harness }
  }

  it('renders the logged-out explanation and drives login start, polling, and completion', async () => {
    const dom = createDomStub()
    let openedWith
    dom.window.open = (...args) => {
      openedWith = args
      return null
    }
    let serverState = loggedOutState()
    const startResponse = {
      ok: true,
      authorizeUrl: PENDING_LOGIN.authorizeUrl,
      manualOnly: false,
      callbackPort: 51121,
      expiresAt: PENDING_LOGIN.expiresAt,
    }
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/login/start') {
        serverState = pendingState()
        return jsonResponse(startResponse)
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })

    await withDom(dom, async () => {
      await withTimers(async (timers) => {
        await withFetch(fetchStub, async () => {
          const { harness, t } = await mountSettings()
          let tree = await harness.settle()
          try {
            assert.equal(t('pageTitle'), '简单 Gemini')
            assert.match(textOf(tree), /简单 Gemini/)
            assert.match(textOf(tree), /未登录/)
            assert.match(textOf(tree), /连接 Google 账号/)
            assert.match(textOf(tree), /使用 Google 登录/)
            assert.match(textOf(tree), /非官方集成说明/)
            assert.equal(buttonsByText(tree, '退出登录').length, 0)
            // Logged-out users can configure a proxy before OAuth (H1) and have
            // no local usage card until there is history to show.
            assert.match(textOf(tree), /无法访问 Google？请先在下方配置代理。/)
            assert.match(textOf(tree), /高级设置/)
            assert.match(textOf(tree), /保存设置/)
            assert.match(textOf(tree), /清除覆盖/)
            assert.equal(byClass(tree, 'dsh-gm-kpis').length, 0)
            const loggedOutInputs = collect(tree, node => node.type === 'input')
            assert.equal(loggedOutInputs.length, 1)
            assert.equal(loggedOutInputs[0].props.value, '')
            const loggedOutSelects = collect(tree, node => node.type === 'select')
            assert.equal(loggedOutSelects.length, 1)
            assert.equal(loggedOutSelects[0].props.value, '')
            assert.deepEqual(
              collect(loggedOutSelects[0], node => node.type === 'option').map(option => option.props.value),
              ['', 'gemini-3.1-flash-image', 'gemini-3-pro-image'],
            )
            // The initial state read sets the access cookie/credentials mode.
            assert.equal(fetchStub.calls.length, 1)
            assert.equal(fetchStub.calls[0].url, '/api/gemini/state')
            assert.equal(fetchStub.calls[0].method, 'GET')
            assert.equal(fetchStub.calls[0].init.credentials, 'same-origin')
            assert.equal(fetchStub.calls[0].init.cache, 'no-store')

            buttonByText(tree, '使用 Google 登录').props.onClick()
            tree = await harness.settle()

            const startCall = fetchStub.calls.find(call => call.url === '/api/gemini/login/start')
            assert.ok(startCall !== undefined, 'expected POST /api/gemini/login/start')
            assert.equal(startCall.method, 'POST')
            assert.deepEqual(startCall.body, { lang: 'zh' })
            assert.equal(startCall.init.credentials, 'same-origin')
            assert.deepEqual(openedWith, [PENDING_LOGIN.authorizeUrl, '_blank', 'noopener'])

            // Pending card with explicit link fallback, manual callback form, cancel.
            assert.match(textOf(tree), /在浏览器中完成 Google 授权/)
            assert.match(textOf(tree), /若 DSH 运行在远程主机，浏览器无法自动回调；请展开下方手动回调。/)
            assert.match(textOf(tree), /高级设置/)
            const link = collect(tree, node => node.type === 'a')[0]
            assert.ok(link !== undefined, 'expected an explicit authorization link')
            assert.equal(link.props.href, PENDING_LOGIN.authorizeUrl)
            assert.equal(link.props.target, '_blank')
            assert.equal(link.props.rel, 'noopener noreferrer')
            assert.match(textOf(link), /打开 Google 登录页面/)
            const details = collect(tree, node => node.type === 'details')[0]
            assert.ok(details !== undefined, 'expected the manual callback <details> form')
            assert.equal(details.props.onToggle !== undefined, true)
            const manualInput = collect(tree, node => node.type === 'input' && node.props.placeholder === 'http://localhost:51121/oauth-callback?code=…&state=…')[0]
            assert.ok(manualInput !== undefined, 'expected the manual callback input')
            assert.equal(manualInput.props.disabled, false)
            assert.equal(buttonsByText(tree, '取消登录').length, 1)
            assert.equal(buttonsByText(tree, '完成登录').length, 1)

            // A 1.5 s poll interval was armed while pending.
            assert.equal(timers.created.length, 1)
            assert.equal(timers.created[0].ms, 1500)
            assert.equal(timers.created[0].cleared, false)

            // The popup/callback finishes on the Host; the next poll reflects it.
            serverState = richLoggedInState()
            await timers.fire(0)
            tree = await harness.settle()
            assert.match(textOf(tree), /已登录/)
            assert.match(textOf(tree), /user@example.com/)
            assert.match(textOf(tree), /Google AI Pro/)
            assert.match(textOf(tree), /project-id/)
            assert.equal(buttonsByText(tree, '退出登录').length, 1)
            assert.equal(buttonsByText(tree, '使用 Google 登录').length, 0)
            assert.equal(timers.created[0].cleared, true, 'polling must stop once signed in')
            assert.match(textOf(tree), /已登录 Google 账号/)
            // No credential value ever reaches the DOM.
            assert.doesNotMatch(textOf(tree), /accessToken|refreshToken|client_secret|Bearer /)
          } finally {
            harness.unmount()
          }
        })
      })
    })
  })

  it('supports manual callback submission, empty-input validation, and cancellation', async () => {
    const dom = createDomStub()
    let serverState = loggedOutState()
    const callbackUrl = 'http://localhost:51121/oauth-callback?code=test-code&state=abc'
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/login/complete') {
        assert.equal(record.body.callback, callbackUrl)
        serverState = richLoggedInState()
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/login/cancel') {
        serverState = loggedOutState()
        return jsonResponse({ ok: true, state: serverState })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })

    await withDom(dom, async () => {
      await withTimers(async (timers) => {
        await withFetch(fetchStub, async () => {
          serverState = pendingState()
          const { harness, t } = await mountSettings()
          let tree = await harness.settle()
          try {
            assert.match(textOf(tree), /在浏览器中完成 Google 授权/)

            // Empty manual submission is rejected locally without a request.
            let manualForm = formByButtonText(tree, '完成登录')
            await manualForm.props.onSubmit({ preventDefault() {} })
            tree = await harness.settle()
            assert.match(textOf(tree), /请粘贴完整的回调链接。/)
            assert.equal(fetchStub.calls.filter(call => call.url === '/api/gemini/login/complete').length, 0)

            // A filled manual callback reaches the Host and signs in.
            const input = collect(tree, node => node.type === 'input' && node.props.placeholder === 'http://localhost:51121/oauth-callback?code=…&state=…')[0]
            assert.ok(input !== undefined, 'expected the manual callback input')
            input.props.onChange({ target: { value: callbackUrl } })
            tree = harness.render()
            manualForm = formByButtonText(tree, '完成登录')
            manualForm.props.onSubmit({ preventDefault() {} })
            tree = await harness.settle()
            const completeCall = fetchStub.calls.find(call => call.url === '/api/gemini/login/complete')
            assert.ok(completeCall !== undefined)
            assert.deepEqual(completeCall.body, { callback: callbackUrl })
            assert.match(textOf(tree), /已登录/)
            assert.match(textOf(tree), /user@example.com/)
            assert.equal(timers.created[0].cleared, true, 'interval must clear after manual completion')

            // Back to logged-out, then cancel a fresh pending flow.
            serverState = pendingState()
            // Force the page to re-read pending state through a logout-free path:
            // unmount and remount with the pending state, as reopening Settings would.
            harness.unmount()
            const second = await mountSettings()
            let secondTree = await second.harness.settle()
            try {
              assert.match(textOf(secondTree), /在浏览器中完成 Google 授权/)
              buttonByText(secondTree, '取消登录').props.onClick()
              secondTree = await second.harness.settle()
              const cancelCall = fetchStub.calls.find(call => call.url === '/api/gemini/login/cancel')
              assert.ok(cancelCall !== undefined)
              assert.equal(cancelCall.method, 'POST')
              assert.match(textOf(secondTree), /已取消登录。/)
              assert.match(textOf(secondTree), /使用 Google 登录/)
              assert.equal(timers.created[1].cleared, true, 'polling must stop after cancel')
            } finally {
              second.harness.unmount()
            }
          } finally {
            harness.unmount()
          }
        })
      })
    })
  })

  it('opens the manual callback form and warns when the local callback port is busy', async () => {
    const dom = createDomStub()
    const serverState = pendingState({ manualOnly: true, callbackPort: 51121 })
    const fetchStub = createFetchStub(record => jsonResponse({ ok: true, state: serverState }))
    await withDom(dom, async () => {
      await withTimers(async () => {
        await withFetch(fetchStub, async () => {
          const { harness } = await mountSettings()
          const tree = await harness.settle()
          try {
            assert.match(textOf(tree), /本地回调端口 51121 被占用/)
            assert.match(textOf(tree), /http:\/\/localhost:51121\/oauth-callback/)
            const details = collect(tree, node => node.type === 'details')[0]
            assert.equal(details.props.open, true, 'manual form opens by default when manual-only')
            const anchor = collect(tree, node => node.type === 'a')[0]
            assert.equal(anchor.props.href, PENDING_LOGIN.authorizeUrl)
            assert.equal(anchor.props.rel, 'noopener noreferrer')
          } finally {
            harness.unmount()
          }
        })
      })
    })
  })

  it('cleans up the pending poll timer on unmount', async () => {
    const serverState = pendingState()
    const fetchStub = createFetchStub(() => jsonResponse({ ok: true, state: serverState }))
    await withTimers(async (timers) => {
      await withFetch(fetchStub, async () => {
        const { harness } = await mountSettings()
        await harness.settle()
        assert.equal(timers.created.length, 1)
        assert.equal(timers.created[0].cleared, false)
        harness.unmount()
        assert.equal(timers.created[0].cleared, true)
      })
    })
  })

  it('shows a retryable load error when the initial state request fails', async () => {
    let fail = true
    const fetchStub = createFetchStub((record) => {
      if (fail) return jsonResponse({ ok: false, error: { code: 'internal', message: 'state offline' } }, 500)
      return jsonResponse({ ok: true, state: loggedOutState() })
    })
    await withFetch(fetchStub, async () => {
      const { harness } = await mountSettings()
      let tree = await harness.settle()
      try {
        assert.match(textOf(tree), /读取 Gemini 状态失败：state offline/)
        assert.ok(roles(tree, 'status').some(node => textOf(node) === '状态未知'), 'header status must not claim signed-out while loading failed')
        assert.equal(roles(tree, 'alert').length, 1)
        fail = false
        buttonByText(tree, '重试').props.onClick()
        tree = await harness.settle()
        assert.match(textOf(tree), /连接 Google 账号/)
        assert.match(textOf(tree), /使用 Google 登录/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('renders the signed-in account, quota groups, usage strip, preferences, and disclaimer', async () => {
    const serverState = richLoggedInState()
    const fetchStub = createFetchStub(() => jsonResponse({ ok: true, state: serverState }))
    await withFetch(fetchStub, async () => {
      const { harness } = await mountSettings()
      const tree = await harness.settle()
      try {
        const text = textOf(tree)
        assert.match(text, /简单 Gemini/)
        assert.match(text, /已登录/)
        assert.ok(roles(tree, 'status').some(node => textOf(node) === '已登录'))

        // Account card.
        assert.match(text, /Google 账号/)
        assert.match(text, /user@example\.com/)
        assert.match(text, /Google AI Pro/)
        assert.match(text, /project-id/)
        assert.match(text, /邮箱/)
        assert.match(text, /订阅/)
        assert.match(text, /项目/)
        assert.match(text, /登录时间/)
        assert.equal(buttonsByText(tree, '退出登录').length, 1)

        // Quota groups, buckets, values, reset times, disabled state.
        assert.match(text, /订阅额度/)
        assert.match(text, /Gemini Models/)
        assert.match(text, /Shared subscription windows/)
        assert.match(text, /5-hour limit/)
        assert.match(text, /5 小时/)
        assert.match(text, /Weekly limit/)
        assert.match(text, /Gemini 3 Pro weekly/)
        assert.match(text, /Gemini 3 Pro 5h/)
        assert.match(text, /Legacy bucket/)
        assert.match(text, /已用 15%/)
        assert.match(text, /剩余 85%/)
        assert.match(text, /已用 68%/)
        assert.match(text, /剩余 32%/)
        assert.match(text, /已用 75%/)
        assert.match(text, /已用 95%/)
        assert.match(text, /未启用/)
        assert.match(text, /更新于 /)
        const resetLabel = new Date(1766003600000).toLocaleString()
        assert.ok(text.includes(`重置于 ${resetLabel}`), 'expected a localized reset time')
        const bars = roles(tree, 'progressbar')
        assert.equal(bars.length, 4)
        assert.deepEqual(bars.map(node => node.props['aria-valuenow']), [15, 68, 75, 95])
        assert.deepEqual(bars.map(node => node.props['aria-valuetext']), ['已用 15%', '已用 68%', '已用 75%', '已用 95%'])
        const fills = byClass(tree, 'dsh-gm-meter-fill')
        assert.deepEqual(fills.map(node => node.props['data-tone']), ['brand', 'brand', 'warn', 'error'])

        // Host warnings surface as a warn notice.
        assert.match(text, /模型目录：network unreachable/)
        assert.equal(byClass(tree, 'dsh-gm-notice').filter(node => node.props['data-tone'] === 'warn').length, 1)

        // Local usage KPIs and the 14-day strip.
        assert.match(text, /本机用量/)
        assert.match(text, /今天/)
        assert.match(text, /近 7 天/)
        assert.match(text, /近 30 天/)
        assert.match(text, /累计/)
        const kpis = byClass(tree, 'dsh-gm-kpi')
        assert.equal(kpis.length, 4)
        assert.match(textOf(kpis[0]), /今天2次请求/)
        assert.match(textOf(kpis[0]), /输入 1200 · 输出 300/)
        assert.match(textOf(kpis[0]), /1 张图片/)
        assert.match(textOf(kpis[1]), /近 7 天5次请求/)
        assert.match(textOf(kpis[1]), /输入 12k · 输出 2400/)
        assert.match(textOf(kpis[3]), /累计10次请求/)
        assert.match(textOf(kpis[3]), /输入 120k · 输出 24k/)
        const barColumns = byClass(tree, 'dsh-gm-bar-col')
        assert.equal(barColumns.length, 14)
        assert.equal(barColumns[0].props['data-empty'], 'true')
        assert.equal(barColumns[1].props['data-empty'], 'false')
        assert.match(barColumns[13].props['aria-label'], /^2026-12-25：2 次请求，1 张图片$/)
        const barFills = byClass(tree, 'dsh-gm-bar-fill')
        assert.ok(barFills.length > 0)
        assert.match(text, /14 天合计 12 次请求/)
        assert.match(text, /近 14 天请求/)

        // Preferences: current override values and effective sources.
        assert.match(text, /高级设置/)
        const inputs = collect(tree, node => node.type === 'input')
        assert.equal(inputs.length, 1)
        const proxyInput = inputs[0]
        assert.equal(proxyInput.props.value, 'http://127.0.0.1:7890')
        assert.equal(proxyInput.props.placeholder, 'http://127.0.0.1:7890')
        assert.equal(proxyInput.props.spellCheck, false)
        assert.match(text, /当前生效：http:\/\/127\.0\.0\.1:7890（来源：设置）/)
        assert.match(text, /优先级：此处设置 → 插件配置 → 环境变量/)
        const selects = collect(tree, node => node.type === 'select')
        assert.equal(selects.length, 1)
        assert.equal(selects[0].props.value, 'gemini-3-pro-image')
        const options = collect(selects[0], node => node.type === 'option')
        assert.deepEqual(options.map(option => option.props.value), ['', 'gemini-3.1-flash-image', 'gemini-3-pro-image'])
        assert.match(text, /自动（默认）/)
        assert.match(text, /Gemini 3 Pro Image \(gemini-3-pro-image\)/)
        assert.match(text, /当前生效：gemini-3-pro-image（来源：设置）/)
        assert.equal(buttonsByText(tree, '保存设置').length, 1)
        assert.equal(buttonsByText(tree, '清除覆盖').length, 1)

        // Disclaimer and version.
        assert.match(text, /非官方集成说明/)
        assert.match(text, /并非 Google 官方第三方 API/)
        assert.match(text, /auth\.json/)
        assert.match(text, /插件版本 1\.0\.0/)
        assert.doesNotMatch(text, /accessToken|refreshToken|client_secret|Bearer /)
      } finally {
        harness.unmount()
      }
    })
  })

  it('refreshes quota and reports failures while keeping previous values', async () => {
    let serverState = richLoggedInState()
    let failRefresh = false
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/quota/refresh') {
        if (failRefresh) {
          return jsonResponse({ ok: false, error: { code: 'quota_refresh_failed', message: 'Upstream quota unavailable' } }, 502)
        }
        const refreshed = richLoggedInState()
        refreshed.quota.groups[0].buckets[0].remaining = 0.9
        refreshed.quota.groups[0].buckets[0].usedPercent = 10
        refreshed.quota.fetchedAt = 1766001000000
        serverState = refreshed
        return jsonResponse({ ok: true, quota: refreshed.quota, state: refreshed })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    await withFetch(fetchStub, async () => {
      const { harness } = await mountSettings()
      let tree = await harness.settle()
      try {
        buttonByText(tree, '刷新额度').props.onClick()
        tree = await harness.settle()
        const refreshCall = fetchStub.calls.find(call => call.url === '/api/gemini/quota/refresh')
        assert.ok(refreshCall !== undefined)
        assert.equal(refreshCall.method, 'POST')
        assert.match(textOf(tree), /已用 10%/)
        assert.match(textOf(tree), /剩余 90%/)
        assert.doesNotMatch(textOf(tree), /已用 15%/)
        assert.match(textOf(tree), /额度已刷新。/)
        assert.ok(byClass(tree, 'dsh-gm-notice').some(node => node.props['data-tone'] === 'success' && textOf(node) === '额度已刷新。'))
        const updatedLabel = new Date(1766001000000).toLocaleString()
        assert.ok(textOf(tree).includes(`更新于 ${updatedLabel}`))

        failRefresh = true
        buttonByText(tree, '刷新额度').props.onClick()
        tree = await harness.settle()
        assert.ok(roles(tree, 'alert').some(node => textOf(node).includes('刷新额度失败：Upstream quota unavailable')))
        assert.match(textOf(tree), /已用 10%/, 'previous quota values stay visible after a failed refresh')
        assert.match(textOf(tree), /剩余 90%/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('saves and clears preference overrides and localizes validation failures', async () => {
    let serverState = richLoggedInState()
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/preferences') {
        if (record.body.proxy === 'not-a-proxy') {
          return jsonResponse({ ok: false, error: { code: 'invalid_proxy', message: 'Proxy must be an http:// or https:// URL without a path, query, or fragment' } }, 400)
        }
        const next = richLoggedInState()
        const cleared = record.body.proxy === '' && record.body.imageModel === ''
        next.preferences = cleared
          ? basePreferences()
          : basePreferences({
            proxy: record.body.proxy,
            proxySource: record.body.proxy === '' ? 'none' : 'settings',
            imageModel: record.body.imageModel,
            imageModelSource: record.body.imageModel === '' ? 'catalog' : 'settings',
          })
        next.models.imageModel = record.body.imageModel === '' ? 'gemini-3.1-flash-image' : record.body.imageModel
        next.models.imageModelSource = record.body.imageModel === '' ? 'catalog' : 'settings'
        serverState = next
        return jsonResponse({ ok: true, preferences: next.preferences, state: next })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    await withFetch(fetchStub, async () => {
      const { harness } = await mountSettings()
      let tree = await harness.settle()
      const proxyInput = () => collect(tree, node => node.type === 'input')[0]
      const imageSelect = () => collect(tree, node => node.type === 'select')[0]
      try {
        proxyInput().props.onChange({ target: { value: 'not-a-proxy' } })
        tree = harness.render()
        formByButtonText(tree, '保存设置').props.onSubmit({ preventDefault() {} })
        tree = await harness.settle()
        const invalidCall = fetchStub.calls.filter(call => call.url === '/api/gemini/preferences')[0]
        assert.deepEqual(invalidCall.body, { proxy: 'not-a-proxy', imageModel: 'gemini-3-pro-image' })
        assert.match(textOf(tree), /代理地址需为 http:\/\/ 或 https:\/\/ 主机，且不能包含路径、查询或片段。/)
        assert.equal(proxyInput().props.value, 'not-a-proxy')

        proxyInput().props.onChange({ target: { value: '  http://127.0.0.1:8888  ' } })
        tree = harness.render()
        imageSelect().props.onChange({ target: { value: 'gemini-3.1-flash-image' } })
        tree = harness.render()
        formByButtonText(tree, '保存设置').props.onSubmit({ preventDefault() {} })
        tree = await harness.settle()
        const saveCall = fetchStub.calls.filter(call => call.url === '/api/gemini/preferences')[1]
        assert.deepEqual(saveCall.body, { proxy: 'http://127.0.0.1:8888', imageModel: 'gemini-3.1-flash-image' })
        assert.match(textOf(tree), /设置已保存。/)
        assert.equal(proxyInput().props.value, 'http://127.0.0.1:8888')
        assert.equal(imageSelect().props.value, 'gemini-3.1-flash-image')
        assert.match(textOf(tree), /当前生效：http:\/\/127\.0\.0\.1:8888（来源：设置）/)

        buttonByText(tree, '清除覆盖').props.onClick()
        tree = await harness.settle()
        const clearCall = fetchStub.calls.filter(call => call.url === '/api/gemini/preferences')[2]
        assert.deepEqual(clearCall.body, { proxy: '', imageModel: '' })
        assert.match(textOf(tree), /已清除覆盖，恢复默认来源。/)
        assert.equal(proxyInput().props.value, '')
        assert.equal(imageSelect().props.value, '')
        assert.match(textOf(tree), /当前未使用代理。/)
        assert.match(textOf(tree), /当前生效：gemini-3\.1-flash-image（来源：模型目录）/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('signs out, reloads the logged-out state, and reports revocation warnings', async () => {
    let serverState = richLoggedInState()
    let logoutCount = 0
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/logout') {
        logoutCount += 1
        serverState = loggedOutState()
        return logoutCount === 1
          ? jsonResponse({ ok: true, warning: 'Revoke failed' })
          : jsonResponse({ ok: true })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    await withFetch(fetchStub, async () => {
      let { harness } = await mountSettings()
      let tree = await harness.settle()
      try {
        buttonByText(tree, '退出登录').props.onClick()
        tree = await harness.settle()
        const logoutCall = fetchStub.calls.find(call => call.url === '/api/gemini/logout')
        assert.ok(logoutCall !== undefined)
        assert.equal(logoutCall.method, 'POST')
        assert.equal(fetchStub.calls.filter(call => call.method === 'GET' && call.url === '/api/gemini/state').length, 2)
        assert.match(textOf(tree), /已在本机退出登录，但撤销 Google 授权时出错：Revoke failed/)
        assert.match(textOf(tree), /未登录/)
        assert.match(textOf(tree), /使用 Google 登录/)
        assert.equal(buttonsByText(tree, '退出登录').length, 0)
        assert.doesNotMatch(textOf(tree), /user@example\.com/)
      } finally {
        harness.unmount()
      }

      serverState = richLoggedInState()
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        buttonByText(tree, '退出登录').props.onClick()
        tree = await harness.settle()
        assert.match(textOf(tree), /已退出登录。/)
        assert.match(textOf(tree), /连接 Google 账号/)
        assert.doesNotMatch(textOf(tree), /撤销 Google 授权时出错/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('renders quota unavailable, stale, error, and empty states safely', async () => {
    let serverState = richLoggedInState({ quota: null })
    const fetchStub = createFetchStub(() => jsonResponse({ ok: true, state: serverState }))
    await withFetch(fetchStub, async () => {
      let { harness } = await mountSettings()
      let tree = await harness.settle()
      try {
        assert.match(textOf(tree), /尚未获取额度数据。/)
        assert.match(textOf(tree), /暂时无法读取额度数据。/)
        assert.equal(byClass(tree, 'dsh-gm-meter').length, 0)
      } finally {
        harness.unmount()
      }

      serverState = richLoggedInState({
        quota: { available: false, fetchedAt: null, stale: true, error: 'rate limited', groups: [] },
      })
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        // No successful fetch timestamp: this is an initial read failure, not a
        // failed refresh of cached data (M5).
        assert.match(textOf(tree), /读取额度失败：rate limited/)
        assert.doesNotMatch(textOf(tree), /刷新额度失败/)
        assert.doesNotMatch(textOf(tree), /当前显示的是缓存数据。/)
        assert.match(textOf(tree), /暂时无法读取额度数据。/)
      } finally {
        harness.unmount()
      }

      // Cached groups plus a failed refresh keep the refresh-failure copy and
      // the stale note, with the cached buckets still visible.
      serverState = richLoggedInState({
        quota: { ...richQuota(), stale: true, error: 'rate limited' },
      })
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        assert.match(textOf(tree), /当前显示的是缓存数据。/)
        assert.match(textOf(tree), /刷新额度失败：rate limited/)
        assert.match(textOf(tree), /5-hour limit/)
        assert.match(textOf(tree), /已用 15%/)
      } finally {
        harness.unmount()
      }

      serverState = richLoggedInState({
        quota: { available: true, fetchedAt: 1766000000000, stale: false, error: null, groups: [] },
      })
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        assert.match(textOf(tree), /Google 没有返回可显示的额度信息。/)
        assert.doesNotMatch(textOf(tree), /暂时无法读取额度数据。/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('explains config and environment proxy sources while keeping the UI override empty', async () => {
    let serverState = richLoggedInState({
      preferences: basePreferences({
        proxy: 'http://config-proxy:3128',
        proxySource: 'config',
        envProxySet: true,
        imageModel: 'gemini-3.1-flash-image',
        imageModelSource: 'config',
      }),
      models: { ...baseModels(), imageModel: 'gemini-3.1-flash-image', imageModelSource: 'config' },
    })
    const fetchStub = createFetchStub(() => jsonResponse({ ok: true, state: serverState }))
    await withFetch(fetchStub, async () => {
      let { harness } = await mountSettings()
      let tree = await harness.settle()
      try {
        let text = textOf(tree)
        let proxyInput = collect(tree, node => node.type === 'input')[0]
        let imageSelect = collect(tree, node => node.type === 'select')[0]
        assert.equal(proxyInput.props.value, '', 'a config source keeps the UI override empty')
        assert.equal(imageSelect.props.value, '', 'a config image model keeps the override on automatic')
        assert.match(text, /当前生效：http:\/\/config-proxy:3128（来源：插件配置）/)
        assert.match(text, /检测到环境变量代理；此处留空时会使用它。/)
        assert.match(text, /当前生效：gemini-3\.1-flash-image（来源：插件配置）/)
      } finally {
        harness.unmount()
      }

      serverState = richLoggedInState({
        preferences: basePreferences({ proxy: '', proxySource: 'env', envProxySet: true }),
        models: { ...baseModels(), imageModel: 'gemini-3.1-flash-image', imageModelSource: 'catalog' },
      })
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        const text = textOf(tree)
        assert.equal(collect(tree, node => node.type === 'input')[0].props.value, '')
        assert.match(text, /当前生效：环境变量代理（来源：环境变量）/)
        assert.doesNotMatch(text, /检测到环境变量代理；此处留空时会使用它。/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('localizes malformed Host responses and a missing fetch implementation', async () => {
    const malformed = createFetchStub(() => jsonResponse({ ok: true }))
    await withFetch(malformed, async () => {
      const { harness } = await mountSettings()
      const tree = await harness.settle()
      try {
        assert.match(textOf(tree), /读取 Gemini 状态失败：服务器返回了无法识别的响应。/)
        assert.doesNotMatch(textOf(tree), /Invalid state response/)
      } finally {
        harness.unmount()
      }
    })

    const previousFetch = globalThis.fetch
    delete globalThis.fetch
    try {
      const { harness } = await mountSettings()
      const tree = await harness.settle()
      try {
        assert.match(textOf(tree), /读取 Gemini 状态失败：当前环境无法发起网络请求。/)
      } finally {
        harness.unmount()
      }
    } finally {
      globalThis.fetch = previousFetch
    }
  })

  it('lets signed-out users save and clear proxy and image-model preferences before OAuth', async () => {
    // Signed-out state has no chat model picker (adapter.listModels is empty);
    // only the fallback image models from /api/gemini/state are available.
    let serverState = loggedOutState({
      models: { ...baseModels(), chat: [], imageModel: 'gemini-3.1-flash-image', imageModelSource: 'catalog' },
    })
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/preferences') {
        const cleared = record.body.proxy === '' && record.body.imageModel === ''
        const next = loggedOutState({
          preferences: cleared
            ? basePreferences()
            : basePreferences({
              proxy: record.body.proxy,
              proxySource: record.body.proxy === '' ? 'none' : 'settings',
              imageModel: record.body.imageModel,
              imageModelSource: record.body.imageModel === '' ? 'catalog' : 'settings',
            }),
          models: {
            ...baseModels(),
            chat: [],
            imageModel: record.body.imageModel === '' ? 'gemini-3.1-flash-image' : record.body.imageModel,
            imageModelSource: record.body.imageModel === '' ? 'catalog' : 'settings',
          },
        })
        serverState = next
        return jsonResponse({ ok: true, preferences: next.preferences, state: next })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    await withFetch(fetchStub, async () => {
      const { harness } = await mountSettings()
      let tree = await harness.settle()
      const proxyInput = () => collect(tree, node => node.type === 'input')[0]
      const imageSelect = () => collect(tree, node => node.type === 'select')[0]
      try {
        assert.match(textOf(tree), /无法访问 Google？请先在下方配置代理。/)
        assert.match(textOf(tree), /使用 Google 登录/)
        assert.deepEqual(
          collect(imageSelect(), node => node.type === 'option').map(option => option.props.value),
          ['', 'gemini-3.1-flash-image', 'gemini-3-pro-image'],
          'logged-out preferences use the image models from state',
        )

        proxyInput().props.onChange({ target: { value: '  http://127.0.0.1:7890  ' } })
        tree = harness.render()
        imageSelect().props.onChange({ target: { value: 'gemini-3-pro-image' } })
        tree = harness.render()
        formByButtonText(tree, '保存设置').props.onSubmit({ preventDefault() {} })
        tree = await harness.settle()
        const saveCall = fetchStub.calls.filter(call => call.url === '/api/gemini/preferences')[0]
        assert.deepEqual(saveCall.body, { proxy: 'http://127.0.0.1:7890', imageModel: 'gemini-3-pro-image' })
        assert.match(textOf(tree), /设置已保存。/)
        assert.match(textOf(tree), /使用 Google 登录/, 'saving preferences must keep the signed-out view')
        assert.equal(proxyInput().props.value, 'http://127.0.0.1:7890')
        assert.equal(imageSelect().props.value, 'gemini-3-pro-image')
        assert.match(textOf(tree), /当前生效：http:\/\/127\.0\.0\.1:7890（来源：设置）/)
        assert.match(textOf(tree), /当前生效：gemini-3-pro-image（来源：设置）/)

        buttonByText(tree, '清除覆盖').props.onClick()
        tree = await harness.settle()
        const clearCall = fetchStub.calls.filter(call => call.url === '/api/gemini/preferences')[1]
        assert.deepEqual(clearCall.body, { proxy: '', imageModel: '' })
        assert.match(textOf(tree), /已清除覆盖，恢复默认来源。/)
        assert.equal(proxyInput().props.value, '')
        assert.equal(imageSelect().props.value, '')
        assert.match(textOf(tree), /当前未使用代理。/)
        assert.match(textOf(tree), /当前生效：gemini-3\.1-flash-image（来源：模型目录）/)
      } finally {
        harness.unmount()
      }
    })
  })

  it('shows local usage history while signed out only when local usage exists', async () => {
    let serverState = loggedOutState({ usage: richLoggedInState().usage })
    const fetchStub = createFetchStub(() => jsonResponse({ ok: true, state: serverState }))
    await withFetch(fetchStub, async () => {
      let { harness } = await mountSettings()
      let tree = await harness.settle()
      try {
        assert.match(textOf(tree), /使用 Google 登录/)
        assert.match(textOf(tree), /本机用量/)
        assert.equal(byClass(tree, 'dsh-gm-kpis').length, 1)
        assert.equal(byClass(tree, 'dsh-gm-kpi').length, 4)
        assert.equal(byClass(tree, 'dsh-gm-bar-col').length, 14)
        assert.match(textOf(tree), /累计10次请求/)
        assert.match(textOf(tree), /近 14 天请求/)
        assert.match(textOf(tree), /无法访问 Google？请先在下方配置代理。/)
      } finally {
        harness.unmount()
      }

      // Series-only history (lifetime total zero) still counts as local usage.
      serverState = loggedOutState({
        usage: {
          today: usageBucket(),
          last7Days: usageBucket(),
          last30Days: usageBucket(),
          total: usageBucket(),
          series: makeSeries([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
        },
      })
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        assert.match(textOf(tree), /本机用量/)
        assert.match(textOf(tree), /14 天合计 1 次请求/)
      } finally {
        harness.unmount()
      }

      // Zero history keeps the signed-out page compact.
      serverState = loggedOutState()
      ;({ harness } = await mountSettings())
      tree = await harness.settle()
      try {
        assert.doesNotMatch(textOf(tree), /本机用量/)
        assert.match(textOf(tree), /高级设置/)
      } finally {
        harness.unmount()
      }
    })
  })
})

// ---------------------------------------------------------------------------
// Composer quota pill
// ---------------------------------------------------------------------------

describe('composer quota pill', () => {
  async function mountBadge(options = {}) {
    const harness = createHarness()
    const subscribers = []
    let unsubscribed = 0
    let loadCalls = 0
    const model = { current: options.model ?? { provider: 'deepseek-official', model: 'deepseek-flash' } }
    const directories = {
      directoryFor(sessionId) {
        if (sessionId !== 'session-1') throw new Error(`unexpected session ${sessionId}`)
        return {
          load: async () => {
            loadCalls += 1
            // Mirror ModelDirectory.load(): republish the store on every load.
            for (const listener of [...subscribers]) listener()
            return { current: model.current }
          },
          store: {
            getSnapshot: () => ({ current: model.current }),
            subscribe(listener) {
              subscribers.push(listener)
              return () => {
                const index = subscribers.indexOf(listener)
                if (index >= 0) subscribers.splice(index, 1)
                unsubscribed += 1
              }
            },
          },
        }
      },
    }
    const module = loadClient(harness.react)
    const calls = applyWith(module, { get: name => (name === 'modelDirectories' ? directories : undefined) })
    const entry = calls.registers.find(registered => registered.slot === 'conversation.composer.dock')
    const face = entry.options.inject('session-1')
    const t = translatorFor(calls, options.lang ?? 'zh')
    harness.mount(entry.component, { ...face, t })
    return { harness, model, subscribers, face, t, calls, entry, unsubscribed: () => unsubscribed, loadCalls: () => loadCalls }
  }

  it('stays hidden for other providers, then shows windows, popover, coalesced refresh, and dismissal', async () => {
    const dom = createDomStub()
    let serverState = richLoggedInState()
    let refreshResolvers = []
    let refreshRequests = 0
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/quota/refresh') {
        refreshRequests += 1
        return new Promise((resolve) => { refreshResolvers.push(resolve) })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    const getCount = () => fetchStub.calls.filter(call => call.method === 'GET' && call.url === '/api/gemini/state').length

    await withDom(dom, async () => {
      await withTimers(async (timers) => {
        await withFetch(fetchStub, async () => {
          const { harness, model, subscribers, unsubscribed, loadCalls } = await mountBadge()
          let tree = await harness.settle()
          try {
            // Other providers never fetch or render the Gemini pill.
            assert.equal(tree, null)
            assert.equal(fetchStub.calls.length, 0)
            assert.equal(loadCalls(), 0, 'a populated snapshot must not trigger a catalog load')

            // Switching the session model to gemini reveals the pill.
            model.current = { provider: 'gemini', model: 'gemini-3.1-pro' }
            for (const listener of subscribers) listener()
            tree = await harness.settle()
            assert.ok(tree !== null, 'expected the pill once the provider is gemini')
            const pill = byClass(tree, 'dsh-gm-pill')[0]
            assert.ok(pill !== undefined)
            assert.equal(pill.props['data-state'], 'ready')
            assert.equal(pill.props['data-low'], 'false')
            assert.equal(pill.props['aria-haspopup'], 'dialog')
            assert.equal(pill.props['aria-expanded'], false)
            assert.match(pill.props['aria-label'], /^Gemini 订阅额度：5h 剩 85%, 周 剩 32%$/)
            const pillText = textOf(pill)
            assert.match(pillText, /Gemini/)
            assert.match(pillText, /5h/)
            assert.match(pillText, /剩 85%/)
            assert.match(pillText, /周/)
            assert.match(pillText, /剩 32%/)
            assert.equal(getCount(), 1)
            assert.equal(loadCalls(), 0, 'subscription refreshes read the snapshot without calling load()')
            assert.equal(timers.created.length, 1)
            assert.equal(timers.created[0].ms, 60_000)
            assert.ok(dom.windowListeners.get('focus')?.size >= 1, 'expected a focus wake listener')
            assert.ok(dom.documentListeners.get('visibilitychange')?.size >= 1)

            // Opening triggers one forced refresh, portals to body, and lists everything.
            pill.props.onClick()
            tree = harness.render()
            assert.equal(refreshRequests, 1)
            assert.equal(getCount(), 1, 'the forced refresh replaces an extra state read')
            const portals = collect(tree, node => node.type === 'portal')
            assert.equal(portals.length, 1)
            assert.equal(portals[0].props.container, dom.document.body)
            const dialog = roles(tree, 'dialog')[0]
            assert.ok(dialog !== undefined, 'expected the quota popover dialog')
            const dialogText = textOf(dialog)
            assert.match(dialogText, /Gemini 订阅额度/)
            assert.match(dialogText, /Gemini Models/)
            assert.match(dialogText, /Gemini 3 Pro/)
            assert.match(dialogText, /5-hour limit/)
            assert.match(dialogText, /Weekly limit/)
            assert.match(dialogText, /Legacy bucket/)
            assert.match(dialogText, /更新于 /)
            assert.match(dialogText, /额度数据来自 Google 订阅/)
            assert.doesNotMatch(dialogText, /accessToken|refreshToken|Bearer /)
            const openPill = byClass(tree, 'dsh-gm-pill')[0]
            assert.equal(openPill.props['aria-expanded'], true)
            assert.equal(openPill.props['aria-busy'], true)
            const refreshButton = buttonsByText(dialog, '刷新中…')[0]
            assert.ok(refreshButton !== undefined)
            assert.equal(refreshButton.props.disabled, true)
            assert.ok(dom.documentListeners.get('keydown')?.size >= 1)
            assert.ok(dom.documentListeners.get('pointerdown')?.size >= 1)

            // A second refresh request while one is in flight is coalesced.
            refreshButton.props.onClick()
            tree = harness.render()
            assert.equal(refreshRequests, 1)

            // Resolve the forced refresh; the pill and popover update.
            const refreshed = richLoggedInState()
            refreshed.quota.groups[0].buckets[0].remaining = 0.9
            refreshed.quota.groups[0].buckets[0].usedPercent = 10
            serverState = refreshed
            refreshResolvers[0](jsonResponse({ ok: true, quota: refreshed.quota, state: refreshed }))
            tree = await harness.settle()
            const updatedPill = byClass(tree, 'dsh-gm-pill')[0]
            assert.match(textOf(updatedPill), /90%/)
            assert.match(textOf(updatedPill), /32%/)
            const updatedDialog = roles(tree, 'dialog')[0]
            assert.match(textOf(updatedDialog), /已用 10%/)
            assert.equal(buttonsByText(updatedDialog, '刷新').length, 1)

            // Escape closes and removes the document listeners.
            for (const handler of [...(dom.documentListeners.get('keydown') ?? [])]) handler({ key: 'Escape' })
            tree = harness.render()
            assert.equal(collect(tree, node => node.type === 'portal').length, 0)
            assert.equal(roles(tree, 'dialog').length, 0)
            assert.equal(byClass(tree, 'dsh-gm-pill')[0].props['aria-expanded'], false)
            assert.equal(dom.documentListeners.get('keydown')?.size ?? 0, 0)
            assert.equal(dom.documentListeners.get('pointerdown')?.size ?? 0, 0)

            // Reopening within the cooldown reads state instead of forcing again.
            const getBefore = getCount()
            byClass(tree, 'dsh-gm-pill')[0].props.onClick()
            tree = await harness.settle()
            assert.equal(refreshRequests, 1, 'automatic refresh is limited to once per ~60 s')
            assert.equal(getCount(), getBefore + 1)
            assert.ok(roles(tree, 'dialog').length === 1)

            // Outside pointerdown closes the popover.
            for (const handler of [...(dom.documentListeners.get('pointerdown') ?? [])]) {
              handler({ target: { nodeName: 'DIV' } })
            }
            tree = harness.render()
            assert.equal(roles(tree, 'dialog').length, 0)
            assert.equal(byClass(tree, 'dsh-gm-pill')[0].props['aria-expanded'], false)

            // Losing the login hides the pill; gaining it on focus shows it again.
            serverState = loggedOutState()
            for (const handler of [...(dom.windowListeners.get('focus') ?? [])]) handler()
            tree = await harness.settle()
            assert.equal(tree, null, 'logged-out sessions show no pill')

            serverState = richLoggedInState()
            for (const handler of [...(dom.windowListeners.get('focus') ?? [])]) handler()
            tree = await harness.settle()
            assert.ok(tree !== null, 'login detected on the next wake restores the pill')

            // Switching away from gemini hides it immediately.
            model.current = { provider: 'deepseek-official', model: 'deepseek-flash' }
            for (const listener of subscribers) listener()
            tree = await harness.settle()
            assert.equal(tree, null)
            assert.equal(loadCalls(), 0, 'store notifications must not feed back into load()')
          } finally {
            harness.unmount()
            assert.equal(timers.created[0].cleared, true, 'poll interval must clear on unmount')
            assert.ok(unsubscribed() >= 1, 'model subscription must be released')
            assert.equal(dom.windowListeners.get('focus')?.size ?? 0, 0)
            assert.equal(dom.documentListeners.get('visibilitychange')?.size ?? 0, 0)
          }
        })
      })
    })
  })

  it('labels collapsed percentages as remaining in English', async () => {
    const dom = createDomStub()
    const serverState = richLoggedInState()
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return jsonResponse({ ok: true, state: serverState })
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    await withDom(dom, async () => {
      await withTimers(async () => {
        await withFetch(fetchStub, async () => {
          const { harness } = await mountBadge({ lang: 'en', model: { provider: 'gemini', model: 'gemini-3.1-pro' } })
          const tree = await harness.settle()
          try {
            const pill = byClass(tree, 'dsh-gm-pill')[0]
            assert.ok(pill !== undefined)
            assert.equal(pill.props['aria-label'], 'Gemini subscription quota: 5h 85% left, Wk 32% left')
            const text = textOf(pill)
            assert.match(text, /Gemini/)
            assert.match(text, /5h/)
            assert.match(text, /85% left/)
            assert.match(text, /Wk/)
            assert.match(text, /32% left/)
            assert.doesNotMatch(text, /剩/)
          } finally {
            harness.unmount()
          }
        })
      })
    })
  })

  it('shows loading and low-quota states and reports refresh errors in the popover', async () => {
    const dom = createDomStub()
    let resolveInitial
    let serverState = richLoggedInState()
    const fetchStub = createFetchStub((record) => {
      if (record.method === 'GET' && record.url === '/api/gemini/state') {
        return new Promise((resolve) => { resolveInitial = resolve })
      }
      if (record.method === 'POST' && record.url === '/api/gemini/quota/refresh') {
        return jsonResponse({ ok: false, error: { code: 'quota_refresh_failed', message: 'refresh offline' } }, 502)
      }
      throw new Error(`unexpected request ${record.method} ${record.url}`)
    })
    await withDom(dom, async () => {
      await withTimers(async () => {
        await withFetch(fetchStub, async () => {
          const { harness, model } = await mountBadge({ model: { provider: 'gemini', model: 'gemini-3.1-pro' } })
          let tree = await harness.settle(3)
          try {
            // Loading state before the first state read resolves.
            const loadingPill = byClass(tree, 'dsh-gm-pill')[0]
            assert.ok(loadingPill !== undefined)
            assert.equal(loadingPill.props['data-state'], 'loading')
            assert.equal(loadingPill.props['aria-busy'], true)
            assert.match(textOf(loadingPill), /读取中…/)

            const lowState = richLoggedInState({
              quota: {
                available: true,
                fetchedAt: 1766000000000,
                stale: false,
                error: null,
                groups: [{
                  name: 'Gemini Models',
                  description: '',
                  buckets: [{
                    id: 'gemini-5h',
                    name: '5-hour limit',
                    description: '',
                    window: '5h',
                    remaining: 0.05,
                    usedPercent: 95,
                    resetAt: 1766003600000,
                    disabled: false,
                  }],
                }],
              },
            })
            serverState = lowState
            resolveInitial(jsonResponse({ ok: true, state: lowState }))
            tree = await harness.settle()

            const lowPill = byClass(tree, 'dsh-gm-pill')[0]
            assert.equal(lowPill.props['data-state'], 'warn')
            assert.equal(lowPill.props['data-low'], 'true')
            assert.match(textOf(lowPill), /5h/)
            assert.match(textOf(lowPill), /剩 5%/)
            assert.match(lowPill.props['aria-label'], /5h 剩 5%/)
            assert.match(lowPill.props['aria-label'], /额度偏低/)

            // Opening triggers a forced refresh that fails; old data stays listed.
            lowPill.props.onClick()
            tree = await harness.settle()
            const dialog = roles(tree, 'dialog')[0]
            assert.ok(dialog !== undefined)
            const dialogText = textOf(dialog)
            assert.match(dialogText, /刷新失败：refresh offline/)
            assert.match(dialogText, /已用 95%/)
            assert.match(dialogText, /剩余 5%/)
            assert.match(dialogText, /额度偏低/)
            assert.equal(buttonsByText(dialog, '刷新').length, 1)

            // Close control closes the popover.
            const close = collect(dialog, node => node.type === 'button' && node.props['aria-label'] === '关闭额度详情')[0]
            assert.ok(close !== undefined)
            close.props.onClick()
            tree = harness.render()
            assert.equal(roles(tree, 'dialog').length, 0)
          } finally {
            harness.unmount()
          }
        })
      })
    })
  })

  it('surfaces an initial state-read failure in the pill and popover', async () => {
    const dom = createDomStub()
    const fetchStub = createFetchStub(() => jsonResponse({
      ok: false,
      error: { code: 'upstream_failed', message: 'quota down' },
    }, 502))
    await withDom(dom, async () => {
      await withTimers(async () => {
        await withFetch(fetchStub, async () => {
          const { harness } = await mountBadge({ model: { provider: 'gemini', model: 'gemini-3.1-pro' } })
          let tree = await harness.settle()
          try {
            const pill = byClass(tree, 'dsh-gm-pill')[0]
            assert.equal(pill.props['data-state'], 'error')
            assert.match(textOf(pill), /读取失败/)

            pill.props.onClick()
            tree = await harness.settle()
            const dialog = roles(tree, 'dialog')[0]
            assert.ok(dialog !== undefined)
            assert.match(textOf(dialog), /刷新失败：quota down/)
            assert.equal(buttonsByText(dialog, '刷新').length, 1)
            assert.equal(buttonsByText(dialog, '刷新')[0].props.disabled, false)
          } finally {
            harness.unmount()
          }
        })
      })
    })
  })
})

// ---------------------------------------------------------------------------
// image_generate inline toolview
// ---------------------------------------------------------------------------

describe('image_generate toolview', () => {
  function partialArgs(object) {
    return {
      textPrefix(key) { return typeof object[key] === 'string' ? object[key] : undefined },
      value(key) { return object[key] },
      keys() { return Object.keys(object) },
    }
  }

  function imageRef(overrides = {}) {
    return {
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: 1024,
      width: 512,
      height: 512,
      name: 'image-1.png',
      ...overrides,
    }
  }

  async function mountToolview(props, options = {}) {
    const focusLog = []
    const harness = createHarness({ hostRefs: options.hostRefs === true, onFocus: entry => focusLog.push(entry) })
    const module = loadClient(harness.react)
    const calls = applyWith(module)
    const entry = calls.registers.find(registered => registered.slot === 'tool.call.toolview')
    const t = translatorFor(calls, options.lang ?? 'zh')
    harness.mount(entry.component, { ...props, t })
    return { harness, t, entry, calls, focusLog }
  }

  it('renders running and preparing states with prompt, reference count, and defensive arg parsing', () => {
    const module = loadClient()
    const calls = applyWith(module)
    const Toolview = calls.registers.find(registered => registered.slot === 'tool.call.toolview').component
    const t = translatorFor(calls)

    const refs = [imageRef(), imageRef({ attachmentId: 'att-2', name: 'image-2.png' })]
    const argsObject = {
      prompt: 'a red fox in snow',
      referenceImages: refs,
      model: 'gemini-3.1-flash-image',
      aspectRatio: '16:9',
      imageSize: '2K',
    }
    const running = {
      callId: 'call-1',
      phase: 'start',
      name: 'image_generate',
      args: partialArgs(argsObject),
      argsRaw: JSON.stringify(argsObject),
    }
    let tree = Toolview({ t, block: running, loadImage: () => {} })
    let text = textOf(tree)
    const runningElement = byClass(tree, 'dsh-gm-tool')[0]
    assert.equal(runningElement.props['data-state'], 'running')
    assert.equal(runningElement.props['aria-busy'], true)
    assert.equal(textOf(byClass(tree, 'dsh-gm-tool-title')[0]), '生成图片')
    assert.match(text, /a red fox in snow/)
    assert.match(text, /参考图 2/)
    assert.match(text, /正在生成图片…/)
    assert.equal(roles(tree, 'alert').length, 0)
    assert.equal(collect(tree, node => node.type === 'img').length, 0)
    assert.deepEqual(
      byClass(tree, 'dsh-gm-tool-chip').map(node => textOf(node)),
      ['模型 gemini-3.1-flash-image', '比例 16:9', '尺寸 2K'],
    )
    const progressBars = roles(tree, 'progressbar')
    assert.equal(progressBars.length, 1)
    assert.equal(progressBars[0].props['aria-label'], '图片生成进度')
    assert.equal(progressBars[0].props['aria-valuetext'], '正在生成图片…')
    assert.equal(byClass(tree, 'dsh-gm-tool-progress-bar').length, 1)
    const liveRegion = roles(tree, 'status')
    assert.equal(liveRegion.length, 1)
    assert.equal(textOf(liveRegion[0]), '正在生成图片…')
    const toolCss = String(collect(tree, node => node.type === 'style')[0]?.children?.[0] ?? '')
    assert.match(toolCss, /dsh-gm-tool-progress-bar/)
    assert.match(toolCss, /prefers-reduced-motion:\s*reduce/)

    const preparing = {
      callId: 'call-2',
      phase: 'preparing',
      name: 'image_generate',
      args: partialArgs({ prompt: 'draft prompt' }),
    }
    tree = Toolview({ t, block: preparing })
    text = textOf(tree)
    assert.match(text, /draft prompt/)
    assert.match(text, /正在准备生成图片…/)
    assert.equal(byClass(tree, 'dsh-gm-tool')[0].props['aria-busy'], true)
    assert.equal(roles(tree, 'progressbar')[0].props['aria-valuetext'], '正在准备生成图片…')
    assert.equal(textOf(roles(tree, 'status')[0]), '正在准备生成图片…')
    assert.equal(byClass(tree, 'dsh-gm-tool-args').length, 0)

    // Arguments may exist only as raw JSON (older/partial views).
    tree = Toolview({
      t,
      block: {
        callId: 'call-3',
        phase: 'start',
        name: 'image_generate',
        argsRaw: '{"prompt":"from raw json","referenceImages":[{},{}],"model":"gemini-3-pro-image","aspectRatio":"9:16","imageSize":"4K"}',
      },
    })
    text = textOf(tree)
    assert.match(text, /from raw json/)
    assert.match(text, /参考图 2/)
    assert.deepEqual(
      byClass(tree, 'dsh-gm-tool-chip').map(node => textOf(node)),
      ['模型 gemini-3-pro-image', '比例 9:16', '尺寸 4K'],
    )

    // Malformed raw JSON and missing prompt never throw.
    tree = Toolview({ t, block: { callId: 'call-4', phase: 'start', name: 'image_generate', argsRaw: '{"prompt":' } })
    assert.match(textOf(tree), /（未提供提示词）/)
    tree = Toolview({ t, block: { phase: 'preparing' } })
    assert.match(textOf(tree), /正在准备生成图片…/)

    // Long prompts are collapsed to one line with an ellipsis.
    const longPrompt = `${'x'.repeat(90)} tail`
    tree = Toolview({ t, block: { phase: 'start', name: 'image_generate', args: partialArgs({ prompt: longPrompt }) } })
    const promptNode = byClass(tree, 'dsh-gm-tool-prompt')[0]
    const promptText = textOf(promptNode)
    assert.ok(promptText.length <= 80)
    assert.match(promptText, /…$/)
    assert.equal(promptNode.props.title, longPrompt)

    // Missing props return null; a missing t seat falls back to English.
    assert.equal(Toolview(), null)
    assert.equal(Toolview({}), null)
    assert.equal(Toolview({ block: null }), null)
    assert.equal(Toolview({ block: 'nope' }), null)
    const english = Toolview({ block: running })
    assert.match(textOf(english), /Generate image/)
    assert.match(textOf(english), /Generating image…/)
    assert.match(textOf(english), /Model gemini-3\.1-flash-image/)
    assert.match(textOf(english), /Aspect 16:9/)
    assert.match(textOf(english), /Size 2K/)
  })

  it('renders only the first error line for failed results', () => {
    const module = loadClient()
    const calls = applyWith(module)
    const Toolview = calls.registers.find(registered => registered.slot === 'tool.call.toolview').component
    const t = translatorFor(calls)
    const failed = {
      kind: 'tool-result',
      callId: 'call-9',
      name: 'image_generate',
      isError: true,
      content: [{ type: 'text', text: 'Gemini quota limit reached\nTry again later' }],
      error: { name: 'Error', code: 'QUOTA' },
      args: partialArgs({ prompt: 'a fox' }),
    }
    let tree = Toolview({ t, block: failed })
    assert.equal(byClass(tree, 'dsh-gm-tool')[0].props['data-state'], 'error')
    assert.equal(byClass(tree, 'dsh-gm-tool')[0].props['aria-busy'], undefined)
    assert.equal(roles(tree, 'progressbar').length, 0)
    assert.equal(textOf(roles(tree, 'status')[0]), '', 'errors announce through role=alert, not the completion status')
    const alerts = roles(tree, 'alert')
    assert.equal(alerts.length, 1)
    assert.equal(textOf(alerts[0]), 'Gemini quota limit reached')
    assert.doesNotMatch(textOf(tree), /Try again later/)
    assert.match(textOf(tree), /a fox/)
    assert.equal(collect(tree, node => node.type === 'img').length, 0)
    assert.equal(byClass(tree, 'dsh-gm-tool-summary').length, 0)
    assert.equal(byClass(tree, 'dsh-gm-tool-raw').length, 0, 'failed results keep only the first error line')

    tree = Toolview({ t, block: { kind: 'tool-result', isError: true, content: [], error: { name: 'Error', code: 'QUOTA' } } })
    assert.equal(textOf(roles(tree, 'alert')[0]), 'Error: QUOTA')

    tree = Toolview({ t, block: { kind: 'tool-result', isError: true, content: [] } })
    assert.equal(textOf(roles(tree, 'alert')[0]), '图片生成失败。')
  })

  it('prefers a supplied renderSlot for tool.call.images and shows saved paths and the model note', async () => {
    const ref = imageRef()
    const loaderCalls = []
    const loadImage = async (attachment) => { loaderCalls.push(attachment); return 'data:image/png;base64,AAAA' }
    const slotCalls = []
    const block = {
      kind: 'tool-result',
      callId: 'call-5',
      name: 'image_generate',
      isError: false,
      args: partialArgs({
        prompt: 'a red fox in snow',
        referenceImages: [],
        model: 'gemini-3.1-flash-image',
        aspectRatio: '1:1',
        imageSize: '1K',
      }),
      content: [
        {
          type: 'text',
          text: [
            'Saved 1 image(s):',
            '- /home/user/.dsh/plugins/gemini/images/a.png',
            '',
            'Image references (for image_generate.referenceImages): [{"attachmentId":"att-1","mediaType":"image/png","bytes":1024,"width":512,"height":512,"name":"image-1.png"}]',
            '',
            'Gemini: A red fox in snow',
            'Second line of the model note',
            '- /tmp/note-bullet-not-a-saved-path.png',
          ].join('\n'),
        },
        { type: 'image', attachment: ref },
      ],
    }
    const { harness } = await mountToolview({
      block,
      loadImage,
      renderSlot: (key, owner) => {
        slotCalls.push({ key, owner })
        return { type: 'div', props: { className: 'remote-gallery' }, children: ['REMOTE GALLERY'] }
      },
    })
    const tree = await harness.settle()
    try {
      assert.equal(slotCalls.length, 1)
      assert.equal(slotCalls[0].key, 'tool.call.images')
      assert.deepEqual(slotCalls[0].owner.images, [{ attachment: ref }])
      assert.equal(slotCalls[0].owner.loadImage, loadImage)
      assert.equal(slotCalls[0].owner.align, 'start')
      assert.equal(loaderCalls.length, 0, 'the host slot owns loading when it is supplied')
      assert.equal(byClass(tree, 'remote-gallery').length, 1)
      assert.equal(byClass(tree, 'dsh-gm-tool-gallery').length, 0)
      const text = textOf(tree)
      assert.match(text, /a red fox in snow/)
      assert.match(text, /已保存 1 张图片/)
      assert.match(text, /保存路径 \(1\)/)
      assert.match(text, /\/home\/user\/\.dsh\/plugins\/gemini\/images\/a\.png/)
      assert.equal(byClass(tree, 'dsh-gm-tool-paths')[0].type, 'details')
      assert.deepEqual(
        byClass(tree, 'dsh-gm-tool-chip').map(node => textOf(node)),
        ['模型 gemini-3.1-flash-image', '比例 1:1', '尺寸 1K'],
      )
      // Paths come only from the initial Saved block, never from note bullets.
      const pathsDetails = byClass(tree, 'dsh-gm-tool-paths')[0]
      const savedPaths = collect(pathsDetails, node => node.type === 'code').map(node => textOf(node))
      assert.deepEqual(savedPaths, ['/home/user/.dsh/plugins/gemini/images/a.png'])
      assert.doesNotMatch(textOf(pathsDetails), /note-bullet/)
      // The full multi-line model note is rendered, not just the first line.
      const note = textOf(byClass(tree, 'dsh-gm-tool-note')[0])
      assert.match(note, /模型说明：A red fox in snow/)
      assert.match(note, /Second line of the model note/)
      assert.match(note, /\/tmp\/note-bullet-not-a-saved-path\.png/)
      // Full output is collapsed by default and includes pretty reusable refs.
      const raw = byClass(tree, 'dsh-gm-tool-raw')[0]
      assert.equal(raw.type, 'details')
      assert.equal(raw.props.open, undefined)
      assert.equal(textOf(collect(raw, node => node.type === 'summary')[0]), '完整输出')
      const rawPres = collect(raw, node => node.type === 'pre')
      assert.equal(rawPres.length, 2)
      const references = JSON.parse(textOf(rawPres[0]))
      assert.equal(references[0].attachmentId, 'att-1')
      assert.equal(references[0].name, 'image-1.png')
      assert.match(textOf(rawPres[1]), /Image references \(for image_generate\.referenceImages\):/)
      assert.match(textOf(rawPres[1]), /Gemini: A red fox in snow/)
      assert.match(textOf(rawPres[1]), /note-bullet-not-a-saved-path\.png/)
      // Settled success ends busy state and announces completion.
      assert.equal(byClass(tree, 'dsh-gm-tool')[0].props['aria-busy'], undefined)
      assert.equal(roles(tree, 'progressbar').length, 0)
      assert.equal(textOf(roles(tree, 'status')[0]), '图片生成完成，已保存 1 张图片。')
    } finally {
      harness.unmount()
    }
  })

  it('parses saved paths only from the initial Saved block and tolerates missing headers', async () => {
    const pathsOnly = await mountToolview({
      block: {
        kind: 'tool-result',
        callId: 'call-10',
        name: 'image_generate',
        isError: false,
        args: partialArgs({ prompt: 'notes and paths' }),
        content: [{
          type: 'text',
          text: [
            'Saved 2 image(s):',
            '- not a path at all',
            '- /tmp/images/one.png',
            '- /tmp/images/two.png',
            '',
            '- /tmp/images/after-blank.png',
            '',
            'Gemini: Note with a bullet:',
            '- /tmp/images/from-note.png',
          ].join('\n'),
        }],
      },
    })
    let tree = await pathsOnly.harness.settle()
    try {
      const pathsDetails = byClass(tree, 'dsh-gm-tool-paths')[0]
      assert.ok(pathsDetails !== undefined)
      assert.deepEqual(
        collect(pathsDetails, node => node.type === 'code').map(node => textOf(node)),
        ['/tmp/images/one.png', '/tmp/images/two.png'],
      )
      assert.match(textOf(tree), /保存路径 \(2\)/)
      assert.match(textOf(tree), /已保存 2 张图片/)
      // The note keeps its own bullet; the raw full output keeps the ignored lines.
      assert.match(textOf(byClass(tree, 'dsh-gm-tool-note')[0]), /\/tmp\/images\/from-note\.png/)
      const rawText = textOf(byClass(tree, 'dsh-gm-tool-raw')[0])
      assert.match(rawText, /\/tmp\/images\/after-blank\.png/)
      assert.match(rawText, /not a path at all/)
    } finally {
      pathsOnly.harness.unmount()
    }

    const orphanBullets = await mountToolview({
      block: {
        kind: 'tool-result',
        callId: 'call-11',
        name: 'image_generate',
        isError: false,
        args: partialArgs({ prompt: 'no saved header' }),
        content: [{ type: 'text', text: 'Gemini: No saved block here.\n- /tmp/images/orphan.png' }],
      },
    })
    tree = await orphanBullets.harness.settle()
    try {
      assert.equal(byClass(tree, 'dsh-gm-tool-paths').length, 0, 'bullets without the Saved header are never paths')
      assert.equal(byClass(tree, 'dsh-gm-tool-summary').length, 0)
      assert.match(textOf(byClass(tree, 'dsh-gm-tool-note')[0]), /No saved block here/)
      assert.match(textOf(byClass(tree, 'dsh-gm-tool-raw')[0]), /\/tmp\/images\/orphan\.png/)
    } finally {
      orphanBullets.harness.unmount()
    }
  })

  it('falls back to the local gallery when renderSlot returns nothing or throws', async () => {
    const ref = imageRef()
    const loaderCalls = []
    const loadImage = async (attachment) => { loaderCalls.push(attachment); return 'data:image/png;base64,BBBB' }
    const block = {
      kind: 'tool-result',
      callId: 'call-6',
      name: 'image_generate',
      isError: false,
      args: partialArgs({ prompt: 'fallback flow' }),
      content: [{ type: 'image', attachment: ref }],
    }
    const returningNull = await mountToolview({ block, loadImage, renderSlot: () => null })
    let tree = await returningNull.harness.settle()
    assert.equal(loaderCalls.length, 1)
    assert.equal(collect(tree, node => node.type === 'img').length, 1)
    returningNull.harness.unmount()

    const throwing = await mountToolview({
      block,
      loadImage,
      renderSlot: () => { throw new Error('slot is owned by read_image') },
    })
    tree = await throwing.harness.settle()
    assert.equal(loaderCalls.length, 2)
    assert.equal(collect(tree, node => node.type === 'img').length, 1)
    throwing.harness.unmount()
  })

  it('renders the local gallery with owner loadImage, retry, peek, lightbox, and saved-path-only fallback', async () => {
    const dom = createDomStub()
    const refs = [imageRef(), imageRef({ attachmentId: 'att-2', name: 'image-2.png', width: 640, height: 480 })]
    const loads = []
    const loadImage = async (attachment) => {
      loads.push(attachment)
      return `data:image/png;base64,${attachment.attachmentId}`
    }
    const block = {
      kind: 'tool-result',
      callId: 'call-7',
      name: 'image_generate',
      isError: false,
      args: partialArgs({ prompt: 'two images' }),
      content: [
        { type: 'text', text: 'Saved 2 image(s):\n- /tmp/images/one.png\n- /tmp/images/two.png' },
        ...refs.map(attachment => ({ type: 'image', attachment })),
      ],
    }
    await withDom(dom, async () => {
      const { harness, focusLog } = await mountToolview({ block, loadImage }, { hostRefs: true })
      let tree = await harness.settle()
      const openerFocus = []
      const opener = { focus: (arg) => openerFocus.push(arg) }
      try {
        assert.equal(loads.length, 2)
        assert.deepEqual(loads.map(item => item.attachmentId), ['att-1', 'att-2'])
        const gallery = byClass(tree, 'dsh-gm-tool-gallery')
        assert.equal(gallery.length, 1)
        const images = collect(gallery[0], node => node.type === 'img')
        assert.equal(images.length, 2)
        assert.deepEqual(images.map(node => node.props.src), ['data:image/png;base64,att-1', 'data:image/png;base64,att-2'])
        assert.deepEqual(images.map(node => node.props.alt), ['image-1.png', 'image-2.png'])
        assert.match(textOf(tree), /已保存 2 张图片/)
        assert.match(textOf(tree), /保存路径 \(2\)/)
        assert.match(textOf(tree), /\/tmp\/images\/two\.png/)

        // Click-to-enlarge portals to document.body, focuses the close control,
        // traps Tab there, and Escape stops propagation and restores focus.
        const ready = collect(gallery[0], node => node.type === 'button' && node.props['data-state'] === 'ready')
        assert.equal(ready.length, 2)
        ready[1].props.onClick({ currentTarget: opener })
        tree = harness.render()
        const portal = collect(tree, node => node.type === 'portal')[0]
        assert.ok(portal !== undefined, 'expected the lightbox portal')
        assert.equal(portal.props.container, dom.document.body)
        const dialog = roles(tree, 'dialog')[0]
        assert.equal(dialog.props['aria-label'], '生成的图片预览')
        const previewImg = collect(dialog, node => node.type === 'img')[0]
        assert.equal(previewImg.props.src, 'data:image/png;base64,att-2')
        assert.ok(
          focusLog.some(entry => entry.className === 'dsh-gm-tool-lightbox-close'),
          'the close control receives focus when the lightbox opens',
        )
        const keydownHandlers = [...(dom.documentListeners.get('keydown') ?? [])]
        assert.equal(keydownHandlers.length, 1)
        let tabPrevented = 0
        const focusBeforeTab = focusLog.length
        for (const handler of keydownHandlers) handler({ key: 'Tab', preventDefault() { tabPrevented += 1 } })
        assert.equal(tabPrevented, 1, 'Tab is trapped on the close control')
        assert.ok(focusLog.length > focusBeforeTab)
        assert.equal(focusLog[focusLog.length - 1].className, 'dsh-gm-tool-lightbox-close')
        let escapeStops = 0
        let escapePrevents = 0
        for (const handler of keydownHandlers) {
          handler({
            key: 'Escape',
            stopPropagation() { escapeStops += 1 },
            preventDefault() { escapePrevents += 1 },
          })
        }
        assert.equal(escapeStops, 1)
        assert.equal(escapePrevents, 1)
        tree = harness.render()
        assert.equal(roles(tree, 'dialog').length, 0)
        assert.equal(collect(tree, node => node.type === 'portal').length, 0)
        assert.equal(openerFocus.length, 1, 'closing the lightbox restores focus to its opener')
        assert.equal(dom.documentListeners.get('keydown')?.size ?? 0, 0)

        // Close button also dismisses the lightbox and restores focus.
        collect(byClass(tree, 'dsh-gm-tool-gallery')[0], node => node.type === 'button' && node.props['data-state'] === 'ready')[0].props.onClick({ currentTarget: opener })
        tree = harness.render()
        const close = collect(roles(tree, 'dialog')[0], node => node.type === 'button' && node.props['aria-label'] === '关闭')[0]
        assert.ok(close !== undefined)
        close.props.onClick()
        tree = harness.render()
        assert.equal(roles(tree, 'dialog').length, 0)
        assert.equal(openerFocus.length, 2)
      } finally {
        harness.unmount()
        assert.equal(dom.documentListeners.get('keydown')?.size ?? 0, 0)
      }
    })

    // A failing load offers a retry that re-invokes the loader.
    let attempts = 0
    const flaky = async () => {
      attempts += 1
      if (attempts === 1) throw new Error('attachment gateway refused')
      return 'data:image/png;base64,RETRY'
    }
    const failing = await mountToolview({ block: { ...block, content: [{ type: 'image', attachment: refs[0] }] }, loadImage: flaky })
    let tree = await failing.harness.settle()
    try {
      assert.equal(attempts, 1)
      assert.match(textOf(tree), /图片加载失败，点击重试/)
      const retry = collect(tree, node => node.type === 'button' && node.props['data-state'] === 'error')[0]
      assert.ok(retry !== undefined)
      retry.props.onClick()
      tree = await failing.harness.settle()
      assert.equal(attempts, 2)
      assert.equal(collect(tree, node => node.type === 'img')[0].props.src, 'data:image/png;base64,RETRY')
    } finally {
      failing.harness.unmount()
    }

    // The owner loader's synchronous `peek` cache avoids an async load.
    let peekLoads = 0
    const peeking = async () => { peekLoads += 1; return 'data:image/png;base64,ASYNC' }
    peeking.peek = () => 'data:image/png;base64,PEEK'
    const peeked = await mountToolview({ block: { ...block, content: [{ type: 'image', attachment: refs[0] }] }, loadImage: peeking })
    tree = await peeked.harness.settle()
    try {
      assert.equal(peekLoads, 0)
      assert.equal(collect(tree, node => node.type === 'img')[0].props.src, 'data:image/png;base64,PEEK')
    } finally {
      peeked.harness.unmount()
    }

    // Saved-path-only success (attachments unavailable) degrades gracefully.
    const pathsOnly = await mountToolview({
      block: {
        kind: 'tool-result',
        callId: 'call-8',
        name: 'image_generate',
        isError: false,
        args: partialArgs({ prompt: 'no attachment' }),
        content: [{ type: 'text', text: 'Saved 1 image(s):\n- /tmp/images/only.png' }],
      },
      loadImage,
    })
    tree = await pathsOnly.harness.settle()
    try {
      const text = textOf(tree)
      assert.match(text, /图片已保存，但当前界面无法内嵌显示。/)
      assert.match(text, /已保存 1 张图片/)
      assert.match(text, /\/tmp\/images\/only\.png/)
      assert.equal(byClass(tree, 'dsh-gm-tool-gallery').length, 0)
    } finally {
      pathsOnly.harness.unmount()
    }

    // A missing loader never crashes: the tile shows the retry affordance.
    const noLoader = await mountToolview({ block: { ...block, content: [{ type: 'image', attachment: refs[0] }] } })
    tree = await noLoader.harness.settle()
    try {
      assert.match(textOf(tree), /图片加载失败，点击重试/)
    } finally {
      noLoader.harness.unmount()
    }
  })
})
