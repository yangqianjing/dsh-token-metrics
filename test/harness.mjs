/**
 * 无头渲染 client.js 的公共测试脚手架。
 *
 * 不依赖任何第三方包：最小 React 桩 + vm 沙箱 + 假 fetch。所有测试共用同一套
 * 桩，避免每个测试各复制一份、改一处漏一片。
 */
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const storage = () => {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => map.clear(),
  }
}

const documentStub = {
  hidden: false,
  documentElement: {},
  head: { appendChild() {}, removeChild() {} },
  body: { appendChild() {}, removeChild() {} },
  querySelector() { return null },
  createElement() {
    return { tagName: 'style', attributes: {}, textContent: '', setAttribute() {}, remove() {} }
  },
  addEventListener() {},
  removeEventListener() {},
}

class EventSourceStub {
  constructor() { this.listeners = new Map() }
  addEventListener(name, fn) { this.listeners.set(name, fn) }
  removeEventListener(name) { this.listeners.delete(name) }
  close() {}
}

const windowStub = {
  navigator: { language: 'zh-CN' },
  innerWidth: 1440,
  innerHeight: 900,
  localStorage: storage(),
  sessionStorage: storage(),
  EventSource: EventSourceStub,
  CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return true },
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
}

const makeReact = () => {
  const stores = new Map()
  let currentStore = null
  let hookIndex = 0
  const sameDeps = (a, b) => {
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    return a.every((item, index) => Object.is(item, b[index]))
  }
  return {
    React: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState(initial) {
        const index = hookIndex++
        if (!(index in currentStore)) currentStore[index] = typeof initial === 'function' ? initial() : initial
        return [currentStore[index], (next) => {
          currentStore[index] = typeof next === 'function' ? next(currentStore[index]) : next
        }]
      },
      useEffect(effect, deps) {
        const index = hookIndex++
        if (currentStore.__effects === undefined) currentStore.__effects = {}
        const previous = currentStore.__effects[index]
        if (previous !== undefined && deps !== undefined && sameDeps(previous.deps, deps)) return
        if (typeof previous?.cleanup === 'function') previous.cleanup()
        const cleanup = effect()
        currentStore.__effects[index] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      },
      useCallback(fn) { return fn },
      useMemo(fn) { return fn() },
      useRef(value) {
        const index = hookIndex++
        if (!(index in currentStore)) currentStore[index] = { current: value }
        return currentStore[index]
      },
      Fragment: Symbol('Fragment'),
    },
    renderAs(component, props) {
      hookIndex = 0
      if (!stores.has(component)) stores.set(component, [])
      currentStore = stores.get(component)
      return component(props)
    },
  }
}

/**
 * 加载 client.js 并注册面板，返回渲染与查询工具。
 *
 * @param {object} options
 * @param {string} options.clientPath client.js 绝对路径
 * @param {object} options.fixture     `/summary` 返回值
 */
export function bootPanel({ clientPath, fixture }) {
  globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return fixture } })
  const { React, renderAs } = makeReact()

  windowStub.__ModuleLoader__ = { load(definition) { globalThis.__loaded = definition } }
  runInNewContext(readFileSync(clientPath, 'utf8'), {
    window: windowStub,
    document: documentStub,
    fetch: globalThis.fetch,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Number,
    String,
    Object,
    Array,
    Error,
    URL,
    Symbol,
    Promise,
    Map,
    Set,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    ResizeObserver: windowStub.ResizeObserver,
    requestAnimationFrame: windowStub.requestAnimationFrame,
    EventSource: EventSourceStub,
    localStorage: windowStub.localStorage,
    sessionStorage: windowStub.sessionStorage,
    Intl,
  })
  const loaded = globalThis.__loaded
  if (loaded === undefined) throw new Error('client.js 没有调用 __ModuleLoader__.load')

  const registrations = []
  let localeDicts = {}
  loaded.factory((name) => {
    if (name === 'react') return React
    throw new Error(`意外的模块依赖：${name}`)
  }).apply({
    effect(fn) { fn(); return () => {} },
    slots: {
      inject(ownerKey, callback) { callback(); return () => {} },
      register(options, component) { registrations.push({ options, component }); return () => {} },
    },
    locale: {
      register(ns, dicts) { localeDicts = dicts; return () => {} },
      bind() { return (key) => localeDicts.zh?.[key] ?? key },
      getSnapshot() { return { active: 'zh' } },
      subscribe() { return () => {} },
    },
  })

  const panel = registrations.find((entry) => entry.options.name === 'main')
  if (panel === undefined) throw new Error('面板没有注册')
  const t = (key) => localeDicts.zh?.[key] ?? key

  const walk = (node, fn) => {
    if (node === null || node === undefined || node === false) return
    if (Array.isArray(node)) { for (const child of node) walk(child, fn); return }
    fn(node)
    if (typeof node === 'object' && Array.isArray(node.children)) walk(node.children, fn)
  }
  const byClass = (tree, className) => {
    const hits = []
    walk(tree, (node) => {
      const value = node?.props?.className
      if (typeof value === 'string' && value.split(/\s+/).includes(className)) hits.push(node)
    })
    return hits
  }
  const textOf = (node) => {
    const parts = []
    walk(node, (item) => { if (typeof item === 'string') parts.push(item) })
    return parts.join('')
  }

  return {
    t,
    render: () => renderAs(panel.component, { t, locale: 'zh' }),
    /** 挂载 → 等首轮 fetch 落地 → 再取一次树。 */
    async renderSettled(delayMs = 250) {
      renderAs(panel.component, { t, locale: 'zh' })
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      return renderAs(panel.component, { t, locale: 'zh' })
    },
    walk,
    byClass,
    textOf,
  }
}
