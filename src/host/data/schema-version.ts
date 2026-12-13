import type { GuardState, PrebootDecision } from './store.ts'

/**
 * 数据文件的 schema 版本判据（T15-03，从 `store.ts` 纯提取）。
 *
 * ## 为什么统一用 `schemaVersion` 而不是更短的 `v`
 *
 * `cooccurrence-store.ts` 与归档 manifest 已经用 `schemaVersion: 1`。
 * 三个数据文件用同一个字段名，读的人不必记「哪个文件用哪个写法」；
 * 代价是每次崩溃多写 17 字节 —— 相对「版本判据统一」可以忽略。
 *
 * ## 三条读取路径（判据本身是契约）
 *
 * 1. `schemaVersion === 1` ⇒ 正常读；
 * 2. **缺失** ⇒ 按 v1 宽容读（v0.16 及更早的文件没有该字段，老 profile 必须能读）；
 * 3. **其它值** ⇒ 返回 `corrupt` 标记（调用方据此降级为安全空态并留痕）。
 *
 * 为什么第 3 条不能「尽力解释」：`crashSeq` / `autoDisabled` / `disable` 的
 * 语义可能在新版本里已经变了，按旧语义解释会做出**错误的恢复决策**
 * （例如把新语义下的字段当旧计数用），那比没有数据更危险。
 */
export const SCHEMA_VERSION = 1 as const

/** state 文本的解析结果：要么是状态，要么是「版本不受支持」。 */
export type StateParseResult =
  | { state: GuardState; corruptVersion?: undefined }
  | { state?: undefined; corruptVersion: unknown }

/**
 * 解析 state 文本（纯函数：不读盘、不写盘，便于单测直接喂字符串）。
 *
 * 非法 JSON 由调用方的 try/catch 处理（那是「读坏了」，与「版本不认识」
 * 是两件事：前者返回空态不报警，后者必须报警并保留现场）。
 */
export function parseStateText(text: string): StateParseResult {
  const parsed = JSON.parse(text) as GuardState
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== SCHEMA_VERSION) {
    return { corruptVersion: parsed.schemaVersion }
  }
  // 宽容读不等于信任形状：合法 JSON 也可能把数组写成字符串/对象。直接
  // `Object.assign` 会让下游的 `.map` / `.filter` 在启动路径上抛错，一个
  // 被外部工具改坏的 state 就能让守护插件起不来。这里逐字段归一化，
  // 未知/非法值退回 v1 默认（不猜测其语义）。
  const raw = typeof parsed === 'object' && parsed !== null ? parsed : ({} as GuardState)
  const autoDisabled = Array.isArray(raw.autoDisabled)
    ? raw.autoDisabled
        .filter((d): d is GuardState['autoDisabled'][number] => typeof d === 'object' && d !== null && typeof (d as { name?: unknown }).name === 'string')
        .map((d) => ({
          name: d.name,
          disabledAt: typeof d.disabledAt === 'string' ? d.disabledAt : '',
          reason: d.reason === 'manual' ? 'manual' : 'auto-recency',
          crashSeq: typeof d.crashSeq === 'number' && Number.isFinite(d.crashSeq) ? d.crashSeq : 0,
        }))
    : []
  const restored = Array.isArray(raw.restored) ? raw.restored.filter((n): n is string => typeof n === 'string') : []
  const bundleStamps =
    typeof raw.bundleStamps === 'object' && raw.bundleStamps !== null && !Array.isArray(raw.bundleStamps)
      ? Object.fromEntries(Object.entries(raw.bundleStamps).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : undefined
  const bootMarker =
    typeof raw.bootMarker === 'object' &&
    raw.bootMarker !== null &&
    typeof (raw.bootMarker as { pid?: unknown }).pid === 'number' &&
    typeof (raw.bootMarker as { startedAt?: unknown }).startedAt === 'string'
      ? { pid: raw.bootMarker.pid, startedAt: raw.bootMarker.startedAt }
      : null
  return {
    state: Object.assign(
      { bootMarker: null, crashSeq: 0, autoDisabled: [], stabilized: false, restored: [] } as GuardState,
      raw,
      {
        bootMarker,
        crashSeq: typeof raw.crashSeq === 'number' && Number.isFinite(raw.crashSeq) && raw.crashSeq >= 0 ? Math.trunc(raw.crashSeq) : 0,
        autoDisabled,
        stabilized: raw.stabilized === true,
        restored,
        bundleStamps,
        // 运行时计数器也来自磁盘：坏成字符串/NaN 会让 `Math.max` 产出
        // NaN 并永久污染崩溃升级；布尔位只认真正的 true。
        abnormalExitSeq:
          typeof raw.abnormalExitSeq === 'number' && Number.isFinite(raw.abnormalExitSeq) && raw.abnormalExitSeq >= 0
            ? Math.trunc(raw.abnormalExitSeq)
            : 0,
        rollbackArmed: raw.rollbackArmed === true,
        rollbackPrime: typeof raw.rollbackPrime === 'string' ? raw.rollbackPrime : undefined,
        lastExitCode:
          typeof raw.lastExitCode === 'number' && Number.isFinite(raw.lastExitCode)
            ? Math.trunc(raw.lastExitCode)
            : undefined,
        crashedRun: raw.crashedRun === true,
        lastRecoveryVerdict: normalizedVerdict(raw.lastRecoveryVerdict),
      },
    ),
  }
}

type RecoveryVerdict = NonNullable<GuardState['lastRecoveryVerdict']>

/**
 * 恢复判定的形状校验。`null`/字符串/缺字段都会让 `status` 工具在
 * `v.act ? ...` 处直接抛错 —— 一个被改坏的 state 不该让命令窗口失灵。
 * 任一元数据不成立就整体丢弃（相当于「没有判定」），不补假值。
 */
function normalizedVerdict(value: unknown): RecoveryVerdict | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  if (
    typeof v.at !== 'string' ||
    typeof v.crashSeq !== 'number' ||
    !Number.isFinite(v.crashSeq) ||
    (v.evidence !== 'deterministic' && v.evidence !== 'probabilistic') ||
    typeof v.rounds !== 'number' ||
    !Number.isFinite(v.rounds) ||
    typeof v.required !== 'number' ||
    !Number.isFinite(v.required) ||
    typeof v.act !== 'boolean' ||
    typeof v.label !== 'string' ||
    (v.headSuspect !== null && typeof v.headSuspect !== 'string')
  ) {
    return undefined
  }
  let deterministic: RecoveryVerdict['deterministic']
  if (v.deterministic !== undefined) {
    const d = v.deterministic as { findings?: unknown; targets?: unknown } | null
    if (
      typeof d !== 'object' ||
      d === null ||
      !Array.isArray(d.findings) ||
      !Array.isArray(d.targets) ||
      !d.targets.every((t) => typeof t === 'string') ||
      !d.findings.every((f) => typeof f === 'object' && f !== null)
    ) {
      // 判定条本身可读，但确定性证据块坏了 ⇒ 不展示半份证据。
      return undefined
    }
    deterministic = {
      findings: d.findings as NonNullable<RecoveryVerdict['deterministic']>['findings'],
      targets: d.targets,
    }
  }
  return {
    at: v.at,
    crashSeq: v.crashSeq,
    evidence: v.evidence,
    rounds: v.rounds,
    required: v.required,
    act: v.act,
    label: v.label,
    headSuspect: v.headSuspect as string | null,
    ...(deterministic === undefined ? {} : { deterministic }),
  }
}

/** 决策文本的解析结果。 */
export type DecisionParseResult =
  | { decision: PrebootDecision; corruptVersion?: undefined }
  | { decision: null; corruptVersion?: undefined; absent: true }
  | { decision?: undefined; corruptVersion: unknown }

/**
 * 因子快照的形状校验：任一数字字段坏掉就整体丢弃。
 *
 * 为什么不补齐默认值：证据块的存在本身对面板意味着「这一轮记过因子」。
 * 把损坏的一半补成 0，会渲染成「零风险/零轮次」的假证据，比不显示更糟。
 */
function isSuspectEvidence(value: unknown): value is NonNullable<PrebootDecision['suspects'][number]['evidence']> {
  if (typeof value !== 'object' || value === null) return false
  const ev = value as Record<string, unknown>
  const factors = ev.factors
  return (
    typeof ev.rank === 'number' &&
    Number.isFinite(ev.rank) &&
    typeof ev.risk === 'number' &&
    Number.isFinite(ev.risk) &&
    typeof ev.streak === 'number' &&
    Number.isFinite(ev.streak) &&
    typeof ev.changeCount === 'number' &&
    Number.isFinite(ev.changeCount) &&
    typeof factors === 'object' &&
    factors !== null &&
    typeof (factors as Record<string, unknown>).recency === 'number' &&
    Number.isFinite((factors as Record<string, unknown>).recency) &&
    typeof (factors as Record<string, unknown>).experimental === 'number' &&
    Number.isFinite((factors as Record<string, unknown>).experimental) &&
    typeof (factors as Record<string, unknown>).crashFrequency === 'number' &&
    Number.isFinite((factors as Record<string, unknown>).crashFrequency)
  )
}

/** 解析 decision 文本（同上；`null` 文本由调用方按「文件不存在」处理）。 */
export function parseDecisionText(text: string): DecisionParseResult {
  const parsed = JSON.parse(text) as PrebootDecision
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== SCHEMA_VERSION) {
    return { corruptVersion: parsed.schemaVersion }
  }
  // 与 state 同一条纪律：合法 JSON 的字段类型仍可能被改坏。`disable`
  // 不是数组时，`lifecycle-actions` 的 `.map` 会在启动路径上抛错；这里
  // 统一收敛为「没有可拦截项」，绝不猜测损坏字段的语义。
  const raw = typeof parsed === 'object' && parsed !== null ? parsed : ({} as PrebootDecision)
  const disable = Array.isArray(raw.disable) ? raw.disable.filter((n): n is string => typeof n === 'string') : []
  const suspects = Array.isArray(raw.suspects)
    ? raw.suspects
        .filter((s): s is PrebootDecision['suspects'][number] => typeof s === 'object' && s !== null && typeof (s as { bundle?: unknown }).bundle === 'string')
        .map((s) => ({
          bundle: s.bundle,
          ...(typeof s.version === 'string' ? { version: s.version } : {}),
          lastChangeAt: typeof s.lastChangeAt === 'string' ? s.lastChangeAt : '',
          ...(isSuspectEvidence(s.evidence) ? { evidence: s.evidence } : {}),
        }))
    : []
  const unresolved = Array.isArray(raw.unresolved)
    ? raw.unresolved
        .filter(
          (u): u is NonNullable<PrebootDecision['unresolved']>[number] =>
            typeof u === 'object' &&
            u !== null &&
            typeof (u as { kind?: unknown }).kind === 'string' &&
            Array.isArray((u as { plugins?: unknown }).plugins) &&
            typeof (u as { message?: unknown }).message === 'string',
        )
        .map((u) => ({ ...u, plugins: u.plugins.filter((p): p is string => typeof p === 'string') }))
    : []
  return {
    decision: {
      ...raw,
      capturedAt: typeof raw.capturedAt === 'string' ? raw.capturedAt : '',
      suspects,
      disable,
      reason: raw.reason === 'crash-recovery' ? 'crash-recovery' : 'none',
      crashSeq:
        typeof raw.crashSeq === 'number' && Number.isFinite(raw.crashSeq) && raw.crashSeq >= 0
          ? Math.trunc(raw.crashSeq)
          : undefined,
      unresolved,
    },
  }
}

/** 未知版本的人读说明（journal note 的文案单一来源）。 */
export function unsupportedVersionDetail(file: string, version: unknown): string {
  return `[recency-guard] ${file} 的 schemaVersion=${String(version)} 不受支持（本实现只认 ${SCHEMA_VERSION}）；文件未被修改（已复制为 .corrupt 保留现场），按安全空态降级。`
}