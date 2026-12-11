/**
 * 卡片共享格式化辅助 —— 数值/百分比/进度条比例（PanelCards 内部用，非组件）。
 *
 * cycle-22 从 PanelCards.tsx 按卡组拆出（组件逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（GuardPanel 等消费方零改动）。
 */
import { t } from '../i18n/i18n.ts'

/**
 * 数值格式化 —— 所有「可能可空」的读数统一走这里。
 *
 * 为什么不在每处写 `value !== null ? value.toFixed(n) : …`：宿主契约里
 * `Metric<T>`、贝叶斯/校准的嵌套读数都可能是 null（或 undefined），
 * 逐个手写判定必然漏一处（v0.16 真机就是 `intervals.cv.toFixed` 漏了）。
 * 统一入口保证「null / undefined / NaN / Infinity」都落到不可判定文案。
 */
export function numText(value: unknown, digits: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : t('metrics.undefined')
}

export function pctTextOf(value: unknown, digits = 1): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : t('metrics.undefined')
}

/** 比例条形宽度（不可判定时给 0 宽且不渲染数值，绝不画成「0 分条」）。 */
export function barPercent(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.min(1, Math.max(0, value)) * 100) : 0
}

/* ---------- 可折叠卡片骨架 ---------- */

