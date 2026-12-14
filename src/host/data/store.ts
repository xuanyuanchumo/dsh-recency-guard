import { appendFile, mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises'
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { writeFileAtomicSync } from '../core/atomic-sync.ts'
import { readMergedJournalDetailed, readMergedJournalSyncDetailed, trimJournalFile } from './journal-io.ts'
import { SCHEMA_VERSION, parseDecisionText, parseStateText, unsupportedVersionDetail } from './schema-version.ts'

// 再导出：历史 import 站点（tests、index）保持稳定；本文件自己也用这两个常量。
export { JOURNAL_MAX_LINES } from './journal-io.ts'
export { SCHEMA_VERSION } from './schema-version.ts'
import type { DecisionSuspect } from '../guard/decision.ts'
// 声明式冲突 finding 的形状只在 `conflict-metadata.ts` 定义一次：
// 决策文件、state、status 投影三处若各写一份，迟早漂移出「字段名对不上」。
import type { ConflictFinding } from '../guard/conflict-metadata.ts'
import { readCooccurrenceSync, writeCooccurrenceSync, readObservation, readObservationSync, writeObservation } from '../observe/cooccurrence-store.ts'
import { cleanStaleLocks, isLockTimeout } from './lock-hygiene.ts'
import { candidateNames, legacyUnsafeName, pathSafeName, staysInside } from '../core/path-safe.ts'

/**
 * Journal / state store for dsh-recency-guard.
 *
 * Everything lives under `<profile>/.recency-guard/`:
 *   journal.jsonl  – append-only event log (install / update / enable / disable / crash / recover)
 *   snapshot.json  – last observed { bundleName -> version } for update detection
 *   state.json     – crash-recovery state (crash counter, auto-disabled set, boot marker)
 *   decision.json  – the bundles the guarded patch rows must keep off for this boot
 *   backups/<bundle>.json – config snapshot taken before a disable
 *   backups/versions/<bundle>/<version>@<ts>.json – versioned config timeline (v0.8)
 */

export const STATE_DIRNAME = '.recency-guard'

// journal 行数上限的定义在 journal-io.ts（`JOURNAL_MAX_LINES`，已在文件头再导出）。
// 这里保留原有文档位置的原因：它是**数据容器**的容量事实，读者会先在 store 找它。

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
function persistedState(state: GuardState): Omit<GuardState, 'corrupt'> {
  const { corrupt: _corrupt, ...rest } = state
  return { ...rest, schemaVersion: SCHEMA_VERSION }
}

// 再导出：历史 import 站点（tests/unit/store-lock.test.ts / index.ts）保持稳定。
export { cleanStaleLocks, isLockTimeout } from './lock-hygiene.ts'
export type { StaleLockReport } from './lock-hygiene.ts'

/** snapshot.json 的合法形状：`{ [bundle]: version }`，不能是数组/标量/嵌套对象。 */
function isVersionMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value as Record<string, unknown>).every((v) => typeof v === 'string')
  )
}

export class Store {
  /** profile 根目录下的守护目录（分区索引与归档都在这里）。 */
  readonly rootDir: string
  /**
   * 本分区的目录 —— 所有状态、日志、决策、备份都在这里。
   *
   * **分区隔离的实现点**：不同项目（工作区）各有自己的分区目录，
   * 它们的 journal / state / decision / backups 完全独立。
   * 一个项目的崩溃不会让另一个项目进入恢复流程。
   */
  readonly dir: string
  private readonly journalPath: string
  private readonly snapshotPath: string
  private readonly statePath: string
  private readonly decisionPath: string
  private readonly backupsDir: string
  /** 备份根覆盖原值（空 = 未覆盖）；跨分区只读视图需要按同一规则重建 Store。 */
  private readonly backupRootOverride: string
  /** 备份根的绝对路径（面板「备份」卡片展示；v0.9.0 只读暴露）。 */
  get backupsRoot(): string {
    return this.backupsDir
  }

  /** 构造时传入的备份根覆盖（原样保留，空串表示未覆盖）。 */
  get backupRoot(): string {
    return this.backupRootOverride
  }

  /**
   * 读写降级记录（T15-03）。
   *
   * - `state` / `decision`：读到未知 schemaVersion 即置 true（安全空态）；
   * - 供 status / 面板投影成 `corrupt` 字段，让「文件坏了」可被看见，
   *   而不是只能从「怎么突然什么都没了」反推。
   */
  readonly corruption = { state: false, decision: false, snapshot: false }
  /** 已知损坏的文件路径（面板/工具展示用，去重）。 */
  private readonly corruptionPaths = new Set<string>()
  /**
   * journal 坏行计数（v0.20.0，degraded 白盒）。
   *
   * 为什么是「最近一次读」而不是累计值：累计值会把「曾经坏过但已轮转走」的
   * 行也计入，与「当前 journal 是否可读」无关；快照要回答的是
   * 「我现在读到的这份时间线缺了几行」。0 = 完整；>0 = degraded（行保留在盘上，
   * 只丢解释不丢证据）。坏行会在下次轮转时随文件一起搬走 —— 那是自然愈合。
   */
  journalMalformed = 0
  /** 已写过 journal 的版本组合：避免每次读盘都追加同一条 note（快照每 5s 读一次）。 */
  private readonly reportedCorruption = new Set<string>()

  /** 可注入的文本读（T15-02）：只为测试能覆盖 `trimJournalIfNeeded` 的失败分支。 */
  private readonly readText: (path: string) => Promise<string>
  /**
   * 只读视图：跨分区快照用它读**别人的**分区。
   *
   * 读坏文件时 `noteCorruption()` 会复制 `.corrupt` 并往分区 journal 追加
   * note —— 那是当前分区启动时应做的事，不是「查看另一个分区」应做的事。
   * 只读模式下只保留内存中的降级标记，绝不落到对方目录（隔离否定性证据）。
   */
  private readonly readOnly: boolean

  /**
   * @param profileDir profile 目录
   * @param partitionKey 分区键；缺省时用 `default`（单项目 profile）。
   * @param backupRootOverride 备份根覆盖（环境变量/配置）。
   * @param io 可注入 IO（**默认走真实 fs，行为逐位不变**；仅供测试注入失败）。
   */
  constructor(
    profileDir: string,
    partitionKey = 'default',
    backupRootOverride?: string,
    io?: { readFile?: (path: string) => Promise<string>; readOnly?: boolean },
  ) {
    this.rootDir = join(profileDir, STATE_DIRNAME)
    this.dir = join(this.rootDir, 'projects', partitionKey)
    this.journalPath = join(this.dir, 'journal.jsonl')
    this.snapshotPath = join(this.dir, 'snapshot.json')
    this.statePath = join(this.dir, 'state.json')
    this.decisionPath = join(this.dir, 'decision.json')
    this.backupsDir = resolveBackupsDir(backupRootOverride, this.dir, partitionKey)
    this.backupRootOverride = backupRootOverride ?? ''
    this.readText = io?.readFile ?? ((path) => readFile(path, 'utf8'))
    this.readOnly = io?.readOnly === true
  }

  /** 损坏事实的快照（只读投影：status / 面板用）。 */
  corruptionReport(): { state: boolean; decision: boolean; snapshot: boolean; files: string[] } {
    return {
      state: this.corruption.state,
      decision: this.corruption.decision,
      snapshot: this.corruption.snapshot,
      files: [...this.corruptionPaths],
    }
  }

  /**
   * 记录一次「未知 schemaVersion」降级：置标记 + 首次写 journal note。
   *
   * 为什么去重：快照每 5 秒读一次 state，若每次都写一条 note，一天能写
   * 一万条同一事实的日志，把真正的证据冲掉。每个 (文件, 版本) 只报一次。
   */
  /** 读端降级标记的恢复：重建出可信基线后，清除该 kind 的「待处理」状态。 */
  clearCorruption(kind: 'state' | 'decision' | 'snapshot'): void {
    this.corruption[kind] = false
  }

  private noteCorruption(kind: 'state' | 'decision' | 'snapshot', file: string, version: unknown): void {
    this.corruption[kind] = true
    this.corruptionPaths.add(file)
    // 跨分区只读视图不得在对方目录留下 `.corrupt` 副本或 journal note；
    // 内存里的降级标记仍保留，供该视图自身的调用方读取。
    if (this.readOnly) return
    // 先保留现场：未知 schema / 读坏的文件在本次启动随后会被 updateState
    // 覆盖。只报「不覆盖」而实际覆盖，等于把唯一可复核的证据也删掉。
    // 复制而不是改名：原路径仍是宿主期望的文件名，`.corrupt` 只是副本。
    try {
      const source = kind === 'state' ? this.statePath : kind === 'decision' ? this.decisionPath : this.snapshotPath
      const target = `${source}.corrupt`
      if (existsSync(source) && !existsSync(target)) copyFileSync(source, target)
    } catch {
      /* best effort：保留现场失败不能阻断启动 */
    }
    const key = `${kind}:${String(version)}`
    if (this.reportedCorruption.has(key)) return
    this.reportedCorruption.add(key)
    this.appendSync({
      kind: 'note',
      detail: unsupportedVersionDetail(file, version),
      degraded: true,
    })
  }

  async init(): Promise<void> {
    await mkdir(this.backupsDir, { recursive: true })
    // v0.11.1 紧急修复：清掉上一个崩溃进程遗留的失效写锁。
    // 0 字节锁无法被 atomic-write 接管（它要求锁内有可读 PID），会让
    // 本次启动的 updateState 等满超时后抛错 —— 实测直接把宿主拖进
    // fatal load failure。清理失败不阻断 init（那只是少一道保险）。
    try {
      cleanStaleLocks(this.dir)
    } catch {
      /* best effort：init 的唯一硬要求是备份目录存在 */
    }
  }

  /** 本分区的绝对路径（供面板与日志引用）。 */
  get partitionPath(): string {
    return this.dir
  }

  // ---------- journal ----------

  /**
   * Append journal events asynchronously.
   *
   * ## 为什么改成真追加（T14-08 真机缺陷修复）
   *
   * 旧实现是「整读 → 追加一行 → 原子写回」。这条整读整写与崩溃路径的
   * `appendSync` 构成**丢证据竞态**，实测复现（missing-dep-required 用例
   * 约 1/9 概率）：启动期 `recordChanges` 的异步 append 先读到一份**不含
   * 崩溃事件**的旧快照，随后进程崩溃、退出处理器同步写入 crash-detected，
   * 而那个挂起的异步写最后落地，把整份 journal 覆盖回旧快照 ——
   * 崩溃证据（`crash-detected.suspects`）因此消失，而 decision/state 还在，
   * 表现成「关了插件但说不清为什么」，最需要因果链的时刻恰好没有因果链。
   *
   * 修法不是给旧实现加锁，而是**换数据结构**：journal 本来就是 append-only
   * 日志，用 `appendFile` 追加（O(1)、无整文件替换）⇒ 任何写者都不可能
   * 用旧快照覆盖别人的新行。行数上限改由 `trimJournalIfNeeded()` 在**安全
   * 时机**（异步路径、加锁、幂等）执行；崩溃路径永不 trim。
   *
   * 残余边界（诚实登记）：trim 的「读最新 → 原子写回」本身仍可能吞掉
   * 恰好发生在写回窗口里的一次 crash append。但它只在**超过 1000 行**时
   * 触发（每 1000 条事件一次），而旧实现是**每次 append** 都处于该窗口。
   */
  async append(events: JournalEvent | JournalEvent[]): Promise<void> {
    const list = Array.isArray(events) ? events : [events]
    if (list.length === 0) return
    const stamped: JournalRecord[] = list.map((e) => ({ ...e, t: new Date().toISOString() }))
    await mkdir(this.dir, { recursive: true })
    await appendFile(this.journalPath, stamped.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o644 })
    await this.trimJournalIfNeeded()
  }

  /**
   * 超过行数上限时裁剪（幂等、加锁、best-effort）。
   *
   * 为什么不在崩溃路径做：空白处写着「崩溃路径只有同步工作能完成」，
   * 而裁剪要读全文件再原子替换。崩溃路径改用纯追加，把上限交给这里。
   */
  private async trimJournalIfNeeded(): Promise<void> {
    // 实现见 journal-io.ts：v0.18 起是**轮转**（rename，无读改写窗口）。
    // 可注入读（默认真实 fs）只为让失败分支可测。
    await trimJournalFile(this.dir, this.readText)
  }

  /**
   * Write a journal event synchronously.
   *
   * The plugin's own startup can be interrupted by the very crash it is meant
   * to guard against: a suspect plugin throws during the same boot, and the
   * process dies before any awaited write completes. The journal must therefore
   * be written synchronously, so the record of "what was installed and when"
   * survives the crash it documents.
   *
   * **纯追加**（见 `append` 的缺陷说明）：不读旧内容 ⇒ 不可能覆盖别人的新行。
   */
  appendSync(event: JournalEvent): void {
    try {
      if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
      const record: JournalRecord = { ...event, t: new Date().toISOString() }
      appendFileSync(this.journalPath, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      /* best effort: the journal must never break the host's startup */
    }
  }

  async readJournal(limit = 100): Promise<JournalRecord[]> {
    // v0.18 TD-5：轮转后 journal 分散在活动文件 + journal.<epoch>.jsonl。
    // 合并读取让「轮转」对消费者透明 —— 所有调用方仍拿到完整时间线。
    // v0.20.0：坏行计数随读更新（degraded 白盒，见字段注释）。
    const parsed = await readMergedJournalDetailed(this.dir, limit)
    this.journalMalformed = parsed.malformed
    return parsed.records
  }

  // ---------- snapshot (version tracking) ----------

  async readSnapshot(): Promise<Record<string, string>> {
    if (!existsSync(this.snapshotPath)) return {}
    try {
      const parsed: unknown = JSON.parse(await readFile(this.snapshotPath, 'utf8'))
      if (!isVersionMap(parsed)) {
        this.noteCorruption('snapshot', 'snapshot.json', 'invalid-shape')
        return {}
      }
      return parsed
    } catch {
      // 读坏不能静默当「空基线」：否则下一次 recordChanges 会把所有已装
      // bundle 当成新安装写进 journal，污染 recency 排名。
      this.noteCorruption('snapshot', 'snapshot.json', 'invalid-json')
      return {}
    }
  }

  /**
   * 观测快照（v0.8.1）—— 独立于主版本快照的「上次观测态」存取。
   *
   * 为什么不复用 readSnapshot/writeSnapshot：主快照是 `Record<string, string>`
   * （bundle → version），观测态的值是对象（version + enabled），类型形状
   * 不同；混写会让 install/update 的 diff 读到脏键。独立文件 `observations.json`
   * —— 两个真相源物理隔离，比键前缀约定更不可能互相污染。
   */
  async readObservationSnapshot(name: string): Promise<Map<string, { version?: string; enabled: boolean }>> {
    return readObservation(this.dir, name)
  }

  /** 同步读观测快照（v0.13）—— 崩溃路径不能 await，共现采集需要它。 */
  readObservationSnapshotSync(name: string): Map<string, { version?: string; enabled: boolean }> {
    return readObservationSync(this.dir, name)
  }

  async writeObservationSnapshot(name: string, state: Map<string, { version?: string; enabled: boolean }>): Promise<void> {
    await writeObservation(this.dir, name, state)
  }

  /**
   * 读共现样本（v0.13 方向④）。
   *
   * 实现委托给 `cooccurrence-store.ts`：store.ts 的复杂度已顶到预算上限
   * （123/100），共现是**旁路数据面**（只服务验证，与恢复主线无控制依赖），
   * 拆出去后主干的读者不必多背一层无关分支。
   */
  readCooccurrenceSync(): { schemaVersion: 1; samples: unknown[] } {
    return readCooccurrenceSync(this.dir) as { schemaVersion: 1; samples: unknown[] }
  }

  /** 写共现样本（同步：崩溃路径不能 await）。委托实现见 `cooccurrence-store.ts`。 */
  writeCooccurrenceSync(store: { schemaVersion: 1; samples: unknown[] }): void {
    writeCooccurrenceSync(this.dir, store as never)
  }

  async writeSnapshot(snap: Record<string, string>): Promise<void> {
    await writeFileAtomic(this.snapshotPath, JSON.stringify(snap, null, 2), { mode: 0o600 })
    this.clearCorruption('snapshot')
  }

  /** Read the version snapshot synchronously. */
  readSnapshotSync(): Record<string, string> {
    try {
      if (!existsSync(this.snapshotPath)) return {}
      const parsed: unknown = JSON.parse(readFileSync(this.snapshotPath, 'utf8'))
      if (!isVersionMap(parsed)) {
        this.noteCorruption('snapshot', 'snapshot.json', 'invalid-shape')
        return {}
      }
      return parsed
    } catch {
      this.noteCorruption('snapshot', 'snapshot.json', 'invalid-json')
      return {}
    }
  }

  /** Read the journal synchronously.（轮转透明：活动 + 轮转文件合并） */
  readJournalSync(limit = 100): JournalRecord[] {
    try {
      const parsed = readMergedJournalSyncDetailed(this.dir, limit)
      this.journalMalformed = parsed.malformed
      return parsed.records
    } catch {
      return []
    }
  }

  /** Write the state file synchronously. */
  writeStateSync(state: GuardState): void {
    try {
      if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
      // T14-05：崩溃路径仍是同步，但必须**原子**提交。
      //
      // 旧实现是 `writeFileSync`：open('w') 先截断再写，并发的读者会读到
      // 0 字节 state（跨进程实测同族缺陷见 decision.ts 的 507 次采样）。
      // 崩溃路径读到这里的人正是「下一次启动的恢复判定」—— 读到空 state
      // 等于把崩溃证据清零，崩溃循环立刻失去升级依据。
      // 临时文件 + rename 保持同步语义（不加 await），只把窗口消灭掉。
      writeFileAtomicSync(this.statePath, JSON.stringify(persistedState(state), null, 2))
      this.clearCorruption('state')
    } catch {
      /* best effort */
    }
  }

  /** Write the version snapshot synchronously. */
  writeSnapshotSync(snap: Record<string, string>): void {
    try {
      if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
      // 与 state 同一纪律：崩溃路径的同步写也必须原子提交。`writeFileSync`
      // 先截断后写，崩溃中断会留下半份 JSON；下一次启动把它读成「空基线」，
      // 所有 bundle 被当成新安装，recency 排名整体失真。
      writeFileAtomicSync(this.snapshotPath, JSON.stringify(snap, null, 2))
      this.clearCorruption('snapshot')
    } catch {
      /* best effort */
    }
  }

  // ---------- state ----------

  async readState(): Promise<GuardState> {
    if (!existsSync(this.statePath)) return emptyState()
    try {
      return this.parseState(await this.readText(this.statePath))
    } catch {
      // 非法 JSON 也是「读坏」：保留现场并留痕，不能静默当空态（否则
      // 崩溃计数与自动关闭名单被清零，下一次决策从错误基线出发）。
      this.noteCorruption('state', 'state.json', 'invalid-json')
      return { ...emptyState(), corrupt: true }
    }
  }

  async writeState(state: GuardState): Promise<void> {
    await writeFileAtomic(this.statePath, JSON.stringify(persistedState(state), null, 2), { mode: 0o600 })
    this.clearCorruption('state')
  }

  /**
   * 解析 state 文本（v1 宽容读；未知版本安全降级）。
   *
   * 三条路径（T15-03 判据）：
   * - `schemaVersion === 1` ⇒ 正常；
   * - **缺失** ⇒ 按 v1 读（v0.16 及更早的文件没有该字段，老 profile 必须能读）；
   * - **其它值** ⇒ 返回 `{...emptyState(), corrupt:true}`（先把原文件复制为
   *   `.corrupt` 保留现场）、写一条 degraded journal note。为什么不能「尽力解释」：
   *   `crashSeq` / `autoDisabled` 的语义可能在新版本里已变，按旧语义解释会做出错误恢复决策。
   */
  private parseState(text: string): GuardState {
    const parsed = parseStateText(text)
    if (parsed.corruptVersion !== undefined) {
      this.noteCorruption('state', 'state.json', parsed.corruptVersion)
      return { ...emptyState(), corrupt: true }
    }
    return parsed.state ?? emptyState()
  }

  /** Serialized read-modify-write across processes. */
  async updateState(mutate: (s: GuardState) => GuardState | Promise<GuardState>): Promise<GuardState> {
    const run = (): Promise<GuardState> =>
      withFileLock(
        this.statePath,
        async () => {
          const cur = await this.readState()
          const mutated = await mutate(cur)
          await this.writeState(mutated)
          return mutated
        },
        { waitMs: 3000 },
      )
    try {
      return await run()
    } catch (error) {
      // v0.11.1 紧急修复：锁超时先清理失效锁再重试一次。
      // 定向处理（只认锁超时）——写失败/权限错误不该被重试掩盖。
      if (!isLockTimeout(error)) throw error
      // 此刻多半是「锁被活进程持有」或「记录不完整」；清理只动
      // 失效记录（空/PID 已死/超过年龄阈值），活锁会被保留，重试仍超时
      // 则如实抛出（由调用方决定降级）。
      cleanStaleLocks(this.dir)
      return run()
    }
  }

  /**
   * Re-arm the crash marker synchronously.
   *
   * Called from the `process.on('exit')` handler, where only synchronous work
   * completes. A non-zero exit code means the process died badly, so the
   * marker must survive for the next boot to detect.
   */
  markCrashedSync(exitCode: number): void {
    try {
      const cur = this.readStateSync()
      // PID 可能被 OS 复用：只有 marker 的启动时刻不早于「本进程启动前
      // 1 秒」才属于当前这轮。旧进程残留的 marker 若 pid 恰好相同，直接
      // 沿用会把崩溃年龄算成上一轮的存活时长（诊断恒偏大）。
      const processStartedAt = Date.now() - process.uptime() * 1000
      const markerStartedAt =
        cur.bootMarker !== null && typeof cur.bootMarker.startedAt === 'string'
          ? Date.parse(cur.bootMarker.startedAt)
          : Number.NaN
      const sameRunMarker =
        cur.bootMarker !== null &&
        cur.bootMarker.pid === process.pid &&
        Number.isFinite(markerStartedAt) &&
        markerStartedAt >= processStartedAt - 1000
      const marker = sameRunMarker
        ? cur.bootMarker!
        : { startedAt: new Date(processStartedAt).toISOString(), pid: process.pid }
      const next: GuardState = {
        ...cur,
        // 保留本轮真实启动时刻：崩溃处理器里的 `now` 是退出时刻，若把它
        // 写成 startedAt，下一轮面板会把「启动于」显示成崩溃瞬间，年龄
        // 诊断恒为 0。只有 marker 缺失/属于别的进程时才用启动时刻兜底。
        bootMarker: marker,
        lastExitCode: exitCode,
        // The previous run ended badly; the next boot reads this to decide how
        // many suspects to disable.
        crashedRun: true,
      }
      // 旧实现用固定的 `state.json.tmp` + writeFileSync/rename：fixed tmp
      // 在 exit 处理器与异步 updateState 交叠时会互相截断，且没有 fsync，
      // 断电后 rename 过去的目标可能为空。reuse 同一原子写（唯一临时名 +
      // fsync）比再维护一条崩溃写路径更安全。
      writeFileAtomicSync(this.statePath, JSON.stringify(persistedState(next), null, 2))
    } catch {
      /* best effort: without the marker the next boot simply starts fresh */
    }
  }

  /** Read the state file synchronously. */
  readStateSync(): GuardState {
    try {
      if (!existsSync(this.statePath)) return emptyState()
      return this.parseState(readFileSync(this.statePath, 'utf8'))
    } catch {
      return emptyState()
    }
  }

  /** Read the decision file synchronously（v1 宽容读；未知版本 ⇒ null + 留痕）。 */
  readDecisionSync(): PrebootDecision | null {
    try {
      if (!existsSync(this.decisionPath)) return null
      const parsed = parseDecisionText(readFileSync(this.decisionPath, 'utf8'))
      if (parsed.corruptVersion !== undefined) {
        // 不覆盖、不解释：`disable` 的语义可能已变，按旧语义拦人会拦错人。
        this.noteCorruption('decision', 'decision.json', parsed.corruptVersion)
        return null
      }
      return parsed.decision ?? null
    } catch {
      return null
    }
  }

  // ---------- pre-boot decision ----------

  /**
   * Publish the decision the guarded patch rows read BEFORE their modules load.
   *
   * The write is SYNCHRONOUS on purpose: the decision has to be on disk before
   * the next boot imports the suspect plugin, and the crash this plugin guards
   * against can kill the process at any moment.
   */
  writeDecisionSync(decision: PrebootDecision): void {
    try {
      if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
      // 同 writeStateSync：崩溃路径保持同步语义，但改为原子提交。
      // 这里是**最不能撕**的一个文件：守护行的 `disabled` 表达式在
      // import 模块之前读它，读到半个 JSON ⇒ catch ⇒ 放行 ⇒ 崩溃重演。
      writeFileAtomicSync(this.decisionPath, JSON.stringify({ ...decision, schemaVersion: SCHEMA_VERSION }, null, 2))
      this.clearCorruption('decision')
    } catch {
      /* best effort */
    }
  }

  /**
   * 决策文件的**加锁**读改写（T14-05，仅限常态路径）。
   *
   * 为什么崩溃路径不用它：`withFileLock` 是 async，而 process exit 处理器里
   * 只有同步工作能完成（await 之后进程已经死了）。两条路径分工如下：
   * - **崩溃路径** ⇒ `writeDecisionSync`（同步 + 原子 rename，无锁）；
   * - **常态路径**（restore / 手动 recover / 工具动作）⇒ 本方法。
   *
   * 锁的价值在常态路径：多个 dsh 实例（桌面 + web）同时恢复时，
   * 「读当前决策 → 改 disable 名单 → 写回」会被交错覆盖，后写者用旧快照
   * 把前者刚关掉的插件放回去。加锁把这段 RMW 串行化，原子 rename 保证
   * 读者永不见半份文件。
   */
  async writeDecisionLocked(decision: PrebootDecision): Promise<void> {
    await this.updateDecisionLocked(() => decision)
  }

  /**
   * 决策文件的**加锁读改写**（T14-05）。
   *
   * 与 `writeDecisionLocked` 的分工：后者只写（覆盖），本方法把
   * 「读当前 → 改 → 原子写」整段放进同一把跨进程锁里。
   *
   * 为什么需要独立的 RMW：`recover()` / `restore()` 会读当前决策再改
   * `disable` 名单。两个 dsh 实例（桌面 + web）同时恢复时，无锁形态下
   * 后写者用**自己读到的旧快照**覆盖前者刚关掉的插件 ⇒ 隔离被静默撤销，
   * 下一次启动又把崩溃带回来。锁 + 锁内重读把这条竞态消掉。
   *
   * `mutate` 抛错 ⇒ 原样上抛且**不写**（宁可这轮不落盘，也不写半成品）。
   */
  async updateDecisionLocked(mutate: (current: PrebootDecision | null) => PrebootDecision): Promise<PrebootDecision> {
    await mkdir(this.dir, { recursive: true })
    return withFileLock(
      this.decisionPath,
      async () => {
        // 锁内重读：锁外读到的快照可能已被别的进程改过。
        const current = this.readDecisionSync()
        const next = mutate(current)
        await writeFileAtomic(this.decisionPath, JSON.stringify({ ...next, schemaVersion: SCHEMA_VERSION }, null, 2), { mode: 0o600 })
        this.clearCorruption('decision')
        return next
      },
      { waitMs: 3000 },
    )
  }

  /** Read the decision file synchronously. */
  // 实现集中在 state 段落（`readDecisionSync` 的 v1/未知版本判据与 state 同源）。

  // ---------- config backups ----------

  async writeBackup(bundle: string, config: unknown): Promise<string> {
    const file = join(this.backupsDir, `${pathSafeName(bundle)}.json`)
    await writeFileAtomic(
      file,
      JSON.stringify({ bundle, savedAt: new Date().toISOString(), config }, null, 2),
      // 配置备份可能含插件密钥/令牌：与 sync 决策写同一权限纪律（属主读写）。
      { mode: 0o600 },
    )
    await this.append({ kind: 'config-backup', bundle })
    return file
  }

  /**
   * 带版本的时间戳备份（v0.8.0 备份增强）。
   *
   * ## 与 writeBackup 的分工
   *
   * writeBackup 只留**最近一份**（文件名 = 插件名），服务「重新启用时恢复配置」；
   * 本方法留**时间线**（文件名 = 插件名 + 版本 + 时刻），服务「插件更新前后的
   * 状态对账」—— 用户原话是「记录插件更新的前后状态」。一个插件被连升三个
   * 版本时，writeBackup 只剩最后一版，而本方法三版都在，且能看出版本间的
   * 配置差异（用户升级后行为变了，先对比备份再排查，少走弯路）。
   *
   * ## 保留策略
   *
   * 每个插件最多留 `retain` 份（默认 5），超出时**删最旧**。为什么按插件
   * 计数而不是全目录计数：用户关心的是「单个插件能回溯多远」，全目录上限
   * 会让装了 30 个插件的 profile 把每个插件的备份挤到只剩 1 份。
   *
   * 失败绝不抛出：备份是 best-effort（与 writeBackup 同一纪律），
   * 更新检测的主流程不能因为备份写不进去而中断。
   */
  async writeVersionedBackup(
    bundle: string,
    version: string,
    config: unknown,
    options: { retain?: number } = {},
  ): Promise<string | null> {
    try {
      const dir = join(this.backupsDir, 'versions', pathSafeName(bundle))
      await mkdir(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const base = join(dir, `${pathSafeName(version) || 'unknown'}@${stamp}`)
      let file = `${base}.json`
      // 同毫秒两次写同一版本会算出同一文件名，后一份覆盖前一份，
      // 时间线备份悄悄少一条。追加序号而不是覆盖。
      for (let suffix = 2; existsSync(file); suffix += 1) file = `${base}-${suffix}.json`
      await writeFileAtomic(
        file,
        JSON.stringify({ bundle, version, savedAt: new Date().toISOString(), config }, null, 2),
        { mode: 0o600 },
      )
      await this.pruneVersionedBackups(bundle, options.retain ?? 5)
      return file
    } catch {
      return null
    }
  }

  /** 一个插件的时间线备份清单（按 savedAt 旧 → 新），供工具与面板对账。 */
  async listVersionedBackups(bundle: string): Promise<Array<{ file: string; version: string; savedAt: string; bundle: string }>> {
    const dir = join(this.backupsDir, 'versions', pathSafeName(bundle))
    if (!existsSync(dir)) return []
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      return []
    }
    const rows: Array<{ file: string; version: string; savedAt: string; bundle: string }> = []
    for (const f of files.filter((x) => x.endsWith('.json'))) {
      try {
        const parsed = JSON.parse(await readFile(join(dir, f), 'utf8')) as { bundle?: string; version?: string; savedAt?: string }
        rows.push({
          // 完整路径：调用方（prune、工具层）不再自己拼路径，避免两处路径规则漂移。
          file: join(dir, f),
          version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
          savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
          // 目录名是 pathSafeName(bundle)，不能反向当真实包名（@scope/pkg 会被
          // 折成 @scope_pkg-<hash>）；文件内的 bundle 才是原名。
          bundle: typeof parsed.bundle === 'string' && parsed.bundle !== '' ? parsed.bundle : bundle,
        })
      } catch {
        /* 损坏行不计入清单，但不删 —— 用户可能要手工抢救 */
      }
    }
    // 文件名以版本开头，不能当时间序（1.10.0 会字典序排在 1.9.0 前）。
    // 保留策略按 rows 的先后删「最旧」，所以必须按 savedAt 排序。
    rows.sort((a, b) => {
      const at = Date.parse(a.savedAt)
      const bt = Date.parse(b.savedAt)
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt
      return a.file.localeCompare(b.file)
    })
    return rows
  }

  /** 按插件清点全部时间线备份（工具 backups 用）。 */
  async listVersionedBackupBundles(): Promise<Array<{ bundle: string; count: number; latestVersion?: string; latestAt?: string }>> {
    const root = join(this.backupsDir, 'versions')
    if (!existsSync(root)) return []
    let names: string[]
    try {
      names = await readdir(root)
    } catch {
      return []
    }
    const out: Array<{ bundle: string; count: number; latestVersion?: string; latestAt?: string }> = []
    for (const name of names.sort()) {
      const rows = await this.listVersionedBackups(name)
      if (rows.length === 0) continue
      const latest = rows[rows.length - 1]
      // rows 已按 savedAt 旧→新排序；bundle 取文件内原名，避免展示
      // @scope_pkg-<hash> 这种路径投影冒充包名。
      out.push({ bundle: latest?.bundle ?? name, count: rows.length, latestVersion: latest?.version, latestAt: latest?.savedAt })
    }
    return out
  }

  /** 每插件保留最近 `retain` 份，删最旧。best-effort：删不掉就留着。 */
  private async pruneVersionedBackups(bundle: string, retain: number): Promise<void> {
    try {
      // 防御性钳制：调用方可能绕过 config 归一化直接传 0 / 负数 / NaN。
      // 旧实现 `rows.slice(0, rows.length - retain)` 在 retain<0 时会删光
      // 全部备份（rows.length - (-1) = length+1）。至少保留 1 份。
      const keep = Math.max(1, Number.isFinite(retain) ? Math.trunc(retain) : 5)
      const rows = await this.listVersionedBackups(bundle)
      if (rows.length <= keep) return
      for (const row of rows.slice(0, rows.length - keep)) {
        try {
          await unlink(row.file)
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  async readBackup(bundle: string): Promise<{ bundle: string; savedAt: string; config: unknown } | null> {
    // 三级候选（TD-7 迁移）：64 位指纹新名 → 8 位指纹旧名 → 前指纹时代
    // 的不安全投影位置。每一级只读，让升级后各时期的存量备份都能取回。
    const candidates = candidateNames(bundle).flatMap((n) => [join(this.backupsDir, `${n}.json`)])
    // 旧版不安全投影允许 `/` 和 `..`：`../x` 这类 bundle 名会让读取跳到
    // 备份目录之外，读到任意 JSON。存量兼容只对仍落在 backupsDir 内的
    // 路径开放；越界候选直接丢掉（宁可少读一份旧备份，也不越界读文件）。
    const legacy = join(this.backupsDir, `${legacyUnsafeName(bundle)}.json`)
    if (staysInside(this.backupsDir, legacy)) candidates.push(legacy)
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
        // 备份文件也可能被手改成数组/标量；形状不对时试下一个候选，
        // 而不是把 `undefined.config` 当成「这份插件没有配置」上屏。
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          typeof (parsed as { bundle?: unknown }).bundle !== 'string' ||
          typeof (parsed as { savedAt?: unknown }).savedAt !== 'string' ||
          !('config' in (parsed as Record<string, unknown>))
        ) {
          continue
        }
        return parsed as { bundle: string; savedAt: string; config: unknown }
      } catch {
        /* 试下一个候选：损坏的新文件不该让旧位置的可用备份被忽略 */
      }
    }
    return null
  }

  async listBackups(): Promise<string[]> {
    if (!existsSync(this.backupsDir)) return []
    const files = await readdir(this.backupsDir)
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
  }

  /**
   * 最近一份配置备份的结构化清单（工具 `backups` 的消费面）。
   *
   * `listBackups()` 返回的是**文件名投影**（pathSafeName 后的 bundle）；
   * 直接把字符串喂给 `formatBackups` 会显示 `? · ?`，作用域包名也会变成
   * `@scope_pkg-<hash>`。这里读取文件内的 `bundle` / `savedAt` 原件，
   * 形状坏的文件仍列名但不伪造时间（savedAt 为空由渲染层显示未知）。
   */
  async listBackupEntries(): Promise<Array<{ bundle: string; writtenAt: string }>> {
    if (!existsSync(this.backupsDir)) return []
    let files: string[]
    try {
      files = await readdir(this.backupsDir)
    } catch {
      return []
    }
    const rows: Array<{ bundle: string; writtenAt: string }> = []
    for (const f of files.filter((x) => x.endsWith('.json')).sort()) {
      const stem = f.replace(/\.json$/, '')
      try {
        const parsed = JSON.parse(await readFile(join(this.backupsDir, f), 'utf8')) as { bundle?: string; savedAt?: string }
        rows.push({
          bundle: typeof parsed.bundle === 'string' && parsed.bundle !== '' ? parsed.bundle : stem,
          writtenAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
        })
      } catch {
        // 损坏备份仍列出（用户可能要抢救），但不编造时间。
        rows.push({ bundle: stem, writtenAt: '' })
      }
    }
    return rows
  }
}

/**
 * 文件名安全的名称投影（备份文件名 / 时间线目录用）。
 *
 * ## 与 `cooccurrence-store.ts` 的 `sanitizeName` 是同一缺陷的两份拷贝
 *
 * 旧实现 `[^A-Za-z0-9._@/-]` 的**白名单包含 `/` 且不折叠 `..`**：
 * `pathSafeName('../x')` 仍是 `../x`，`join(backupsDir, '../x.json')` 会跳出
 * 备份目录（`..` 两个点都是白名单字符，正则不可能拦住组合语义）。
 * 作用域包名 `@scope/pkg` 也会被当成分隔符建出子目录，而读取端按文件路径
 * 找 ⇒ ENOENT（T15 实测）。
 *
 * 修法与 `sanitizeName` 完全一致，并由 `tests/unit/path-sanitize.test.ts`
 * 的**跨实现对拍**钉住两份不漂移。
 *
 * 存量兼容：旧版本可能已经把作用域包写成了嵌套目录，`readBackup` 用
 * `legacySanitize` 做只读回退（**只读，绝不再按旧规则写**）。
 */



/**
 * 解析备份根目录。
 *
 * 优先级：显式 override（环境变量）> 面板配置 > profile 内默认。
 * 自定义目录下仍按 **分区键** 分层（`<root>/<partitionKey>`）：集中存放
 * 不能破坏分区隔离 —— 两个项目的备份混在一个目录里，回滚时拿错就是事故。
 * 非法值（空白字符串除外）静默回退到默认：备份位置错了不如用默认位置。
 */
function resolveBackupsDir(override: string | undefined, partitionDir: string, partitionKey: string): string {
  const custom = (override ?? '').trim()
  if (custom === '') return join(partitionDir, 'backups')
  try {
    const resolved = resolve(custom)
    if (!isAbsolute(custom)) return join(partitionDir, 'backups')
    void resolved
    return join(resolved, partitionKey)
  } catch {
    return join(partitionDir, 'backups')
  }
}

/**
 * The profile's own plugins and their resolved versions, read SYNCHRONOUSLY.
 *
 * The recency ranking needs this before the first await, because the crash
 * this plugin guards against can happen during the same boot. Only the
 * profile's DECLARED dependencies count: a plugin is what the user installed,
 * while a transitive dependency of that plugin is not a separate suspect.
 */
export function bundleVersionsSync(profileDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const declared = declaredDependenciesSync(profileDir)
  const nm = join(profileDir, 'node_modules')
  if (!existsSync(nm)) return out
  for (const name of declared) {
    const dir = packageDir(profileDir, name)
    if (dir === null) continue
    const version = readPackageVersion(dir)
    if (version) out[name] = version
  }
  return out
}

/**
 * 声明依赖在 node_modules 里的真实目录；越界名（`../x`、绝对路径拆段）
 * 一律返回 null。
 *
 * 依赖名来自 profile 的 `package.json`，是**可被手改的输入**。旧实现直接
 * `join(nm, ...name.split('/'))`，一个 `"../../etc"` 就能让版本读取/时间戳
 * 跑到 profile 之外；这里用 `staysInside` 做语义判定（不比较字符串前缀）。
 */
function packageDir(profileDir: string, name: string): string | null {
  const segments = name.split('/')
  // `a/../b` 虽然最终仍落在 node_modules 内，但它会悄悄读成另一个包；
  // 依赖名里的空段/点段一律视作非法，不做路径归一化猜测。
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  const nm = join(profileDir, 'node_modules')
  const dir = join(nm, ...segments)
  return staysInside(nm, dir) ? dir : null
}

/** The profile manifest's declared dependency names. */
export function declaredDependenciesSync(profileDir: string): string[] {
  return Object.keys(declaredDependencySpecsSync(profileDir))
}

/** The profile manifest's declared dependency specs（本地协议判定用）。 */
function declaredDependencySpecsSync(profileDir: string): Record<string, string> {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    const deps = manifest?.dependencies
    if (!deps || typeof deps !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec === 'string') out[name] = spec
    }
    return out
  } catch {
    return {}
  }
}

function readPackageVersion(dir: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}

/** `link:` / `file:` / `workspace:` / 相对路径 —— 不经过 npm 版本解析的本地包。 */
function isLocalDependencySpec(spec: string): boolean {
  return /^(link|file|workspace):/.test(spec) || spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')
}

/**
 * 本地包的运行指纹：`package.json` + `dist/` / `lib/` 里 JS 产物的
 * 最新 mtime、总字节数与文件数。
 *
 * 为什么需要它：版本 diff 只看 `package.json` 的 `version`。`link:` 包在
 * 同版本内改 `dist/index.js` 时版本号不变，recency 完全看不见——这正是
 * `docs/research/06` 里如实登记的业务盲区。指纹不读文件内容（避免启动路径
 * 上做全量 hash），但对「构建产物被覆盖」这种真实改动足够敏感。
 */
export function bundleRuntimeStampsSync(profileDir: string, versions: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  const specs = declaredDependencySpecsSync(profileDir)
  for (const name of Object.keys(specs)) {
    const dir = packageDir(profileDir, name)
    if (dir === null) continue
    let linked = isLocalDependencySpec(specs[name] ?? '')
    if (!linked) {
      try {
        linked = lstatSync(dir).isSymbolicLink()
      } catch {
        linked = false
      }
    }
    if (!linked) continue
    const version = versions[name]
    if (!version) continue
    const stamp = runtimeStampSync(dir)
    if (stamp !== undefined) out[name] = `${version}|${stamp}`
  }
  return out
}

/** 单个本地包目录的指纹；读不到任何产物时返回 undefined（不伪造）。 */
function runtimeStampSync(dir: string): string | undefined {
  const files: string[] = []
  for (const name of ['package.json', 'index.js', 'index.mjs', 'index.cjs', 'cordis.patch.yml']) {
    files.push(join(dir, name))
  }
  for (const sub of ['dist', 'lib']) {
    const root = join(dir, sub)
    try {
      for (const name of readdirSync(root)) {
        if (/\.(?:js|mjs|cjs)$/.test(name)) files.push(join(root, name))
        if (files.length > 256) break
      }
    } catch {
      /* 没有这个产物目录 */
    }
  }
  let latest = 0
  let bytes = 0
  let count = 0
  for (const file of files) {
    try {
      const s = statSync(file)
      if (!s.isFile()) continue
      latest = Math.max(latest, s.mtimeMs)
      bytes += s.size
      count += 1
    } catch {
      /* 缺一个产物不拖垮整个指纹 */
    }
  }
  if (count === 0) return undefined
  return `${latest.toFixed(3)}:${bytes}:${count}`
}

/**
 * mtimes of the profile's declared dependencies, read SYNCHRONOUSLY.
 * Seeds the ranking when the journal has no install event yet.
 */
export function bundleMtimesSync(profileDir: string): Record<string, number> {
  const out: Record<string, number> = {}
  for (const name of declaredDependenciesSync(profileDir)) {
    const dir = packageDir(profileDir, name)
    if (dir === null) continue
    try {
      out[name] = statSync(dir).mtimeMs
    } catch {
      /* ignore */
    }
  }
  return out
}

/**
 * Recency bootstrap source: mtimes of the profile's node_modules entries.
 * Seeds the ranking on the first run, before the journal has install events.
 */
export async function bundleMtimes(profileDir: string): Promise<Record<string, number>> {
  const nm = join(profileDir, 'node_modules')
  const out: Record<string, number> = {}
  if (!existsSync(nm)) return out
  let scopes: string[]
  try {
    scopes = await readdir(nm)
  } catch {
    return out
  }
  for (const entry of scopes) {
    if (entry.startsWith('.')) continue
    if (entry.startsWith('@')) {
      const scopeDir = join(nm, entry)
      let children: string[] = []
      try {
        children = await readdir(scopeDir)
      } catch {
        continue
      }
      for (const child of children) {
        const pkgDir = join(scopeDir, child)
        try {
          const s = await stat(pkgDir)
          out[`${entry}/${child}`] = s.mtimeMs
        } catch {
          /* ignore */
        }
      }
    } else {
      const pkgDir = join(nm, entry)
      try {
        const s = await stat(pkgDir)
        out[entry] = s.mtimeMs
      } catch {
        /* ignore */
      }
    }
  }
  return out
}
