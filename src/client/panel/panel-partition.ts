/**
 * 分区与步骤投影 —— 分区切换/形态判定/步骤记录行（纯函数，无 React）。
 *
 * cycle-22 从 panel-model.ts 按功能域拆出（方法体逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（消费方零改动）。
 */
import type { PanelSnapshotView } from './snapshot-view.ts'
import { t } from '../i18n/i18n.ts'

export interface PartitionOption {
  key: string
  label: string
  workspace: string
  lastSeenAt: string
  current: boolean
}

export interface PartitionView {
  currentKey: string
  selectedKey: string
  selected: PartitionOption | null
  /** 正在查看的是否不是当前分区（数据面是否真的切换过，由组件另行核对）。 */
  inspectingOther: boolean
  options: PartitionOption[]
}

/**
 * 分区视图 —— 当前分区永远排第一，其余按名称排序。
 *
 * 为什么「当前」要显式标记而不是靠选中态：用户切换查看历史分区后，
 * 必须一眼看出「哪一个是宿主正在写的那一个」，否则会误以为切换改变了宿主。
 */
export function partitionView(snapshot: PanelSnapshotView, selectedKey: string | null): PartitionView {
  const options: PartitionOption[] = snapshot.partitions.map((partition) => ({
    key: partition.key,
    label: partition.label,
    workspace: partition.workspace,
    lastSeenAt: partition.lastSeenAt,
    current: partition.key === snapshot.projectKey,
  }))
  options.sort((a, b) => (a.current === b.current ? a.label.localeCompare(b.label) : a.current ? -1 : 1))
  const selected = selectedKey ?? snapshot.projectKey
  return {
    currentKey: snapshot.projectKey,
    selectedKey: selected,
    selected: options.find((option) => option.key === selected) ?? null,
    inspectingOther: selected !== snapshot.projectKey,
    options,
  }
}

/* ---------- 排版与时间 ---------- */

/**
 * 面板形态 —— 窄侧栏与全屏面板两种排版。
 *
 * 为什么用测量宽度而不是媒体查询：面板挂载在宿主的中央列里，**窗口**
 * 可能是宽的而面板列是窄的（用户拖窄了侧栏）。媒体查询量的是窗口，
 * 会给出「宽形态」，于是卡片在窄列里挤成一列乱码。
 */
export type PanelForm = 'narrow' | 'wide'

export const NARROW_PANEL_WIDTH = 640

export function panelForm(width: number): PanelForm {
  if (!Number.isFinite(width) || width <= 0) return 'wide'
  return width < NARROW_PANEL_WIDTH ? 'narrow' : 'wide'
}

/** 步骤记录的可渲染行（纯投影：面板不直接读 StepSpan 内部结构）。 */
export interface StepRowView {
  /** 步骤名（loader / boot / crash-decision / recover / restore / rollback / …）。 */
  name: string
  /** 开始时刻（ISO）。 */
  startedAt: string
  /** 结束时刻（未结束的步骤为 null —— 诚实表达「还在执行中」）。 */
  endedAt: string | null
  /** 耗时文本（未结束为 null；已结束为「Nms」或更人读的形态）。 */
  durationText: string | null
  /** 成败徽标文案（未结束为 null）。 */
  statusText: 'ok' | 'failed' | 'skipped' | 'running' | null
  /** 人读摘要（reason 字段，失败时带原因）。 */
  summary: string
}

/**
 * 步骤记录投影（v0.18 T16-14，用户要求「插件的执行一定要有操作记录」）。
 *
 * ## 为什么单独成纯函数
 *
 * 步骤记录是执行轨迹的**展示层投影**：内部字段（name/startedAt/endedAt/
 * ok/reason）是状态机的事实，面板需要的是「这一行怎么读」。纯函数可以
 * 逐字节断言（空快照 / 未结束步骤 / 失败步骤三种形态各有测试）。
 *
 * ## 四态诚实表达
 *
 * - 已结束且成功：statusText='ok' + 耗时 + reason 摘要
 * - 已结束且失败：statusText='failed' + 原因摘要
 * - 已结束但按判据跳过：statusText='skipped'（refused/unavailable，不是失败）
 * - 未结束（还在执行中）：statusText='running'、endedAt=null、耗时=null
 *   —— **不编造耗时与结果**（「还在跑」与「跑完了」是两回事）。
 *
 * ## 旧宿主兼容
 *
 * 快照缺 steps（旧宿主/跨分区视图）⇒ 返回空数组，不构造假记录。
 */
export function stepRows(snapshot: PanelSnapshotView): StepRowView[] {
  const steps = snapshot.steps
  if (steps === null || steps === undefined) return []
  return steps.map((step) => {
    const finished = step.endedAt !== undefined
    const durationText = finished && step.durationMs !== undefined ? `${step.durationMs}ms` : null
    const statusText: StepRowView['statusText'] = !finished
      ? 'running'
      : step.skipped === true
        ? 'skipped'
        : step.ok === true
          ? 'ok'
          : 'failed'
    return {
      name: step.name,
      startedAt: step.startedAt,
      endedAt: finished ? step.endedAt ?? null : null,
      durationText,
      statusText,
      summary: step.reason ?? t('steps.noSummary'),
    }
  })
}
