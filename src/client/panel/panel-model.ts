/**
 * 面板视图模型 —— 消费方的**统一入口**（cycle-22 起为纯 re-export 桶）。
 *
 * 实现按功能域拆在：panel-format / panel-stage / panel-metrics /
 * panel-decisions / panel-partition（方法体逐字搬迁，零行为变更）。
 * 本文件只做再导出，不写任何新逻辑 —— 出口不是实现。
 */

export * from './panel-format.ts'
export * from './panel-stage.ts'
export * from './panel-metrics.ts'
export * from './panel-decisions.ts'
export * from './panel-partition.ts'
