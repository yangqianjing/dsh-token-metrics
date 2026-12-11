/**
 * 回归测试：DSH 里新增、但还没有任何调用的供应商/模型要立刻可见。
 *
 * 场景：用户在 DSH 的「模型」页加了一家供应商（还没发过请求）。
 *   - 模型筛选下拉里要出现这家供应商和它的模型，并标注「未使用」
 *   - 定价面板里要出现这些模型（未定价 / 通用价），方便提前补价
 *
 * fixture 里用 `demo` 供应商模拟 Host 的 providerCatalog 输出。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootPanel } from './harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'summary.json'), 'utf8'))

// 模拟 Host：DSH 里已配置 demo 供应商与两个模型，但没有任何调用记录
fixture.providerNames = { ...(fixture.providerNames ?? {}), demo: '演示供应商' }
fixture.providerCatalog = [
  ...(Array.isArray(fixture.providerCatalog) ? fixture.providerCatalog : []),
  {
    route: 'demo',
    name: '演示供应商',
    models: [
      { id: 'demo-model', name: 'demo-model' },
      { id: 'demo-pro', name: 'demo-pro' },
    ],
  },
]
fixture.cost = fixture.cost ?? {}
fixture.cost.unpriced = [
  ...(Array.isArray(fixture.cost.unpriced) ? fixture.cost.unpriced : []),
  { model: 'demo/demo-model', provider: 'demo', modelName: 'demo-model', tokens: 0, unused: true },
]
fixture.cost.sharedPrice = [
  ...(Array.isArray(fixture.cost.sharedPrice) ? fixture.cost.sharedPrice : []),
  { model: 'demo/demo-pro', provider: 'demo', modelName: 'demo-pro', tokens: 0, unused: true },
]

const panel = bootPanel({ clientPath: join(root, 'client.js'), fixture })
const failures = []
const check = (name, ok, detail) => {
  if (!ok) failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

let tree = await panel.renderSettled()

// —— 1. 模型筛选下拉 ——
const dropbtn = panel.byClass(tree, 'tu-dropbtn')[0]
check('存在模型筛选按钮', dropbtn !== undefined)
check('存在定价入口', panel.byClass(tree, 'tu-pricing-toggle')[0] !== undefined)

const toggleBefore = panel.textOf(panel.byClass(tree, 'tu-pricing-toggle')[0])
check('定价入口把新增未定价模型计入数量',
  toggleBefore.includes(`未定价 ${fixture.cost.unpriced.length}`), toggleBefore)

dropbtn.props.onClick()
tree = panel.render()
const menuText = panel.textOf(tree)
const subItems = panel.byClass(tree, 'tu-dropitem-sub')
const demoItems = subItems.filter((node) => String(node.props?.title ?? '').startsWith('demo/'))
check('下拉里出现新供应商的显示名', menuText.includes('演示供应商'))
check('下拉里出现新供应商的两个模型', demoItems.length === 2, `实际 ${demoItems.length}`)
check('未使用的模型标注「未使用」', menuText.includes('未使用'))
check('未使用的模型不显示成 0',
  demoItems.every((node) => !panel.textOf(node).endsWith('0')))

// —— 2. 定价面板 ——
panel.byClass(tree, 'tu-pricing-toggle')[0].props.onClick()
tree = panel.render()
const panelText = panel.textOf(tree)
check('定价面板出现「演示供应商/demo-model」（未定价）', panelText.includes('演示供应商/demo-model'))
check('定价面板出现「演示供应商/demo-pro」（通用价）', panelText.includes('演示供应商/demo-pro'))

if (failures.length === 0) {
  console.log('✓ 新增供应商识别：筛选下拉 + 定价面板均包含无用量供应商，全部通过')
} else {
  for (const failure of failures) console.error(`✗ ${failure}`)
  process.exit(1)
}
