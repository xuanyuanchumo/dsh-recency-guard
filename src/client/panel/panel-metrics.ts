/**
 * 指标与稳定性投影 —— KPI 行/稳定性几何/生存错配/马尔可夫/数据流（纯函数，无 React）。
 *
 * cycle-22 从 panel-model.ts 按功能域拆出（方法体逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（消费方零改动）。
 */
import type { PanelSnapshotView } from './snapshot-view.ts'
import { t } from '../i18n/i18n.ts'

/* ---------- 指标 ---------- */

export interface MetricRow {
  key: string
  label: string
  /** 已格式化的读数；不可判定时为字典里的「不可判定」。 */
  value: string
  defined: boolean
  /** 不可判定的原因（诚实边界：不是空白，而是说清为什么）。 */
  reason: string | null
  /** 进度条比例 ∈ [0,1]；没有比例语义的读数（时长/变点）为 null。 */
  bar: number | null
}

function pctOf(value: number): string {
  return `${(value * 100).toFixed(1)}%`
}

/** 有限数字判定：把「null / undefined / NaN / Infinity」统一成不可判定。 */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function pctText(value: unknown): string {
  return isFiniteNumber(value) ? pctOf(value) : t('metrics.undefined')
}

function secondsText(value: unknown, digits = 1): string {
  return isFiniteNumber(value) ? `${(value / 1000).toFixed(digits)} s` : t('metrics.undefined')
}

/**
 * 稳定性评分视图 —— null（无样本 / 跨分区只读视图）是**不可判定**，不是 0 分。
 *
 * 为什么几何也在这里算：圆环的弧长直接由评分推出；若组件里写
 * `Math.min(1, Math.max(0, score))`，null 会被 Math 隐式转成 0 —— 一个
 * 完整的空圆环读起来就是「稳定性 0%」，正是本仓库最忌讳的假绿。
 * 把「不可判定」编码进返回对象，组件就没有机会把 null 当 0 画。
 */
export interface StabilityView {
  defined: boolean
  /** 圆环/进度条比例 ∈ [0,100]；defined=false 时为 0（渲染层不得据此显示 0 分）。 */
  percent: number
  /** 可读读数；不可判定时为字典里的「不可判定」。 */
  text: string
}

export function stabilityView(score: number | null | undefined): StabilityView {
  if (!isFiniteNumber(score)) return { defined: false, percent: 0, text: t('metrics.undefined') }
  const clamped = Math.min(1, Math.max(0, score))
  return { defined: true, percent: clamped * 100, text: score.toFixed(2) }
}

/**
 * 指标行 —— 快照里的每个 Metric<T> 都转成「一定有东西可读」的一行。
 *
 * 关键不变式：`defined === false` 时读数是「不可判定」而**绝不是 0**
 * （把无数据当零，界面会显示一切正常）。
 *
 * v0.16 契约修复：`defined === true` **不等于子字段非空** ——
 * `intervals.value.cv` 在间隔样本 < 2 时就是 null（宿主类型已声明可空）。
 * 此前 formatter 被 `as never` 逃过类型检查，真机上 `cv.toFixed` 直接把
 * 面板打进错误边界。现在 push 是泛型的、**不做任何 as 断言**：
 * formatter 的参数类型必须真的容纳宿主声明的可空子字段，否则 tsc 报错。
 */
export function metricRows(snapshot: PanelSnapshotView): MetricRow[] {
  const metrics = snapshot.metrics
  // 跨分区只读视图不提供运行时指标（宿主显式发 null）：如实说不可判定，
  // 不构造 8 行假 0 —— 「读不到」与「一切为零」是两件事。
  if (metrics === null) {
    return [
      {
        key: 'unavailable',
        label: t('metrics.title'),
        value: t('metrics.undefined'),
        defined: false,
        reason: t('metrics.unavailableReason'),
        bar: null,
      },
    ]
  }
  const rows: MetricRow[] = []
  /**
   * 泛型 push —— **不做 `as never`**。
   *
   * 宿主 `Metric<T>.value` 的类型是 `T | null`；`defined=true` 只表示
   * 「该指标有定义」，不保证 value 非空（运行时还可能出现 defined=true
   * + value=null 的旧记录）。所以：
   * 1. 顶层 value 为 null ⇒ 整行不可判定并说明原因；
   * 2. formatter 的参数类型是 T 本身 —— 若 T 含可空子字段（如
   *    `IntervalStats.cv`），写窄了 tsc 会直接报错，不再能靠断言逃过。
   */
  const push = <T,>(
    key: string,
    label: string,
    metric: { value: T | null; defined: boolean; reason?: string },
    format: (value: T) => string,
    bar: number | null,
  ): void => {
    const raw = metric.value
    const usable = metric.defined && raw !== null
    rows.push({
      key,
      label,
      value: usable ? format(raw) : t('metrics.undefined'),
      defined: usable,
      reason: usable ? null : (metric.reason ?? (metric.defined ? t('metrics.valueUndefined') : null)),
      bar: usable ? bar : null,
    })
  }

  push('crashRate', t('metrics.crashRate'), metrics.crashRate, (value: number) => pctText(value), metrics.crashRate.value ?? null)
  push(
    'crashPressure',
    t('metrics.crashPressure'),
    metrics.crashPressure,
    (value: number) => (isFiniteNumber(value) ? value.toFixed(2) : t('metrics.undefined')),
    metrics.crashPressure.value ?? null,
  )
  push(
    'detectionRate',
    t('metrics.detectionRate'),
    metrics.detectionRate,
    (value: number) => pctText(value),
    metrics.detectionRate.value ?? null,
  )
  push(
    'isolationPurity',
    t('metrics.isolationPurity'),
    metrics.isolationPurity,
    (value: number) => pctText(value),
    metrics.isolationPurity.value ?? null,
  )
  push(
    'meanRecoveryTime',
    t('metrics.meanRecoveryTime'),
    metrics.meanRecoveryTime,
    (value: number) => secondsText(value, 2),
    null,
  )
  push(
    'intervals',
    t('metrics.intervals'),
    metrics.intervals,
    (value: { medianMs: number; cv: number | null; cvReason?: string }) => {
      // cv 可空（宿主类型如此）：null 时把**宿主给的原因**一起显示，
      // 而不是静默留白 —— 用户需要知道「为什么这条读不出来」。
      const cv = isFiniteNumber(value.cv)
        ? `CV ${value.cv.toFixed(2)}`
        : `CV ${t('metrics.undefined')}${value.cvReason ? `（${value.cvReason}）` : ''}`
      return `${secondsText(value.medianMs, 1)} · ${cv}`
    },
    null,
  )
  push(
    'changePoint',
    t('metrics.changePoint'),
    metrics.changePoint,
    (value: { index: number }) =>
      isFiniteNumber(value.index) ? `${t('kpi.changePointYes')} · #${value.index}` : t('metrics.undefined'),
    null,
  )
  push(
    'controlBand',
    t('metrics.controlBand'),
    metrics.controlBand,
    (value: { label: unknown }) =>
      typeof value.label === 'string' && value.label !== '' ? value.label : t('metrics.undefined'),
    null,
  )
  // v0.18 T16-04：生存分析上屏（此前是孤岛 —— MetricsSnapshot 一直带着它，
  // 面板从未渲染）。行值 = 指数/Weibull 双模型均值；**失配检测标志**
  // （研究 02 §15）进 reason 字段：模型自己报告「我可能错了」必须可见，
  // 否则用户把边界伪值/误配读数当成正常结论。
  // 失配检测说明消费 survivalMismatchReason —— 但 push 的 reason 只在
  // 不可判定时出现，而失配恰恰发生在「有读数」时。因此把失配并进行值：
  // 有失配时值尾追加标记，让「模型自己报告我可能错了」与读数同屏。
  const mismatch = survivalMismatchReason(metrics.survival)
  push(
    'survival',
    t('metrics.survival'),
    metrics.survival,
    (value: {
      exponentialMeanMs: number
      weibullMeanMs: number
      weibullShape: number
      weibullShapeAtBound: boolean
      hazardDirection: string
      hazardDirectionReliable: boolean
      cvObserved: number | null
    }) => {
      const shape = value.weibullShapeAtBound
        ? `k ${t('metrics.shapeAtBound')}`
        : `k ${isFiniteNumber(value.weibullShape) ? value.weibullShape.toFixed(2) : t('metrics.undefined')}`
      const base = `${secondsText(value.exponentialMeanMs, 1)} / ${secondsText(value.weibullMeanMs, 1)} · ${shape}`
      return mismatch === null ? base : `${base} ⚠`
    },
    null,
  )
  push(
    'intervalTrend',
    t('metrics.intervalTrend'),
    metrics.intervalTrend,
    (value: { ratio: number; direction: string }) => {
      const ratio = isFiniteNumber(value.ratio) ? value.ratio.toFixed(2) : t('metrics.undefined')
      const directionKey = value.direction === 'denser' ? 'metrics.directionDenser' : value.direction === 'sparser' ? 'metrics.directionSparser' : 'metrics.directionSteady'
      return `×${ratio} · ${t(directionKey)}`
    },
    null,
  )
  return rows
}

/**
 * 生存行的失配检测说明（研究 02 §15 的白盒披露）。
 *
 * 单独抽成纯函数：三个失配标志（CV 偏离 / 方向不可靠 / 形状撞界）的
 * 优先级与人话解释在行内写会挤爆 formatter，这里按「最严重优先」返回
 * 第一条命中的说明；全部健康返回 null。metricRows 的 reason 消费它。
 */
export function survivalMismatchReason(survival: {
  defined: boolean
  reason?: string
  value: {
    weibullShapeAtBound: boolean
    hazardDirectionReliable: boolean
    cvObserved: number | null
  } | null
}): string | null {
  if (!survival.defined || survival.value === null) return survival.reason ?? null
  const v = survival.value
  // 形状撞界：k 是边界伪值，Weibull 均值不可信（最严重的失配）。
  if (v.weibullShapeAtBound) return t('metrics.mismatchAtBound')
  // CV 偏离 1：指数假设被数据拒绝（λ̂/均值失真）。
  if (isFiniteNumber(v.cvObserved) && Math.abs(v.cvObserved - 1) > 0.5) return t('metrics.mismatchCv', { cv: v.cvObserved.toFixed(2) })
  // 方向不可靠：样本 < 9，方向只是提示不是结论。
  if (!v.hazardDirectionReliable) return t('metrics.mismatchDirection')
  return null
}

/* ---------- 马尔可夫转移矩阵 ---------- */

/** 马尔可夫卡要渲染的一行（一个阶段的去向分布）。 */
export interface MarkovRowView {
  stage: string
  label: string
  /** 自环概率（留在本阶段）；null = 无迁出样本。 */
  selfLoop: number | null
  /** 概率条的宽度百分比（自环 × 100）；null = 不画条。 */
  barPercent: number | null
  /**
   * 跨阶段去向 top-N（v0.11 P0 修复：自环之外的最大概率去向）。
   *
   * 为什么必须有：`monitoring → crashed 40%` 这类**跨阶段**迁移才是
   * 「高危巡逻」的核心信号，此前 UI 只渲染自环条，README 宣称的
   * 「去向分布」在界面上根本看不到。每行最多 2 个（top-2），
   * 排除自环与零概率；null = 无跨阶段迁出（健康值守或无样本）。
   */
  exits: Array<{ stage: string; percent: number }> | null
}

/** 跨阶段去向保留几个（top-2：一行最多放得下两个徽标，再多进 tooltip）。 */
const MARKOV_EXITS_LIMIT = 2

/** 马尔可夫分析的视图投影（纯函数：面板不直接读 markov 内部结构）。 */
export function markovView(snapshot: PanelSnapshotView): {
  rows: MarkovRowView[]
  stationary: Array<{ stage: string; share: number; percent: number }>
  converged: boolean
  samples: number
  summary: string
  available: boolean
} {
  const markov = snapshot.markov
  // 跨分区只读视图不提供转移矩阵（依赖本进程迁移历史）：null 不是「空矩阵」，
  // 而是「不可得」。返回 available:false，组件据此显示空态而不是崩溃。
  if (markov === null) {
    return { rows: [], stationary: [], converged: false, samples: 0, summary: '', available: false }
  }
  const rows: MarkovRowView[] = markov.rows.map((row) => {
    const selfLoop = row.probabilities?.[row.stage]
    // 跨阶段去向：排除自环与零概率，按概率降序取 top-N（并列按阶段名稳定排序）。
    const exits =
      row.probabilities === null
        ? null
        : Object.entries(row.probabilities)
            .filter(([stage, p]) => stage !== row.stage && p > 0)
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, MARKOV_EXITS_LIMIT)
            .map(([stage, p]) => ({ stage, percent: Math.round(p * 100) }))
    return {
      stage: row.stage,
      label: row.label,
      selfLoop: typeof selfLoop === 'number' ? selfLoop : null,
      barPercent: typeof selfLoop === 'number' ? Math.round(selfLoop * 100) : null,
      exits: exits !== null && exits.length > 0 ? exits : null,
    }
  })
  const stationary =
    markov.stationary === null
      ? []
      : Object.entries(markov.stationary)
          .map(([stage, share]) => ({ stage, share, percent: Math.round(share * 100) }))
          .sort((a, b) => b.share - a.share || a.stage.localeCompare(b.stage))
  return {
    rows,
    stationary,
    converged: markov.converged,
    samples: markov.samples,
    summary: markov.label,
    available: markov.samples > 0,
  }
}

/* ---------- 数据流（原始事件 → 投影 → 渲染） ---------- */

/** 数据流链路的一环（白盒透明：每层各做了什么、还剩几条）。 */
export interface DataFlowStage {
  key: string
  label: string
  detail: string
  count: number | null
}

/**
 * 数据流链路投影（v0.10 R11「可视化流动」的白盒面）。
 *
 * 为什么从快照字段反推而不是单独接口：链路的每一环就是快照的一个字段
 * （journal 原文 → recentEvents 截尾 → eventFlow 语义投影 → 面板渲染），
 * 从快照自身推导链路读数，保证「链路图」与「链路实际承载数据」同源 ——
 * 单独接口迟早会和快照漂移。
 */
export function dataFlowStages(snapshot: PanelSnapshotView): DataFlowStage[] {
  const flowCount = snapshot.eventFlow.length
  return [
    {
      key: 'journal',
      label: t('dataflow.journal'),
      // v0.20.0：seq 地板可见化 —— journal 环节的计数说明「地板之前还有多少条」。
      // null（旧宿主没报）与 0（从头开始）是两态，不能混。
      detail:
        typeof snapshot.recentEventsFloor === 'number' && snapshot.recentEventsFloor > 0
          ? t('dataflow.journalFloor', { n: snapshot.recentEventsFloor })
          : t('dataflow.journalDetail'),
      count: null,
    },
    {
      key: 'events',
      label: t('dataflow.events'),
      detail: t('dataflow.eventsDetail'),
      count: snapshot.recentEvents.length,
    },
    {
      key: 'flow',
      label: t('dataflow.flow'),
      detail: t('dataflow.flowDetail'),
      count: flowCount,
    },
    {
      key: 'render',
      label: t('dataflow.render'),
      detail: t('dataflow.renderDetail'),
      count: flowCount,
    },
  ]
}

/* ---------- 系统诊断（R12/R18） ---------- */

