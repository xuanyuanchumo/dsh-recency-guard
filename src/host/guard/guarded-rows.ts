import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { staysInside } from '../core/path-safe.ts'
// cycle-20：经顶层 adapter 收口层引用（而非绕过它直连 host 内部实现）——
// 让 adapter 域成为真实的外部格式适配入口，而不是零消费方的死 re-export。
import { readPatchRows, readPatchRowsFromText, guardedRowText, validatePatchText, ensurePatchBackup } from '../../adapters/patch/index.ts'
import { guardExpression, POINTER_RELATIVE_PATH } from './decision.ts'
import { isOfficial, isExperimentalName } from '../risk/recency.ts'
import { readDeclaredDependencies } from '../observe/observations.ts'

/**
 * 守护行的安装与维护。
 *
 * ## 机制回顾
 *
 * 预启动拦截靠 profile patch 里的守护行：
 *
 *     - id: <rowId>
 *       name: <bundleName>
 *       disabled: !!js "<表达式>"
 *
 * Loader 在导入该行模块**之前**求值表达式 ⇒ 表达式为 true 时，崩溃插件的
 * 代码根本不会被加载。
 *
 * ## 为什么要单独成模块
 *
 * 这件事有三重身份：
 * 1. **安装**（同步）：必须在任何插件能崩溃之前完成 —— 异步安装会输给崩溃；
 * 2. **寻址**：行 id 必须与插件自己声明的 id 一致，否则 patch 会被**静默跳过**
 *    （Loader 对找不到的行只 warn，不报错）—— 这是最容易踩且最难发现的坑；
 * 3. **幂等**：同一行不能被重复安装（重复 id 会抛错）。
 *
 * 它与「恢复流程」无关、与「状态机」无关，抽出后可以独立测试。
 */

/** 本插件自己的包名 —— 永远不是被守护对象。 */
export const GUARD_PACKAGE_NAME = 'dsh-recency-guard'

/** 一个可被守护的插件行。 */
export interface GuardableRow {
  /** patch 里的行 id（必须与插件声明的一致）。 */
  rowId: string
  /** 插件包名（决策文件里用的是它）。 */
  bundleName: string
  /** 是否为实验性命名。 */
  experimental: boolean
}

/**
 * 找出可被守护的插件行。
 *
 * 规则：
 * - 只看 **profile 声明的依赖**（用户装的插件），不看传递依赖；
 * - 排除官方包（`@deepseek-ai/*`）—— 守护机制绝不碰 harness 自身；
 * - 排除本插件自己 —— 关掉它等于关掉恢复机制；
 * - 只取**有自己 patch 的包**（有行可寻址）。
 */
export function findGuardableRows(profileDir: string): GuardableRow[] {
  const rows: GuardableRow[] = []
  for (const bundleName of readDeclaredDependencies(profileDir)) {
    if (isOfficial(bundleName)) continue
    if (bundleName === GUARD_PACKAGE_NAME) continue
    const segments = bundleName.split('/')
    // 依赖名来自他人可写的 profile manifest：拒绝空段/点段，避免
    // `a/../b` 或 `../../x` 把读取带到 node_modules 之外。
    if (segments.some((s) => s === '' || s === '.' || s === '..')) continue
    const modulesDir = join(profileDir, 'node_modules')
    const bundleDir = join(modulesDir, ...segments)
    if (!staysInside(modulesDir, bundleDir)) continue
    const patchFile = resolveBundlePatch(bundleDir)
    if (patchFile === undefined) continue
    for (const row of readPatchRows(patchFile)) {
      rows.push({ rowId: row.id, bundleName, experimental: isExperimentalName(bundleName) })
      // 一个包只取第一行：它是该包的**代表行**，守护它即可代表整包。
      break
    }
  }
  return rows
}

/** 解析包的 `dsh.bundle.patch` 声明。 */
function resolveBundlePatch(bundleDir: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8'))
    const patch = manifest?.dsh?.bundle?.patch
    if (typeof patch !== 'string') return undefined
    const patchFile = join(bundleDir, patch)
    // patch 声明同样不可信：`../../outside.yml` 会把外部 YAML 当成该包的
    // 行来源。只接受包目录内的文件；越界声明视作「没有可寻址行」。
    return staysInside(bundleDir, patchFile) ? patchFile : undefined
  } catch {
    return undefined
  }
}

/** 安装结果。 */
export interface GuardInstallResult {
  /** 新装的行。 */
  added: GuardableRow[]
  /** 已存在（幂等跳过）的行。 */
  skipped: GuardableRow[]
  /** 写入被校验拦下时的原因（此时 patch 文件未被修改）。 */
  blocked?: string
  /** 校验器给出的非致命提示（如重复行 id）。 */
  warnings?: string[]
}

/**
 * 安装守护行（**同步**）。
 *
 * 同步是硬要求：守护行必须在任何插件能崩溃之前就位。若这里改成异步，
 * 一次「装完就崩」的循环就会让守护行永远来不及安装 —— 而那正是最需要
 * 守护的时刻。
 */
export function installGuardedRows(profileDir: string, patchPath: string): GuardInstallResult {
  const added: GuardableRow[] = []
  const skipped: GuardableRow[] = []
  try {
    const existing = new Set(readPatchRows(patchPath).map((r) => r.id))
    const chunks: string[] = []
    for (const row of findGuardableRows(profileDir)) {
      if (existing.has(row.rowId)) {
        skipped.push(row)
        continue
      }
      chunks.push(guardedRowText(row.rowId, row.bundleName, guardExpression(row.bundleName)))
      existing.add(row.rowId)
      added.push(row)
    }
    if (chunks.length > 0) {
      const result = appendPatchText(patchPath, chunks.join('\n'))
      if (!result.ok) {
        // 写入被拦下：patch 保持原样，profile 仍可启动。守护行缺失是可接受的退化，
        // 「把 profile 写崩」不是。added 必须回退，否则调用方会记录假的成功。
        return { added: [], skipped, blocked: result.reason, warnings: result.warnings }
      }
      return { added, skipped, warnings: result.warnings }
    }
    return { added, skipped }
  } catch {
    /* 守护行安装失败不该拖垮宿主启动 */
  }
  return { added, skipped }
}

/** 一次追加的结果。 */
export interface PatchAppendResult {
  ok: boolean
  /** 失败原因（`ok === false` 时存在）。 */
  reason?: string
  /** 校验器的非致命提示。 */
  warnings?: string[]
  /** 追加前的原文（回滚基准，也用于审计）。 */
  previous: string
  /** 实际落盘的全文；失败时等于 `previous`。 */
  next: string
}

/**
 * 回读复核的判定（纯函数，便于单测）。
 *
 * ## 为什么「可解析但不一样」不能算成功
 *
 * 旧实现只区分两态：落盘 == 预期 ⇒ 成功；否则**只要还能解析**就照样返回
 * `ok:true`（只有不可解析才回滚）。但「内容不同且合法」恰恰是并发写入的
 * 典型形态（两个宿主/一次手工编辑）：文件里根本没有我们刚追加的守护行，
 * 调用方却把它记成「已安装」—— 下一次崩溃时那行不存在，插件照崩，
 * 而所有日志都说装好了。这是「注册回报真实性」在 patch 层的同款缺陷。
 *
 * 三态：
 * - 一致 ⇒ 成功；
 * - 不同但**仍包含**本次追加的全部行 id ⇒ 语义已落地（可能被重排/注释化），
 *   按成功返回 `landed`（审计以盘上事实为准）；
 * - 不同且缺行 ⇒ 失败，且**不回滚**（回滚会把并发写入者的改动一起抹掉）。
 * - 不可解析 ⇒ 失败 + 回滚（这是「写坏了」的唯一确定形态）。
 */
export interface LandedVerdict {
  ok: boolean
  reason?: string
  /** 是否应把 previous 写回（仅「落盘不可解析」时）。 */
  rollback: boolean
  /** 以盘上事实为准的投影（失败时也给出真实落盘内容，便于审计）。 */
  next: string
}

export function judgeLanded(landed: string, expected: string, previous: string): LandedVerdict {
  if (landed === expected) return { ok: true, rollback: false, next: landed }
  if (!validatePatchText(landed).ok) {
    return { ok: false, reason: '落盘内容与预期不一致且不可解析，已回滚', rollback: true, next: previous }
  }
  const want = readPatchRowsFromText(expected).map((row) => row.id)
  const have = new Set(readPatchRowsFromText(landed).map((row) => row.id))
  const missing = want.filter((id) => !have.has(id))
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `落盘内容缺少刚追加的行（疑似并发写入，未回滚以免覆盖他人改动）：${missing.join(', ')}`,
      rollback: false,
      next: landed,
    }
  }
  return { ok: true, rollback: false, next: landed }
}

/**
 * 往 profile patch 追加文本 —— **校验后提交**。
 *
 * 这里的三段式（备份 → 校验 → 原子落盘 → 回读复核 → 失败回滚）不是防御性
 * 编程的仪式感：v0.6.0 的崩溃是**追加了一段非法 YAML**造成的，而那次崩溃
 * 表现成「DSH 根本起不来」——守护插件把要守护的 profile 写死了。
 * 因此写入路径必须自证清白，任何一步不成立就保持原样。
 *
 * 保留原文件全部内容（含注释）—— 用户的 patch 是他们的资产，不该被重写。
 */
export function appendPatchText(patchPath: string, text: string): PatchAppendResult {
  let current = ''
  try {
    current = readFileSync(patchPath, 'utf8')
  } catch {
    current = ''
  }
  // 「空数组文档」不是只有裸 `[]` 一种形态：dsh 生成的 profile patch 是
  // **注释 + `[]`**（见真机 sb-rg-journey2 的实测）。只对整体 trimEnd()
  // 做严格等值比较会漏掉这种形态，追加守护行后文件变成
  // 「注释 + [] + - id: …」——YAML 解析直接报
  // "end of the stream or a document separator is expected"，profile 起不来。
  // 因此按**行**摘除裸空数组标记：注释保留（用户资产），空标记移除后
  // 追加的行成为顶层序列，注释与序列共存是合法 YAML。
  const body = current
    .split('\n')
    .filter((line) => line.trim() !== '[]')
    .join('\n')
    .trimEnd()
  const separator = body === '' ? '' : '\n'
  const next = `${body}${separator}${text}\n`

  // 重复行 id 是 Loader 级别的硬崩溃（duplicate loader entry id），
  // 所以它必须在**写入前**被拦下，而不是靠调用方记得去重。
  // 这条检查让 appendPatchText 自身就是幂等安全的。
  const existingIds = new Set(readPatchRowsFromText(current).map((r) => r.id))
  const clash = new Set<string>()
  for (const row of readPatchRowsFromText(text)) {
    if (existingIds.has(row.id)) clash.add(row.id)
  }
  if (clash.size > 0) {
    return {
      ok: false,
      reason: `行 id 已存在，拒绝重复追加：${[...clash].join(', ')}`,
      warnings: [],
      previous: current,
      next: current,
    }
  }

  const verdict = validatePatchText(next)
  if (!verdict.ok) {
    return {
      ok: false,
      reason: `${verdict.reason ?? 'YAML 校验未通过'}${verdict.line === undefined ? '' : `（第 ${verdict.line} 行）`}`,
      warnings: verdict.warnings,
      previous: current,
      next: current,
    }
  }

  ensurePatchBackup(patchPath, current)
  try {
    writeAtomic(patchPath, next)
  } catch (error) {
    return {
      ok: false,
      reason: `写入失败：${error instanceof Error ? error.message : String(error)}`,
      warnings: verdict.warnings,
      previous: current,
      next: current,
    }
  }

  // 回读复核：确认落盘的内容确实是我们算出来的那一份（截断、编码、
  // 并发覆盖、格式化都会在这里现形）。判定口径见 judgeLanded。
  let landed = ''
  try {
    landed = readFileSync(patchPath, 'utf8')
  } catch {
    landed = ''
  }
  const check = judgeLanded(landed, next, current)
  if (check.rollback) {
    try {
      writeAtomic(patchPath, current)
    } catch {
      /* 连回滚都失败：至少把原文留在内存里返回给调用方 */
    }
    return {
      ok: false,
      reason: check.reason ?? '落盘内容不可解析，已回滚',
      warnings: verdict.warnings,
      previous: current,
      next: current,
    }
  }
  if (!check.ok) {
    // 不同但可解析、且缺少刚追加的行：**不回滚**。盘上是别人的合法内容，
    // 把 previous 写回去等于替并发写入者做一次静默回退。
    return {
      ok: false,
      reason: check.reason ?? '落盘内容与预期不一致',
      warnings: verdict.warnings,
      previous: current,
      next: check.next,
    }
  }
  return { ok: true, warnings: verdict.warnings, previous: current, next: check.next }
}

/**
 * 同目录临时文件 + rename —— 崩溃在写入中途时，patch 要么是旧的、要么是
 * 新的，绝不会是「半截」。同步 IO 是硬要求（见本模块顶部注释）。
 */
function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.rg-tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, path)
}

/** 守护行是否已经装好（用于状态自检）。 */
export function hasGuardedRows(patchPath: string): boolean {
  return readPatchRows(patchPath).length > 0
}

/** profile patch 是否存在。 */
export function patchExists(patchPath: string): boolean {
  return existsSync(patchPath)
}

/* ------------------------------------------------------------------------ *
 * cycle-34：卸载残留清理
 * ------------------------------------------------------------------------ */

/** 一次「移除本插件写入的守护行」的结果。 */
export interface GuardRemovalResult {
  /** 被移除的守护行 id。 */
  removed: string[]
  /** 是否真的改写了文件。 */
  changed: boolean
  /** 校验/写入失败时的原因（此时文件保持原样或未改动）。 */
  blocked?: string
  warnings?: string[]
}

/** 卸载检查结果。 */
export interface GuardCleanupResult extends GuardRemovalResult {
  /** 清单是否仍声明本插件；`null` = 清单不可读，保守不动文件。 */
  installed: boolean | null
}

/**
 * 从 profile patch 文本中剥离**本插件写入的**守护行（纯函数）。
 *
 * 只删同时满足以下条件的顶层序列块：
 * 1. 块内 `disabled:` 是 `!!js` 动态表达式；
 * 2. 表达式含本插件的指针路径标记（`POINTER_RELATIVE_PATH`）。
 *
 * 其余行（用户配置覆盖、其他插件、注释）逐字节保留。桌面真机上的守护行
 * 可能被 YAML 序列化器折成多行（`!!js "(() => { ...` 跨数十行），所以按
 * 「顶层 `- ` 项」切块而不是按单行正则匹配。
 */
export function stripGuardedRowsFromText(
  text: string,
  marker: string = POINTER_RELATIVE_PATH,
): { text: string; removed: string[] } {
  const lines = text.split('\n')
  const remove = new Set<number>()
  const removed: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    // 只认顶层序列项（profile patch 的 Loader 行）；缩进的 config 行不碰。
    if (!/^-(?:\s|$)/.test(line)) {
      i += 1
      continue
    }
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j] as string
      if (/^-(?:\s|$)/.test(next)) break
      // 顶层非缩进、非空、非注释行（如空数组标记 `[]` 或顶层映射）结束本块。
      if (next.trim() !== '' && !/^\s/.test(next) && !next.startsWith('#')) break
      if (next.startsWith('#')) break
      j += 1
    }
    // 尾随空行不属于行本身，剥离后保留它们作为分隔。
    let end = j
    while (end > i + 1 && (lines[end - 1] as string).trim() === '') end -= 1
    const blockText = lines.slice(i, end).join('\n')
    if (/disabled:\s*!!js\b/.test(blockText) && blockText.includes(marker)) {
      const id = readPatchRowsFromText(blockText)[0]?.id ?? '(unknown)'
      removed.push(id)
      for (let k = i; k < end; k += 1) remove.add(k)
    }
    i = j
  }
  if (removed.length === 0) return { text, removed: [] }
  const kept = lines.filter((_, idx) => !remove.has(idx))
  const hasContent = kept.some((l) => l.trim() !== '' && !l.trim().startsWith('#'))
  const next = hasContent ? kept.join('\n') : '[]\n'
  return { text: next, removed }
}

/**
 * 从 profile patch 文件移除本插件守护行 —— 校验后原子写 + 回读复核。
 * 失败不抛（卸载/退出路径必须 best-effort），返回可观测结果。
 */
export function removeGuardedRows(patchPath: string, marker: string = POINTER_RELATIVE_PATH): GuardRemovalResult {
  let current = ''
  try {
    current = readFileSync(patchPath, 'utf8')
  } catch {
    return { removed: [], changed: false }
  }
  const stripped = stripGuardedRowsFromText(current, marker)
  if (stripped.removed.length === 0) return { removed: [], changed: false }
  const verdict = validatePatchText(stripped.text)
  if (!verdict.ok) {
    return { removed: [], changed: false, blocked: verdict.reason ?? 'YAML 校验未通过', warnings: verdict.warnings }
  }
  try {
    writeAtomic(patchPath, stripped.text)
    const landed = readFileSync(patchPath, 'utf8')
    const landedVerdict = validatePatchText(landed)
    if (!landedVerdict.ok) {
      writeAtomic(patchPath, current)
      return { removed: [], changed: false, blocked: landedVerdict.reason ?? '落盘内容不可解析，已回滚', warnings: verdict.warnings }
    }
    if (landed !== stripped.text) {
      return { removed: [], changed: false, blocked: '落盘内容与预期不一致（疑似并发写入），未覆盖', warnings: verdict.warnings }
    }
    return { removed: stripped.removed, changed: true, warnings: verdict.warnings }
  } catch (error) {
    return {
      removed: [],
      changed: false,
      blocked: `写入失败：${error instanceof Error ? error.message : String(error)}`,
      warnings: verdict.warnings,
    }
  }
}

/**
 * 若 profile 清单已不再声明本插件，则移除 profile patch 里的守护行。
 *
 * 触发面：
 * - `shutdown()`（HMR 卸载/升级卸载旧实例时）；
 * - `plugin-manager/changed`（插件管理器变更后的兜底）。
 *
 * 保守规则：profile `package.json` 缺失或不可解析时 `installed = null`，
 * **不做任何删除**（无法确认是否卸载，宁可留下幂等行也不误删用户配置）。
 */
export function cleanupGuardedRowsIfUninstalled(profileDir: string, patchPath: string): GuardCleanupResult {
  let installed: boolean | null
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, unknown>
      dsh?: { profile?: { bundles?: unknown } }
    }
    const deps = manifest.dependencies
    const bundles = manifest.dsh?.profile?.bundles
    const inDeps = deps !== undefined && deps !== null && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, GUARD_PACKAGE_NAME)
    const inBundles = Array.isArray(bundles) && bundles.includes(GUARD_PACKAGE_NAME)
    installed = inDeps || inBundles
  } catch {
    installed = null
  }
  if (installed !== false) return { installed, removed: [], changed: false }
  return { installed, ...removeGuardedRows(patchPath) }
}
