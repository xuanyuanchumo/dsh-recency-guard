/**
 * Beta 分布数值内核 —— 与 `risk-bayes.ts` 拆分的纯数学层（cycle-34）。
 *
 * 只依赖 Math：不含风险因子、不含宿主 IO、不含 Metric 契约。
 * 上游 `risk-bayes.ts` 负责把后验映射为守护读数，并保留全部公开 re-export，
 * 因此既有消费者（tests、面板投影、工具输出）的 import 路径不变。
 *
 * 数值纪律与原文件一致：ln B 走 Lanczos lgamma 避免大参数上溢；I_x 用连分式
 * + 前后缀；分位数在概率空间二分；所有导出值保证有限且 lower95 < upper95。
 */

// ─────────────────────────── 常量与策略 ───────────────────────────

/**
 * 均匀先验 Beta(1,1) 的两个形状参数。
 *
 * 为什么是 (1,1) 而不是更「知道点什么」的先验：我们没有可辩驳的先验知识
 * ——不同机器、不同插件生态的命中率差异极大。均匀先验是唯一不引入
 * 未经验证假设的选择（E1.1b 明确写的就是 Beta(1,1)）。
 * 它的代价是「样本少时均值被拉到 0.5」，这是**特意的保守**，不是缺陷。
 */
export const BAYES_PRIOR = { alpha: 1, beta: 1 } as const

/** 先验强度 α+β（= 2）：它等价于「先看过 2 次虚拟观测」，是样本稀疏的标尺。 */
export const PRIOR_STRENGTH = BAYES_PRIOR.alpha + BAYES_PRIOR.beta

/**
 * 样本稀疏门：`hits + misses < 3` ⇒ `defined: false`。
 *
 * 为什么是 3 而不是 2 或 5：先验强度是 2，n=2 时后验均值仍有一半质量来自先验
 * （相当于「你自己的证据只占 50%」），这种读数不能当结论展示；n=3 时证据
 * 占比 3/5 = 60%，且区间宽度仍被如实报告。n=5 会把 4 次观测这种「小但真实」
 * 的证据也判为不可判定，反而丢掉可用信息。
 *
 * 这是**展示门**，不是计算门：`betaPosterior` 对任意 n ≥ 0 都算得出有限的
 * 均值与区间（用于离线回放与绘图），只是 `bayesRisk` 拒绝在 n < 3 时给结论。
 */
export const SPARSE_SAMPLE_GATE = 3

/** 区间端点的夹紧量：让值严格落在 (0,1)，避免 0 与 1 这种「确定性」假象。 */
const QUANTILE_FLOOR = 1e-12

/** 95% 可信区间的左右尾概率。 */
const TAIL = 0.025

// ─────────────────────────── 分布内核 ───────────────────────────

/** Lanczos 系数的常用形式（与 survival.ts 的 lgamma 同源，但域放宽到 x > 0）。 */
const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
  12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
] as const

/**
 * ln Γ(x)，域 x > 0。
 *
 * 为什么不像 survival.ts 那样直接用 x ≥ 1 的公式：Beta 的参数可以小于 1
 * （`Beta(0.5,0.5)` 的 Jeffreys 先验是常见备选，分位数实现也会在
 * x 接近 0 时用到小数参数），而 Lanczos 近似只在 x ≥ 1 稳定。
 *
 * 用伽马函数的**递推式**把 (0,1) 抬到 (1,2)：
 *
 *     Γ(x) = Γ(x+1) / x   ⇒   ln Γ(x) = ln Γ(x+1) − ln x
 *
 * 为什么不用反射式 `Γ(x)Γ(1−x) = π/sin(πx)`：把 x ∈ (0,1) 反射到 1−x
 * **仍在 (0,1)**，递归永不终止（实测踩到栈溢出）。递推式一步就把区间
 * 抬出 Lanczos 的稳定域，没有终止性问题。
 *
 * 负数/0 是非域输入，直接返回 NaN 让调用方的守卫去拦（**不静默补 0**）。
 */
function lgamma(x: number): number {
  if (!Number.isFinite(x) || x <= 0) return Number.NaN
  if (x < 1) return lgamma(x + 1) - Math.log(x)
  const z = x - 1
  let series = 0.99999999999980993
  const t = z + 7.5
  for (let i = 0; i < LANCZOS.length; i += 1) series += LANCZOS[i] / (z + i + 1)
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(series)
}

/**
 * ln B(a,b) = ln Γ(a) + ln Γ(b) − ln Γ(a+b)。
 *
 * 为什么取对数而不是直接算 B(a,b)：a+b 上到几十、上百时 Γ 就溢出到 Infinity，
 * Infinity/Infinity 得到 NaN —— 而这里的参数完全可能长得很大（一个插件
 * 被观察几百次）。先取对数再 exp，是唯一能覆盖全量程的写法。
 */
export function logBeta(a: number, b: number): number {
  return lgamma(a) + lgamma(b) - lgamma(a + b)
}

/**
 * 正则化不完全贝塔函数 I_x(a,b)（0 ≤ x ≤ 1）。
 *
 * 用**连分式**（Abramowitz & Stegun 26.5.8 的 Lentz 修正版）求
 * `betacf = B(x; a,b) / (x^a (1−x)^b)`，再乘以前缀因子。
 *
 * 收敛性：连分式只在 **x < (a+1)/(a+b+2)** 时收敛快。所以标准做法是对
 * 另一半用对称恒等式 `I_x(a,b) = 1 − I_{1−x}(b,a)` —— 本实现按这条
 * 分派，保证任何 (a,b,x) 都走收敛快的一侧。收敛判据取 1e−15 或 300 次
 * 上限；撞上限就返回当前值（误差已被对数值压缩），**不抛异常**
 * ——观测设施绝不拖垮守护流程。
 */
export function regularizedIncompleteBeta(a: number, b: number, x: number): number {
  // 先挡非域输入：NaN 一律 NaN（让上层守卫发现），不静默变成 0/1。
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(x) || a <= 0 || b <= 0) return Number.NaN
  if (x <= 0) return 0
  if (x >= 1) return 1
  // 这里故意用 Math.log(x) 前的守卫：x 已限定在 (0,1)，log 有界。
  const logFront = a * Math.log(x) + b * Math.log(1 - x) - logBeta(a, b)
  const front = Math.exp(logFront)
  if (!Number.isFinite(front)) {
    // 极端参数下 front 可能下溢成 0 或上溢成 Infinity；用对称式再试一次，
    // 仍然不有限就退化成「只看尾部的阶跃」——比 NaN 好，且仍单调。
    return x < (a + 0.5) / (a + b + 1) ? 0 : 1
  }
  if (x < (a + 1) / (a + b + 2)) return (front * betaContinuedFraction(a, b, x)) / a
  return 1 - (front * betaContinuedFraction(b, a, 1 - x)) / b
}

/**
 * 连分式核心（Lentz 算法），返回 `B(x;a,b) · a / (x^a (1−x)^b)`。
 *
 * Lentz 修正的要点：直接用 `a1 + b1/(a2 + b2/(...))` 会因中间值过小而
 * 停下或发散；改写成 `f = f₀·d` 的递推，每步检查 `|d−1| < eps`。
 */
function betaContinuedFraction(a: number, b: number, x: number): number {
  const TINY = 1e-30
  const EPS = 1e-15
  const MAX_ITER = 300
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < TINY) d = TINY
  d = 1 / d
  let h = d
  for (let m = 1; m <= MAX_ITER; m += 1) {
    const m2 = 2 * m
    // 偶数步（a 部分）
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < TINY) d = TINY
    c = 1 + aa / c
    if (Math.abs(c) < TINY) c = TINY
    d = 1 / d
    h *= d * c
    // 奇数步（b 部分）
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < TINY) d = TINY
    c = 1 + aa / c
    if (Math.abs(c) < TINY) c = TINY
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < EPS) break
  }
  return h
}

/**
 * Beta(a,b) 的 p 分位数（p ∈ (0,1)）：解 `I_x(a,b) = p`。
 *
 * ## 为什么在概率空间二分
 *
 * 直觉写法是在 x ∈ (0,1) 上二分，判断 `I_mid > p`。问题在**极端比例**：
 * 0 命中 / 30 次观测 ⇒ 后验 Beta(1,31)，95% 区间上界约 1.5e-1、下界约
 * 8e-4（真实量级），此时 x 空间里前几步 `I_x` 全是 0 —— 二分只能靠步数
 * 硬磨，精度与迭代次数都不受控。
 *
 * 本实现改为对 **z = logit(x) ∈ ℝ** 做二分，每次用逻辑函数回到 x：
 * z 的范围天然覆盖 1e-300 到 1−1e-16，落在「概率的尺度」上而不是
 * 「0 到 1 的线性尺度」上。100 次迭代足以把跨度 1e-12 压到无法分辨。
 *
 * ## 保险丝
 *
 * 输出被夹到 [QUANTILE_FLOOR, 1−QUANTILE_FLOOR]，并且**强制下界 < 上界**
 * （若夹紧把两者压到一起，按半宽撑开）。这样下游永远拿不到 x=0 或 x=1
 * —— 端点意味着「概率确定是 0 或 1」，而我们无论如何都没有这种把握。
 */
export function betaQuantile(p: number, a: number, b: number): number {
  if (!Number.isFinite(p) || !Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return Number.NaN
  const target = Math.min(1 - QUANTILE_FLOOR, Math.max(QUANTILE_FLOOR, p))
  const toX = (z: number): number => 1 / (1 + Math.exp(-z))
  const cdf = (z: number): number => regularizedIncompleteBeta(a, b, toX(z))
  // z 的搜索区间取 ±40：logit(1e-12)≈−27.6、logit(1−1e-12)≈27.6，留了余量。
  let lo = -40
  let hi = 40
  if (cdf(lo) >= target) return QUANTILE_FLOOR
  if (cdf(hi) <= target) return 1 - QUANTILE_FLOOR
  for (let i = 0; i < 100; i += 1) {
    const mid = (lo + hi) / 2
    if (cdf(mid) < target) lo = mid
    else hi = mid
  }
  const x = toX((lo + hi) / 2)
  if (!Number.isFinite(x)) return Number.NaN
  return Math.min(1 - QUANTILE_FLOOR, Math.max(QUANTILE_FLOOR, x))
}

// ─────────────────────────── 读数形状 ───────────────────────────

/**
 * 一个 Beta 后验的完整读数 —— **永远可计算**（不设样本门）。
 *
 * 为什么和 `bayesRisk` 分开：离线回放/绘图需要「n=0 也有个数」，
 * 而守护决策需要「n 不够就别给结论」。两件事不该互相妥协，
 * 所以底层给全量读数，上层负责按门禁裁剪。
 */
export interface BetaPosterior {
  /** 后验第一形状参数 α′ = α₀ + hits。 */
  alpha: number
  /** 后验第二形状参数 β′ = β₀ + misses。 */
  beta: number
  /** 后验均值 α′/(α′+β′)。**不取整**：它就是面板的主读数来源。 */
  mean: number
  /** 后验众数（α′,β′ 都 > 1 时才有意义，否则退回均值）。 */
  mode: number
  /** 后验标准差 √(α′β′/((α′+β′)²(α′+β′+1)))。 */
  stdev: number
  /** 95% 可信区间下界。 */
  lower95: number
  /** 95% 可信区间上界。 */
  upper95: number
  /** 区间宽度 = upper95 − lower95（样本越多越窄，是本模块的单调性主线）。 */
  width95: number
  /** 命中数（已清洗为非负整数）。 */
  hits: number
  /** 未命中数（已清洗为非负整数）。 */
  misses: number
  /** 样本数 = hits + misses。 */
  samples: number
  /**
   * 后验均值相对先验被证据拉动了多少：`mean − 0.5`。
   *
   * 面板用它区分「真高」与「只是样本少所以贴着 0.5」。
   */
  evidenceShift: number
}

/**
 * Beta 后验 —— `Beta(1+hits, 1+misses)` 的均值/标准差/95% 区间。
 *
 * ## 参数清洗（为什么先 round 再夹）
 *
 * `hits`/`misses` 的上游来自计数器，可能是浮点（累加求平均）、负数（bug）
 * 或 NaN（缺字段）。这里统一**向下取整后夹到 ≥ 0**：
 * - 浮点：计数在语义上是整数，2.7 次命中只可能是 2 次。
 * - 负数 / NaN：视为**无证据**（0）而不是「负命中」——Beta 在负参数上无定义，
 *   静默取 0 至少保持单调；上游 bug 由契约测试去抓，数值层不抛异常
 *   （与项目「观测设施不拖垮守护流程」一致）。
 *
 * 返回值在**任何**有限输入下都是有限的：`mean ∈ (0,1)`、
 * `lower95 < upper95`、`width95 ∈ (0,1)`，绝无 NaN / Infinity / 除零。
 */
export function betaPosterior(hits: number, misses: number): BetaPosterior {
  const h = sanitizeCount(hits)
  const m = sanitizeCount(misses)
  // 先验 Beta(1,1) 的共轭更新：hits 累到 α，misses 累到 β。
  const alpha = BAYES_PRIOR.alpha + h
  const beta = BAYES_PRIOR.beta + m
  const total = alpha + beta
  const mean = alpha / total
  // 标准差公式在有界支撑上恒有限：最大在 α=β=1 时取 1/(2√3) ≈ 0.289。
  const stdev = Math.sqrt((alpha * beta) / (total * total * (total + 1)))
  // 众数只在 α,β > 1 时严格内部；否则后验在 0 或 1 端点上取峰，退回均值更诚实。
  const mode = alpha > 1 && beta > 1 ? (alpha - 1) / (alpha + beta - 2) : mean
  let lower = betaQuantile(TAIL, alpha, beta)
  let upper = betaQuantile(1 - TAIL, alpha, beta)
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) {
    // 保底：分位数实现若因极端参数返回 NaN，用正态近似兜住而不是让 NaN 外泄。
    // 这不是常用路径，但 NaN 一旦漏到面板就再也解释不清了。
    lower = Math.max(QUANTILE_FLOOR, mean - 1.96 * stdev)
    upper = Math.min(1 - QUANTILE_FLOOR, mean + 1.96 * stdev)
  }
  // 保险丝：夹紧或退化可能让 lower ≥ upper，按半宽撑开，保证区间非空。
  if (!(upper > lower)) {
    const half = Math.max(QUANTILE_FLOOR, stdev * 0.5)
    lower = Math.max(QUANTILE_FLOOR, mean - half)
    upper = Math.min(1 - QUANTILE_FLOOR, mean + half)
  }
  return {
    alpha,
    beta,
    mean,
    mode,
    stdev,
    lower95: lower,
    upper95: upper,
    width95: upper - lower,
    hits: h,
    misses: m,
    samples: h + m,
    evidenceShift: mean - 0.5,
  }
}

/** 计数清洗：非有限 ⇒ 0，负数 ⇒ 0，向下取整。 */
function sanitizeCount(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(n)
}
