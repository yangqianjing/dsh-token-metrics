/**
 * 本地改造 → 本仓库 → GitHub 的同步脚本。
 *
 * 工作方式：DSH 实际运行的是 profile 里的插件副本（改完立刻生效，热重载即可），
 * 本仓库只保存可发布的代码与文档。每次改完本地副本后运行：
 *
 *   node scripts/sync-from-profile.mjs --message "fix: 修正 xx"
 *   node scripts/sync-from-profile.mjs --bump patch --tag --message "feat: xx"
 *
 * 脚本会：
 *   1. 把运行副本里的代码文件镜像到仓库（index.js / client.js / src / locale /
 *      docs / icon.svg），并保留仓库自己的 package.json、README、CHANGELOG
 *   2. 把 cordis.patch.yml 的插件行 name 改成仓库包名（作用域包名）
 *   3. 跑一次发布检查（scripts/check-manifest.mjs），失败就不提交
 *   4. git add/commit，可选 bump 版本、打 tag，最后 push 到 origin/main
 *
 * 选项：
 *   --source <dir>   运行副本目录（默认 profile 里的 dsh-token-metrics）
 *   --message <msg>  git 提交信息（默认按时间生成）
 *   --bump <kind>    提交前升版本：patch | minor | major
 *   --tag            版本变化后创建并推送 v<version> 标签
 *   --no-push        只提交，不推送
 *   --dry-run        只打印将要同步的文件
 */
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultSource = 'C:/Users/29322/.dsh/profiles/desktop/node_modules/dsh-token-metrics'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : (args[index + 1] ?? fallback)
}
const flag = (name) => args.includes(name)

const source = resolve(option('--source', process.env.TOKEN_METRICS_SRC ?? defaultSource))
const dryRun = flag('--dry-run')
const noPush = flag('--no-push')
const bump = option('--bump', '')
const tag = flag('--tag')

if (!existsSync(join(source, 'index.js')) || !existsSync(join(source, 'package.json'))) {
  console.error(`✗ 找不到运行副本：${source}`)
  process.exit(1)
}

/** 需要镜像的代码文件（package.json / README / CHANGELOG 由仓库自己维护）。 */
const MIRROR = ['index.js', 'client.js', 'icon.svg', 'src', 'locale', 'docs']

const git = (argv) => execFileSync('git', argv, { cwd: repo, stdio: 'inherit' })
const gitOutput = (argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8' }).trim()

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')

const repoManifestPath = join(repo, 'package.json')
const nextManifest = readJson(repoManifestPath)
const previousVersion = nextManifest.version

const bumpVersion = (kind) => {
  const [major, minor, patch] = previousVersion.split('.').map((part) => Number(part) || 0)
  if (kind === 'major') return `${major + 1}.0.0`
  if (kind === 'minor') return `${major}.${minor + 1}.0`
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`
  throw new Error(`未知的 --bump 值：${kind}（应为 patch / minor / major）`)
}

if (bump !== '') nextManifest.version = bumpVersion(bump)

// —— 1. 镜像代码文件 ——
const changed = []
for (const entry of MIRROR) {
  const from = join(source, entry)
  const to = join(repo, entry)
  if (!existsSync(from)) {
    console.error(`✗ 运行副本缺少 ${entry}`)
    process.exit(1)
  }
  const isDirectory = statSync(from).isDirectory()
  if (isDirectory) rmSync(to, { recursive: true, force: true })
  if (!dryRun) {
    if (isDirectory) cpSync(from, to, { recursive: true })
    else cpSync(from, to)
  }
  changed.push(entry)
}

// —— 2. cordis.patch.yml：插件行 name 必须是仓库包名 ——
const patchSource = readFileSync(join(source, 'cordis.patch.yml'), 'utf8')
const patched = patchSource.replace(
  /(- id:\s*token-metrics\s*\r?\n\s*name:\s*)('[^']*'|\S+)/,
  `$1'${nextManifest.name}'`,
)
if (patched === patchSource && !patchSource.includes(`'${nextManifest.name}'`)) {
  console.error('✗ cordis.patch.yml 里没有找到可替换的插件行 name')
  process.exit(1)
}
if (!dryRun) writeFileSync(join(repo, 'cordis.patch.yml'), patched, 'utf8')
changed.push('cordis.patch.yml')

// —— 3. 版本号 ——
if (nextManifest.version !== previousVersion) {
  if (!dryRun) writeJson(repoManifestPath, nextManifest)
  changed.push(`package.json (${previousVersion} -> ${nextManifest.version})`)
}

// —— 4. 发布检查 ——
if (!dryRun) {
  execFileSync(process.execPath, [join(repo, 'scripts', 'check-manifest.mjs')], { cwd: repo, stdio: 'inherit' })
}

console.log(`\n同步来源：${source}`)
console.log(`镜像文件：${changed.join(', ')}`)

const status = dryRun ? '' : gitOutput(['status', '--porcelain'])
if (dryRun || status === '') {
  console.log(dryRun ? '\n[dry-run] 未写入、未提交。' : '\n没有需要提交的改动。')
  process.exit(0)
}

// —— 5. 提交并推送 ——
const now = new Date()
const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
const message = option('--message', `chore: 同步本地改造 ${stamp}`)
git(['add', '-A'])
git(['commit', '-m', message])
console.log(`\n已提交：${message}`)

let nextTag = ''
if (tag) {
  nextTag = `v${nextManifest.version}`
  const existing = gitOutput(['tag', '--list', nextTag])
  if (existing === '') {
    git(['tag', '-a', nextTag, '-m', `${nextManifest.name} ${nextTag}`])
    console.log(`已创建标签：${nextTag}`)
  } else {
    console.log(`标签已存在：${nextTag}`)
    nextTag = ''
  }
}

if (!noPush) {
  if (gitOutput(['remote']).split(/\s+/).includes('origin')) {
    git(['push', 'origin', 'HEAD:main'])
    if (nextTag !== '') git(['push', 'origin', nextTag])
    console.log('\n已推送到 origin/main')
  } else {
    console.log('\n未配置 origin，跳过推送。')
  }
}

console.log(`当前发布版本：${nextManifest.name}@${nextManifest.version}`)
console.log(`从 GitHub 安装：plugin_manager install_bundle github:yangqianjing/dsh-token-metrics${nextTag === '' ? '' : `#${nextTag}`}`)
