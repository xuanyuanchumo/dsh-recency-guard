/**
 * 序列统计原语 —— 有界窗口、分位数与指数加权移动平均。
 *
 * 这些是「间隔模型 / 趋势模型 / 风险标度」共用的基础设施：
 * 只依赖数值原语（`core/metric`），不依赖任何具体模型，也不读观测数据形状。
 *
 * 数据结构与算法的选型（都要说明复杂度，否则下一个维护者会「优化」错方向）：
 * - **分位数**：精确排序 + 线性插值 O(n log n)。不用 P² 算法：P² 是为
 *   「流式、n 很大、内存受限」设计的近似算法，本模块 n 通常 ≤ 50，
 *   精确值更可审计（契约测试要逐字节比对）。
 * - **环形缓冲** `RingBuffer`：push O(1) 摊销、只保留最近 W 条，O(W) 内存。
 *   用于「只关心最近 W 个间隔」的窗口统计。
 */

import { round4 } from '../core/metric.ts'

/**
 * 环形缓冲 —— 有界内存的「最近 W 条」容器。
 *
 * push 摊销 O(1)、内存 O(W)、快照 O(W)；相比 `arr.push` + `arr.shift()`
 * 少一次整体搬移（V8 的 shift 是 O(n)）。容量非法时**夹到 1**而不是抛异常：
 * 观测设施不该因为一个配置错误拖垮守护流程（同生命周期状态机的纪律）。
 */
export class RingBuffer<T> {
  readonly capacity: number
  private readonly slots: Array<T | undefined>
  private next = 0
  private filled = 0

  constructor(capacity: number) {
    const size = Number.isFinite(capacity) ? Math.floor(capacity) : 1
    this.capacity = Math.max(1, size)
    this.slots = new Array<T | undefined>(this.capacity)
  }

  /** 当前元素数。 */
  get size(): number {
    return this.filled
  }

  /** 写入一个元素，超出容量时覆盖最旧的一个。O(1)。 */
  push(value: T): void {
    this.slots[this.next] = value
    this.next = (this.next + 1) % this.capacity
    if (this.filled < this.capacity) this.filled += 1
  }

  /** 按写入顺序（旧 → 新）导出快照。O(size)。 */
  toArray(): T[] {
    const start = this.filled < this.capacity ? 0 : this.next
    const out: T[] = []
    for (let i = 0; i < this.filled; i += 1) out.push(this.slots[(start + i) % this.capacity] as T)
    return out
  }
}

/** 取序列尾部最多 `limit` 条（`limit <= 0` 或超过长度时返回全部）。O(n)，额外内存 O(limit)。 */
export function tailWindow<T>(values: readonly T[], limit: number): T[] {
  if (!Number.isFinite(limit) || limit <= 0 || limit >= values.length) return [...values]
  const ring = new RingBuffer<T>(limit)
  for (const value of values) ring.push(value)
  return ring.toArray()
}

/** 中位数。O(n log n)。空集返回 0（**调用方必须自行判空**：0 不是「中位数为零」）。 */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  return quantile(values, 0.5)
}

/**
 * 中位数绝对偏差 MAD = median(|x_i − median(x)|)。
 *
 * 为什么除了 CV 还要 MAD：CV 的分子是标准差（对极端离群敏感），
 * 「一次隔了三个月的崩溃」会把 CV 抬高一个量级，而 MAD 对它不敏感。
 * 两者并排给出，读者能一眼看出「离群点驱动的离散」还是「整体离散」。
 */
export function medianAbsoluteDeviation(values: readonly number[]): number {
  if (values.length === 0) return 0
  const mid = median(values)
  return median(values.map((v) => Math.abs(v - mid)))
}

/**
 * 线性插值分位数（与 NumPy 的默认 linear 插值一致）。O(n log n)。
 *
 * 为什么不用「取第 ⌈p·n⌉ 个」的整数索引：小样本（2~10 个间隔）下整数
 * 索引会跳变，相邻样本的 p75 可能差一倍；插值让阈值随样本平滑变化。
 * 参数名虽为 sortedValues，实现仍防御性重排一次 —— 调用方传乱序也不会静默出错。
 */
export function quantile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0
  const sorted = [...sortedValues].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * Math.min(1, Math.max(0, p))
  const lower = Math.floor(pos)
  const upper = Math.ceil(pos)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (pos - lower) * (sorted[upper] - sorted[lower])
}

/**
 * 指数加权移动平均（EWMA）—— 把离散事件流平滑成可比较的速率序列。O(n)。
 *
 * 模型：s_t = α·x_t + (1−α)·s_{t−1}，α = 1 − 2^(−1/H)，H 为**半衰期（样本数）**。
 *
 * 为什么不用简单移动平均：SMA 需要固定窗口且对窗口边缘不连续，而
 * 「最近几次的崩溃密度」在时间上本就是指数遗忘的 —— 用半衰期表达
 * 「多久算近期」比「看最近 N 条」更贴近语义。
 *
 * 零状态种子：s₀ = α·x₀（等价于「观测窗之前全是 0」）。若直接 s = x₀，
 * 最老样本会拿到权重 1.0 —— 比任何近期样本都重，「近期更重」的语义被
 * 种子反转（cycle-4 实测：[1,0,0] 0.7579 > [0,0,1] 0.1294）。
 *
 * 失效条件：**空序列返回 0**，这是函数契约（不是指标）：调用方必须判空
 * 后再解释，指标层（`crashPressure`）在无样本时返回 `defined:false`。
 * 另外零种子带来**暖机偏置**（前 n 条的加权和只有 1−(1−α)^n），
 * 需要无偏水平估计时用 `ewmaLevel`。
 */
export function ewma(values: readonly number[], halfLife = 3): number {
  if (values.length === 0) return 0
  return round4(ewmaKernel(values, halfLife))
}

/**
 * 去暖机偏置的 EWMA 水平估计。O(n)。
 *
 *   s_n / (1 − (1−α)^n)
 *
 * 为什么必须去偏：对**常数**序列，零种子 EWMA 的比值恒为
 * 1 − 0.5^(n/H)，n=3、H=3 时只有 0.5 —— 直接拿它和基准比会凭空
 * 报出「间隔缩短一半」的假变密。除以暖机因子后，常数序列严格还原常数。
 *
 * 失效条件：n = 0 ⇒ 返回 0（同 `ewma` 的契约）；n = 1 ⇒ 返回 x₀（正确：
 * 单点水平就是它自己）。
 */
export function ewmaLevel(values: readonly number[], halfLife = 3): number {
  if (values.length === 0) return 0
  const alpha = ewmaAlpha(halfLife)
  const warmup = 1 - Math.pow(1 - alpha, values.length)
  if (warmup <= 0) return 0
  return round4(ewmaKernel(values, halfLife) / warmup)
}

/**
 * EWMA 的 α：α = 1 − 2^(−1/H)；H < 1 时夹到 1（避免 α > 0.5 的非法语义）。
 *
 * **为什么导出**（v0.15 TD-3）：`preventive.ts` 的 RQ3 模型需要同一个 α 口径。
 * 此前那里重写了一份私有副本 —— 一份公式两处实现，靠单测钉住 `bandFactor`
 * 防漂移。那不是好的去重方式：防漂移的正当手段是**单一实现**，
 * 不是「两处都写对 + 断言盯着」。
 *
 * 导出的边界很窄：**只导出这一个标量函数**，不动 `ewmaKernel` / `ewmaLevel`
 * 这些还需要保留封装的原语。加一个 `export` 关键字不增加分支/函数计数，
 * 因此不推高本文件的复杂度预算（band-detector 按 branches+functions 计分）。
 */
export function ewmaAlpha(halfLife: number): number {
  return 1 - Math.pow(2, -1 / Math.max(1, halfLife))
}

/** 未取整的 EWMA 内核（`ewmaLevel` 需要它做除法，先取整会引入伪精度损失）。 */
function ewmaKernel(values: readonly number[], halfLife: number): number {
  const alpha = ewmaAlpha(halfLife)
  let s = alpha * values[0]
  for (let i = 1; i < values.length; i += 1) s = alpha * values[i] + (1 - alpha) * s
  return s
}
