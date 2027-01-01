/**
 * 在 CI 里搭一份「真实宿主运行时」，供 Host / Contract 层测试使用。
 *
 * ## 为什么需要它
 *
 * `tests/host/*`、`tests/fault-injection/*` 与 `tests/contract/capability.test.ts`
 * 都把 `runtime/` 当作**真实宿主事实的见证**：宿主版本、包清单、app-boot 的
 * 启动判决。本机这份目录是从桌面版 `app.asar` 解出来的
 * （`scripts/extract-runtime.mjs`），但 GitHub 托管 runner 上没有 DSH 桌面安装，
 * 这些层就只能失败。
 *
 * 修法不是让测试「缺环境就跳过」（那会把「没验证」伪装成通过），而是把宿主
 * **装出来**：`@deepseek-ai/dsh` 与 harness 包都发布在 npm 上。
 *
 * ## 形态（与 extract-runtime 对齐，别改）
 *
 * 测试读的是：
 * - `runtime/dsh/package.json`（真实宿主清单）；
 * - `runtime/cordis/package.json`（`hasRuntime()` 的探针）；
 * - `createRequire('runtime/package.json').resolve('@deepseek-ai/…')`（模块解析）。
 *
 * 所以这里做三件事：把 `@deepseek-ai/dsh` 解到 `runtime/dsh`；在 `runtime/`
 * 根装最小 harness 集合（落在 `runtime/node_modules`）；再为每个
 * `@deepseek-ai/*` 建一个**扁平 junction** `runtime/<name>` → node_modules 里的实体，
 * 让 `hasRuntime()` 与老测试的路径假设都成立。
 *
 * ## 为什么只装最小集合
 *
 * 完整 `@deepseek-ai/dsh` 的 dependencies 里有未发布包（例如
 * `@deepseek-ai/dsh-llm-mock-server@0.3.0-rc.2` 在 registry 上不存在），
 * 直接 `npm install` 会 ETARGET。测试真正 import 的只有 cordis / loader /
 * app-boot 这几个，所以按白名单装；版本尽量取宿主清单里的 range，取不到才用
 * registry 的 latest。
 *
 * ## 用法
 *
 *   node scripts/ci-runtime.mjs                 # 默认 0.4.0-rc.2
 *   DSH_RUNTIME_VERSION=0.2.2-rc.1 node scripts/ci-runtime.mjs
 *
 * 已存在且版本一致的 `runtime/dsh` 会直接复用（本机零副作用）。
 */

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const wanted = process.env.DSH_RUNTIME_VERSION ?? '0.4.0-rc.2'
const runtimeDir = join(repoRoot, 'runtime')
const hostDir = join(runtimeDir, 'dsh')
const manifestPath = join(hostDir, 'package.json')

function readHostManifest() {
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return null
  }
}

const existingHost = readHostManifest()
if (existingHost?.version === wanted && existsSync(join(runtimeDir, 'cordis', 'package.json'))) {
  console.log(`[ci-runtime] runtime/dsh 已是 ${wanted}，复用`)
  process.exit(0)
}

// 只清掉本脚本自己会写的两处：宿主清单 + 根 package.json；node_modules 交给 npm。
rmSync(hostDir, { recursive: true, force: true })
mkdirSync(hostDir, { recursive: true })

const tmpDir = join(repoRoot, '.tmp')
mkdirSync(tmpDir, { recursive: true })

console.log(`[ci-runtime] 拉取 @deepseek-ai/dsh@${wanted} …`)
const packed = spawnSync('npm', ['pack', `@deepseek-ai/dsh@${wanted}`, '--pack-destination', tmpDir, '--silent'], {
  cwd: repoRoot,
  encoding: 'utf8',
  shell: process.platform === 'win32',
})
if (packed.status !== 0) {
  console.error(packed.stderr || packed.stdout)
  process.exit(1)
}
const tgzName = (packed.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop()
const tgzPath = join(tmpDir, tgzName)
if (!tgzName || !existsSync(tgzPath)) {
  console.error(`[ci-runtime] npm pack 未产出 tarball：${tgzName}`)
  process.exit(1)
}

console.log(`[ci-runtime] 解包 ${tgzName} → runtime/dsh`)
const untar = spawnSync('tar', ['-xzf', tgzPath, '-C', hostDir, '--strip-components=1'], { encoding: 'utf8' })
if (untar.status !== 0) {
  console.error(untar.stderr || untar.stdout)
  process.exit(1)
}
rmSync(tgzPath, { force: true })

const host = readHostManifest()
if (!host || host.version !== wanted) {
  console.error(`[ci-runtime] 宿主清单版本不符：期望 ${wanted}，实际 ${host?.version ?? '(缺 package.json)'}`)
  process.exit(1)
}

const deps = host.dependencies ?? {}
const spec = (name, fallback) => `${name}@${deps[name] ?? fallback}`
const packages = [
  spec('@deepseek-ai/cordis', '^4.3.0'),
  spec('@deepseek-ai/cordis-plugin-loader', '^1.3.0'),
  spec('@deepseek-ai/cordis-plugin-include', '^1.3.0'),
  spec('@deepseek-ai/cordis-plugin-timer', '^1.4.0'),
  spec('@deepseek-ai/cordis-plugin-group', '^1.3.0'),
  `@deepseek-ai/dsh-app-boot@${wanted}`,
  spec('@deepseek-ai/schemastery', '^3.21.0'),
  '@deepseek-ai/cosmokit',
]

writeFileSync(
  join(runtimeDir, 'package.json'),
  `${JSON.stringify({ name: 'dsh-runtime-fixture', private: true, description: 'CI-only host runtime for tests' }, null, 2)}\n`,
  'utf8',
)

console.log(`[ci-runtime] 安装最小 harness：${packages.join(' ')}`)
const installed = spawnSync(
  'npm',
  ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', ...packages],
  { cwd: runtimeDir, encoding: 'utf8', shell: process.platform === 'win32' },
)
if (installed.status !== 0) {
  console.error(installed.stderr || installed.stdout)
  process.exit(1)
}

// 扁平 junction：runtime/<name> → runtime/node_modules/@deepseek-ai/<name>。
// Windows 上 junction 不需要管理员；失败时退回复制（体积很小，只有白名单包）。
const scopeDir = join(runtimeDir, 'node_modules', '@deepseek-ai')
let flattened = 0
for (const entry of safeReadDir(scopeDir)) {
  const target = join(scopeDir, entry)
  const link = join(runtimeDir, entry)
  if (existsSync(link)) continue
  try {
    symlinkSync(target, link, 'junction')
  } catch {
    cpSync(target, link, { recursive: true })
  }
  flattened += 1
}

if (!existsSync(join(runtimeDir, 'cordis', 'package.json'))) {
  console.error('[ci-runtime] runtime/cordis/package.json 缺失，hasRuntime() 会判假')
  process.exit(1)
}
console.log(`[ci-runtime] 就绪：@deepseek-ai/dsh@${host.version} + ${flattened} 个扁平包`)

function safeReadDir(path) {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}