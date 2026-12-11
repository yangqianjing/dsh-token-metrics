/**
 * 回归测试：面板不再出现「点个 Star」与「检查更新 / 版本号」入口。
 *
 * 背景：本仓库是与上游脱钩的改造版，headtools 里只允许保留：
 * 自动刷新、刷新、悬浮窗开关。这个测试用真实 client.js + 最小 React 桩
 * 无头渲染面板，并同时检查源码里不再出现上游关联。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'summary.json'), 'utf8'))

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

globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return fixture } })

const stores = new Map()
let currentStore = null
let hookIndex = 0
const sameDeps = (a, b) => {
  if (a === undefined || b === undefined) return false
  if (a.length !== b.length) return false
  return a.every((item, index) => Object.is(item, b[index]))
}
const React = {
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
}
const renderAs = (component, props) => {
  hookIndex = 0
  if (!stores.has(component)) stores.set(component, [])
  currentStore = stores.get(component)
  return component(props)
}

windowStub.__ModuleLoader__ = { load(definition) { globalThis.__loaded = definition } }
runInNewContext(readFileSync(join(root, 'client.js'), 'utf8'), {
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
if (loaded === undefined) {
  console.error('✗ client.js 没有调用 __ModuleLoader__.load')
  process.exit(1)
}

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
if (panel === undefined) {
  console.error('✗ 面板没有注册')
  process.exit(1)
}
const t = (key) => localeDicts.zh?.[key] ?? key
const tree = renderAs(panel.component, { t, locale: 'zh' })

const walk = (node, fn) => {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) { for (const child of node) walk(child, fn); return }
  fn(node)
  if (typeof node === 'object' && Array.isArray(node.children)) walk(node.children, fn)
}
const classes = []
const texts = []
walk(tree, (node) => {
  if (typeof node === 'string') { texts.push(node); return }
  const className = node?.props?.className
  if (typeof className === 'string') classes.push(className)
})

const failures = []
const check = (name, ok, detail) => {
  if (!ok) failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const joinedText = texts.join(' ')
const joinedClasses = classes.join(' ')

check('没有 Star 按钮类名（tu-star）', !joinedClasses.includes('tu-star'))
check('没有版本按钮类名（tu-verbtn / tu-verdot / tu-vercode）',
  !/tu-ver(btn|dot|code|latest|busy)/.test(joinedClasses))
check('文本里没有「点个 Star」', !joinedText.includes('点个 Star'))
check('文本里没有「检查更新」', !joinedText.includes('检查更新'))
check('文本里没有「→ 版本号」升级提示', !/→\s*\d+\.\d+\.\d+/.test(joinedText))

const headTools = classes.find((className) => className.split(/\s+/).includes('tu-headtools'))
check('页头工具区仍存在', headTools !== undefined)

const source = readFileSync(join(root, 'client.js'), 'utf8')
check('client.js 不含 github.com', !/github\.com/i.test(source))
check('client.js 不含「点个 Star」', !source.includes('点个 Star'))
check('client.js 不含 tu-verbtn 选择器', !source.includes('tu-verbtn'))

if (failures.length === 0) {
  console.log('✓ 上游脱钩：面板无 Star / 检查更新 / 版本号，源码无 GitHub 引用，全部通过')
} else {
  for (const failure of failures) console.error(`✗ ${failure}`)
  process.exit(1)
}
