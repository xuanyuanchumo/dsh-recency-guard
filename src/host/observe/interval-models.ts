/**
 * 间隔模型 —— 回答「崩溃是不是在变密、从哪一次开始变密、近期压力多大」。
 *
 * 三个模型共用同一个输入口径：**相邻崩溃间隔** g_i = t_{i+1} − t_i（由
 * `core/metric` 的 `crashSeries` 统一升序并过滤非有限值）。
 * 为什么强制回归间隔：时间戳与累计计数都不携带方向（斜率恒 1 / 方向丢失
 * 是实测踩过的坑），只有间隔能表达「变密 / 变稀」。
 *
 * | 模型 | 定义式 | 回答的问题 |
 * |---|---|---|
 * | `crashIntervalStats` | 间隔的中位/均值/CV/MAD/IQR | 离散程度有多大 |
 * | `intervalTrend` | ratio = EWMA_H(g)/median(g)（去暖机偏置） | 当前水平 vs 历史基准 |
 * | `cusumChangePoint` | S_i = max(0, S_{i−1} + (k·q − g_i))，q = P75(g) | 持续漂移从哪次开始 |
 * | `crashPressure` | EWMA(0/1 启动信号)，α = 1−2^(−1/H) | 近期崩溃密度 ∈ [0,1] |
 */

import { round4, variance, crashSeries, sampleConfidence, displayDigits, definedMetric, undefinedMetric } from '../core/metric.ts'
import type { Metric, MetricMeta } from '../core/metric.ts'
import { median, medianAbsoluteDeviation, quantile, ewma, ewmaLevel, tailWindow } from './series-stats.ts'
import type { Observation } from './observability.ts'

/** 间隔序列的鲁棒统计。 */
export interface IntervalStats {
  /** 中位间隔（毫秒，鲁棒中心）。 */
  medianMs: number
  /** 平均间隔（毫秒）。 */
  meanMs: number
  /** 变异系数 = 标准差/均值；样本 < 2 或均值为 0 时为 null（分母为 0 不是 0）。 */
  cv: number | null
  /** cv 不可判定时的原因。 */
  cvReason?: string
  /** 中位数绝对偏差（毫秒，抗离群离散度）。 */
  madMs: number
  /** 四分位距（毫秒）。 */
  iqrMs: number
  minMs: number
  maxMs: number
}

/**
 * 崩溃间隔的统计 —— 回答「崩溃是不是在变密」。
 *
 * 定义式：g_i = t_{i+1} − t_i；中心用中位数（抗离群），离散度同时给
 * CV = σ/μ（对离群敏感）与 MAD（抗离群），并附 IQR 便于画箱线。
 *
 * 失效条件：崩溃数 < 2（没有间隔）⇒ 不可判定；间隔数 < 2 ⇒ CV 无意义（null）；
 * 均值 = 0（全部崩溃同刻）⇒ CV 分母为 0 ⇒ null。
 *
 * 复杂度：排序主导 O(n log n)。
 */
export function crashIntervalStats(crashTimes: readonly number[]): Metric<IntervalStats> {
  const { times, gaps } = crashSeries(crashTimes)
  if (times.length < 2) {
    return undefinedMetric('至少需要两次崩溃才能计算间隔', '不可判定', {
      formula: 'g_i = t_{i+1} − t_i',
      inputs: { crashes: times.length, gaps: 0 },
      sampleSize: times.length,
    })
  }
  const medianGap = median(gaps)
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length
  // 离散度需要「≥2 个间隔」才有自由度：单间隔的样本标准差恒为 0，那不是
  // 「完全规则」，而是**没有信息** —— 必须给 null，绝不能给 0（铁律）。
  const dispersion = gaps.length < 2 || mean === 0 ? null : round4(Math.sqrt(variance(gaps, mean)) / mean)
  const stats: IntervalStats = {
    medianMs: Math.round(medianGap),
    meanMs: Math.round(mean),
    cv: dispersion,
    madMs: Math.round(medianAbsoluteDeviation(gaps)),
    iqrMs: Math.round(quantile(gaps, 0.75) - quantile(gaps, 0.25)),
    minMs: Math.round(Math.min(...gaps)),
    maxMs: Math.round(Math.max(...gaps)),
  }
  if (gaps.length < 2) stats.cvReason = '间隔样本 < 2，离散度无自由度'
  else if (dispersion === null) stats.cvReason = '全部间隔为 0（均值 0 ⇒ 分母为 0），离散度不可判定'

  const digits = displayDigits(gaps.length)
  return definedMetric(
    stats,
    `中位间隔 ${(medianGap / 1000).toFixed(digits)} 秒，变异系数 ${stats.cv ?? '—'}（${gaps.length} 个间隔）`,
    {
      formula: 'median(g), CV = σ_g/μ_g, MAD = median|g − median(g)|',
      inputs: {
        gaps: gaps.length,
        minMs: stats.minMs,
        maxMs: stats.maxMs,
        madMs: stats.madMs,
        iqrMs: stats.iqrMs,
        cvReason: stats.cvReason ?? null,
      },
      sampleSize: gaps.length,
      confidence: sampleConfidence(gaps.length),
    },
  )
}

export interface IntervalTrend {
  /** 去暖机偏置的近期间隔水平（毫秒）。 */
  recentMs: number
  /** 全序列中位间隔（毫秒，基准）。 */
  baselineMs: number
  /** recent / baseline；<1 ⇒ 间隔变短 ⇒ 崩溃变密。 */
  ratio: number
  /** 方向判定（对数对称阈值：ratio ≤ 0.75 变密、≥ 1.333 变稀）。 */
  direction: 'denser' | 'steady' | 'sparser'
  /** 参与计算的间隔数（窗口裁剪后）。 */
  window: number
}

/** 变密判定的下阈 0.75 = exp(−0.288)，变稀上阈 1.333 = exp(+0.288)：对数空间对称。 */
const TREND_DENSER_RATIO = 0.75
const TREND_SPARSER_RATIO = 4 / 3

/**
 * 间隔趋势（EWMA 视角）—— 回答「最近的崩溃是不是比历史更密」。
 *
 * 定义式：recent = EWMA_H(g) / (1 − (1−α)^n)；baseline = median(g)；
 * ratio = recent / baseline；ratio ≤ 0.75 ⇒ 变密，≥ 1.333 ⇒ 变稀。
 *
 * 与 CUSUM 的分工：CUSUM 检测**持续漂移**（累积证据、有阈值告警），
 * 本模型只给**当前水平**与历史基准的比值（瞬时视图，不告警）。
 * 与 crashTrend 的分工：crashTrend 回归间隔对**序号**的斜率（全局线性趋势），
 * 本模型是指数遗忘的**近期水平**（局部/即时）。
 *
 * 假设与失效条件：
 * - 间隔 i.i.d. 且时基一致；间隔数 < 2 ⇒ 不可判定。
 * - 基准 = 0（全部崩溃同刻）⇒ 比值分母为 0 ⇒ 不可判定，绝不填 0。
 * - **必须用去偏 EWMA**：零种子在短序列上会凭空报「变密」（见 `ewmaLevel`）。
 *
 * 复杂度 O(n)；`window > 0` 时用环形缓冲只保留最近 W 个间隔，额外内存 O(W)。
 */
export function intervalTrend(crashTimes: readonly number[], halfLife = 3, window = 0): Metric<IntervalTrend> {
  const { gaps } = crashSeries(crashTimes)
  const used = tailWindow(gaps, window)
  if (used.length < 2) {
    return undefinedMetric('至少需要 2 个崩溃间隔才能判定走向', '不可判定', {
      formula: 'ratio = EWMA_H(g)/median(g)',
      inputs: { gaps: gaps.length, window: used.length, halfLife },
      sampleSize: used.length,
    })
  }
  const baseline = median(used)
  if (!(baseline > 0)) {
    return undefinedMetric('基准间隔为 0（全部崩溃发生在同一时刻），比值不可判定', '不可判定', {
      formula: 'ratio = EWMA_H(g)/median(g)',
      inputs: { gaps: used.length, halfLife, baselineMs: 0 },
      sampleSize: used.length,
    })
  }
  const recent = ewmaLevel(used, halfLife)
  const ratio = recent / baseline
  const direction: IntervalTrend['direction'] =
    ratio <= TREND_DENSER_RATIO ? 'denser' : ratio >= TREND_SPARSER_RATIO ? 'sparser' : 'steady'
  const value: IntervalTrend = { recentMs: Math.round(recent), baselineMs: Math.round(baseline), ratio: round4(ratio), direction, window: used.length }
  const verb = direction === 'denser' ? '变密' : direction === 'sparser' ? '变稀' : '平稳'
  return definedMetric(
    value,
    `近期间隔 ${(recent / 1000).toFixed(displayDigits(used.length))} 秒 / 基准 ${(baseline / 1000).toFixed(displayDigits(used.length))} 秒 = ${value.ratio}（${verb}）`,
    {
      formula: 'ratio = EWMA_H(g) / median(g)，EWMA 已按 1−(1−α)^n 去暖机偏置',
      inputs: { gaps: used.length, totalGaps: gaps.length, halfLife, ratio: value.ratio, direction },
      sampleSize: used.length,
      confidence: sampleConfidence(used.length),
    },
  )
}

/** CUSUM 变点结果（白盒：统计量、基准、阈值都随结果一起返回）。 */
export interface ChangePoint {
  /** 变点落在第几次崩溃（1-based）。 */
  index: number
  /** 变点崩溃的时刻标签（无标签时为 null）。 */
  at: string | null
  /** 触发时的 CUSUM 统计量 S。 */
  statistic: number
  /** 基准间隔 q = P75(g)（毫秒）。 */
  baselineMs: number
  /** 告警阈 A = alarmFactor · q（毫秒）。 */
  thresholdMs: number
  /** 触发处的间隔 g_i（毫秒）。 */
  gapMs: number
}

/**
 * CUSUM 变点检测 —— 回答「崩溃密度是从哪一次开始上行的」。
 *
 * 数学模型
 * --------
 * 输入是**相邻崩溃间隔** g_i（毫秒）——CLAUDE.md 铁律：回归时间戳或累计
 * 计数都不携带方向（斜率恒 1 / 方向丢失是实测踩过的坑），只有间隔能表达
 * 「变密/变稀」。以 **P75 分位** q 为「正常水平」，容差系数 k = 0.75：
 *
 *   S_i = max(0, S_{i−1} + (k·q − g_i))，告警阈 A = a·q（a = 1.5）
 *
 * 为什么基准不用中位数：中位数的定义保证约一半样本低于它 ——
 * 「间隔低于 0.75×中位数」的样本太少，S 几乎不可能累计到阈值，
 * 检测器对真实的密度变化**结构性失明**（cycle-3 实测）。P75 之下只有
 * 25% 的样本，只有**持续显著变密**才能把 S 推过告警阈 —— 这正是
 * CUSUM 对「漂移」而非「尖峰」敏感的语义（尖峰用 EWMA/中位数已足够）。
 *
 * 假设：间隔独立同分布，变点之后均值下移（崩溃变密）。间隔越短 ⇒
 * 增量越大 ⇒ 恰好在「变密」处告警；间隔稳定或变稀时增量恒为负，S 被钳在 0。
 *
 * 失效条件（全部 `defined:false`）：
 * - 崩溃数 < 2（没有间隔）；
 * - 基准 q = 0（≥75% 的间隔为 0，即多次崩溃挤在同一时刻）⇒ 统计量无尺度可比；
 * - 未出现持续变密（这是「未检出」，不是「密度为零」）。
 *
 * 为什么不用二分/回归找变点：间隔序列通常只有 2~10 个样本，单次 O(n log n)
 * 扫描足够，且阈值语义（0.75q / 1.5q）可以直接解释给用户。
 */
export function cusumChangePoint(
  crashTimes: readonly number[],
  labels: readonly string[] = [],
  toleranceFactor = 0.75,
  alarmFactor = 1.5,
): Metric<ChangePoint> {
  const { labels: sortedLabels, gaps } = crashSeries(crashTimes, labels)
  const formula = 'S_i = max(0, S_{i−1} + (k·q − g_i))，q = P75(g)，A = a·q'
  const meta = (inputs: Record<string, number | string | null>): MetricMeta => ({
    formula,
    inputs,
    sampleSize: gaps.length,
    confidence: sampleConfidence(gaps.length),
  })
  if (gaps.length < 1) {
    return undefinedMetric('至少需要两次崩溃才能检测密度变化', '不可判定', meta({ crashes: gaps.length + 1, gaps: gaps.length }))
  }
  const baseline = quantile(gaps, 0.75)
  if (!(baseline > 0)) {
    return undefinedMetric('基准间隔为 0（多数崩溃挤在同一时刻），CUSUM 统计量无尺度可比', '不可判定', meta({ gaps: gaps.length, baselineMs: 0 }))
  }
  const threshold = baseline * alarmFactor
  let s = 0
  for (let i = 0; i < gaps.length; i += 1) {
    s = Math.max(0, s + (baseline * toleranceFactor - gaps[i]))
    if (s > threshold) {
      // 变点 = 变密后的第一次崩溃：gaps[i] 连接第 i+1 与第 i+2 次（1-based），
      // 密度上行体现在第 i+2 次崩溃上。
      const value: ChangePoint = {
        index: i + 2,
        at: sortedLabels[i + 1] ?? null,
        statistic: round4(s),
        baselineMs: Math.round(baseline),
        thresholdMs: Math.round(threshold),
        gapMs: Math.round(gaps[i]),
      }
      return definedMetric(
        value,
        `崩溃密度自第 ${value.index} 次崩溃起上行（间隔 ${(gaps[i] / 1000).toFixed(1)}s < 基准 ${(baseline / 1000).toFixed(1)}s，S=${(value.statistic / 1000).toFixed(1)}s > A=${(threshold / 1000).toFixed(1)}s）`,
        meta({
          gaps: gaps.length,
          baselineMs: value.baselineMs,
          thresholdMs: value.thresholdMs,
          statistic: value.statistic,
          toleranceFactor,
          alarmFactor,
        }),
      )
    }
  }
  return undefinedMetric('未检测到密度上行（崩溃间隔稳定或变稀）', '未检出', meta({ gaps: gaps.length, baselineMs: Math.round(baseline), thresholdMs: Math.round(threshold) }))
}

/**
 * 崩溃压力 —— EWMA 平滑的「近期崩溃密度」∈ [0,1]。O(n)。
 *
 * 数学模型：把启动序列编码成 0/1 信号（1 = 崩溃），对信号做 EWMA
 * （半衰期默认 5 次启动）：s_t = α·x_t + (1−α)·s_{t−1}。
 *
 * 为什么不是 crashRate（整体比率）：crashRate 对「很久以前崩过一次」与
 * 「刚刚连崩两次」给出同一个数 —— 时间局部性丢失。EWMA 用指数遗忘表达
 * 「多久算近期」，半衰期 5 次启动 ≈ 用户感知的「最近一段时间的状态」。
 *
 * 诚实边界：无观测样本时不可判定（null），而非给 0（「没数据」≠「没压力」）。
 * 全平稳序列的 0 是**真值**（有数据且每次都没崩），两者语义不同。
 * 已知偏差：零种子使早期读数**偏低**（保守），需要无偏水平时用 `ewmaLevel`。
 */
export function crashPressure(observations: readonly Observation[], halfLife = 5): Metric<number> {
  if (observations.length === 0) {
    return undefinedMetric('没有启动观测记录', '不可判定', {
      formula: 's_t = α·x_t + (1−α)·s_{t−1}，α = 1 − 2^(−1/H)',
      inputs: { starts: 0, halfLife },
      sampleSize: 0,
    })
  }
  const signal: number[] = observations.map((o) => (o.crashed ? 1 : 0))
  const pressure = ewma(signal, halfLife)
  const crashed = signal.reduce((a, b) => a + b, 0)
  return definedMetric(pressure, `近期崩溃压力 ${pressure.toFixed(2)}（半衰期 ${halfLife} 次启动）`, {
    formula: 's_t = α·x_t + (1−α)·s_{t−1}，α = 1 − 2^(−1/H)，x ∈ {0,1}',
    inputs: { starts: observations.length, crashes: crashed, halfLife },
    sampleSize: observations.length,
    confidence: sampleConfidence(observations.length),
  })
}
