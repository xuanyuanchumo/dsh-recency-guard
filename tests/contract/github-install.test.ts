/**
 * GitHub 源码安装与桌面端热更新契约（cycle-33）。
 *
 * ## 为什么需要它
 *
 * `github:xuanyuanchumo/dsh-recency-guard#<commit>` 拉取的是**源码归档/提交**，
 * 不是 `npm pack` 的预构建产物；仓库 `.gitignore` 又排除了 `dist/`。没有
 * `prepare` 时安装目录能读到 `package.json`，却没有 `dist/index.js`，桌面端
 * 装载阶段直接 `ModuleNotFoundError`（verification §8.12 的真实失败）。
 *
 * 桌面端插件管理器对 Git 副本只承诺 `update: 'git'` + `updateBundle(spec)`：
 * - spec 必须钉到完整 40 位 commit（分支/tag 不能安全回滚，不会被标为可更新）；
 * - 包清单必须声明 semver `version`；
 * - 更新会先移除旧副本再安装新副本，靠 `prepare` 重新构建 `dist/`；
 * - 有 HMR 时由 `reconcileProfile` 热替换，失败则回滚旧版本。
 *
 * 这里把上述前提钉成静态契约；真正跑 pnpm/npm/prepare 与宿主加载的验收见
 * `docs/agents/verification.md` 的 GitHub 安装专项记录。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const projectRoot = join(fileURLToPath(import.meta.url), '..', '..', '..')
const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
  name?: string
  version?: string
  scripts?: Record<string, string>
  files?: string[]
  engines?: Record<string, string>
  peerDependencies?: Record<string, string>
  repository?: { url?: string } | string
}
const buildPath = join(projectRoot, 'scripts', 'build.mjs')
const buildSource = existsSync(buildPath) ? readFileSync(buildPath, 'utf8') : ''
/** 去注释后的可执行文本：避免提示文案里的「npm install」被误判成递归安装。 */
const buildCode = buildSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const readme = readFileSync(join(projectRoot, 'README.md'), 'utf8')
const manifest = JSON.parse(readFileSync(join(projectRoot, 'dsh-plugin.json'), 'utf8')) as {
  version?: string
  compat?: { hosts?: string[] }
}
const gitignore = readFileSync(join(projectRoot, '.gitignore'), 'utf8')

console.log('== GitHub 源码安装：prepare 链 ==')
{
  check('scripts.prepare 存在', typeof pkg.scripts?.prepare === 'string', pkg.scripts?.prepare)
  check(
    'prepare 与 build 共用同一构建入口（prepare 静默，避免 npm pack --json/--silent 输出被污染）',
    pkg.scripts?.prepare === 'node scripts/build.mjs --quiet' && pkg.scripts?.build === 'node scripts/build.mjs',
    { prepare: pkg.scripts?.prepare, build: pkg.scripts?.build },
  )
  check(
    '构建脚本支持 --quiet：info 日志静音、错误仍走 stderr',
    buildSource.includes("process.argv.includes('--quiet')") && buildSource.includes("quiet ? 'error' : 'info'") && buildSource.includes('if (!quiet) console.log('),
  )
  check('scripts/build.mjs 存在', existsSync(buildPath))
  check('构建脚本覆盖宿主与客户端两个入口', buildSource.includes("'src/index.ts'") && buildSource.includes("'src/client/entry.ts'"), {
    host: buildSource.includes("'src/index.ts'"),
    client: buildSource.includes("'src/client/entry.ts'"),
  })
  check(
    '构建脚本不依赖子进程递归安装（无 child_process / spawn / exec）',
    !buildSource.includes('child_process') && !/\b(?:spawn|exec|execSync|execFile)\s*\(/.test(buildCode) && !buildSource.includes('npm_lifecycle_event'),
  )
  check('构建脚本不依赖 tsx / tsc（准备阶段只跑 esbuild）', !/\b(tsx|tsc)\b/.test(buildCode))
  check('构建脚本用自身位置定位包根（Git 临时检出 cwd 无关）', buildSource.includes('import.meta.url') && buildSource.includes('process.chdir(root)'))
  check('缺失 esbuild 时给出可操作错误提示', buildSource.includes('无法加载 esbuild'))
  check(
    '构建脚本把宿主构建产物写入 dist/index.js 与 dist/client.js',
    buildSource.includes("outfile: 'dist/index.js'") && buildSource.includes("writeFile('dist/client.js'"),
  )
  check('package files 白名单包含 dist（npm pack / Git prepare 后打包一致）', Array.isArray(pkg.files) && pkg.files.includes('dist'), pkg.files)
  check('.gitignore 仍排除 dist（必须靠 prepare 现场构建，不能依赖入库产物）', /^dist\/?$/m.test(gitignore))
}

console.log('\n== GitHub 安装说明与仓库身份 ==')
{
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? '')
  check('package.repository 指向 dsh-recency-guard 仓库', repoUrl.includes('xuanyuanchumo/dsh-recency-guard'), repoUrl)
  check('README 给出钉完整 commit 的 GitHub spec', readme.includes('github:xuanyuanchumo/dsh-recency-guard#<commit>'))
  check('README 说明 pnpm allowBuilds 授权', readme.includes('allowBuilds'))
  check('README 说明 prepare 构建链', readme.includes('prepare'))
  check('README 说明 Git 安装副本的热更新边界', readme.includes('热更新') && readme.includes('updateBundle'))
}

console.log('\n== 宿主版本不设上界（继续开放） ==')
{
  const enginesDsh = pkg.engines?.dsh ?? ''
  check('engines.dsh 非空且无上界', enginesDsh.trim() !== '' && !enginesDsh.includes('<') && !enginesDsh.includes('||'), enginesDsh)
  check('compat.hosts 与 engines.dsh 同值', manifest.compat?.hosts?.length === 1 && manifest.compat.hosts[0] === enginesDsh, manifest.compat?.hosts)
  const dshPeers = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
  check(
    '所有 @deepseek-ai/dsh-* peer 不设上界',
    dshPeers.length > 0 && dshPeers.every(([, range]) => !range.includes('<') && !range.includes('||')),
    Object.fromEntries(dshPeers),
  )
  check('版本号是合法 semver（listBundles 判定 Git 副本可更新的前提）', /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ''), pkg.version)
  check('dsh-plugin.json 版本与 package.json 同值', manifest.version === pkg.version, {
    manifest: manifest.version,
    package: pkg.version,
  })
}

console.log('\n== CI 打包/发布与 prepare 兼容 ==')
{
  const workflows = ['ci.yml', 'release.yml'].map((name) => ({
    name,
    text: readFileSync(join(projectRoot, '.github', 'workflows', name), 'utf8'),
  }))
  // 只匹配真正执行的命令行（行首 / 赋值 / 括号后直接接 npm pack|publish），
  // 避免把注释或 Write-Error 文案里的「npm pack」算进去。
  const commandLines = (pattern: RegExp) =>
    workflows.flatMap(({ name, text }) =>
      text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => pattern.test(line))
        .map((line) => ({ name, line })),
    )
  const packLines = commandLines(/(?:^|[=(])\s*npm pack\b/)
  const publishLines = commandLines(/(?:^|[=(])\s*npm publish\b/)
  check(
    '工作流所有 npm pack 都带 --ignore-scripts（prepare 不污染 --json/--silent 输出）',
    packLines.length >= 3 && packLines.every(({ line }) => line.includes('--ignore-scripts')),
    packLines,
  )
  check(
    '工作流所有 npm publish 都带 --ignore-scripts（构建已在前置步骤完成，避免重复构建）',
    publishLines.length >= 2 && publishLines.every(({ line }) => line.includes('--ignore-scripts')),
    publishLines,
  )
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`)
if (failures > 0) process.exit(1)