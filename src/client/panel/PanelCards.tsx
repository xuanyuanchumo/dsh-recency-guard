/**
 * 面板的**内容卡片** —— 全部是展示层，数据由 GuardPanel 拉取后传下来。
 *
 * 拆分的理由与图谱一致：GuardPanel 曾经是「取数 + 轮询 + 12 个内联渲染块」
 * 的单文件，任何一处排版调整都要在 600 行里定位。现在 GuardPanel 只负责
 * 生命周期（取数/轮询/动作），卡片各自回答「这一块事实怎么读」。
 *
 * 诚实边界贯穿全部卡片：不可判定的读数显示「不可判定」并附原因，
 * 空态与加载态各有自己的文案，绝不把「没有数据」渲染成「一切为零」。
 */

/**
 * cycle-22 起为**纯 re-export 桶**。实现按卡组拆在：
 * panel-cards-format（共享格式化）/ panel-cards-core（结构卡）/
 * panel-cards-risk（风险与能力）/ panel-cards-decisions（决策与事件）/
 * panel-cards-calibration（校准与贝叶斯）—— 组件逐字搬迁，零行为变更。
 * 本文件只做再导出，不写任何新逻辑 —— 出口不是实现。
 */

export * from './panel-cards-core.tsx'
export * from './panel-cards-risk.tsx'
export * from './panel-cards-decisions.tsx'
export * from './panel-cards-calibration.tsx'
