/**
 * 回归测试：面板不再出现「点个 Star」与「检查更新 / 版本号」入口。
 *
 * 背景：本仓库是与上游脱钩的改造版，headtools 里只允许保留：
 * 自动刷新、刷新、悬浮窗开关。这个测试用真实 client.js 无头渲染面板，
 * 并同时检查源码里不再出现上游关联。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bootPanel } from './harness.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'summary.json'), 'utf8'))

const panel = bootPanel({ clientPath: join(root, 'client.js'), fixture })
const tree = await panel.renderSettled()

const classes = []
const texts = []
panel.walk(tree, (node) => {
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
