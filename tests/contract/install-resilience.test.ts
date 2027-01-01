/**
 * 「安装不崩」契约 —— 可选 peer 不得用静态 import（v0.13 P0）。
 *
 * ## 这是真机缺陷，不是假想
 *
 * 沙箱实测（`sb-rg-c11`，只装插件本身、宿主未暴露可选 peer）：
 *
 * ```
 * Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/schemastery'
 *   imported from .../dist/index.js
 * Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-tools'
 *   imported from .../dist/index.js
 * ```
 *
 * 后果不是「功能降级」，而是**整个插件加载失败**。对守护插件尤其致命：
 * 它恰恰要在"宿主环境不完整"时还能加载，否则连"我降级了"都报告不出来。
 *
 * ## 这条门测什么
 *
 * 1. **结构门**：`package.json` 里标了 `optional: true` 的 peer，绝不能在
 *    产物里被静态 import（产物是可解析事实，源码写法会变、产物不会骗人）。
 * 2. **行为门**：在「可选 peer 全部不可解析」的模块上下文里加载产物，
 *    必须成功且四件套齐全。
 * 3. **降级诚实**：Config 降级为纯对象时仍是可枚举的（字段齐全），
 *    不是空对象 —— 否则宿主设置页会显示空表单而无从解释。
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { copyFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { satisfies } from 'semver'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const projectRoot = join(fileURLToPath(import.meta.url), '..', '..', '..')
const pkgPath = join(projectRoot, 'package.json')
const lockPath = join(projectRoot, 'package-lock.json')
const distPath = join(projectRoot, 'dist', 'index.js')

/** 顶层静态 import 的包名（排除 node: 内置模块）。 */
function staticImportsOf(source: string): string[] {
  const out = new Set<string>()
  const re = /^import\s[^;]*?from\s+["']([^"']+)["']/gm
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) {
    const spec = match[1] as string
    if (!spec.startsWith('node:')) out.add(spec)
  }
  return [...out]
}

async function main() {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    engines?: Record<string, string>
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
    dependencies?: Record<string, string>
  }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    packages?: Record<string, { engines?: Record<string, string>; peerDependencies?: Record<string, string> }>
  }
  const source = readFileSync(distPath, 'utf8')

  console.log('\n== 结构门：package-lock 根声明与 package.json 同步 ==')
  {
    // 这条门是 cycle-26 真机缺陷的回归：package.json 已放宽到
    // `engines.dsh >=0.2.1-rc.5`，package-lock 根部却仍留着旧的
    // `<0.3.0-0` 三段上界；源码 / file: 安装读 lock 时会被自己的旧门挡住。
    const lockRoot = (lock.packages?.[''] ?? {}) as {
      engines?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    check('lock 根部存在（防止本条空转）', lock.packages?.[''] !== undefined)
    check('lock engines.dsh 与 package.json 同值', lockRoot.engines?.dsh === pkg.engines?.dsh, {
      package: pkg.engines?.dsh,
      lock: lockRoot.engines?.dsh,
    })
    const peers = Object.keys(pkg.peerDependencies ?? {})
    const mismatched = peers.filter(
      (name) => lockRoot.peerDependencies?.[name] !== pkg.peerDependencies?.[name],
    )
    check('lock 的每个 peer 范围都与 package.json 同值', mismatched.length === 0, {
      peers,
      mismatched,
      lockPeers: lockRoot.peerDependencies,
    })
  }

  console.log('\n== 结构门：宿主兼容声明无上界且能被当前宿主满足 ==')
  {
    const range = pkg.engines?.dsh ?? ''
    check('engines.dsh 是非空范围（防止本条空转）', range.trim() !== '', range)
    // 不设宿主上界是产品承诺：`<` / `||` 都是把未来版本提前拒绝。
    check('engines.dsh 不写上界/或分支', !range.includes('<') && !range.includes('||'), range)
    // 宿主 app-boot 用 semver.satisfies(..., {includePrerelease:true}) 判定；
    // 这里用同一语义证明当前两代 rc 宿主都在开放下限内（rc.2 是 cycle-29 实测版本）。
    for (const host of ['0.3.0-rc.1', '0.3.0-rc.2', '0.4.0-rc.2']) {
      check(`当前宿主 ${host} 满足开放下限`, satisfies(host, range, { includePrerelease: true }), range)
    }
    const readme = readFileSync(join(projectRoot, 'README.md'), 'utf8')
    const readmeRow = readme.match(/\| dsh 宿主 \| `([^`]+)`/)?.[1]
    check('README 兼容表的 dsh 范围与 engines.dsh 同值', readmeRow === range, { readme: readmeRow, package: range })
  }

  console.log('\n== 结构门：optional peer 不得静态 import ==')
  {
    const optionalPeers = Object.keys(pkg.peerDependencies ?? {}).filter(
      (name) => pkg.peerDependenciesMeta?.[name]?.optional === true,
    )
    check('确实声明了 optional peer（防止本条空转）', optionalPeers.length > 0, optionalPeers)
    const staticImports = staticImportsOf(source)
    const violations = optionalPeers.filter((name) => staticImports.includes(name))
    check('没有 optional peer 被静态 import', violations.length === 0, { optionalPeers, violations, staticImports })
  }

  console.log('\n== 结构门：真实 dependency 允许静态 import ==')
  {
    const deps = Object.keys(pkg.dependencies ?? {})
    const staticImports = staticImportsOf(source)
    const used = deps.filter((name) => staticImports.includes(name))
    // atomic-write 是真实依赖（会随 npm install 装上），静态 import 是安全的。
    check('静态 import 的外部包都在 dependencies 里', staticImports.every((name) => deps.includes(name)), {
      staticImports,
      deps,
      used,
    })
  }

  console.log('\n== 行为门：极简 profile 里能加载 ==')
  {
    // 用沙箱 profile 的解析上下文（它**没有** schemastery / dsh-tools）。
    const sandboxPkg = join('C:', 'Users', '86156', '.dsh', 'profiles', 'sb-rg-c11', 'package.json')
    let resolvedPath: string | null = null
    try {
      const req = createRequire(sandboxPkg)
      resolvedPath = req.resolve('dsh-recency-guard')
    } catch {
      resolvedPath = null
    }
    if (resolvedPath === null) {
      // 沙箱不存在时不伪装通过：明确记账为「未验证」，并断言本地产物本身可加载。
      console.log('  NOTE  沙箱 sb-rg-c11 不可用，退化为本地产物加载断言（不当作通过沙箱门）')
      const mod = (await import(pathToFileURL(distPath).href)) as Record<string, unknown>
      check('本地产物四件套齐全', typeof mod.name === 'string' && typeof mod.apply === 'function' && mod.Config !== undefined)
    } else {
      const mod = (await import(pathToFileURL(resolvedPath).href)) as Record<string, unknown>
      check('沙箱产物可加载（缺可选 peer 也不崩）', typeof mod.apply === 'function')
      check('name 正确', mod.name === 'dsh-recency-guard', mod.name)
      check('inject 是数组', Array.isArray(mod.inject), mod.inject)
      check('Config 存在', mod.Config !== undefined && mod.Config !== null)
    }
  }

  console.log('\n== 降级诚实：Config 两种形态都要覆盖全部字段 ==')
  {
    const mod = (await import(pathToFileURL(distPath).href)) as { Config?: Record<string, unknown> }
    const config = mod.Config as Record<string, unknown> | undefined
    // schemastery 的 schema 是**可调用的构造器**（typeof === 'function'），
    // 纯对象降级才是 typeof === 'object'。两种都必须被接受。
    check('Config 存在且可被宿主消费（对象或可调用构造器）', config !== undefined && config !== null && (typeof config === 'object' || typeof config === 'function'), typeof config)
    // 两种形态（都是合法事实，检测它属于哪一种而不是假设一种）：
    // - schemastery 对象：字段在 `dict` 下，另有 type/meta（宿主能渲染表单）
    // - 纯对象降级：字段直接在顶层，每个是 {type, default, description}
    const dict = config?.dict as Record<string, unknown> | undefined
    const isSchemastery = dict !== undefined && typeof dict === 'object'
    const keys = isSchemastery ? Object.keys(dict) : Object.keys(config ?? {})
    console.log(`  NOTE  Config 形态：${isSchemastery ? 'schemastery（字段在 dict）' : '纯对象降级（字段在顶层）'}`)
    const expected = ['enabled', 'includeExperimental', 'maxAutoDisable', 'autoRestore', 'confirmRounds', 'versionedBackups', 'backupRetain', 'backupRoot']
    check('覆盖全部 8 个配置字段（两种形态都要）', expected.every((f) => keys.includes(f)), keys)
    if (!isSchemastery) {
      // 降级形态必须自带默认值，否则宿主拿不到可用配置。
      const sample = config?.enabled as { default?: unknown } | undefined
      check('降级形态字段带 defaultValue', sample?.default === true, sample)
    }
    // v0.20.3：Cordis 0.3 的 resolveConfig 无条件读 `Config["~standard"].validate`。
    // 两种形态都必须实现标准 schema；否则宿主启动时 TypeError（c25 真机缺陷）。
    const std = config?.['~standard'] as { validate?: unknown } | undefined
    check('Config 实现 standard-schema 协议（~standard.validate 可调用）', typeof std?.validate === 'function', typeof std?.validate)
  }

  console.log('\n== 无 schemastery 降级：标准 schema 仍可被 Cordis 消费 ==')
  {
    // 把产物复制到没有 node_modules 的临时目录，强制 `import('@deepseek-ai/schemastery')`
    // 失败，走 fallback 分支 —— 这是 c25 缺陷的**最小复现环境**。
    const tempDir = await mkdtemp(join(tmpdir(), 'rg-noschema-'))
    try {
      await copyFile(distPath, join(tempDir, 'index.js'))
      // 临时目录没有 package.json 时 Node 会把 .js 当 CJS，TLA 无法解析。
      await writeFile(join(tempDir, 'package.json'), '{"type":"module"}')
      // atomic-write 是真实 dependency（会随安装落盘），复制它；它的 peer
      // `dsh-error`（0.3.0-rc.2 起）同样要复制，否则模拟环境里连 atomic-write
      // 自己都 import 失败，测到的就不是「schemastery 缺失」。schemastery 不复制，
      // 以验证可选 peer 缺失时的 fallback。
      for (const name of ['dsh-atomic-write', 'dsh-error']) {
        await cp(
          join(projectRoot, 'node_modules', '@deepseek-ai', name),
          join(tempDir, 'node_modules', '@deepseek-ai', name),
          { recursive: true },
        )
      }
      const mod = (await import(pathToFileURL(join(tempDir, 'index.js')).href)) as { Config?: Record<string, unknown> }
      const config = mod.Config as Record<string, unknown> | undefined
      const std = config?.['~standard'] as { validate?: (value: unknown) => { value?: Record<string, unknown>; issues?: unknown[] } } | undefined
      check('降级 Config 仍带 ~standard.validate', typeof std?.validate === 'function', typeof std?.validate)
      const defaults = std?.validate({})
      check('validate({}) 填充 8 个默认值', defaults?.value?.enabled === true && defaults?.value?.maxAutoDisable === 2 && defaults?.value?.backupRoot === '', defaults)
      const bad = std?.validate({ enabled: 'yes' })
      check('validate 拒绝错误类型并给 path', Array.isArray(bad?.issues) && bad.issues.length > 0, bad)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }

  console.log('\n== 导出纪律：Loader 四件套之外不导出 ==')
  {
    const mod = (await import(pathToFileURL(distPath).href)) as Record<string, unknown>
    // 允许的导出面（与 tests/contract/capability.test.ts 同一纪律）。
    const allowed = new Set(['name', 'inject', 'Config', 'apply', 'default'])
    const extra = Object.keys(mod).filter((key) => !allowed.has(key))
    check('没有额外导出', extra.length === 0, extra)
  }

  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`)
  if (failures > 0) process.exit(1)
}

void main()
