import { appendFile, mkdir, open, readFile } from 'node:fs/promises'
import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { writeFileAtomicSync } from '../core/atomic-sync.ts'
import { readMergedJournalDetailed, readMergedJournalSyncDetailed, trimJournalFile } from './journal-io.ts'
import { SCHEMA_VERSION, parseDecisionText, parseStateText, unsupportedVersionDetail } from './schema-version.ts'
import {
  STATE_DIRNAME,
  emptyState,
  isVersionMap,
  persistedState,
  type GuardState,
  type JournalEvent,
  type JournalRecord,
  type PrebootDecision,
} from './store-contract.ts'
import { BackupStore } from './backup-store.ts'
import { readCooccurrenceSync, writeCooccurrenceSync, readObservation, readObservationSync, writeObservation } from '../observe/cooccurrence-store.ts'
import { cleanStaleLocks, isLockTimeout } from './lock-hygiene.ts'

// 再导出：历史 import 站点（tests、index）保持稳定；实现已按领域拆出。
export { JOURNAL_MAX_LINES } from './journal-io.ts'
export { SCHEMA_VERSION } from './schema-version.ts'
export { STATE_DIRNAME } from './store-contract.ts'
export { emptyState } from './store-contract.ts'
export type {
  GuardState,
  JournalEvent,
  JournalKind,
  JournalRecord,
  PrebootDecision,
  RecoveredBundle,
} from './store-contract.ts'
export { cleanStaleLocks, isLockTimeout } from './lock-hygiene.ts'
export type { StaleLockReport } from './lock-hygiene.ts'
export {
  bundleVersionsSync,
  declaredDependenciesSync,
  bundleRuntimeStampsSync,
  bundleMtimesSync,
  bundleMtimes,
} from './bundle-identity.ts'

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
 *
 * 职责边界（cycle-32）：本文件只保留 journal / snapshot / state / decision 与损坏
 * 留痕；持久化契约在 `store-contract.ts`，备份在 `backup-store.ts`，包身份/指纹在
 * `bundle-identity.ts`。公开导出面保持不变。
 */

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
  /** 配置备份实现（最近一份 + 版本时间线）；Storage 只负责转发。 */
  private readonly backups: BackupStore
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
    this.backups = new BackupStore(this.backupsDir, (bundle) => this.append({ kind: 'config-backup', bundle }))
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
    const prefix = (await journalNeedsLeadingNewline(this.journalPath)) ? '\n' : ''
    await appendFile(this.journalPath, prefix + stamped.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o644 })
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
      const prefix = journalNeedsLeadingNewlineSync(this.journalPath) ? '\n' : ''
      appendFileSync(this.journalPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8')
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

  // ---------- config backups（实现见 backup-store.ts） ----------

  async writeBackup(bundle: string, config: unknown): Promise<string> {
    return this.backups.writeBackup(bundle, config)
  }

  async writeVersionedBackup(
    bundle: string,
    version: string,
    config: unknown,
    options: { retain?: number } = {},
  ): Promise<string | null> {
    return this.backups.writeVersionedBackup(bundle, version, config, options)
  }

  async listVersionedBackups(bundle: string): Promise<Array<{ file: string; version: string; savedAt: string; bundle: string }>> {
    return this.backups.listVersionedBackups(bundle)
  }

  async listVersionedBackupBundles(): Promise<Array<{ bundle: string; count: number; latestVersion?: string; latestAt?: string }>> {
    return this.backups.listVersionedBackupBundles()
  }

  async readBackup(bundle: string): Promise<{ bundle: string; savedAt: string; config: unknown } | null> {
    return this.backups.readBackup(bundle)
  }

  async listBackups(): Promise<string[]> {
    return this.backups.listBackups()
  }

  async listBackupEntries(): Promise<Array<{ bundle: string; writtenAt: string }>> {
    return this.backups.listBackupEntries()
  }
}

/** 解析备份根目录（见 backup-store.ts 的分区目录纪律）。 */
function resolveBackupsDir(override: string | undefined, partitionDir: string, partitionKey: string): string {
  const custom = (override ?? '').trim()
  if (custom === '') return join(partitionDir, 'backups')
  try {
    const resolved = resolve(custom)
    if (!isAbsolute(custom)) return join(partitionDir, 'backups')
    return join(resolved, partitionKey)
  } catch {
    return join(partitionDir, 'backups')
  }
}

/**
 * 活动 journal 是否以换行结束（cycle-32）。
 *
 * 进程在写一行中途被杀会留下无换行的半行；下一次 append 若直接拼接，新记录
 * 会粘在坏行尾部、一起变成无法解析的坏行 —— 一次崩溃的证据修复动作被它自己
 * 吞掉。只读最后一个字节，开销 O(1)；任何读取失败都返回 false（不阻断追加）。
 */
function journalNeedsLeadingNewlineSync(path: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size
    if (size === 0) return false
    const last = Buffer.allocUnsafe(1)
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* 关闭失败不改变追加结果 */
      }
    }
  }
}

/** 异步版最后一个字节判定（语义与同步版一致，供常态 append 使用）。 */
async function journalNeedsLeadingNewline(path: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(path, 'r')
    const size = (await handle.stat()).size
    if (size === 0) return false
    const last = Buffer.allocUnsafe(1)
    const { bytesRead } = await handle.read(last, 0, 1, size - 1)
    return bytesRead === 1 && last[0] !== 0x0a
  } catch {
    return false
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        /* 关闭失败不改变追加结果 */
      }
    }
  }
}
