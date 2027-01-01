/**
 * 贝叶斯风险评分 —— 与 `lifecycle.riskScore` **并列**的第二套读数（v0.13 · RQ1 / E1.1b）。
 *
 * ## 为什么要有这个文件（研究文档 07 §2）
 *
 * `riskScore` 是**频率派点估计**：`0.2 × hits/observations`。
 * 它有两个硬缺陷，面板上看不出来：
 *
 * 1. **1 次崩溃 / 1 次观测 = 100%**，与「20 次崩溃 / 20 次观测 = 100%」
 *    在决策面上完全同分。前者是**一条证据**，后者是**二十条一致的证据**，
 *    把两者当同一件事就是误关（RQ2）的根源。
 * 2. **0 次崩溃 / 1 次观测 = 0%**，被读成「清白」。可它只说明「还没见过」，
 *    不说明「不会发生」。
 *
 * 贝叶斯做法：把命中率当成一个**未知概率 p**，用 `Beta(1,1)`（均匀先验，
 * 即「没见过任何证据前，什么命中率都同样可能」）表示它，每次崩溃做一次
 * **共轭更新**：
 *
 *     先验 Beta(1,1) ⊕ hits 次命中、misses 次未命中 ⇒ 后验 Beta(1+hits, 1+misses)
 *
 * 于是均值 = (1+hits)/(2+hits+misses) —— 它**天然就被样本量拉向 0.5**，
 * 「1/1」被压到 0.667 而不是 1.0，「0/1」被抬到 0.333 而不是 0。
 * 这正是我们要的：**小样本不许假装确定**。并且后验给出 95% 可信区间，
 * 让面板能显示「这个数有多不靠谱」。
 *
 * ## 并行读数纪律（07 §2.3 硬要求）—— 本文件最重要的一条规则
 *
 * **绝不切换 `riskScore` 的默认值。** 本文件不做任何「替换」：
 * - 不修改 `lifecycle.ts` 的任何行为（它的默认路径原样保留为 fallback）；
 * - 不改变三因子权重 0.5/0.3/0.2，也不改变归一化方式；
 * - 贝叶斯读数**另行返回**（`BayesRisk.bayesScore` 与 `parallel`），
 *   面板可以同时显示「现有评分 / 贝叶斯均值 ± 区间」两套数字。
 *
 * 为什么必须并列而不是直接换掉：样本稀疏是**现实**不是过渡状态（07 §2.3
 * 第一行风险）。在没有足够真实崩溃样本之前切换默认值，等于用先验替换证据，
 * 会让既有的每一次决策都失去可比性，也无法做 A/B 回放。
 *
 * ## 数值稳定性纪律（对齐 `survival.ts`）
 *
 * 三个会在朴素实现里炸掉的点，这里都做了处理：
 * - **ln B(a,b)** 走 Lanczos `lgamma` + `a+b` 的对数，不用 `Γ(a)Γ(b)/Γ(a+b)`
 *   （a,b 一大就上溢成 Infinity，相除得 NaN）。
 * - **ln I_x(a,b)** 用**连分式 + 前后缀**组合，收敛快、不需要迭代到 1e-16。
 * - **分位数**在 **(0,1) 的概率空间**二分而不是在 x 空间切区间：
 *   极端比例（0 命中）时后验质量全挤在 x ≈ 0 附近，x 空间的二分要几千步
 *   才动得了，而概率空间 100 步就能把区间压到 1e-30。
 *
 * 对外导出的每个数都保证**有限**：区间端点被夹到 [FLOOR, 1-FLOOR]，
 * 最坏情况下界 < 上界（见 `betaQuantile` 的保险丝），绝不产出 NaN / Infinity。
 *
 * ## 诚实边界（07 §2.3 / 项目 Metric 契约）
 *
 * `hits + misses < SPARSE_SAMPLE_GATE` ⇒ 返回 `defined: false` + `value: null`，
 * **不给值**。「没数据」与「风险为 0」必须可区分，这是本项目写死在类型里的铁律
 * （见 `observability.ts` 的 `Metric<T>`）。
 */

import {
  definedMetric,
  displayDigits,
  sampleConfidence,
  undefinedMetric,
  type Metric,
  type MetricMeta,
} from '../observe/observability.ts'
import { RISK_WEIGHTS, riskFactors, riskScore, type RiskInput } from '../core/lifecycle.ts'

import { SPARSE_SAMPLE_GATE, betaPosterior, type BetaPosterior } from './beta-distribution.ts'

// cycle-34：数值内核拆到 beta-distribution.ts；这里保留原公开导出面，调用方无需改 import。
export {
  BAYES_PRIOR,
  PRIOR_STRENGTH,
  SPARSE_SAMPLE_GATE,
  logBeta,
  regularizedIncompleteBeta,
  betaQuantile,
  betaPosterior,
  type BetaPosterior,
} from './beta-distribution.ts'

export {
  bayesCalibration,
  isFinitePosterior,
  roundPosterior4,
  type BayesCalibration,
  type CalibrationEntry,
  type CalibrationSample,
} from './bayes-calibration.ts'

// ─────────────────────────── 权重方案 ───────────────────────────

/**
 * 权重分解方案的命名。
 *
 * `crashFrequency` 只重分配 **crashFrequency 这一项（0.2）**，
 * 另外两项（recency 0.5 / experimental 0.3）**逐位不变**。
 * 理由：贝叶斯先验对「命中率」有可说之处，对「多久前改的」「是不是实验性」
 * 一句话也说不出来 —— 后两者没有可共轭的观测模型。硬把它们也做贝叶斯化
 * 就是凭空发明先验（07 §2.3「过拟合到本机」那条风险）。
 */
export const BAYES_WEIGHT_SCHEME = 'crashFrequency' as const

/** 贝叶斯后验的另一套参考权重（`blend: 'uniform'` 时使用）。 */
export const BAYES_UNIFORM_WEIGHTS = { recency: 1 / 3, experimental: 1 / 3, crashFrequency: 1 / 3 } as const

/** 权重总和的容差：用于检测权重方案被写坏（例如手改成 [0.5,0.3,0.3]）。 */
const WEIGHT_SUM_TOLERANCE = 1e-9

/**
 * 贝叶斯重排的权重方案。
 *
 * - `crashFrequency`（**默认**）：把 `0.2` 那一项换成「0.2 × 贝叶斯后验均值」，
 *   recency 0.5 / experimental 0.3 **逐位不变**。最小变更面 ——
 *   与现有 riskScore 的差异**只**来自命中率那一项，可解释、可回放。
 * - `uniform`：三因子等权 1/3。作为对照读数存在，用来看「差异到底是
 *   贝叶斯带来的，还是权重带来的」；它不是候选默认值。
 */
export type BayesBlend = 'crashFrequency' | 'uniform'

/** 权重三元组（三项之和恒为 1）。 */
export interface BayesWeights {
  recency: number
  experimental: number
  crashFrequency: number
}

/** 按方案取权重；未知方案退回默认（**不掷**，因为这不是可重试的错误）。 */
export function bayesWeights(blend: BayesBlend = BAYES_WEIGHT_SCHEME): BayesWeights {
  if (blend === 'uniform') return { ...BAYES_UNIFORM_WEIGHTS }
  return { recency: 0.5, experimental: 0.3, crashFrequency: 0.2 }
}

// ─────────────────────────── 输入与输出 ───────────────────────────

/**
 * 贝叶斯评分的输入 —— 与 `RiskInput` **兼容并可扩展**。
 *
 * `RiskInput` 里的 `suspectHits` / `observations` 已经足够推出
 * `hits = suspectHits`、`misses = observations − suspectHits`，
 * 所以接线方可以**直接传现有的 `RiskInput`**（结构子类型，零改造）；
 * 也可以在 `hits` / `misses` 里给更精确的计数（例如按崩溃序列回放）。
 *
 * 为什么允许覆盖而不是只用 observations−hits：回放场景里「观察」的定义
 * 可能与生命周期里的不同（比如只统计有决策记录的那几轮），强行从
 * `observations` 反推会把不同语义的数字混在一起。
 */
export interface BayesRiskInput extends RiskInput {
  /** 显式命中数；缺省取 `suspectHits`。 */
  hits?: number
  /** 显式未命中数；缺省取 `observations − suspectHits`（夹到 ≥ 0）。 */
  misses?: number
  /** 重排权重方案；缺省 `crashFrequency`。 */
  blend?: BayesBlend
}

/**
 * 一次贝叶斯评分 —— **两套读数并列**的承载结构（07 §2.3）。
 *
 * `riskScore` 是现有默认路径的**原样输出**（同一个 now、同一份输入），
 * 本文件只**读**它、不改变它。面板必须能同时拿到两者，因此它们必须在
 * 同一个对象里返回，不能让调用方分别调两个模块（那会引入时序与输入不一致）。
 */
export interface BayesRisk {
  /** 现有 `riskScore` 的原值 —— 默认路径，**不变**。 */
  riskScore: number
  /** 贝叶斯重排分（按 `weights` 加权），未取整，∈ [0,1]。 */
  bayesScore: number
  /** 后验均值（= 贝叶斯口径的命中率），未取整。 */
  posteriorMean: number
  /** 95% 可信区间下界。 */
  lower95: number
  /** 95% 可信区间上界。 */
  upper95: number
  /** 区间宽度。 */
  width95: number
  /** 命中 / 未命中 / 样本数（供面板展示「基于 N 次观测」）。 */
  hits: number
  misses: number
  samples: number
  /** 三因子贡献（`riskScore` 口径，与 lifecycle 逐位相同）。 */
  factors: { recency: number; experimental: number; crashFrequency: number }
  /** 贝叶斯口径的三因子贡献（只有 crashFrequency 那一项被替换）。 */
  bayesFactors: { recency: number; experimental: number; crashFrequency: number }
  /** 实际使用的权重方案与权重。 */
  blend: BayesBlend
  weights: BayesWeights
  /** 两套读数之差 `bayesScore − riskScore`（面板用来标「分歧」）。 */
  delta: number
  /** 完整后验（供绘图/离线回放）。 */
  posterior: BetaPosterior
}

/**
 * 计算一次贝叶斯风险读数 —— 与 `riskScore` **并列**，不替换。
 *
 * 数学：
 *
 *     hits   = Σ 该插件是 Top-1 嫌疑且崩溃的轮次
 *     misses = Σ 该插件是 Top-1 嫌疑但未崩溃的轮次
 *     p | data ~ Beta(1+hits, 1+misses)
 *     bayesScore = w_rec·recency + w_exp·experimental + w_freq·E[p]
 *
 * ## 与 riskScore 的关系（务必记住）
 *
 * `bayesScore` **不是** `riskScore` 的替代品：
 * - 权重之和仍为 1，`recency` / `experimental` 两项逐位相同；
 * - 唯一差异是 `crashFrequency` 项从 `0.2 × hits/observations`（可能 1.0）
 *   变成 `0.2 × (1+hits)/(2+hits+misses)`（永远 < 1，且随样本增长逼近前者）。
 *
 * 所以**样本足够大时两者收敛**，样本稀疏时贝叶斯更保守 —— 这正是 E1.1b
 * 要度量的「命中率提升且误伤率不升」。
 *
 * ## 为什么不在这里做样本门
 *
 * 本函数返回**完整**两套读数（含 `posterior`），样本门由 `bayesMetric`
 * 负责。原因：面板要显示「N=2，暂不判定」但同时想画出后验曲线；
 * 若在这里就返回 undefined，前端连画什么都不知道。
 */
export function bayesRisk(input: BayesRiskInput, now = Date.now()): BayesRisk {
  const observations = Number.isFinite(input.observations) ? Math.max(0, input.observations) : 0
  const suspectHits = Number.isFinite(input.suspectHits) ? Math.max(0, input.suspectHits) : 0
  const hits = input.hits === undefined ? suspectHits : input.hits
  const misses = input.misses === undefined ? Math.max(0, observations - suspectHits) : input.misses
  const posterior = betaPosterior(hits, misses)
  const blend: BayesBlend = input.blend ?? BAYES_WEIGHT_SCHEME
  const weights = bayesWeights(blend)
  // factors 直接复用 lifecycle 的实现：任何对 riskScore 的改动都会同时反映到
  // 贝叶斯读数的 recency/experimental 两项上，两边不会各自漂移。
  const factors = riskFactors(input, now)
  // 默认方案只替换 crashFrequency 一项，另两项**逐位**保留 lifecycle 的贡献。
  // uniform 方案则必须把三项都按 1/3 重新加权：直接把 factors.recency（已经
  // 乘过 0.5）塞进来，会让 uniform 实际变成「0.5/0.3/1/3」——三个权重之和
  // 超过 1，分数被 clamp 掩盖成「看起来正常」，对照读数失去意义。
  const bayesFactors =
    blend === 'uniform'
      ? {
          recency: weights.recency * (factors.recency / RISK_WEIGHTS.recency),
          experimental: weights.experimental * (factors.experimental / RISK_WEIGHTS.experimental),
          crashFrequency: weights.crashFrequency * posterior.mean,
        }
      : {
          recency: factors.recency,
          experimental: factors.experimental,
          crashFrequency: weights.crashFrequency * posterior.mean,
        }
  const bayesScore = clamp01(bayesFactors.recency + bayesFactors.experimental + bayesFactors.crashFrequency)
  // riskScore 用**同一个 now** 求值，保证 delta 只反映模型差异而不是时间抖动。
  const legacy = riskScore(input, now)
  return {
    riskScore: legacy,
    bayesScore,
    posteriorMean: posterior.mean,
    lower95: posterior.lower95,
    upper95: posterior.upper95,
    width95: posterior.width95,
    hits: posterior.hits,
    misses: posterior.misses,
    samples: posterior.samples,
    factors: { recency: factors.recency, experimental: factors.experimental, crashFrequency: factors.crashFrequency },
    bayesFactors,
    blend,
    weights,
    delta: bayesScore - legacy,
    posterior,
  }
}

/** 夹到 [0,1]；非有限值 ⇒ 0（不会走到，但契约要求返回有限数）。 */
function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0
  return Math.min(1, Math.max(0, v))
}

// ─────────────────────────── Metric 包装（诚实边界） ───────────────────────────

/** `bayesMetric` 的载荷：区间 + 样本数（不重复带危害模型细节）。 */
export interface BayesScoreValue {
  /** 贝叶斯重排分（未取整）。 */
  score: number
  /** 后验均值。 */
  mean: number
  /** 95% 区间。 */
  lower95: number
  upper95: number
  /** 命中/未命中/样本数。 */
  hits: number
  misses: number
  samples: number
}

/**
 * 把贝叶斯读数包成 `Metric<BayesScoreValue>` —— **样本稀疏时说「不可判定」**。
 *
 * 这是 07 §2.3 第一行风险（样本稀疏）在代码里的落点：
 * `hits + misses < SPARSE_SAMPLE_GATE` ⇒ `defined: false`、`value: null`、
 * 并给出人话原因与已观测到的样本数（**原因里带 N**，否则用户只看到
 * 「不可判定」却不知道差多少）。
 *
 * 即便不可判定，`sampleSize` / `confidence` 仍照实填 —— 它们描述的是
 * 「样本量」，不是「读数」，两者不能被同一个 `defined` 一刀切。
 */
export function bayesMetric(input: BayesRiskInput, now = Date.now()): Metric<BayesScoreValue> {
  const r = bayesRisk(input, now)
  const meta: MetricMeta = {
    formula: 'p|data ~ Beta(1+hits, 1+misses); score = Σ wᵢ·factorᵢ（w_freq 用 E[p]）',
    inputs: {
      hits: r.hits,
      misses: r.misses,
      riskScore: r.riskScore,
      bayesScore: r.bayesScore,
      delta: r.delta,
      lower95: r.lower95,
      upper95: r.upper95,
      // 布尔在 inputs 里用 0/1：保持「标量」取值域，便于快照逐字节比对。
      sparse: r.samples < SPARSE_SAMPLE_GATE ? 1 : 0,
    },
    sampleSize: r.samples,
    confidence: sampleConfidence(r.samples),
  }
  if (r.samples < SPARSE_SAMPLE_GATE) {
    return undefinedMetric(
      `样本不足：仅有 ${r.samples} 次观测（< ${SPARSE_SAMPLE_GATE}），贝叶斯后验仍由先验主导`,
      `样本不足（N=${r.samples}）`,
      meta,
    )
  }
  const digits = displayDigitsFor(r.samples)
  return definedMetric(
    {
      score: r.bayesScore,
      mean: r.posteriorMean,
      lower95: r.lower95,
      upper95: r.upper95,
      hits: r.hits,
      misses: r.misses,
      samples: r.samples,
    },
    `贝叶斯 ${pctText(r.posteriorMean, digits)}（95% CI ${pctText(r.lower95, digits)}–${pctText(r.upper95, digits)}，N=${r.samples}）`,
    meta,
  )
}

/**
 * 显示位数：直接用 `observability.displayDigits` 的**降级纪律**
 * （样本越少位数越少），并保证最小 1 位 —— 区间宽度在 1% 以下时
 * 只给 0 位会把上下界显示成同一个数，看起来像「零宽度」。
 *
 * 复用而不是另写一份：位数纪律是全局约定，任何模块自造一套都会出现
 * 「同一指标在不同面板上位数不同」的不可比问题。
 */
function displayDigitsFor(samples: number): number {
  return Math.max(1, displayDigits(samples))
}

/** 百分数文本（保留 digits 位小数）。 */
function pctText(rate: number, digits: number): string {
  return `${(rate * 100).toFixed(digits)}%`
}

/** 权重方案自检：三项之和必须是 1（写坏权重是静默改变所有决策的坑）。 */
export function weightsNormalized(w: BayesWeights): boolean {
  return Math.abs(w.recency + w.experimental + w.crashFrequency - 1) <= WEIGHT_SUM_TOLERANCE
}
