/**
 * 发布前的一致性门（CI 与本地共用）。
 *
 * ## 为什么需要它
 *
 * 版本号在本仓库有 **五个** 落点：`package.json`、`package-lock.json`（根节点与
 * `packages[""]`）、`dsh-plugin.json`、`CHANGELOG.md`、README 的兼容表。历史上
 * 已经出现过「包是 0.20.3、lock 还是旧兼容门」这种漂移（TD-28），也出现过
 * 「README 说 0.20.0、代码是 0.20.3」。发布一个版本时任何一处不一致，都会让
 * 市场/审计工具读到互相矛盾的声明。
 *
 * 本脚本把这些落点折成一条可执行断言，CI 每次跑，发布时再带 `--tag` 跑一次：
 * - 版本五处同值；
 * - `engines.dsh` 仍是开放下限（不出现 `<` / `||`）；
 * - `dsh-plugin.json` 的 `compat.hosts` / `x-host-compat.floor` 与 `engines.dsh` 同源；
 * - README 兼容表的 dsh 范围与 `engines.dsh` 同值；
 * - CHANGELOG 有对应版本小节（发布说明从这里取）。
 *
 * ## 用法
 *
 *   node scripts/release-check.mjs
 *   node scripts/release-check.mjs --tag v0.20.3 --require-dist
 *   node scripts/release-check.mjs --tag v0.20.3 --notes .tmp/release-notes.md
 *
 * 只依赖 Node 内置模块：CI 的 publish 步骤要能在 `npm ci` 之前/之后都跑。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const tagIndex = argv.indexOf('--tag')
const tag = tagIndex >= 0 ? argv[tagIndex + 1] : null
const notesIndex = argv.indexOf('--notes')
const notesPath = notesIndex >= 0 ? argv[notesIndex + 1] : null
const requireDist = argv.includes('--require-dist')

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`  PASS  ${name}`)
  } else {
    failures += 1
    console.log(`  FAIL  ${name}${detail === undefined ? '' : `\n        ${JSON.stringify(detail)}`}`)
  }
}

function readJson(relative) {
  const path = join(repoRoot, relative)
  return JSON.parse(readFileSync(path, 'utf8'))
}

const pkg = readJson('package.json')
const manifest = readJson('dsh-plugin.json')
const lock = readJson('package-lock.json')
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8')
const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8')

console.log(`== 版本五处同值（${pkg.name}@${pkg.version}） ==`)
{
  const lockRoot = lock.packages?.[''] ?? {}
  check('package.json 有 name/version', typeof pkg.name === 'string' && typeof pkg.version === 'string', {
    name: pkg.name,
    version: pkg.version,
  })
  check('dsh-plugin.json.version 与 package 同值', manifest.version === pkg.version, {
    manifest: manifest.version,
    package: pkg.version,
  })
  check('package-lock.version 与 package 同值', lock.version === pkg.version, {
    lock: lock.version,
    package: pkg.version,
  })
  check('package-lock.packages[""].version 与 package 同值', lockRoot.version === pkg.version, {
    lockRoot: lockRoot.version,
    package: pkg.version,
  })
  check(
    'CHANGELOG 有该版本小节',
    changelog.includes(`## [${pkg.version}]`),
    `## [${pkg.version}]`,
  )
}

console.log('\n== 宿主兼容声明：开放下限且三处同源 ==')
{
  const range = pkg.engines?.dsh ?? ''
  check('engines.dsh 非空', range.trim() !== '', range)
  check('engines.dsh 不含上界/或分支', !range.includes('<') && !range.includes('||'), range)

  const hosts = manifest.compat?.hosts
  check('dsh-plugin.json.compat.hosts 是单元素数组', Array.isArray(hosts) && hosts.length === 1, hosts)
  check('compat.hosts[0] 与 engines.dsh 同值', hosts?.[0] === range, { hosts: hosts?.[0], engines: range })

  const floor = manifest['x-host-compat']?.floor
  const fromRange = range.replace(/^>=/, '')
  check('x-host-compat.floor 与 engines.dsh 下限同值', floor === fromRange, { floor, fromRange })

  const readmeRow = readme.match(/\| dsh 宿主 \| `([^`]+)`/)?.[1]
  check('README 兼容表与 engines.dsh 同值', readmeRow === range, { readme: readmeRow, engines: range })
}

console.log('\n== 发布物形态 ==')
{
  const files = Array.isArray(pkg.files) ? pkg.files : []
  check(
    'package.json.files 含 dist / kb / skills / dsh-plugin.json / README.md',
    ['dist', 'kb', 'skills', 'dsh-plugin.json', 'README.md'].every((f) => files.includes(f)),
    files,
  )
  check('main 指向 dist/index.js', pkg.main === 'dist/index.js', pkg.main)
  check('.npmrc 不含明文 token（只允许 ${ENV} 引用）', readNpmrcHasNoLiteralToken(), 'npmrc')

  if (requireDist) {
    check('dist/index.js 存在（先 build）', existsSync(join(repoRoot, 'dist', 'index.js')))
    check('dist/client.js 存在（先 build）', existsSync(join(repoRoot, 'dist', 'client.js')))
  }
}

console.log('\n== GitHub 源码安装（prepare） ==')
{
  check(
    'package.json.scripts.prepare 指向静默构建脚本（npm pack/publish 输出不被构建日志污染）',
    pkg.scripts?.prepare === 'node scripts/build.mjs --quiet',
    pkg.scripts?.prepare,
  )
  check('scripts/build.mjs 存在', existsSync(join(repoRoot, 'scripts', 'build.mjs')))
  check('README 记录 GitHub 钉 commit 安装', readme.includes('github:xuanyuanchumo/dsh-recency-guard#<commit>'))
  check('README 记录 pnpm allowBuilds 授权', readme.includes('allowBuilds'))
  const dshPeers = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
  check(
    'DSH peer 声明不设宿主版本上界',
    dshPeers.length > 0 && dshPeers.every(([, range]) => typeof range === 'string' && !range.includes('<') && !range.includes('||')),
    Object.fromEntries(dshPeers),
  )
}

if (tag !== null) {
  console.log(`\n== 发布 tag（${tag}） ==`)
  const tagVersion = tag.startsWith('v') ? tag.slice(1) : tag
  check('tag 以 v 开头', tag.startsWith('v'), tag)
  check('tag 版本与 package.version 同值', tagVersion === pkg.version, { tag: tagVersion, package: pkg.version })
}

if (notesPath !== null) {
  const section = extractChangelogSection(pkg.version)
  check('能从 CHANGELOG 抽出该版本正文', section.length > 0)
  if (section.length > 0) {
    writeFileSync(notesPath, section, 'utf8')
    console.log(`  NOTE  发布说明已写入 ${notesPath}（${section.length} 字符）`)
  }
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`)
if (failures > 0) process.exit(1)

/** `.npmrc` 里的 `_authToken` 只允许 `${ENV}` 引用，不允许 36+ 字符的明文。 */
function readNpmrcHasNoLiteralToken() {
  const path = join(repoRoot, '.npmrc')
  if (!existsSync(path)) return true
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /_authToken\s*=/.test(line) && !/^\s*#/.test(line))
    .every((line) => /\$\{[A-Z0-9_]+\}/.test(line))
}

/** 取 `## [version]` 到下一个 `## [` 之间的正文（不含标题行）。 */
function extractChangelogSection(version) {
  const lines = changelog.split(/\r?\n/)
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`))
  if (start < 0) return ''
  const body = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^## \[/.test(lines[i])) break
    body.push(lines[i])
  }
  return `${body.join('\n').trim()}\n`
}