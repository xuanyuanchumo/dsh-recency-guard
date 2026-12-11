/**
 * 生命周期阶段投影 —— 阶段顺序/文案/轨道（镜像 host lifecycle 的纯投影面）。
 *
 * cycle-22 从 panel-model.ts 按功能域拆出（方法体逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（消费方零改动）。
 */
import type { GuardStage, StageTransition } from '../../host/core/lifecycle.ts'
import { t } from '../i18n/i18n.ts'

/**
 * 生命周期阶段顺序（镜像 lifecycle.ALL_STAGES）。
 *
 * 为什么不 import 宿主常量：客户端产物只应带**投影面**，把宿主模块拖进
 * 浏览器 bundle 会让「前端」与「宿主实现」耦合（宿主重构即前端崩）。
 * 漂移风险由测试兜底：tests/client/panel-model.test.ts 直接与 ALL_STAGES 比对。
 */
export const STAGE_ORDER: readonly GuardStage[] = ['idle', 'monitoring', 'crashed', 'deciding', 'stabilizing', 'recovered']

/** 阶段文案 —— 优先字典（英文界面要可读），缺键时回退快照自带标签。 */
export function stageLabelOf(stage: GuardStage, fallback?: string): string {
  const key = `stage.${stage}`
  const translated = t(key)
  return translated === key ? (fallback ?? stage) : translated
}

/** 阶段轨道的一格。 */
export interface StageCell {
  stage: GuardStage
  label: string
  state: 'current' | 'visited' | 'unvisited'
}

/**
 * 阶段轨道 —— 状态机不是进度条（recovered 还能回到 monitoring），
 * 所以这里只回答「哪些阶段真实出现过、现在在哪」，不画「完成百分比」
 * （那会把可逆状态机谎报成单向流程）。
 */
export function stageRail(current: GuardStage, transitions: readonly StageTransition[]): StageCell[] {
  const visited = new Set<GuardStage>()
  for (const transition of transitions) {
    visited.add(transition.from)
    visited.add(transition.to)
  }
  return STAGE_ORDER.map((stage) => ({
    stage,
    label: stageLabelOf(stage),
    state: stage === current ? 'current' : visited.has(stage) ? 'visited' : 'unvisited',
  }))
}

/* ---------- 能力清单（注册 / 生产 / 消费） ---------- */
