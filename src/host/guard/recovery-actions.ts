/**
 * 恢复动作 —— 把被自动关闭的插件重新启用（v0.12.1 从 index.ts 抽出）。
 *
 * ## 为什么单独成模块
 *
 * 这段代码是「三条不变式 + 一个白盒修复」的集合，分支密集（restore 19 个、
 * reenable 11 个），留在 `Guard` 里把 index.ts 的复杂度热点推过预算
 * （复杂度按**文件**计分，在类之间搬方法没有意义，必须移出文件）。
 * 但它与「守护编排」确实不是一回事：这里只关心**怎么诚实地恢复**，
 * 不关心什么时候该恢复（那是 boot 的判断）。
 *
 * ## 三条必须保持的不变式
 *
 * 1. **首要嫌疑不恢复**：名单里第一个被关闭的是头号嫌疑，保持关闭直到人确认。
 * 2. **恢复结果必须如实**（v0.11.2 白盒修复）：只有插件管理器真的返回
 *    `application: 'applied'` 才算成功。此前无条件从 autoDisabled 里删掉，
 *    实测管理器在 HMR 嵌套事务下返回 `failed` 时，state 仍记「已恢复」
 *    —— 面板/工具显示成功而插件实际关着，假绿比失败更糟。
 *    失败者**留在名单**里，下轮启动重试。
 * 3. **恢复对象以决策文件为准，不重算排名**：排名会随插件安装而变化，
 *    重算可能把**另一个**插件排到头号，从而把真正的嫌疑重新放回来。
 */

import type { Store } from '../data/store.ts'
import { describeError } from '../risk/recency.ts'

/** 恢复动作依赖的宿主与守护能力（窄接口：测试不必构造整个 Guard）。 */
export interface RecoveryDeps {
  store: Pick<Store, 'readState' | 'updateState' | 'append' | 'readBackup'>
  /** 插件管理器的最小面。 */
  pluginManager: {
    setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
    setPluginEnabled(entryId: string, enabled: boolean): Promise<unknown>
  }
  /** 找出某个 bundle 对应的插件行（用于逐行启用）。 */
  suspectRows: (entries: Array<{ bundle: string; lastChangeAt: string; lastKind: 'install' }>) => Promise<
    Array<{ entryId: string; moduleName: string }>
  >
  /** 发布预启动决策（守护行据此拦截）。 */
  publishDecision: (
    suspects: Array<{ bundle: string; lastChangeAt: string; lastKind: 'install' }>,
    disable: string[],
    reason: 'none' | 'crash-recovery',
  ) => Promise<void>
  /** 状态机迁移（白盒透明）。 */
  transition: (stage: 'stabilizing' | 'recovered', reason: string) => void
  /** 日志出口。 */
  warn: (message: string) => void
  /** JSON 安全化（journal 只存可序列化事实）。 */
  toJson: (value: unknown) => unknown
}

/** `restore` 的返回形状（工具与面板都消费它）。 */
export interface RestoreResult {
  reenabled: string[]
  keptDisabled: string[]
  note: string
}

/**
 * 恢复除首要嫌疑外的全部自动关闭插件。
 *
 * 判定顺序固定：空名单 → 逐个（头号保留、其余尝试启用）→ 落盘状态 →
 * 发布新决策。每一步都先判再写，避免"写了一半"的状态。
 */
export async function restoreDisabledExceptPrime(deps: RecoveryDeps): Promise<RestoreResult> {
  const state = await deps.store.readState()
  const auto = state.autoDisabled
  deps.transition('stabilizing', '崩溃后成功启动，准备恢复配置')
  if (auto.length === 0) {
    // 空名单也要闭环：清掉可能残留的回滚标记，并把状态机从 stabilizing
    // 收回到 recovered。旧实现直接 return，调用方看到「恢复成功」的返回，
    // 生命周期却永远停在 stabilizing（面板阶段与事实不一致）。
    await deps.store.updateState((s) => ({
      ...s,
      rollbackArmed: undefined,
      rollbackPrime: undefined,
      stabilized: true,
    }))
    await deps.publishDecision([], [], 'none')
    deps.transition('recovered', '没有需要恢复的插件')
    return { reenabled: [], keptDisabled: [], note: '没有自动关闭记录。' }
  }

  const reenabled: string[] = []
  const keptDisabled: string[] = []
  const failed: string[] = []

  // 头号嫌疑 = 名单里**第一个**被关闭的（崩溃路径按决策顺序写入，head 在前）。
  // v0.20.1 修复：旧实现取最后一项。升级时先关 head、再追加次级，最后一项
  // 其实是次级 —— 稳定后会把真正的 head 重新启用，崩溃循环原地复发。
  const prime = auto[0]?.name ?? null
  for (const d of auto) {
    // 首要嫌疑保持关闭直到人确认（不变式 1）。
    if (d.name === prime) {
      keptDisabled.push(d.name)
      continue
    }
    const result = (await reenableOne(deps, d.name)) as { reenabled?: boolean }
    if (result?.reenabled === true) reenabled.push(d.name)
    else failed.push(d.name)
  }

  await deps.store.updateState((s) => ({
    ...s,
    // 失败者留在 autoDisabled（下轮启动重试）；成功者与首要嫌疑移出。
    autoDisabled: s.autoDisabled.filter((d) => keptDisabled.includes(d.name) || failed.includes(d.name)),
    stabilized: true,
    restored: [...s.restored, ...reenabled],
  }))
  deps.transition('recovered', `已恢复 ${reenabled.length} 个插件`)
  await deps.store.append({
    kind: 'restore',
    // 结构化列出「真正被重新启用的」bundle（v0.15 / TD-1）：来源判定
    // （risk-calibration 的误伤采样）从此不必再从自由文本 detail 反推。
    // 只放 `reenabled`：失败者留在 autoDisabled 待下轮重试，若把它们也写进
    // bundles，统计层会把「一次被拒绝的恢复」当成「系统已恢复」，从而把
    // 后续的用户放行错判成误伤。`keptDisabled`（首要嫌疑）同理不列。
    bundles: [...reenabled],
    detail: `重新启用 ${reenabled.join(', ') || '无'}${failed.length > 0 ? `；未启用（管理器拒绝，保留待重试） ${failed.join(', ')}` : ''}`,
  })
  await deps.publishDecision(
    // 决策文件只描述「本轮仍被拦截的」，不是历史名单：已成功恢复的插件
    // 若继续留在 suspects 里，面板会把它们当成仍在关闭的嫌疑展示。
    [...keptDisabled, ...failed].map((bundle) => ({ bundle, lastChangeAt: '', lastKind: 'install' as const })),
    [...keptDisabled, ...failed],
    keptDisabled.length || failed.length ? 'crash-recovery' : 'none',
  )
  const kept = [...keptDisabled, ...failed]
  return {
    reenabled,
    keptDisabled: kept,
    note:
      keptDisabled.length || failed.length
        ? `已恢复 ${reenabled.length} 个配置；${keptDisabled.length > 0 ? `仅保留嫌疑插件 ${keptDisabled.join(', ')} 关闭` : ''}${
            failed.length > 0
              ? `${keptDisabled.length > 0 ? '；' : ''}${failed.join(', ')} 管理器拒绝恢复，已留在名单待下轮重试`
              : ''
          }。确认安全后可用 reenable 手动开启。`
        : '已恢复全部配置。',
  }
}

/**
 * 重新启用单个插件（含组合包与它的每个插件行），并**如实**报告是否成功。
 *
 * 两条纪律见模块头（不变式 2）：只有 `application: 'applied'` 才算成功；
 * 失败者留在名单里等下一轮。
 */
export async function reenableOne(deps: RecoveryDeps, bundle: string): Promise<unknown> {
  // 逐行启用是「尽量多做」：如果拿不到行清单（管理器瞬态失败），仍然要
  // 尝试启用组合包本身，否则一个读错误会让整轮恢复卡死、名单永远不动。
  let rows: Array<{ entryId: string; moduleName: string }> = []
  try {
    rows = await deps.suspectRows([{ bundle, lastChangeAt: '', lastKind: 'install' }])
  } catch (err) {
    deps.warn(`[recency-guard] 读取 ${bundle} 的插件行失败，继续尝试启用组合包：${describeError(err)}`)
  }
  const results: unknown[] = []
  try {
    results.push(await deps.pluginManager.setBundleEnabled(bundle, true))
  } catch (err) {
    deps.warn(`[recency-guard] 启用组合包 ${bundle} 失败：${describeError(err)}`)
  }
  for (const row of rows) {
    try {
      results.push(await deps.pluginManager.setPluginEnabled(row.entryId, true))
    } catch (err) {
      deps.warn(`[recency-guard] 启用插件 ${row.moduleName} 失败：${describeError(err)}`)
    }
  }
  await deps.store.append({ kind: 'enable', bundle, result: deps.toJson(results) as never })
  const applied = results.some(
    (r) => typeof r === 'object' && r !== null && (r as { application?: unknown }).application === 'applied',
  )
  if (applied) {
    await deps.store.updateState((s) => ({
      ...s,
      autoDisabled: s.autoDisabled.filter((d) => d.name !== bundle),
    }))
  } else {
    deps.warn(`[recency-guard] ${bundle} 未能恢复（管理器未 applied），保留在自动关闭名单待下轮重试`)
  }
  const backup = await deps.store.readBackup(bundle)
  return { bundle, reenabled: applied, hasConfigBackup: backup !== null }
}

/**
 * 级联刹车后的**回滚**（v0.18 T16-12）：把被自动禁用的插件恢复到
 * 崩溃前的启动状态，只保留头号嫌疑关闭。
 *
 * ## 为什么需要它（用户场景驱动）
 *
 * 崩溃循环里，禁用数逐级扩大封顶 `maxAutoDisable`。封顶后若崩溃仍在继续，
 * 旧实现**永远停在「关 N 个」**——用户拿到的是「越关越空的 profile」，
 * 而真正的问题插件被淹没在误伤里，用户只能手动 `restore` 或走
 * 「清空工作区」的最后一计。本函数在刹车触发时自动执行：
 * 把 autoDisabled 里**除头号嫌疑**外的全部重新启用（这正是「崩溃前的
 * 启动状态」——autoDisabled 记录的正是本轮崩溃循环中我们亲手关掉的，
 * 用户手动禁用的插件不在名单里，不会被误恢复），头号嫌疑保持关闭。
 *
 * ## 与 restoreDisabledExceptPrime 的关系
 *
 * 两者动作相同（启用除首要外全部），但**触发时机与状态语义不同**：
 * restore 是「稳定启动后的善后」（stabilized=true），回滚是「升级到顶后的
 * 刹车」（崩溃仍在进行）。回滚执行后计数清零，若头号嫌疑仍致崩，
 * 新的一轮循环从干净状态重新升级——不会因为计数残留而立刻再次刹车。
 *
 * ## 失败语义与不变式
 *
 * 与 reenableOne 同纪律：只有 `application: 'applied'` 才算成功；失败者
 * 留在 autoDisabled 待下轮重试，绝不谎报「已回滚」。
 */
export async function rollbackToPreCrash(deps: RecoveryDeps, headSuspect: string | null): Promise<{
  reenabled: string[]
  keptDisabled: string[]
  failed: string[]
  note: string
}> {
  const state = await deps.store.readState()
  const auto = state.autoDisabled
  deps.transition('stabilizing', '级联刹车：回滚到崩溃前的插件启动状态')
  if (auto.length === 0) {
    // 名单为空也必须解除武装并闭环状态机：否则下一轮 boot 会反复尝试回滚
    // 一个空名单，rollbackArmed 永远挂着，阶段也停在 stabilizing。
    await deps.store.updateState((s) => ({
      ...s,
      rollbackArmed: undefined,
      rollbackPrime: undefined,
      crashSeq: 0,
      abnormalExitSeq: 0,
      stabilized: false,
    }))
    // 决策面同步收敛：没有自动关闭项时不应残留旧的禁用名单。
    await deps.publishDecision([], [], 'none')
    deps.transition('recovered', '没有自动关闭记录，回滚无需执行')
    return { reenabled: [], keptDisabled: [], failed: [], note: '没有自动关闭记录，无需回滚。' }
  }
  // 头号嫌疑：显式传入 > 状态里记录的 prime > 名单里的第一个（不是最后一个：
  // `autoDisabled` 按「先关 head、再追加次级」写入，末尾是次级）。
  // 候选必须是名单里真实存在的一项：陈旧 prime（上一轮已被恢复/归档）若被
  // 当成 head，循环里没有任何项命中它，会把全部插件放回、违背「保留头号」。
  const head =
    [headSuspect, state.rollbackPrime, auto[0]?.name].find(
      (name): name is string => typeof name === 'string' && auto.some((d) => d.name === name),
    ) ?? null
  const reenabled: string[] = []
  const keptDisabled: string[] = []
  const failed: string[] = []

  for (const d of auto) {
    if (d.name === head) {
      keptDisabled.push(d.name)
      continue
    }
    const result = (await reenableOne(deps, d.name)) as { reenabled?: boolean }
    if (result?.reenabled === true) reenabled.push(d.name)
    else failed.push(d.name)
  }

  // 计数清零：回滚回到已知状态，下一轮崩溃从干净起点升级。
  // crashSeq/abnormalExitSeq 的累计历史在 journal 的 rollback 事件里可查。
  // v0.20.1 修复：此前只清 rollbackArmed，计数残留导致回滚后下一次崩溃
  // 立刻再次触发刹车（用户观察到「回滚了但马上又关回去」）。
  await deps.store.updateState((s) => ({
    ...s,
    autoDisabled: s.autoDisabled.filter((d) => d.name === head || failed.includes(d.name)),
    stabilized: false,
    rollbackArmed: undefined,
    rollbackPrime: undefined,
    crashSeq: 0,
    abnormalExitSeq: 0,
  }))
  await deps.store.append({
    kind: 'rollback',
    bundles: [...reenabled],
    detail: `级联刹车回滚：重新启用 ${reenabled.join(', ') || '无'}${
      keptDisabled.length > 0 ? `；保留头号嫌疑 ${keptDisabled.join(', ')} 关闭` : ''
    }${failed.length > 0 ? `；未能恢复（待重试） ${failed.join(', ')}` : ''}`,
  })
  deps.transition('recovered', `已回滚到崩溃前启动状态（保留 ${keptDisabled.length} 个嫌疑关闭）`)
  // 决策文件同步收敛：回滚后只保留头号嫌疑禁用 —— 守护行据此在
  // **下一次**启动时拦截，而不是把整个名单留在文件里（名单与实际
  // 启用状态不一致 = 守护行挡错人）。
  await deps.publishDecision(
    // 同 restore：回滚成功的插件已经放回，不再属于本轮的嫌疑面。
    [...keptDisabled, ...failed].map((bundle) => ({ bundle, lastChangeAt: '', lastKind: 'install' as const })),
    [...keptDisabled, ...failed],
    keptDisabled.length || failed.length ? 'crash-recovery' : 'none',
  )
  const kept = [...keptDisabled, ...failed]
  return {
    reenabled,
    keptDisabled: kept,
    failed,
    note:
      kept.length > 0
        ? `已回滚到崩溃前的启动状态；仅保留嫌疑插件 ${kept.join(', ')} 关闭。`
        : '已回滚到崩溃前的启动状态，无保留关闭。',
  }
}
