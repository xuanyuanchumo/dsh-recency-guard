/**
 * 持久化契约 —— Store 对外的数据类型、默认值与形状守卫（cycle-32 从 store.ts 拆出）。
 *
 * 这一层没有 IO：只描述「磁盘上/跨模块传递的事实长什么样」。备份、包指纹与主存储
 * 实现分别位于 `backup-store.ts`、`bundle-identity.ts`、`store.ts`，都依赖本文件，
 * 反向依赖被禁止（契约是叶子）。
 */
import type { ConflictFinding } from '../guard/conflict-metadata.ts'
import type { DecisionSuspect } from '../guard/decision.ts'
import { SCHEMA_VERSION } from './schema-version.ts'

export const STATE_DIRNAME = '.recency-guard'

export type JournalKind =
  | 'install'
  | 'update'
  | 'remove'
  | 'enable'
  | 'disable'
  | 'crash-detected'
  | 'auto-disable'
  | 'recover'
  | 'restore'
  | 'rollback'
  | 'config-backup'
  | 'official-observe'
  | 'note'

/** An event as written to the journal. `t` is stamped by the store. */
export interface JournalEvent {
  kind: JournalKind
  bundle?: string
  /**
   * 本次事件**确实作用到**的 bundle 名列表（v0.15 / TD-1）。
   *
   * 与 `bundle` 的分工是「批量 vs 单目标」：一条 `enable` 只启用一个插件，
   * 所以用 `bundle`；而一条 `restore` 会重新启用若干个插件，此前只在自由文本
   * `detail` 里写名字，消费方（`risk-calibration.ts` 的来源判定）只能靠
   * 「连续 enable 段是否被一条 restore 收尾」的形态启发式反推那是系统恢复
   * 还是用户主动 —— 这就是本次要还的技术债。
   *
   * 语义边界（写错比不写更糟）：
   * - **只列成功的**：restore 的 `bundles` 只放真正 `applied` 的插件；被管理器
   *   拒绝的留在 `autoDisabled` 待下轮重试，把它们写进来等于宣布一件没发生的事，
   *   来源判定会据此把一次失败的恢复当成「系统已恢复」。
   * - **省略 ≠ 空**：老 journal（v0.14.0 及更早）没有这个字段，消费方必须回退到
   *   启发式；`[]` 则是「这条 restore 真的一个都没恢复」的显式事实。两者都让
   *   当前实现不改判定（见 risk-calibration 的「只升级不降级」），但语义不同，
   *   消费方不许用 `event.bundles ?? []` 抹平差异。
   */
  bundles?: string[]
  version?: string
  prevVersion?: string
  /**
   * 这条变更事件的证据来源（v0.20.2）。
   *
   * `version`（缺省）= 版本号变化；`runtime-stamp` = 版本没变，但本地
   * `link:`/`file:` 包的运行文件指纹变了（同版本改代码的盲区）。
   * 旧 journal 没有该字段 ⇒ 按 `version` 解释，不能把它当成「没有证据」。
   */
  evidence?: 'version' | 'runtime-stamp'
  detail?: string
  /**
   * 崩溃归因锚点（v0.20.1）：被崩的那次启动的 pid / 启动时刻。
   *
   * 一次崩溃会留下两条 `crash-detected`（退出处理器当场一条、下次启动
   * 补写一条）；观测层若只按「当前启动」归因，会把下一次启动误标成崩溃。
   * 老 journal 没有这两个字段 ⇒ 消费方必须回退到 `at` / detail 里的
   * 「启动于 …」解析，不许把「缺失」当成「当前启动」。
   */
  pid?: number
  startedAt?: string
  [k: string]: unknown
}

/** A journal line as read back from disk. */
export interface JournalRecord extends JournalEvent {
  t: string
}

export interface RecoveredBundle {
  name: string
  version?: string
  disabledAt: string
  reason: 'auto-recency' | 'manual'
  crashSeq: number
}

export interface GuardState {
  /**
   * Set while running; cleared on a clean exit. A leftover value means the
   * previous run ended abnormally — i.e. it crashed.
   */
  bootMarker: { startedAt: string; pid: number } | null
  /** Consecutive crashed boots observed. Drives how many recent bundles get disabled (1, 2, …). */
  crashSeq: number
  /** Bundles auto-disabled by the last recovery, oldest first. */
  autoDisabled: RecoveredBundle[]
  /** True once a clean boot followed a recovery. */
  stabilized: boolean
  /** Bundles re-enabled after stabilization. */
  restored: string[]
  /**
   * 本地 `link:`/`file:` 包的运行文件指纹（v0.20.2）。
   *
   * 版本 diff 对「同版本改本地代码」是瞎的：`link:` 包不经过 npm 安装，
   * `package.json` 的版本号可以一直不变，但 `dist/index.js` 已经换了。
   * 这里保存每个本地包上一次被观测到的 `version|mtime|bytes`，下一次
   * `recordChanges()` 对不上时写一条 `update`（`evidence: 'runtime-stamp'`），
   * 让 recency 排序知道「它刚变过」。
   *
   * 只收录本地依赖（`link:` / `file:` / `workspace:` 或 node_modules 里的
   * 符号链接），不对远程安装包做全量 stat：那会把每次 npm 重装都误报成
   * 代码变更。缺省 = 尚未建立基线，不伪造事件。
   */
  bundleStamps?: Record<string, string>
  /**
   * 级联刹车回滚待执行标记（v0.18 T16-12）。
   *
   * 崩溃路径（exit 处理器）上只能同步落盘，而回滚需要插件管理器的异步
   * 调用。所以崩溃时置 true，**下一轮启动**由 boot 编排消费执行 ——
   * 与 autoRestore 的「延后执行」同一时序纪律（HMR 事务不能嵌套）。
   * 执行成功后清零。缺省（旧 state）按 false 处理，不构造假值。
   */
  rollbackArmed?: boolean
  /**
   * 回滚时必须保留关闭的头号嫌疑（v0.20.1）。
   *
   * 两条刹车通道（哨兵崩溃 / 异常终止）都在「到顶」时置位。旧实现回滚时
   * 从 `autoDisabled` 末尾或旧决策猜 head；名单被保留后猜错会放回真正
   * 致崩的插件。显式记录 prime，回滚只信它。
   */
  rollbackPrime?: string
  /** Exit code of the last run, when it ended badly. */
  lastExitCode?: number
  /** True when the previous run ended with a non-zero exit code. */
  crashedRun?: boolean
  /**
   * 最近一次恢复判定的白盒快照（v0.9.1）：status 工具与面板据此显示
   * 「观察中 N/M 轮」或「为什么关了它」。undefined = 本分区还没有
   * 崩溃决策发生过（诚实缺省，不造一份假判定）。
   */
  lastRecoveryVerdict?: {
    at: string
    crashSeq: number
    evidence: 'deterministic' | 'probabilistic'
    rounds: number
    required: number
    act: boolean
    label: string
    headSuspect: string | null
    /**
     * 声明式冲突证据（T14-03）：本轮判定若是被 finding 命中的，这里存
     * 「命中哪几类、为什么、关了谁」。
     *
     * 为什么存 findBy 而不只存 targets：命令窗口要回答的是「为什么这是
     * 确定性证据」，只给名字等于把声明原文丢了 —— 那就退回黑盒。
     * 缺省 = 旧版本 state（未记录），不是「没有冲突」。
     */
    deterministic?: {
      findings: ConflictFinding[]
      targets: string[]
    }
  }
  /**
   * 连续「异常终止但未留下哨兵」的轮数（v0.12.1）。
   *
   * ## 为什么需要这个计数（用户旅程实测出的 P0 缺口）
   *
   * 崩溃信号此前**只有**哨兵文件，而哨兵写在 `process.on('exit')` 里。
   * SIGKILL / OOM killer / 断电 / 原生段错误这些死法**根本不会运行 exit 处理器**
   * —— 实测：强杀沙箱后 `bootMarker` 残留（pid 39576）而 `crashSeq` 仍是 0，
   * 面板说「启动时未发现上次崩溃」。
   *
   * 危险的不是「少记一次」，而是**崩溃循环失去升级依据**：插件把宿主
   * 以原生方式撞死时，每一轮都只看得到残留的 bootMarker，每一轮都被当成
   * 「干净启动」把计数清零 ⇒ 永远停在「关 0 个」，正是本插件要防的那个场景。
   *
   * ## 为什么它是**概率性**证据而不是确定性证据
   *
   * 残留的 bootMarker 同样可由「用户主动杀进程 / 关机」产生（recovery-policy
   * 的 v0.9 分级早已把这两类归为偶发不确定证据）。所以它**不能**单独触发关闭，
   * 只能像多嫌疑场景那样累计到 `confirmRounds` 轮才动手 —— 沿用既有分级，
   * 不新造一套策略。
   */
  abnormalExitSeq?: number
  /**
   * 状态文件的 schema 版本（T15-03）。
   *
   * 选 `schemaVersion` 而不是更短的 `v`：与 `cooccurrence-store.ts` 的
   * `schemaVersion: 1`、归档 manifest 的 `schemaVersion: 1` 统一口径 ——
   * 三个数据文件用同一个字段名，读的人不必记「哪个文件用哪个写法」。
   * 代价只是每次崩溃多写 17 字节，相对于「版本判据统一」不值一提。
   *
   * 省略 = v1（向后兼容：v0.16 及更早写出的文件没有这个字段）。
   */
  schemaVersion?: 1
  /**
   * 读到**未知版本**时标记（T15-03）。
   *
   * 只有读取端降级出的安全空态会带它；正常读盘恒为 undefined。
   * 为什么必须有：未知版本意味着「这个文件是新版/被改坏」，
   * 静默重建会把损坏掩盖成「干净启动」，而这正是 TD 记录要防的。
   */
  corrupt?: boolean
}

export interface PrebootDecision {
  capturedAt: string
  /** Suspect bundles, newest change first（形状与 `decision.ts` 的 `Decision` 一致）。 */
  suspects: DecisionSuspect[]
  /** Bundle names to disable for this boot. Empty means "load everything". */
  disable: string[]
  reason: 'none' | 'crash-recovery'
  crashSeq?: number
  /**
   * 两阶段标记（v0.9.0）：prepared = 已记录待执行；quarantined = 已生效。
   * 守护行只认 disable 名单，phase 供 reconcile 与面板对账。
   */
  phase?: 'prepared' | 'quarantined' | 'reconciled' | 'rollback'
  /**
   * 声明式冲突证据（T14-03）：本决策为什么是确定性的。
   *
   * 纯追加字段：守护行的 `disabled` 表达式只读 `disable`，读到这里多出来的
   * 键不会改变行为；对 reconcile / 面板 / rescue 它是可复核的「凭什么」。
   * 省略 = 本轮没有命中任何声明式冲突（不是「冲突为空」以外的意思）。
   */
  deterministicEvidence?: {
    findings: ConflictFinding[]
    targets: string[]
  }
  /**
   * 贪心隔离的残余 error finding（T14-03 ③）。
   *
   * 非空 = 守护「治不了这条」（受保护/官方组件导致，或无候选可动）。
   * 它是数据面事实：status / 工具 / 面板 / rescue 都要能读到，不许静默吞掉。
   */
  unresolved?: ConflictFinding[]
  /**
   * 决策文件的 schema 版本（T15-03；省略 = v1，向后兼容）。
   *
   * 与 `state.json` / 归档 manifest / cooccurrence 同口径（`schemaVersion`）。
   * 决策文件是「下次启动拦谁」的唯一输入：读到未知版本时**绝不能**按
   * 猜测解释 `disable`（可能语义已变），必须降级为空决策并留痕。
   */
  schemaVersion?: 1
}

export function emptyState(): GuardState {
  return { bootMarker: null, crashSeq: 0, autoDisabled: [], stabilized: false, restored: [] }
}

/**
 * state.json 的持久化投影。
 *
 * `corrupt` 是**读取端**的降级标记，不是文件字段：把降级空态重新写回
 * 磁盘时若连它一起序列化，一次坏文件就会让后续每次启动都以为「仍然坏」，
 * 即使文件早已被安全空态覆盖。因此写盘前必须剥掉它。
 */
export function persistedState(state: GuardState): Omit<GuardState, 'corrupt'> {
  const { corrupt: _corrupt, ...rest } = state
  return { ...rest, schemaVersion: SCHEMA_VERSION }
}

/** snapshot.json 的合法形状：`{ [bundle]: version }`，不能是数组/标量/嵌套对象。 */
export function isVersionMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((v) => typeof v === 'string')
  )
}