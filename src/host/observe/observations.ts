import type { GuardStage, StageTransition } from '../core/lifecycle.ts'
import { STAGE_LABELS } from '../capability/graph-data.ts'
import type { Observation } from './observability.ts'
import { tailWindow } from './observability.ts'
import { isExperimentalName, type RecencyEntry } from '../risk/recency.ts'
import type { JournalRecord } from '../data/store.ts'

/**
 * 面板/图谱的**数据来源** —— 从日志与状态派生观测事实。
 *
 * ## 为什么要从 index.ts 抽出来
 *
 * `index.ts` 原本同时承担四件事：宿主接线、守护流程、观测派生、工具定义。
 * 1077 行、30 个方法的单类让**任何一处改动都要通读全文件**，也让复杂度
 * 预算（band-detector 的单文件上限）被单文件吃满。
 *
 * 本模块把「从日志/状态派生事实」这一件事独立出来，纯函数、无副作用、
 * 可独立单测 —— 复杂度自然被切分。
 *
 * ## 本模块对外提供两条契约
 * 1. `deriveObservations` / `deriveRiskInputs` —— 统计模型的输入序列。
 * 2. `deriveEventFlow` —— **可视化流动**的时序契约（时间点/阶段/动作/流向/来源）。
 *    字段命名直白可读、id 稳定、排序确定，前端只消费不改写。
 */

/** 风险排序的输入。 */
export interface RiskInput {
  bundle: string
  experimental: boolean
  lastChangeAt: string
  suspectHits: number
  observations: number
}

/**
 * 从日志推导启动观测序列。
 *
 * 一次启动 = 一条 `note`（"dsh 启动 pid=…"）；崩溃记录归属于**哪一次**启动，
 * 按以下顺序判定（v0.20.1 修「按下一条启动归因」的真机缺陷）：
 *
 * 1. `crash-detected.pid`（v0.20.1 起写入）——精确匹配启动 pid；
 * 2. `crash-detected.at`（哨兵记录的崩溃时刻）——匹配该时刻之前最近一次启动；
 * 3. detail 里的 `启动于 <ISO>`（异常终止记录）——按启动时刻精确匹配；
 * 4. 兜底：事件时刻之前最近一次启动（退出处理器当场写的崩溃记录，
 *    `t` 就是崩溃时刻，最近一次启动正是本次崩溃的启动）。
 *
 * 为什么不能只看「当前 note」：下一条启动的 note 先写、随后才写
 * 「上次运行以退出码 N 结束」的检测记录；按当前指针归因会把**新启动**
 * 标成崩溃，crashPressure / 恢复耗时全部偏移一轮。
 *
 * 同一次崩溃可能留下两条 `crash-detected`（退出时一条、下次启动一条）：
 * 归因到同一个 Observation 时只记一次，可靠时刻优先于检测时刻。
 *
 * 已知边界：`crash-detected` 出现在任何 `note` 之前时被忽略（没有对应的
 * 启动事实，凭空造一次观测会让 crashRate 的分母说谎）。journal 被截断
 * （只保留最近 1000 行）时，最早的那次启动可能已丢失 —— 这是**样本缺失**，
 * 不是「没有崩溃」，因此统计层用 `defined:false` 而不是 0 表达它。
 */
export function deriveObservations(events: readonly JournalRecord[]): Observation[] {
  const observations: Observation[] = []
  /** pid → 该 pid 的多次启动。PID 会被操作系统复用，不能只留第一条。 */
  const byPid = new Map<number, Observation[]>()
  const parsePid = (detail: string): number | undefined => {
    const match = /pid=(\d+)/.exec(detail)
    if (match === null) return undefined
    const pid = Number(match[1])
    return Number.isSafeInteger(pid) ? pid : undefined
  }
  /** 从异常终止 detail 里解析「启动于 <ISO>（约…）」中的启动时刻。 */
  const parseStartedAt = (detail: string): number => {
    const match = /启动于\s+([^\s（(，,]+)/.exec(detail)
    if (match === null) return Number.NaN
    return Date.parse(match[1])
  }
  /** 事件携带的崩溃时刻（哨兵 `at` 优先；否则退回写入时刻 t）。 */
  const crashMoment = (event: JournalRecord): { iso: string; reliable: boolean } | null => {
    const at = typeof event.at === 'string' ? Date.parse(event.at) : Number.NaN
    if (Number.isFinite(at)) {
      // 哨兵 `at` 是退出处理器写哨兵的时刻；带 exitCode 才算可复核的死亡时刻。
      return { iso: new Date(at).toISOString(), reliable: typeof event.exitCode === 'number' }
    }
    const t = Date.parse(event.t)
    if (!Number.isFinite(t)) return null
    // 退出处理器当场写的事件：t 就是崩溃时刻；启动时补写的异常终止事件
    // 没有 exitCode，t 是**下一次启动**的检测时刻，不可信。
    return { iso: event.t, reliable: typeof event.exitCode === 'number' }
  }
  /** 找到一条崩溃记录对应的启动。返回 null = 无对应启动（不造假观测）。 */
  const resolveLaunch = (event: JournalRecord): Observation | null => {
    const crashAt = typeof event.at === 'string' ? Date.parse(event.at) : Date.parse(event.t)
    // `startedAt` 是异常终止记录里最精确的锚点（启动时刻），优先于 pid：
    // pid 会被操作系统复用，而启动时刻在同一次记录里是唯一的。
    if (typeof event.startedAt === 'string') {
      const started = Date.parse(event.startedAt)
      if (Number.isFinite(started)) {
        for (const obs of observations) {
          if (Date.parse(obs.at) === started) return obs
        }
      }
    }
    const pid = typeof event.pid === 'number' ? event.pid : undefined
    if (pid !== undefined) {
      const candidates = byPid.get(pid)
      if (candidates !== undefined && candidates.length > 0) {
        // 同一 pid 多次启动：取崩溃时刻之前最晚的一次；时刻不可解析时取
        // 最后一条（journal 顺序即时间顺序，rotated 合并已保证）。
        let best: Observation | null = null
        let bestAt = Number.NEGATIVE_INFINITY
        for (const obs of candidates) {
          const started = Date.parse(obs.at)
          if (Number.isFinite(started) && Number.isFinite(crashAt) && started <= crashAt && started > bestAt) {
            best = obs
            bestAt = started
          }
        }
        if (best !== null) return best
        if (!Number.isFinite(crashAt)) return candidates[candidates.length - 1]
      }
    }
    const at = typeof event.at === 'string' ? Date.parse(event.at) : Number.NaN
    if (Number.isFinite(at)) {
      let best: Observation | null = null
      let bestAt = Number.NEGATIVE_INFINITY
      for (const obs of observations) {
        const started = Date.parse(obs.at)
        if (Number.isFinite(started) && started <= at && started > bestAt) {
          best = obs
          bestAt = started
        }
      }
      if (best !== null) return best
    }
    if (typeof event.detail === 'string') {
      const started = parseStartedAt(event.detail)
      if (Number.isFinite(started)) {
        for (const obs of observations) {
          if (Date.parse(obs.at) === started) return obs
        }
      }
    }
    const eventAt = Date.parse(event.t)
    if (!Number.isFinite(eventAt)) return null
    // 兜底：事件时刻之前最近一次启动（取最大时刻，不依赖 journal 数组顺序）。
    let fallback: Observation | null = null
    let fallbackAt = Number.NEGATIVE_INFINITY
    for (const obs of observations) {
      const started = Date.parse(obs.at)
      if (Number.isFinite(started) && started <= eventAt && started > fallbackAt) {
        fallback = obs
        fallbackAt = started
      }
    }
    return fallback
  }

  for (const event of events) {
    if (event.kind === 'note' && typeof event.detail === 'string' && event.detail.startsWith('dsh 启动')) {
      const pid = parsePid(event.detail)
      const observation: Observation = { at: event.t, crashed: false, ...(pid === undefined ? {} : { pid }) }
      observations.push(observation)
      if (pid !== undefined) {
        const list = byPid.get(pid)
        if (list === undefined) byPid.set(pid, [observation])
        else list.push(observation)
      }
      continue
    }
    if (event.kind !== 'crash-detected') continue
    const launch = resolveLaunch(event)
    if (launch === null) continue
    launch.crashed = true
    launch.detected = true
    const moment = crashMoment(event)
    if (moment === null) continue
    // 同一次崩溃的两条记录：可信时刻优先；后续的检测时刻不得覆盖它。
    if (launch.crashedAt === undefined || (moment.reliable && launch.crashTimeReliable !== true)) {
      launch.crashedAt = moment.iso
      launch.crashTimeReliable = moment.reliable
    }
  }

  // 恢复耗时：崩溃 → 下一次启动，且下一轮启动**最终没有崩溃**。
  // 下一轮若后来也崩了，本次就不是「恢复到稳定态」，不给样本（绝不补 0）。
  for (let index = 0; index < observations.length; index += 1) {
    const observation = observations[index]
    if (!observation.crashed || observation.crashTimeReliable !== true || observation.crashedAt === undefined) continue
    const next = observations[index + 1]
    if (next === undefined || next.crashed) continue
    const crashedAt = Date.parse(observation.crashedAt)
    const restartedAt = Date.parse(next.at)
    if (!Number.isFinite(crashedAt) || !Number.isFinite(restartedAt) || restartedAt < crashedAt) continue
    observation.recoveryMs = restartedAt - crashedAt
  }
  return observations
}

/**
 * 从日志推导嫌疑插件的风险输入。
 *
 * 历史嫌疑次数 = 该插件被写入「关闭」记录的次数；观测次数 = journal 里
 * 启动 note 的总数（`dsh 启动 pid=…`），是「这个 profile 被观察了多少轮」
 * 的合理分母。**不是**每个插件各观察一次 —— 旧实现把分母恒设为 1，
 * `suspectHits / observations` 退化成原始计数，几次命中就把频率项顶满，
 * 与「历史频率是最弱信号」的模型假设相反。
 *
 * 分母至少为 1：journal 被截断到只剩崩溃/变更事件时没有启动 note，
 * 用 1 表示「至少有一轮可归因」，避免除零；这是分母保护，不是伪造样本。
 */
export function deriveRiskInputs(
  ranked: readonly RecencyEntry[],
  events: readonly JournalRecord[],
): RiskInput[] {
  const hits = new Map<string, number>()
  // 变更事件数（v0.13 方向①）：install/update 是「改动」，remove 不是 ——
  // 已移除的插件不在嫌疑面，把它算作"反复改动"会污染频率信号。
  const changes = new Map<string, number>()
  let starts = 0
  for (const event of events) {
    if (event.kind === 'note' && typeof event.detail === 'string' && event.detail.startsWith('dsh 启动')) {
      starts += 1
    }
    if (event.kind === 'disable' && typeof event.bundle === 'string') {
      hits.set(event.bundle, (hits.get(event.bundle) ?? 0) + 1)
    }
    if ((event.kind === 'install' || event.kind === 'update') && typeof event.bundle === 'string') {
      changes.set(event.bundle, (changes.get(event.bundle) ?? 0) + 1)
    }
  }
  const observations = Math.max(1, starts)
  return ranked.map((entry) => ({
    bundle: entry.bundle,
    experimental: isExperimentalName(entry.bundle),
    lastChangeAt: entry.lastChangeAt,
    suspectHits: hits.get(entry.bundle) ?? 0,
    observations,
    changeCount: changes.get(entry.bundle) ?? 0,
  }))
}

// ─────────────────────────── 事件流 / 状态流转契约 ───────────────────────────

/**
 * 动作 id —— 稳定、面向机器；中文名走 `actionLabel`。
 *
 * 命名的取舍：用**动词短语**而不是 journal 的 kind 字符串。kind 是存储
 * 层的词汇（'crash-detected'），动作是**语义**（'crash'）——
 * 存储格式演进时前者会变，后者是契约。
 */
export type FlowAction =
  | 'startup'
  | 'install'
  | 'update'
  | 'remove'
  | 'enable'
  | 'disable'
  | 'crash'
  | 'auto-disable'
  | 'recover'
  | 'restore'
  | 'rollback'
  | 'backup'
  | 'transition'
  | 'unknown'

/**
 * 流向节点 id 的命名空间（前端按前缀上色/分组，不要硬编码单个 id）。
 *
 * - `actor:*`  —— 动作主体（人 / 进程 / 守护）
 * - `node:*`   —— profile 的部件（运行时、决策器、备份区…）
 * - `stage:*`  —— 生命周期阶段（用于状态流转）
 */
export type FlowNodeId = string

/** 事件流中的一个时序点（「可视化流动」的稳定契约）。 */
export interface FlowEvent {
  /** 时间点（ISO 8601）。 */
  at: string
  /** 阶段；`null` 表示无法归属任何阶段（不猜）。 */
  stage: GuardStage | null
  /** 阶段是记录下来的还是推断的 —— 推断值不可当作白盒证据。 */
  stageSource: 'recorded' | 'inferred'
  /** 动作 id（机器可读）。 */
  action: FlowAction
  /** 动作中文名（人可读）。 */
  actionLabel: string
  /** 流向：从哪个语义节点到哪个语义节点。 */
  flow: { from: FlowNodeId; to: FlowNodeId }
  /** 来源：journal 事实 / 状态机迁移。 */
  source: 'journal' | 'state-machine'
  /** 关联对象（插件名 / 阶段名）。 */
  ref?: string
  /** 人读摘要。 */
  detail: string
  /** 语义色调（颜色之外还有 actionLabel 这条通道）。 */
  tone: 'neutral' | 'info' | 'success' | 'warn' | 'error'
}

/** 事件流所需的最小 journal 行形状（快照的窄投影与完整 JournalRecord 都可传入）。 */
export interface FlowSourceEvent {
  t: string
  kind: string
  bundle?: string
  detail?: string
}

/** 一种 journal 事件在流里的语义投影。 */
interface FlowSpec {
  action: FlowAction
  actionLabel: string
  from: FlowNodeId
  to: FlowNodeId
  tone: FlowEvent['tone']
  /** 该事件发生时守护**多半**处在哪个阶段（journal 本身不记阶段 ⇒ 标为 inferred）。 */
  stage: GuardStage
}

/**
 * journal kind → 流动语义的映射表。
 *
 * 为什么要这张表而不是在循环里 if/else：事件种类与语义的对应是**契约**，
 * 表形态可以被测试逐项钉死（新增 kind 时忘了投影会被测出来，而不是
 * 在面板上悄悄显示成「unknown」）。
 */
const FLOW_BY_KIND: Record<string, FlowSpec> = {
  note: { action: 'startup', actionLabel: '记录启动', from: 'actor:process', to: 'node:guard', tone: 'info', stage: 'monitoring' },
  install: { action: 'install', actionLabel: '安装插件', from: 'actor:user', to: 'node:profile', tone: 'neutral', stage: 'monitoring' },
  update: { action: 'update', actionLabel: '更新插件', from: 'actor:user', to: 'node:profile', tone: 'info', stage: 'monitoring' },
  remove: { action: 'remove', actionLabel: '移除插件', from: 'node:profile', to: 'actor:user', tone: 'warn', stage: 'monitoring' },
  enable: { action: 'enable', actionLabel: '启用插件', from: 'node:profile', to: 'node:runtime', tone: 'neutral', stage: 'monitoring' },
  disable: { action: 'disable', actionLabel: '关闭插件', from: 'node:runtime', to: 'node:disabled', tone: 'warn', stage: 'monitoring' },
  'crash-detected': { action: 'crash', actionLabel: '检出崩溃', from: 'actor:process', to: 'node:sentinel', tone: 'error', stage: 'crashed' },
  'auto-disable': { action: 'auto-disable', actionLabel: '自动关闭嫌疑插件', from: 'node:decider', to: 'node:disabled', tone: 'error', stage: 'deciding' },
  recover: { action: 'recover', actionLabel: '执行恢复', from: 'node:decider', to: 'node:runtime', tone: 'success', stage: 'stabilizing' },
  restore: { action: 'restore', actionLabel: '恢复插件', from: 'node:guard', to: 'node:runtime', tone: 'success', stage: 'stabilizing' },
  'config-backup': { action: 'backup', actionLabel: '备份配置', from: 'node:profile', to: 'node:backups', tone: 'neutral', stage: 'stabilizing' },
  // v0.18 T16-12：级联刹车回滚。语义上是「恢复」的受限形态（只放回误伤、
  // 保留头号嫌疑），但动作与语气都不同：它是崩溃循环的**兜底自救**，
  // 用 success 但阶段是 stabilizing（不是 post-crash 的 recovered 语义），
  // 让事件流能区分「用户触发的恢复」与「升级到顶后自动回滚」。
  rollback: { action: 'rollback', actionLabel: '级联刹车回滚', from: 'node:guard', to: 'node:runtime', tone: 'success', stage: 'stabilizing' },
}

/** 未知 kind 的兜底：**不猜**语义，只如实转述 kind。 */
const UNKNOWN_FLOW: FlowSpec = {
  action: 'unknown',
  actionLabel: '未知事件',
  from: 'node:profile',
  to: 'node:profile',
  tone: 'neutral',
  stage: 'monitoring',
}

/**
 * 从 journal 尾部 + 状态机迁移派生事件流。O((n + m) log(n + m))。
 *
 * 排序规则（确定性，可逐字节比对）：
 * 1. 按时刻升序；
 * 2. 时刻不可解析的事件排在**最后**（不静默当成 1970）；
 * 3. 同一时刻：journal 事实在前、状态机迁移在后，各自保持输入顺序（稳定）。
 *
 * `limit` 取**最近**的 limit 条（用环形缓冲，额外内存 O(limit)），
 * 因为「流动」看的是最近发生了什么。
 */
export function deriveEventFlow(
  events: readonly FlowSourceEvent[],
  transitions: readonly StageTransition[] = [],
  limit = 64,
): FlowEvent[] {
  const merged: Array<{ event: FlowEvent; time: number; sourceRank: number; seq: number }> = []
  const fromJournal = events.map((event, index) => ({ event: journalFlowEvent(event), time: Date.parse(event.t), sourceRank: 0, seq: index }))
  const fromMachine = transitions.map((transition, index) => ({
    event: transitionFlowEvent(transition),
    time: Date.parse(transition.at),
    sourceRank: 1,
    seq: index,
  }))
  merged.push(...fromJournal, ...fromMachine)
  merged.sort((a, b) => {
    const at = Number.isNaN(a.time) ? Number.POSITIVE_INFINITY : a.time
    const bt = Number.isNaN(b.time) ? Number.POSITIVE_INFINITY : b.time
    if (at !== bt) return at - bt
    if (a.sourceRank !== b.sourceRank) return a.sourceRank - b.sourceRank
    return a.seq - b.seq
  })
  return tailWindow(merged, limit).map((entry) => entry.event)
}

/** 单条 journal 行 → 流动事件。 */
function journalFlowEvent(event: FlowSourceEvent): FlowEvent {
  const spec = FLOW_BY_KIND[event.kind] ?? UNKNOWN_FLOW
  const known = FLOW_BY_KIND[event.kind] !== undefined
  return {
    at: event.t,
    // journal 不记录写入时的阶段：这里的 stage 是**推断**，必须标 inferred，
    // 否则面板会把推断当证据展示（白盒纪律）。
    stage: known ? spec.stage : null,
    stageSource: 'inferred',
    action: spec.action,
    actionLabel: spec.actionLabel,
    flow: { from: spec.from, to: spec.to },
    source: 'journal',
    ref: event.bundle,
    detail: event.detail ?? (event.bundle ? `${spec.actionLabel}：${event.bundle}` : spec.actionLabel),
    tone: spec.tone,
  }
}

/** 一次状态迁移 → 流动事件（阶段是**记录**下来的，不是推断）。 */
function transitionFlowEvent(transition: StageTransition): FlowEvent {
  return {
    at: transition.at,
    stage: transition.to,
    stageSource: 'recorded',
    action: 'transition',
    actionLabel: '阶段流转',
    flow: { from: `stage:${transition.from}`, to: `stage:${transition.to}` },
    source: 'state-machine',
    ref: transition.to,
    detail: `${STAGE_LABELS[transition.from]} → ${STAGE_LABELS[transition.to]}：${transition.reason}`,
    tone: stageTone(transition.to),
  }
}

/** 阶段 → 语义色调（与 lifecycle 的风险语义一致，不引入第二套配色语言）。 */
function stageTone(stage: GuardStage): FlowEvent['tone'] {
  switch (stage) {
    case 'crashed':
    case 'deciding':
      return 'warn'
    case 'recovered':
      return 'success'
    case 'stabilizing':
    case 'monitoring':
      return 'info'
    default:
      return 'neutral'
  }
}

/**
 * 读取 profile 的依赖清单 —— 插件**声明**的依赖（不是传递依赖）。
 *
 * 只有被 profile 声明的依赖才是「用户装的插件」；一个插件的传递依赖不是
 * 独立的嫌疑对象。
 *
 * 实现委托给 `store.declaredDependenciesSync`：同一份 JSON 读取逻辑此前
 * 在本模块与 store.ts 各写了一份（技术债），两处漂移就会让「谁算插件」
 * 出现两个答案。保留本名字是因为 guarded-rows.ts 按此名消费。
 */
export { declaredDependenciesSync as readDeclaredDependencies } from '../data/store.ts'
