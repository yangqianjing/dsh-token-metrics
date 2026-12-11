/**
 * 发布前的一致性检查（无依赖，CI 与本地共用）。
 *
 * 校验发布出去的包确实能装、能跑，并且不再带上上游关联：
 *   1. package.json 的 name / version / exports / files 与实际文件一致
 *   2. locale JSON 可解析、cordis.patch.yml 的插件行 name 与包名一致
 *   3. 已删除的自更新代码没有偷偷回来（src/updater.js、/version、/update/*）
 *   4. client.js 不再引用 GitHub 仓库或 Star / 版本按钮
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const check = (name, ok, detail) => {
  if (!ok) failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
check('包名带作用域', manifest.name === '@yangqianjing/dsh-token-metrics', manifest.name)
check('版本号是合法 semver', /^\d+\.\d+\.\d+$/.test(String(manifest.version)), manifest.version)

const exists = (relative) => existsSync(join(root, relative))
for (const [key, target] of Object.entries(manifest.exports ?? {})) {
  const path = target.replace(/^\.\//, '')
  if (path.includes('*')) {
    const dir = path.slice(0, path.lastIndexOf('/'))
    check(`exports ${key} 目录存在`, exists(dir), dir)
  } else {
    check(`exports ${key} 指向的文件存在`, exists(path), path)
  }
}

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  // .git 与依赖目录不算发布内容，否则计数会失真
  if (name === '.git' || name === 'node_modules') return []
  const full = join(dir, name)
  return statSync(full).isDirectory() ? walk(full) : [full]
})
for (const entry of manifest.files ?? []) {
  if (entry.includes('*')) continue
  check(`files 条目存在：${entry}`, exists(entry), entry)
}

for (const locale of readdirSync(join(root, 'locale'))) {
  if (!locale.endsWith('.json')) continue
  const parsed = JSON.parse(readFileSync(join(root, 'locale', locale), 'utf8'))
  check(`locale/${locale} 有 meta.title`, typeof parsed?.meta?.title === 'string' && parsed.meta.title !== '')
  check(`locale/${locale} 有 meta.description`, typeof parsed?.meta?.description === 'string' && parsed.meta.description !== '')
}

const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
check('cordis.patch.yml 使用带作用域的包名', patch.includes(`'${manifest.name}'`), manifest.name)
check('cordis.patch.yml 有插件行 id', /- id:\s*token-metrics/.test(patch))

check('src/updater.js 已移除', !exists('src/updater.js'))
const index = readFileSync(join(root, 'index.js'), 'utf8')
check('index.js 不引用 updater', !/from '\.\/src\/updater\.js'/.test(index))
check('index.js 不再暴露 /version', !index.includes("'/api/dsh-token-metrics/version'"))
check('index.js 不再暴露 /update/check', !index.includes("'/api/dsh-token-metrics/update/check'"))
check('index.js 不再暴露 /update/apply', !index.includes("'/api/dsh-token-metrics/update/apply'"))
check('index.js 读取 DSH 已配置供应商目录', index.includes('dshProviderCatalog'))

const client = readFileSync(join(root, 'client.js'), 'utf8')
check('client.js 不含 github.com', !/github\.com/i.test(client))
check('client.js 不含「点个 Star」', !client.includes('点个 Star'))
check('client.js 不含版本按钮样式 tu-verbtn', !client.includes('tu-verbtn'))
check('client.js 不再轮询版本路由', !client.includes('/api/dsh-token-metrics/version'))
check('client.js 合并 DSH 供应商目录', client.includes('providerCatalog'))
check('client.js 标注未使用模型', client.includes('filter.unused'))

const readme = readFileSync(join(root, 'README.md'), 'utf8')
check('README 写明从本仓库安装', readme.includes('github:yangqianjing/dsh-token-metrics'))
check('README 保留 MIT 许可说明', readme.includes('MIT'))

if (failures.length > 0) {
  for (const failure of failures) console.error(`✗ ${failure}`)
  process.exit(1)
}
console.log(`✓ 发布检查通过：${manifest.name}@${manifest.version}（${walk(root).length} 个文件）`)
