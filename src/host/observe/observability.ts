/**
 * 可观测性 —— 量化指标、白盒透明化与数据结构/算法。
 *
 * ## 三条诚实边界（写死在类型里）
 * 1. **无数据 ⇒ 不给分**（`value: null` + `defined: false`），绝不给 0：
 *    「没有崩溃记录」不等于「崩溃率为 0」。
 * 2. **分母为 0 ⇒ 比率不可判定**（不是 0）。
 * 3. **颜色/评分不是唯一通道**：每个读数都带可读文本（`label`），
 *    灰度打印、屏幕阅读器与截图核对都不依赖颜色。
 *
 * ## 白盒契约
 * 每个派生量都返回 `formula`（定义式）、`inputs`（输入摘要）、
 * `sampleSize`（样本量）、`confidence`（样本充分度指数），
 * 或在不可判定时返回 `defined: false` + `reason`（此时 `value === null`）。
 *
 * `confidence` 是**样本充分度降级指数** conf(n) = 1 − 1/√n，**不是覆盖概率**：
 * 它的唯一用途是让前端在样本少时标「低置信」，当 p 值使用是误读。
 *
 * 位数纪律：派生量的**显示位数**按样本量降级（见 `displayDigits`），
 * 内部值统一 4 位小数只为可逐字节比对 —— 位数不得超出样本能支撑的分辨率。
 *
 * ## 模块边界（cycle-36 拆分：842 → 4 个领域文件）
 *
 * - `series-stats.ts`：序列原语（RingBuffer / 分位数 / EWMA）—— 无模型依赖。
 * - `interval-models.ts`：间隔统计、EWMA 趋势、CUSUM 变点、崩溃压力。
 * - `risk-ranking.ts`：加权风险分 → 队列内百分位（hazardIndex）。
 * - 本文件：比率指标（crashRate / meanRecoveryTime / detectionRate / isolationPurity）
 *   与快照聚合（computeMetrics / trendMetric），并**re-export** 上述模块的
 *   全部公开符号，既有调用方的 import 路径不变。
 *
 * ## 模型清单（定义式 / 假设 / 失效条件 / 复杂度）
 *
 * | 模型 | 定义式 | 假设 | 失效条件 | 复杂度 |
 * |---|---|---|---|---|
 * | `crashRate` | 崩溃次数 / 观测启动次数 | 每次启动是独立观测 | 观测数 0 ⇒ 不可判定 | O(n) |
 * | `crashPressure` | EWMA(0/1 启动信号)，α = 1−2^(−1/H) | 时间局部性：越近越重 | 无观测 ⇒ 不可判定 | O(n) |
 * | `crashIntervalStats` | 间隔序列的中位/均值/CV/MAD/IQR | 间隔可加、同一时基 | 崩溃数 < 2 ⇒ 不可判定；全 0 间隔 ⇒ CV 不可判定 | O(n log n) |
 * | `cusumChangePoint` | S_i = max(0, S_{i−1} + (k·q − g_i))，q = P75(g) | 间隔独立同分布、变点后均值下移 | 崩溃数 < 2、q = 0（同刻崩溃）⇒ 不可判定 | O(n log n) |
 * | `intervalSurvival` | 指数 λ̂ = 1/ḡ；Weibull 形状由轮廓似然解 g(k)=0 | 无删失（每次间隔完整观测）、间隔 i.i.d. | 间隔数 < 3、含 0 间隔、全等间隔 ⇒ 不可判定 | O(k·iters)，iters 固定 100 |
 * | `intervalTrend` | ratio = EWMA_H(g)/median(g)（去暖机偏置） | 近期水平可用指数遗忘估计 | 间隔数 < 2、中位间隔 0 ⇒ 不可判定 | O(n) |
 * | `hazardIndex` | 队列内百分位 (#低于我的 / (n−1)) | 队列是同一总体的一次抽样 | 队列为空 ⇒ 不可判定 | O(n log n) |
 * | `crashTrend`（lifecycle） | 间隔序列对序号的最小二乘斜率 | 间隔线性变化 | 间隔数 < 2 ⇒ slope 记 0（此处用 `trendMetric` 包装为不可判定） | O(n) |
 *
 * 数据结构与算法的选型（都要说明复杂度，否则下一个维护者会「优化」错方向）：
 * - 精确分位数 / 环形缓冲 / Top-K 排序的取舍见 `series-stats.ts` 与 `risk-ranking.ts` 头注。
 */

import { crashTrend, type TrendResult } from '../core/lifecycle.ts'
import { intervalSurvival, type SurvivalFit } from './survival.ts'
import { controlBand, type ControlBand } from './control-band.ts'
import {
  undefinedMetric,
  definedMetric,
  sampleConfidence,
  displayDigits,
  round4,
  variance,
  crashSeries,
} from '../core/metric.ts'
import type { CrashSeries, Metric, MetricMeta } from '../core/metric.ts'
import { crashIntervalStats, intervalTrend, cusumChangePoint, crashPressure } from './interval-models.ts'
import type { IntervalStats, IntervalTrend, ChangePoint } from './interval-models.ts'

// re-export（v0.15 拆环 + cycle-36 领域拆分）：契约、序列原语、间隔模型与风险排名
// 已分别下沉到 core/metric、series-stats、interval-models、risk-ranking。
// 保留 re-export 让既有调用方（preventive、snapshot、测试、client 侧类型）不必全量改 import；
// survival / control-band 直接依赖 core/metric 与 series-stats ⇒ 不存在值依赖环。
//
// **类型与值分开导出**：把接口名写进普通 export 块会被 tsx/esbuild 当成运行时值，
// import 方拿到 "does not provide an export named 'Metric'"（前一次尝试实测踩到）。
export {
  undefinedMetric,
  definedMetric,
  sampleConfidence,
  displayDigits,
  round4,
  variance,
  crashSeries,
}
export type { CrashSeries, Metric, MetricMeta }
export { RingBuffer, tailWindow, median, medianAbsoluteDeviation, quantile, ewma, ewmaLevel, ewmaAlpha } from './series-stats.ts'
export { crashIntervalStats, intervalTrend, cusumChangePoint, crashPressure }
export type { IntervalStats, IntervalTrend, ChangePoint }
export { rankHazards, rankRisks, describeRisk } from './risk-ranking.ts'
export type { HazardTier, RankedRisk } from './risk-ranking.ts'

export interface Observation {
  /** 启动时刻。 */
  at: string
  /** 该次启动是否崩溃结束。 */
  crashed: boolean
  /**
   * 该次启动的 pid（从 `dsh 启动 pid=N` 解析；旧 journal 缺失时为 undefined）。
   *
   * 为什么需要它：崩溃记录有两种写法 —— 退出处理器当场写一条 `crash-detected`，
   * 下一次启动又会写一条「上次运行以退出码 N 结束」的检测记录。没有 pid 时
   * 只能按「最近一条启动」归因，会把**下一次**启动误标成崩溃（实测 journal
   * 里两个 pid 连续启动、崩溃记录却属于前一个）。pid 让归因变成精确匹配。
   */
  pid?: number
  /**
   * 崩溃时刻（ISO）。只有 `crashTimeReliable=true` 时才能用于间隔/恢复统计。
   *
   * 哨兵记录带 `at`（退出处理器写哨兵的时刻）⇒ 可信；异常终止记录只在
   * **下一次启动**被发现，`t` 是检测时刻而不是死亡时刻 ⇒ 不可信，不能拿它
   * 当恢复耗时或生存分析的间隔。
   */
  crashedAt?: string
  /** `crashedAt` 是否是可复核的死亡时刻（而非下次启动的检测时刻）。 */
  crashTimeReliable?: boolean
  /**
   * 崩溃后下一次**未再崩溃**的启动与本崩溃之间的间隔（毫秒）。
   *
   * 只有可靠崩溃时刻 + 下一轮启动最终没有崩溃时才给出；否则缺席
   * （`meanRecoveryTime` 汇总时按「不可判定」处理，绝不补 0）。
   */
  recoveryMs?: number
  /** 该次崩溃是否被守护检出。 */
  detected?: boolean
}

/** 崩溃率。 */
export function crashRate(observations: readonly Observation[]): Metric<number> {
  if (observations.length === 0) {
    return undefinedMetric('没有启动观测记录', '不可判定', { formula: 'crashes / starts', sampleSize: 0 })
  }
  const crashed = observations.filter((o) => o.crashed).length
  const rate = crashed / observations.length
  return definedMetric(round4(rate), `${crashed}/${observations.length} 次启动崩溃（${pct(rate)}）`, {
    formula: 'crashes / starts',
    inputs: { starts: observations.length, crashes: crashed },
    sampleSize: observations.length,
    confidence: sampleConfidence(observations.length),
  })
}

/** 平均恢复耗时（毫秒）。 */
export function meanRecoveryTime(observations: readonly Observation[]): Metric<number> {
  const samples = observations.map((o) => o.recoveryMs).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
  if (samples.length === 0) {
    return undefinedMetric('没有成功的恢复样本', '不可判定', {
      formula: 'mean(recoveryMs)',
      inputs: { observationCount: observations.length },
      sampleSize: 0,
    })
  }
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  return definedMetric(Math.round(mean), `平均 ${(mean / 1000).toFixed(2)} 秒（${samples.length} 个样本）`, {
    formula: 'mean(recoveryMs)',
    inputs: { recoverySamples: samples.length, minMs: Math.min(...samples), maxMs: Math.max(...samples) },
    sampleSize: samples.length,
    confidence: sampleConfidence(samples.length),
  })
}

/** 崩溃检出率。 */
export function detectionRate(observations: readonly Observation[]): Metric<number> {
  const crashes = observations.filter((o) => o.crashed)
  if (crashes.length === 0) {
    return undefinedMetric('没有崩溃样本', '不可判定', {
      formula: 'detected / crashes',
      inputs: { starts: observations.length },
      sampleSize: 0,
    })
  }
  const detected = crashes.filter((o) => o.detected === true).length
  const rate = detected / crashes.length
  return definedMetric(round4(rate), `检出 ${detected}/${crashes.length} 次崩溃`, {
    formula: 'detected / crashes',
    inputs: { crashes: crashes.length, detected },
    sampleSize: crashes.length,
    confidence: sampleConfidence(crashes.length),
  })
}

/**
 * 隔离纯度 —— 衡量分区之间有没有串扰。
 *
 * 定义：未发生串扰的分区 / 全部分区。
 * 一个分区「串扰」= 它的恢复决策影响了其它分区的启动结果。
 * 数据来源：每个分区启动后检查「本分区的决策是否被别处消费」。
 */
export function isolationPurity(
  partitions: ReadonlyArray<{ key: string; contaminated: boolean }>,
): Metric<number> {
  if (partitions.length === 0) {
    return undefinedMetric('没有分区记录', '不可判定', { formula: 'clean / partitions', sampleSize: 0 })
  }
  const clean = partitions.filter((p) => !p.contaminated).length
  const rate = clean / partitions.length
  return definedMetric(round4(rate), `${clean}/${partitions.length} 个分区无串扰（${pct(rate)}）`, {
    formula: 'clean / partitions',
    inputs: { partitions: partitions.length, clean },
    sampleSize: partitions.length,
    confidence: sampleConfidence(partitions.length),
  })
}

// 控制带（休哈特）已拆到 control-band.ts；生存分析已拆到 survival.ts；
// 间隔模型已拆到 interval-models.ts；危险度标度已拆到 risk-ranking.ts ——
// 复杂度预算按文件计分，把「一个数学模型一个文件」当作拆分粒度。

// ─────────────────────────── 快照 ───────────────────────────

/** 全部量化指标的一个快照。 */
export interface MetricsSnapshot {
  crashRate: Metric<number>
  meanRecoveryTime: Metric<number>
  detectionRate: Metric<number>
  isolationPurity: Metric<number>
  /** 崩溃间隔统计（中位/均值/CV/MAD/IQR；崩溃数 < 2 时不可判定）。 */
  intervals: Metric<IntervalStats>
  /** CUSUM 变点检测（崩溃密度何时开始上行；无上行时不可判定）。 */
  changePoint: Metric<ChangePoint>
  /**
   * 崩溃压力（EWMA 平滑的近期崩溃速率 ∈ [0,1]；无观测样本时不可判定）。
   *
   * cycle-4 补：`ewma` 半衰期模型此前已实现并有单测，但从未进快照 ——
   * 「生产了没人消费」的过度生产缺口由契约分析暴露后补上这条消费链。
   */
  crashPressure: Metric<number>
  /** 间隔的生存/危险率视角（指数 + Weibull；间隔 < 3 时不可判定）。 */
  survival: Metric<SurvivalFit>
  /** 间隔离散度的 EWMA 趋势（去暖机偏置；间隔 < 2 时不可判定）。 */
  intervalTrend: Metric<IntervalTrend>
  /** 崩溃间隔的休哈特控制带（单值-MR；间隔 < 2 时不可判定）。 */
  controlBand: Metric<ControlBand>
  /**
   * 原始趋势结果（兼容字段，由 lifecycle.crashTrend 提供）。
   *
   * 注意：样本不足时它以 `slope: 0 / verdict: 'stable'` 表示 —— 那是
   * 「无数据」而不是「平稳」。需要诚实边界时读 `trendMetric`。
   */
  trend: TrendResult
  /** 上一条的诚实包装：间隔样本 < 2 ⇒ `defined:false`（不把无数据当平稳）。 */
  trendMetric: Metric<TrendResult>
  stabilityScore: number
}

/**
 * 计算全部指标。
 *
 * 崩溃序列统一由 `crashSeries` 归一（升序 + 标签对齐），
 * 因此 CUSUM 的变点能落到「哪一次崩溃」而不仅是数组下标，
 * 且时间倒序输入不会静默产生负间隔。
 *
 * **标签与时刻必须同源过滤**（cycle-36 修复）：先把 `at` 不可解析的崩溃观测
 * 剔除，再由同一条已过滤列表派生 `crashTimes` 与 `crashLabels`。旧实现先用
 * `filter(Number.isFinite)` 筛时刻、却把未筛的 `crashed.map(o => o.at)` 当标签，
 * 一旦某条崩溃记录的 `at` 损坏，后面所有标签会整体错位一位 —— 变点会归因到
 * 错误的崩溃时刻。
 */
export function computeMetrics(
  observations: Observation[],
  stabilityScore: number,
  partitions: Array<{ key: string; contaminated: boolean }>,
  now = Date.now(),
): MetricsSnapshot {
  const crashed = observations.filter((o) => o.crashed && Number.isFinite(Date.parse(o.at)))
  const crashTimes = crashed.map((o) => Date.parse(o.at))
  const crashLabels = crashed.map((o) => o.at)
  const trend = crashTrend(crashTimes, now)
  return {
    crashRate: crashRate(observations),
    meanRecoveryTime: meanRecoveryTime(observations),
    detectionRate: detectionRate(observations),
    isolationPurity: isolationPurity(partitions),
    intervals: crashIntervalStats(crashTimes),
    changePoint: cusumChangePoint(crashTimes, crashLabels),
    crashPressure: crashPressure(observations),
    survival: intervalSurvival(crashTimes),
    intervalTrend: intervalTrend(crashTimes),
    controlBand: controlBand(crashTimes),
    trend,
    trendMetric: trendMetric(trend),
    stabilityScore,
  }
}

/**
 * 把 `crashTrend` 的原始结果包成诚实读数。
 *
 * `crashTrend.samples` 是**间隔数**（崩溃数 − 1）。间隔数 < 2 时回归的
 * 自变量只有一个点，斜率的 0 是「没有信息」，不是「趋势平稳」——
 * 这里必须转成 `defined:false`，否则面板会把「数据不足」渲染成绿字平稳。
 */
export function trendMetric(trend: TrendResult): Metric<TrendResult> {
  const formula = 'b = Σ(x−x̄)(y−ȳ)/Σ(x−x̄)²，x = 间隔序号，y = 间隔长度（小时）'
  if (trend.samples < 2) {
    return undefinedMetric('间隔样本 < 2，回归斜率无自由度（不是「趋势平稳」）', '不可判定', {
      formula,
      inputs: { gaps: trend.samples, verdict: trend.verdict },
      sampleSize: trend.samples,
    })
  }
  const verdictLabel = trend.verdict === 'worsening' ? '变密（恶化）' : trend.verdict === 'improving' ? '变稀（改善）' : '平稳'
  return definedMetric(trend, `${verdictLabel}：斜率 ${trend.rawSlope} 小时/次（${trend.samples} 个间隔）`, {
    formula,
    inputs: { gaps: trend.samples, rawSlope: trend.rawSlope, threshold: trend.threshold, verdict: trend.verdict },
    sampleSize: trend.samples,
    confidence: sampleConfidence(trend.samples),
  })
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}
