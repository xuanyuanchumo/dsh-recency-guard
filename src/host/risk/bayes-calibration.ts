/**
 * 贝叶斯校准总结（RQ2 前置）—— 从 `risk-bayes.ts` 按职责拆出的聚合读数层（cycle-34）。
 *
 * 把一组插件（或单插件多次回放）的命中/未命中汇总为整体确定度：
 * - `pooledMean` 按样本量加权（证据总量口径）；
 * - `meanOfMeans` 等权平均（典型插件口径）；
 * - `undecided` / `decidable` 诚实标注样本不足的插件数。
 *
 * 数值内核复用 `beta-distribution.ts`；所有公开导出同时由 `risk-bayes.ts`
 * re-export，既有 import 路径保持兼容。
 */

import { round4 } from '../observe/observability.ts'
import { SPARSE_SAMPLE_GATE, betaPosterior, type BetaPosterior } from './beta-distribution.ts'

// ─────────────────────────── 校准总结（RQ2 前置） ───────────────────────────

/**
 * 一条命中/未命中计数 —— `bayesCalibration` 的最小输入单位。
 *
 * 用 `name` 而不是 id 是为了让报告直接可读；同名会合并（Map），
 * 这在处理「同一插件多次出现」的回放缓冲时是想要的行为。
 */
export interface CalibrationSample {
  /** 插件名（同名的样本会被累加）。 */
  name: string
  /** 命中数。 */
  hits: number
  /** 未命中数。 */
  misses: number
}

/** 单个插件的校准结果。 */
export interface CalibrationEntry extends BetaPosterior {
  /** 插件名。 */
  name: string
}

/**
 * 校准总结 —— 把一组插件的命中/未命中汇总成「整体有多确定」。
 *
 * ## 为什么不是简单平均各插件的均值
 *
 * 12 个插件里有 10 个只有 1 次观测、2 个有 100 次：对 12 个均值取平均，
 * 那 10 个噪声读数各占 1/12，等于让「没证据」与「有证据」等权。
 * 这里给两组读数，各自诚实：
 * - `pooledMean`：**按样本量加权**（= Σ(1+hits) / Σ(2+n)），
 *   衡量「证据总量」下的总体命中率；
 * - `meanOfMeans`：等权平均，衡量「典型插件」的命中率。
 *
 * 两者差得越大，说明插件之间的证据量越不均衡 —— 这本身就是一条要
 * 显示给用户的诊断（面板可据此标「多数插件样本不足」）。
 *
 * ## 诚实边界
 *
 * `undecided` 统计样本不足的插件数；若**全部**不足，`pooled` 仍可算
 * （数学上没问题），但 `decidable` 为 false，调用方不应把它当结论。
 */
export interface BayesCalibration {
  /** 参与的插件数。 */
  plugins: number
  /** 样本量加权均值。 */
  pooledMean: number
  /** 等权均值（各插件后验均值）。 */
  meanOfMeans: number
  /** pooled 的 95% 区间（把全部命中/未命中汇总成一个 Beta 后验再取分位）。 */
  lower95: number
  upper95: number
  /** 汇总样本数与命中数。 */
  totalSamples: number
  totalHits: number
  /** 样本不足（n < 门）的插件数。 */
  undecided: number
  /** 是否至少有一个插件达到样本门。 */
  decidable: boolean
  /** 逐插件读数（按名排序，保证确定性）。 */
  entries: CalibrationEntry[]
}

/**
 * 汇总一组插件样本的贝叶斯校准 —— 供 `riskCalibration` 指标与面板使用。
 *
 * 空输入返回全 0 的**结构化**结果（而不是 undefined）：面板拿到 0 与
 * 拿到 undefined 的处理路径不同，`decidable: false` 已经足够表达
 * 「没有可用结论」，再返 null 只会让调用方多一层分支。
 */
export function bayesCalibration(samples: readonly CalibrationSample[]): BayesCalibration {
  const merged = new Map<string, { hits: number; misses: number }>()
  for (const s of samples) {
    if (!s || typeof s.name !== 'string' || s.name.length === 0) continue
    const cur = merged.get(s.name) ?? { hits: 0, misses: 0 }
    cur.hits += Number.isFinite(s.hits) ? Math.max(0, s.hits) : 0
    cur.misses += Number.isFinite(s.misses) ? Math.max(0, s.misses) : 0
    merged.set(s.name, cur)
  }
  const names = [...merged.keys()].sort()
  const entries: CalibrationEntry[] = []
  let totalHits = 0
  let totalSamples = 0
  let meanSum = 0
  let undecided = 0
  for (const name of names) {
    const raw = merged.get(name)
    const post = betaPosterior(raw?.hits ?? 0, raw?.misses ?? 0)
    entries.push({ name, ...post })
    totalHits += post.hits
    totalSamples += post.samples
    meanSum += post.mean
    if (post.samples < SPARSE_SAMPLE_GATE) undecided += 1
  }
  if (entries.length === 0) {
    return {
      plugins: 0,
      pooledMean: 0,
      meanOfMeans: 0,
      lower95: 0,
      upper95: 0,
      totalSamples: 0,
      totalHits: 0,
      undecided: 0,
      decidable: false,
      entries,
    }
  }
  // 汇总后验 Beta(1+Σhits, 1+Σmisses)：注意**不是**各插件 α′/β′ 的平均，
  // 也不是把各插件 α′/β′ 相加（那会把先验重复计入 P 次）。
  const pooled = betaPosterior(totalHits, totalSamples - totalHits)
  return {
    plugins: entries.length,
    pooledMean: pooled.mean,
    meanOfMeans: meanSum / entries.length,
    lower95: pooled.lower95,
    upper95: pooled.upper95,
    totalSamples,
    totalHits,
    undecided,
    decidable: undecided < entries.length,
    entries,
  }
}

/**
 * 自检：本模块返回的每个数是否都有限 —— 供契约测试遍历调用。
 *
 * 为什么需要它：数值稳定性的失败模式是**静默的**（NaN 会一路穿到面板，
 * 只在渲染时才显形）。把「有限性」做成可被测试断言的显式导出，
 * 比在每个调用点手写 `Number.isFinite` 更难漏。
 */
export function isFinitePosterior(p: BetaPosterior): boolean {
  const values = [p.alpha, p.beta, p.mean, p.mode, p.stdev, p.lower95, p.upper95, p.width95]
  return (
    values.every((v) => Number.isFinite(v)) &&
    p.mean > 0 &&
    p.mean < 1 &&
    p.lower95 > 0 &&
    p.upper95 < 1 &&
    p.lower95 < p.upper95
  )
}

/** 取整到 4 位 —— 与项目其余读数一致的比对口径（仅用于展示/契约比对）。 */
export function roundPosterior4(p: BetaPosterior): BetaPosterior {
  return {
    ...p,
    alpha: round4(p.alpha),
    beta: round4(p.beta),
    mean: round4(p.mean),
    mode: round4(p.mode),
    stdev: round4(p.stdev),
    lower95: round4(p.lower95),
    upper95: round4(p.upper95),
    width95: round4(p.width95),
    evidenceShift: round4(p.evidenceShift),
  }
}
