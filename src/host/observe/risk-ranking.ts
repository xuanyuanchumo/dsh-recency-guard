/**
 * 嫌疑危险度标度 —— 把不可比的加权风险分换算成队列内百分位。
 *
 * 纯函数：输入是嫌疑清单的标量事实，输出是可排序、可解释的排名。
 * 不读盘、不依赖观测数据形状、无副作用。
 */

import { riskScore, type RiskInput } from '../core/lifecycle.ts'
import { round4, sampleConfidence, definedMetric, undefinedMetric } from '../core/metric.ts'
import type { Metric } from '../core/metric.ts'

/** 嫌疑插件的可比危险度等级（文字通道，与 hazardIndex 对应）。 */
export type HazardTier = 'high' | 'medium' | 'low' | 'none'

/** 一行嫌疑排名。 */
export interface RankedRisk {
  bundle: string
  /**
   * 原始加权风险分 ∈ [0,1]。
   *
   * **它不是概率**：权重（0.5/0.3/0.2）是人工先验，不是似然；分数之间
   * 只在**序**上有意义。跨插件比较请用 `hazardIndex`。
   */
  risk: number
  /** 队列内百分位 ∈ [0,1]：把不可比的原始分换算成可比的相对位置。 */
  hazardIndex: number
  /** 等级（high/medium/low/none）。 */
  tier: HazardTier
  label: string
  experimental: boolean
  lastChangeAt: string
}

/**
 * 嫌疑插件的风险排名 + **可比危险度标度**。O(n log n)。
 *
 * 为什么需要 hazardIndex（避免量纲混淆）
 * ------------------------------------
 * `risk` = 0.5·recency + 0.3·experimental + 0.2·frequency 是一个**加权分**：
 * 三项都归一化到 [0,1]，所以和也在 [0,1]，但它不是概率、没有校准。
 * 直接说「这个插件 0.83，很危险」会把读者引向「83% 会崩」的误读。
 * hazardIndex 把原始分映射为**队列内百分位** rank = (#严格低于我的) / (n−1)：
 * - 它只依赖**相对次序**，因此对权重的整体缩放不敏感（这是「可比标度」的关键）；
 * - 0 表示队列里最低，1 表示最高；它是相对的，不是绝对的 ——
 *   队列里只有一个插件时它是 1，但没有比较意义（此时 confidence = 0）。
 *
 * 数据结构：全量排序数组而非大小为 k 的堆 —— 面板要逐行显示**完整**排名，
 * 堆只给前 k 个还得再排一次。n ≤ 100 时全量排序（O(n log n)）更快且稳定；
 * 插件规模上千时应换成最小堆（O(n log k)）。
 *
 * 失效条件：空队列 ⇒ `defined:false`（不是空分数列表）。
 */
export function rankHazards(
  inputs: ReadonlyArray<{
    bundle: string
    experimental: boolean
    lastChangeAt: string
    suspectHits: number
    observations: number
  }>,
  now = Date.now(),
): Metric<RankedRisk[]> {
  const formula = 'risk = 0.5·2^(−age/72h) + 0.3·experimental + 0.2·hits/observations；hazardIndex = (#低于我的)/(n−1)'
  if (inputs.length === 0) {
    return undefinedMetric('没有嫌疑插件可排名', '不可判定', { formula, inputs: { bundles: 0 }, sampleSize: 0 })
  }
  const scored = inputs.map((input) => {
    const riskInput: RiskInput = {
      lastChangeAt: input.lastChangeAt,
      experimental: input.experimental,
      suspectHits: input.suspectHits,
      observations: input.observations,
    }
    return { input, risk: riskScore(riskInput, now) }
  })
  // 降序；同分按名称字典序 —— 稳定且可比对（契约测试要求逐字节一致）。
  scored.sort((a, b) => b.risk - a.risk || a.input.bundle.localeCompare(b.input.bundle))

  const n = scored.length
  const ranked: RankedRisk[] = scored.map((entry, rank) => {
    // 百分位用「排名」而不是「分数」：分数分布未知，排名分布必定均匀。
    const hazardIndex = n === 1 ? 1 : round4((n - 1 - rank) / (n - 1))
    const tier: HazardTier = entry.risk <= 0 ? 'none' : hazardIndex >= 0.75 ? 'high' : hazardIndex >= 0.4 ? 'medium' : 'low'
    return {
      bundle: entry.input.bundle,
      risk: entry.risk,
      hazardIndex,
      tier,
      label: `${entry.input.bundle} 风险 ${entry.risk.toFixed(2)}（${describeRisk(entry.risk)}，相对危险度 ${hazardIndex.toFixed(2)}）`,
      experimental: entry.input.experimental,
      lastChangeAt: entry.input.lastChangeAt,
    }
  })
  return definedMetric(ranked, `嫌疑排名 ${ranked.length} 项（相对危险度按队列百分位）`, {
    formula,
    inputs: { bundles: ranked.length, confidenceNote: 'n=1 时百分位无比较意义' },
    sampleSize: ranked.length,
    confidence: ranked.length > 1 ? sampleConfidence(ranked.length - 1) : 0,
  })
}

/**
 * 风险降序排名（兼容包装）。
 *
 * 保留数组返回形态：既有消费方（快照/面板/测试）按数组使用。
 * 需要白盒元信息时用 `rankHazards`。
 */
export function rankRisks(
  inputs: ReadonlyArray<{
    bundle: string
    experimental: boolean
    lastChangeAt: string
    suspectHits: number
    observations: number
  }>,
  now = Date.now(),
): RankedRisk[] {
  return rankHazards(inputs, now).value ?? []
}

/** 风险等级的文字描述（颜色之外的通道）。 */
export function describeRisk(risk: number): string {
  if (risk >= 0.7) return '高'
  if (risk >= 0.4) return '中'
  if (risk > 0) return '低'
  return '无'
}
