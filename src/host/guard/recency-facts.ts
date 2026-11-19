/**
 * RecencyFacts —— Guard 继承链的功能域层（cycle-21 从 index.ts 拆出，零行为变更）。
 * 父层：GuardState。方法体逐字搬迁，private → protected 仅为上层通过 this 访问。
 */
import { GuardState } from './guard-state.ts'
import type { PluginRow } from './guard-types.ts'
// schemastery 是**可选** peer：静态 import 会在缺失时让整个插件 require 崩，
// 因此改由下方 `loadSchemastery()` 惰性解析 + 纯对象降级（v0.13 安装不崩修复）。
import { safeVersion } from '../core/self-describe.ts'
import { computeBuildFreshness, type BuildFreshness } from '../core/build-freshness.ts'
// The runtime version is a detail, not a hard dependency: the import is
// resolved lazily so a missing optional peer can never stop the plugin from
// loading.
import { bundleMtimes, bundleMtimesSync, bundleVersionsSync, declaredDependenciesSync } from '../data/store.ts'
import { suspectBundles, rankByRecency, diffVersions, isOfficial, isExperimentalName, describeError } from '../risk/recency.ts'
import type { BundleLike, RecencyEntry } from '../risk/recency.ts'
import type { JournalEvent } from '../data/store.ts'
import { type DecisionSuspect } from '../guard/decision.ts'
import { rankForDecision } from '../guard/decision-evidence.ts'
import { GUARD_PACKAGE_NAME } from '../guard/guarded-rows.ts'
import { observeOfficialExperimental } from '../guard/official-observe.ts'
import { buildCooccurrenceSample, buildDecisionSuspects, hazardShapeFromJournal, mergeCooccurrenceSample, type HazardShape } from '../guard/decision-views.ts'
import { type CrashHistoryEntry } from '../guard/recovery-policy.ts'
// 崩溃决策的组装与判定快照提取到 crash-decision.ts（组合根只做取数与落盘）。
// 启动分流提取到 boot-orchestration.ts（判据顺序是语义，搬家不改顺序）。
// 声明式冲突证据（T14-03）：finding 是**决策输入**，隔离计划由 quarantine-plan 算。
import { findingActive, findingsFor, readDeclaredPluginsSync, type ConflictFinding } from '../guard/conflict-metadata.ts'
import { type CandidatePlugin } from '../guard/quarantine-plan.ts'
// RQ3 预防性读数投影（T15-01）：只预警不行动，绝不进关闭决策。
const FRESHNESS_TTL_MS = 60_000



export class RecencyFacts extends GuardState {
  protected buildFreshness(): BuildFreshness {
    const now = Date.now()
    const cached = this.freshnessCache
    if (cached !== null && now - cached.at < FRESHNESS_TTL_MS) return cached.value
    let value: BuildFreshness
    try {
      value = computeBuildFreshness()
    } catch (error) {
      value = {
        stale: null,
        revision: null,
        builtAt: null,
        newestSourceAt: null,
        driftMs: null,
        builtVersion: null,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    this.freshnessCache = { at: now, value }
    return value
  }

  protected recordCooccurrenceSync(ranked: readonly RecencyEntry[], disabled: readonly string[]): void {
    try {
      const observed = this.store.readObservationSnapshotSync('official-experimental')
      const officialActive = [...observed.entries()].filter(([, info]) => info.enabled).map(([name]) => name)
      const sample = buildCooccurrenceSample({
        at: new Date().toISOString(),
        officialActive,
        ranked,
        disabled,
      })
      this.store.writeCooccurrenceSync(mergeCooccurrenceSample(this.store.readCooccurrenceSync(), sample))
    } catch {
      // 共现采集是观测设施：失败不记、不抛，绝不影响崩溃决策与守护行。
    }
  }

  protected hazardShapeSync(): HazardShape | undefined {
    return hazardShapeFromJournal(this.store.readJournalSync(1000))
  }

  protected async safeListBundles(): Promise<BundleLike[]> {
    try {
      return await this.pm.listBundles()
    } catch (err) {
      this.noteServiceDegradation('listBundles', err)
      return []
    }
  }

  protected async safeListPlugins(): Promise<PluginRow[]> {
    try {
      return await this.pm.listPlugins()
    } catch (err) {
      this.noteServiceDegradation('listPlugins', err)
      return []
    }
  }

  protected noteServiceDegradation(api: string, err: unknown): void {
    const detail = `[recency-guard] 宿主服务 ${api} 不可用（版本兼容降级）：${describeError(err)}`
    this.ctx.logger?.warn?.(detail)
    try {
      this.store.appendSync({ kind: 'note', detail, degraded: true })
    } catch {
      // journal 写入本身失败时不能再抛 —— 降级路径的最后一道防线。
    }
  }

  protected async versionMap(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const b of await this.safeListBundles()) {
      if (b.installed !== false && b.version) out[b.name] = b.version
    }
    return out
  }

  protected async recordChanges(): Promise<void> {
    const prev = await this.store.readSnapshot()
    const current = await this.versionMap()
    const { install, update } = diffVersions(prev, current)
    const events: JournalEvent[] = []
    for (const i of install) events.push({ kind: 'install', bundle: i.name, version: i.version })
    for (const u of update) events.push({ kind: 'update', bundle: u.name, version: u.to, prevVersion: u.from })
    for (const [name, ver] of Object.entries(prev)) {
      if (current[name] === undefined) events.push({ kind: 'remove', bundle: name, version: ver })
    }
    await this.store.append(events)
    await this.store.writeSnapshot(current)
    await this.backupUpdatedConfigs(update)
  }

  protected async backupUpdatedConfigs(update: ReadonlyArray<{ name: string; from: string }>): Promise<void> {
    if (update.length === 0 || !this.config.versionedBackups) return
    for (const u of update) {
      try {
        const snap = this.snapshotConfig(u.name)
        if (snap !== undefined) {
          await this.store.writeVersionedBackup(u.name, u.from, snap, { retain: this.config.backupRetain })
        }
      } catch (err) {
        this.ctx.logger.warn(`[recency-guard] 写 ${u.name} 的时间线备份失败：${describeError(err)}`)
      }
    }
  }

  protected async observeOfficialExperimental(): Promise<void> {
    const bundles = await this.safeListBundles()
    await observeOfficialExperimental(bundles, this.store, {
      versionedBackups: this.config.versionedBackups,
      backupRetain: this.config.backupRetain,
    }, (message) => this.ctx.logger?.warn?.(message))
  }

  protected readCrashHistory(): CrashHistoryEntry[] {
    const events = this.store.readJournalSync(1000)
    const runtime = safeVersion()
    const out: CrashHistoryEntry[] = []
    for (const e of events) {
      if (e.kind !== 'crash-detected') continue
      const suspects = Array.isArray(e.suspects) ? e.suspects.filter((s): s is string => typeof s === 'string') : []
      // v0.11.1 紧急修复：启动时的崩溃检测记录（`上次运行以退出码 N 结束`）
      // 没有嫌疑名单 —— 它不是一次**决策**。此前把它也收进历史，连续计数
      // 每轮都被这条空记录打断：桌面端 crashSeq 涨到 3 仍停在 1/2 轮，
      // 崩溃循环永远无法升级为自动关闭（真机实锤）。
      if (suspects.length === 0) continue
      out.push({
        at: e.t,
        exitCode: typeof e.exitCode === 'number' ? e.exitCode : -1,
        suspects,
        runtimeVersion: runtime,
      })
    }
    return out
  }

  protected async journalRecency(): Promise<Map<string, { at: string; kind: 'install' | 'update'; version?: string }>> {
    const events = await this.store.readJournal(1000)
    const map = new Map<string, { at: string; kind: 'install' | 'update'; version?: string }>()
    for (const e of events) {
      if ((e.kind === 'install' || e.kind === 'update') && e.bundle) {
        map.set(e.bundle, { at: e.t, kind: e.kind, version: e.version })
      }
    }
    return map
  }

  async rankedSuspects(): Promise<RecencyEntry[]> {
    const bundles = await this.safeListBundles()
    let suspects = suspectBundles(bundles)
    if (!this.config.includeExperimental) {
      suspects = suspects.filter((b) => !isExperimentalName(b.name))
    }
    const journal = await this.journalRecency()
    const mtimes = await bundleMtimes(this.profileDir)
    return rankByRecency(suspects, journal, mtimes)
  }

  rankedSuspectsSync(): RecencyEntry[] {
    const declared = declaredDependenciesSync(this.profileDir)
    const versions = bundleVersionsSync(this.profileDir)
    const journal = this.journalRecencySync()
    const mtimes = bundleMtimesSync(this.profileDir)

    const suspects: BundleLike[] = declared
      .filter((name) => !isOfficial(name) && name !== GUARD_PACKAGE_NAME)
      .map((name) => ({ name, installed: true, enabled: true, version: versions[name] }))
    const filtered = this.config.includeExperimental
      ? suspects
      : suspects.filter((b) => !isExperimentalName(b.name))

    return rankByRecency(filtered, journal, mtimes)
  }

  protected journalRecencySync(): Map<string, { at: string; kind: 'install' | 'update'; version?: string }> {
    const map = new Map<string, { at: string; kind: 'install' | 'update'; version?: string }>()
    for (const e of this.store.readJournalSync(1000)) {
      if ((e.kind === 'install' || e.kind === 'update') && e.bundle) {
        map.set(e.bundle, { at: e.t, kind: e.kind, version: e.version })
      }
    }
    return map
  }

  protected async suspectRows(targets: RecencyEntry[]): Promise<PluginRow[]> {
    const wanted = new Set(targets.map((t) => t.bundle))
    const rows = await this.safeListPlugins()
    return rows.filter((r) => wanted.has(r.moduleName) && r.enabled && r.readOnlyReason === undefined)
  }

  protectedBundles(): Set<string> {
    return new Set<string>([GUARD_PACKAGE_NAME])
  }

  scanConflictsSync(): ConflictFinding[] {
    try {
      const auto = new Set(this.store.readStateSync().autoDisabled.map((d) => d.name))
      const plugins = readDeclaredPluginsSync(this.profileDir, { enabled: (name) => !auto.has(name) })
      const findings = findingsFor(plugins, safeVersion())
      // 只保留**当前仍成立**的 finding：涉及的插件必须全部还在场且启用。
      // 为什么这条过滤必须在这里：禁用 B 之后「A 与 B 冲突」就不再成立，
      // 若继续上报，每轮恢复都会看见同一条 error，计划器会去找一个已经没有
      // 冲突的 B —— 那就变成「关了还在报、报了还要关」的死循环。
      const active = new Set(plugins.filter((p) => p.enabled).map((p) => p.name))
      return findings.filter((f) => findingActive(f, active))
    } catch (err) {
      this.ctx.logger.warn(`[recency-guard] 声明式冲突扫描失败（按无声明处理）：${describeError(err)}`)
      return []
    }
  }

  candidatesFromRanked(ranked: readonly RecencyEntry[]): CandidatePlugin[] {
    let declared: ReturnType<typeof readDeclaredPluginsSync> = []
    let auto = new Set<string>()
    try {
      auto = new Set(this.store.readStateSync().autoDisabled.map((d) => d.name))
      declared = readDeclaredPluginsSync(this.profileDir, { enabled: (name) => !auto.has(name) })
    } catch {
      /* 读不到声明 ⇒ declared:false 的纯 recency 候选（旧排序 fallback） */
    }
    const byName = new Map(declared.map((p) => [p.name, p]))
    const protectedSet = this.protectedBundles()
    return ranked.map((entry, index) => {
      const meta = byName.get(entry.bundle)
      return {
        name: entry.bundle,
        enabled: !auto.has(entry.bundle),
        alreadyDisabled: auto.has(entry.bundle),
        ...(meta?.compat.priority === undefined ? {} : { priority: meta.compat.priority }),
        // declared 决定排序是否启用（无声明 ⇒ 保持纯 recency 顺序，逐位不变）。
        declared: meta?.declared === true,
        protected: protectedSet.has(entry.bundle),
        index,
        ...(meta?.dependencies === undefined ? {} : { dependencies: meta.dependencies }),
      }
    })
  }

  protected decisionSuspectsFor(
    ranked: readonly RecencyEntry[],
    history: readonly CrashHistoryEntry[],
  ): DecisionSuspect[] {
    return buildDecisionSuspects(ranked, this.store.readJournalSync(1000), history)
  }

  protected decisionRankedSuspectsSync(): RecencyEntry[] {
    return rankForDecision(this.rankedSuspectsSync(), this.store.readJournalSync(1000))
  }

  protected async decisionRankedSuspects(): Promise<RecencyEntry[]> {
    return rankForDecision(await this.rankedSuspects(), await this.store.readJournal(1000))
  }
}
