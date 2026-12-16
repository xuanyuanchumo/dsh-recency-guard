/**
 * 生命周期阶段转移的**马尔可夫链视角**（v0.10 · R11 可观测性增强）。
 *
 * ## 为什么是马尔可夫而不是直接数迁移次数
 *
 * 迁移历史是一串 `(from, to)` 序列。直接数次数只能回答「哪个迁移最多」，
 * 回答不了「这个系统的**行为模式**」：
 * - **转移概率矩阵**给每个阶段一个「去向分布」—— monitoring 有 80% 回到
 *   自己（健康值守）还是有 40% 掉进 crashed（高危巡逻），一行读数见分晓；
 * - **平稳分布**（幂法迭代）回答「长期来看守护花在哪」：若 crashed 的
 *   平稳占比高，说明这个 profile 的插件生态在持续引发崩溃，归档/重装
 *   才是根治，面板反复「恢复成功」只是止痛。
 *
 * ## 诚实边界（本插件铁律）
 *
 * 样本不足（迁移数 = 0）⇒ `stationary:null`；幂法未在 200 轮内收敛时
 * **保留最后一次迭代值**但 `converged:false`（面板据此标注「未收敛」，绝不
 * 把它当成收敛分布）。把未收敛值丢掉会让排障时看不到「迭代到哪了」。
 *
 * ## 复杂度
 *
 * 构建 O(T)（T = 迁移数），幂法 O(K·S²)（K = 迭代数 ≤ 200，S = 阶段数 = 6）。
 * S 是常数，整体线性于迁移历史长度。
 */

/** 生命周期阶段（与 lifecycle.ALL_STAGES 同序；客户端不 import 宿主常量，这里独立声明）。 */
export const MARKOV_STAGES = ['idle', 'monitoring', 'crashed', 'deciding', 'stabilizing', 'recovered'] as const

export type MarkovStage = (typeof MARKOV_STAGES)[number]

/** 一条迁移记录的最小形状（与 lifecycle.StageTransition 兼容的窄投影）。 */
export interface MarkovTransition {
  from: string
  to: string
}

/** 转移概率矩阵的行（一个阶段的去向分布）。 */
export interface MarkovRow {
  /** 行阶段 id。 */
  stage: MarkovStage
  /** 去向计数：`Record<阶段 id, 次数>`（缺键 = 0）。 */
  counts: Record<string, number>
  /** 行总计（迁出次数；0 = 从未迁出，概率行不可判定）。 */
  total: number
  /** 去向概率（total > 0 时才有；键同 counts）。 */
  probabilities: Record<string, number> | null
  /** 人读标签（含「无迁出样本」这类诚实说明）。 */
  label: string
}

/** 马尔可夫分析结果（快照契约）。 */
export interface MarkovAnalysis {
  /** 转移计数矩阵（含行合计）。 */
  rows: MarkovRow[]
  /** 平稳分布（幂法结果；样本为 0 时 null。`converged:false` = 最后一次迭代值，仅供诊断）。 */
  stationary: Record<string, number> | null
  /** 平稳分布是否收敛（‖π_{k+1}−π_k‖∞ < ε）。 */
  converged: boolean
  /** 迁移样本数（矩阵的总计数，即有效 from→to 对数）。 */
  samples: number
  /** 人读摘要（每行一个事实，面板逐行渲染）。 */
  label: string
}

/** 幂法迭代上限（S=6 的随机矩阵几十次内必收敛，200 是安全上限）。 */
const POWER_ITERATIONS = 200

/** 收敛阈值（L∞ 距离；1e-9 对四位小数显示足够）。 */
const EPSILON = 1e-9

/**
 * 从迁移历史构建马尔可夫分析。
 *
 * @param transitions 迁移历史（时间升序；乱序不影响计数，只影响「最后状态」语义）
 */
export function markovAnalysis(transitions: readonly MarkovTransition[]): MarkovAnalysis {
  const rows: MarkovRow[] = MARKOV_STAGES.map((stage) => ({
    stage,
    counts: {},
    total: 0,
    probabilities: null,
    label: '',
  }))
  const byStage = new Map<string, MarkovRow>(rows.map((row) => [row.stage, row]))

  // 未知阶段名（状态机白名单之外）不进矩阵 —— 计入 samples 会虚增置信度，
  // 丢弃并在 label 里说明是「白名单外迁移」。当前状态机不会产生它们，
  // 但 journal 是持久数据，旧版本/手改数据可能带进来。
  let unknown = 0
  let samples = 0
  for (const transition of transitions) {
    const from = byStage.get(transition.from)
    if (!from || !byStage.has(transition.to)) {
      unknown += 1
      continue
    }
    from.counts[transition.to] = (from.counts[transition.to] ?? 0) + 1
    from.total += 1
    samples += 1
  }

  // 概率行：total > 0 才可判定（0/0 不是 0，是「从未迁出」）。
  for (const row of rows) {
    if (row.total === 0) {
      row.label = `${row.stage}：无迁出样本`
      continue
    }
    const probabilities: Record<string, number> = {}
    for (const [to, count] of Object.entries(row.counts)) {
      probabilities[to] = Math.round((count / row.total) * 10000) / 10000
    }
    row.probabilities = probabilities
    const top = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]
    row.label = `${row.stage} → ${top?.[0] ?? '?'} ${((top?.[1] ?? 0) * 100).toFixed(0)}%（${row.total} 次迁出）`
  }

  // 平稳分布：幂法 π_{k+1} = π_k · P。
  //
  // 幂法用的是**精确**转移矩阵（counts / total），不是展示层的四位小数
  // `probabilities`：1/3 → 0.3333 ×3 行和 = 0.9999，每轮泄漏 0.01% 概率
  // 质量 ⇒ 平稳分布不归一（和 < 1）且 ‖π_{k+1}−π_k‖∞ 永远降不到 ε ⇒ 伪
  // 「未收敛」（cycle-31 修复）。无迁出样本的阶段按吸收态（自环 1）处理，
  // 否则行随机性破坏（行和 0）会让幂法发散。
  let stationary: Record<string, number> | null = null
  let converged = false
  if (samples > 0) {
    const matrix = transitionMatrix(rows)
    let pi = uniform()
    for (let iteration = 0; iteration < POWER_ITERATIONS; iteration += 1) {
      const next = multiply(pi, matrix)
      const delta = infinityNorm(next, pi)
      pi = next
      if (delta < EPSILON) {
        converged = true
        break
      }
    }
    stationary = Object.fromEntries(MARKOV_STAGES.map((stage, index) => [stage, Math.round((pi[index] ?? 0) * 10000) / 10000]))
  }

  const summary =
    samples === 0
      ? '迁移历史为空，转移矩阵不可判定'
      : `${samples} 次迁移${unknown > 0 ? `（丢弃 ${unknown} 条白名单外记录）` : ''}${stationary && converged ? ` · 长期占比最高：${topStationary(stationary)}` : ''}`

  return { rows, stationary, converged, samples, label: summary }
}

/** 均匀初始分布。 */
function uniform(): number[] {
  return MARKOV_STAGES.map(() => 1 / MARKOV_STAGES.length)
}

/**
 * 精确转移矩阵（行随机，S×S）：`P[i][j] = counts[to] / total`，无迁出样本的
 * 阶段为吸收态（自环 1）。
 *
 * 不复用 `MarkovRow.probabilities`：那是四位小数取整后的**展示值**，行和
 * 可能 < 1（1/3 三向分流 ⇒ 0.9999）。幂法用取整矩阵会每轮漏概率质量
 * （cycle-31 实测：三分循环链平稳分布和 0.9941、converged=false）。
 */
function transitionMatrix(rows: readonly MarkovRow[]): number[][] {
  return rows.map((row, fromIndex) =>
    MARKOV_STAGES.map((stage, toIndex) => {
      if (row.total === 0) return toIndex === fromIndex ? 1 : 0
      return (row.counts[stage] ?? 0) / row.total
    }),
  )
}

/** π · P（行向量乘精确行随机矩阵）。 */
function multiply(pi: readonly number[], matrix: readonly (readonly number[])[]): number[] {
  return MARKOV_STAGES.map((_, toIndex) => {
    let sum = 0
    for (let fromIndex = 0; fromIndex < matrix.length; fromIndex += 1) {
      sum += (pi[fromIndex] ?? 0) * (matrix[fromIndex]?.[toIndex] ?? 0)
    }
    return sum
  })
}

/**
 * L∞ 距离（逐分量最大绝对差）。
 *
 * ## 为什么导出（T15-02 未归因清零）
 *
 * 它原本是私有函数，而生产调用点**恒**传等长向量（两处都由
 * `MARKOV_STAGES.map(...)` 产生）⇒ 外部永远观察不到长度不等的行为，
 * 针对 `i < a.length` 的变异体因此在池里**永不**被杀（不可达代码）。
 * 按纪律：不可达代码**不许**补假测试、**不许**进等价账本，要显式转成
 * 可观测契约。导出后，下面这段「定义域外的实际行为」成为可断言事实，
 * 而不再是没人知道的死分支。
 *
 * ## 定义域（调用方必须保证）
 *
 * 幂法里两个入参来自同一个 `MARKOV_STAGES.map`，长度恒等于阶段数。
 * 长度不等时本函数**不抛**，按 `a.length` 逐分量比较、
 * 缺失分量按 0 计 —— 这个兜底是为了「观测设施不拖垮守护流程」，
 * **不是**允许调用方传不等长向量。
 */
export function infinityNorm(a: readonly number[], b: readonly number[]): number {
  let max = 0
  for (let i = 0; i < a.length; i += 1) max = Math.max(max, Math.abs((a[i] ?? 0) - (b[i] ?? 0)))
  return max
}

/** 平稳分布里占比最高的阶段（并列取字典序，确定性输出）。 */
function topStationary(stationary: Record<string, number>): string {
  let best = ''
  let value = -1
  for (const [stage, share] of Object.entries(stationary)) {
    if (share > value || (share === value && stage < best)) {
      best = stage
      value = share
    }
  }
  return `${best} ${(value * 100).toFixed(0)}%`
}
