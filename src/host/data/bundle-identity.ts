/**
 * 包身份与运行指纹 —— 从 profile 的依赖清单解析已安装包版本、本地包运行指纹与 mtime。
 *
 * cycle-32 从 store.ts 按领域拆出（原文件 1317 行、复杂度 136 超预算）。这里只读
 * profile 元数据，不持有 Store 状态；所有依赖名都视为可被手改的输入并做越界校验。
 */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { staysInside } from '../core/path-safe.ts'

/** 运行文件指纹最多采样多少个文件，防止超大 dist 拖慢启动路径。 */
const RUNTIME_STAMP_MAX_FILES = 256
/** dist/lib 递归最大深度：覆盖常见 `dist/chunks/a/b` 布局，同时避免无限深树。 */
const RUNTIME_STAMP_MAX_DEPTH = 4

/**
 * The profile's own plugins and their resolved versions, read SYNCHRONOUSLY.
 *
 * Only the profile's DECLARED dependencies count: a plugin is what the user installed,
 * while a transitive dependency of that plugin is not a separate suspect.
 */
export function bundleVersionsSync(profileDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const declared = declaredDependenciesSync(profileDir)
  const nm = join(profileDir, 'node_modules')
  if (!existsSync(nm)) return out
  for (const name of declared) {
    const dir = packageDir(profileDir, name)
    if (dir === null) continue
    const version = readPackageVersion(dir)
    if (version) out[name] = version
  }
  return out
}

/**
 * 声明依赖在 node_modules 里的真实目录；越界名（`../x`、绝对路径拆段）一律返回 null。
 * 依赖名来自 profile 的 `package.json`，是可被手改的输入，必须做语义越界判定。
 */
function packageDir(profileDir: string, name: string): string | null {
  const segments = name.split('/')
  // `a/../b` 最终仍落在 node_modules 内，但会悄悄读成另一个包；空段/点段一律非法。
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  const nm = join(profileDir, 'node_modules')
  const dir = join(nm, ...segments)
  return staysInside(nm, dir) ? dir : null
}

/** The profile manifest's declared dependency names. */
export function declaredDependenciesSync(profileDir: string): string[] {
  return Object.keys(declaredDependencySpecsSync(profileDir))
}

function declaredDependencySpecsSync(profileDir: string): Record<string, string> {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    const deps = manifest?.dependencies
    if (!deps || typeof deps !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === 'string') out[name] = spec
    }
    return out
  } catch {
    return {}
  }
}

function readPackageVersion(dir: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/** `link:` / `file:` / `workspace:` / 相对路径 —— 不经过 npm 版本解析的本地包。 */
function isLocalDependencySpec(spec: string): boolean {
  return /^(link|file|workspace):/.test(spec) || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')
}

/**
 * 本地包的运行指纹：`package.json` + 入口 + `dist/` / `lib/` 里 JS 产物的
 * 最新 mtime、总字节数与文件数。
 *
 * 为什么不读内容：避免启动路径全量 hash；mtime + 字节数 + 文件数对「构建产物被覆盖」
 * 足够敏感。v0.21 起递归扫描 dist/lib 子目录（cycle-32），否则拆包产出的
 * `dist/chunks/*.js` 同版本改动会被漏检。
 */
export function bundleRuntimeStampsSync(profileDir: string, versions: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  const specs = declaredDependencySpecsSync(profileDir)
  for (const name of Object.keys(specs)) {
    const dir = packageDir(profileDir, name)
    if (dir === null) continue
    let linked = isLocalDependencySpec(specs[name] ?? '')
    if (!linked) {
      try {
        linked = lstatSync(dir).isSymbolicLink()
      } catch {
        linked = false
      }
    }
    if (!linked) continue
    const version = versions[name]
    if (!version) continue
    const stamp = runtimeStampSync(dir)
    if (stamp !== undefined) out[name] = `${version}|${stamp}`
  }
  return out
}

/** 单个本地包目录的指纹；读不到任何产物时返回 undefined（不伪造）。 */
function runtimeStampSync(dir: string): string | undefined {
  const files: string[] = []
  for (const name of ['package.json', 'index.js', 'index.mjs', 'index.cjs', 'cordis.patch.yml']) {
    files.push(join(dir, name))
  }
  for (const sub of ['dist', 'lib']) {
    collectRuntimeFiles(join(dir, sub), 0, files)
  }
  let latest = 0
  let bytes = 0
  let count = 0
  for (const file of files) {
    try {
      const s = statSync(file)
      if (!s.isFile()) continue
      latest = Math.max(latest, s.mtimeMs)
      bytes += s.size
      count += 1
    } catch {
      /* 缺一个产物不拖垮整个指纹 */
    }
  }
  if (count === 0) return undefined
  return `${latest.toFixed(3)}:${bytes}:${count}`
}

/** 有界递归收集 JS 产物；跳过符号链接（防环、防越出包目录），按名称排序保证确定性。 */
function collectRuntimeFiles(dir: string, depth: number, files: string[]): void {
  if (depth > RUNTIME_STAMP_MAX_DEPTH || files.length >= RUNTIME_STAMP_MAX_FILES) return
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return // 没有这个产物目录，或权限不足
  }
  const sorted = [...entries].sort((a, b) => String(a.name).localeCompare(String(b.name)))
  for (const entry of sorted) {
    if (files.length >= RUNTIME_STAMP_MAX_FILES) return
    if (entry.isSymbolicLink()) continue
    const path = join(dir, String(entry.name))
    if (entry.isDirectory()) {
      collectRuntimeFiles(path, depth + 1, files)
    } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(String(entry.name))) {
      files.push(path)
    }
  }
}

/**
 * mtimes of the profile's declared dependencies, read SYNCHRONOUSLY.
 * Seeds the ranking when the journal has no install event yet.
 */
export function bundleMtimesSync(profileDir: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const name of declaredDependenciesSync(profileDir)) {
    const dir = packageDir(profileDir, name)
    if (dir === null) continue
    try {
      out[name] = statSync(dir).mtimeMs
    } catch {
      /* ignore */
    }
  }
  return out
}

/**
 * Recency bootstrap source: mtimes of the profile's node_modules entries.
 * Seeds the ranking on the first run, before the journal has install events.
 */
export async function bundleMtimes(profileDir: string): Promise<Record<string, number>> {
  const nm = join(profileDir, 'node_modules')
  const out: Record<string, number> = {}
  if (!existsSync(nm)) return out
  let scopes: string[]
  try {
    scopes = await readdir(nm)
  } catch {
    return out
  }
  for (const entry of scopes) {
    if (entry.startsWith('.')) continue
    if (entry.startsWith('@')) {
      const scopeDir = join(nm, entry)
      let children: string[] = []
      try {
        children = await readdir(scopeDir)
      } catch {
        continue
      }
      for (const child of children) {
        const pkgDir = join(scopeDir, child)
        try {
          const s = await stat(pkgDir)
          out[`${entry}/${child}`] = s.mtimeMs
        } catch {
          /* ignore */
        }
      }
    } else {
      const pkgDir = join(nm, entry)
      try {
        const s = await stat(pkgDir)
        out[entry] = s.mtimeMs
      } catch {
        /* ignore */
      }
    }
  }
  return out
}