/**
 * GuardViews —— Guard 继承链的功能域层（cycle-21 从 index.ts 拆出，零行为变更）。
 * 父层：RecencyFacts。方法体逐字搬迁，private → protected 仅为上层通过 this 访问。
 */
import { RecencyFacts } from '../guard/recency-facts.ts'
// schemastery 是**可选** peer：静态 import 会在缺失时让整个插件 require 崩，
// 因此改由下方 `loadSchemastery()` 惰性解析 + 纯对象降级（v0.13 安装不崩修复）。
import { readHostVersion, safeVersion } from '../core/self-describe.ts'
import { installModeOf, probeHmr, reloadSummary, selfPluginRoot, type ReloadSummary } from '../core/reload-self.ts'
// The runtime version is a detail, not a hard dependency: the import is
// resolved lazily so a missing optional peer can never stop the plugin from
// loading.
import { isExperimentalName } from '../risk/recency.ts'
import type { GuardState, JournalRecord } from '../data/store.ts'
import { computeRevision, type RevisionFacts } from '../core/change-guard.ts'
import { staysInside } from '../core/path-safe.ts'
import { DECISION_RELATIVE_PATH } from '../guard/decision.ts'
import { deriveObservations, deriveRiskInputs } from '../observe/observations.ts'
import { projectCooccurrence, projectDecisionEvidence } from '../guard/decision-views.ts'
// 崩溃决策的组装与判定快照提取到 crash-decision.ts（组合根只做取数与落盘）。
// 启动分流提取到 boot-orchestration.ts（判据顺序是语义，搬家不改顺序）。
// 声明式冲突证据（T14-03）：finding 是**决策输入**，隔离计划由 quarantine-plan 算。
import { buildCapabilityGraph, verifyCapabilityContract } from '../capability/capability-specs.ts'
import { currentRegistrationSurface, verifySurfaceAlignment } from '../capability/capability-specs.ts'
import { buildPanelSnapshot, buildGraphDataFor, type PanelSnapshot } from '../surface/snapshot.ts'
import { buildStatusOutput } from '../surface/status-view.ts'
import { projectBayesViews, projectCalibrationView } from '../surface/status-projections.ts'
// RQ3 预防性读数投影（T15-01）：只预警不行动，绝不进关闭决策。
import { projectPreventive } from '../surface/preventive-view.ts'
import { buildPartitionSnapshot } from '../surface/partition-snapshot.ts'
import { buildGuardIsolationView, type GuardIsolationView, readPartitionIndex } from '../core/isolation.ts'
import type { Observation } from '../observe/observability.ts'


export class GuardViews extends RecencyFacts {
  isolationView(): GuardIsolationView {
    return buildGuardIsolationView({
      profileDir: this.profileDir,
      profileName: this.profileName,
      workspace: this.workspace,
      projectKey: this.projectKey,
    })
  }

  protected observations(events: readonly JournalRecord[] = this.store.readJournalSync(1000)): Observation[] {
    return deriveObservations(events)
  }

  protected riskInputs(events: readonly JournalRecord[] = this.store.readJournalSync(1000)): Array<{
    bundle: string
    experimental: boolean
    lastChangeAt: string
    suspectHits: number
    observations: number
  }> {
    // 排名与风险共用同一份 journal：面板每 5 秒轮询，旧实现各读一次
    // 1000 行（observations/riskInputs/ranked 共 3 次 + 快照自身 1 次），
    // 既贵又可能让三块内容来自不同时刻。
    return deriveRiskInputs(this.rankedSuspectsSync(events), events)
  }

  protected revisionFactsFrom(state: GuardState, journalTail: string): RevisionFacts {
    return {
      crashSeq: state.crashSeq,
      stabilized: state.stabilized,
      decisionDisable: this.store.readDecisionSync()?.disable ?? [],
      journalTail,
      autoDisabled: state.autoDisabled.map((d) => d.name),
      restored: state.restored,
    }
  }

  async currentRevision(): Promise<string> {
    const state = await this.store.readState()
    // 凭证只依赖 journal 的**末行**（写一次就变一次），不需要切片：
    // 取 limit 1 而非复用快照那份 slice(-40)，把「取末行」这个意图写死，
    // 而不是依赖「两份切片的末位恰好相同」这一巧合。
    const tail = this.store.readJournalSync(1)
    return computeRevision(this.revisionFactsFrom(state, tail.length > 0 ? tail[tail.length - 1].t : ''))
  }

  async panelSnapshot(): Promise<PanelSnapshot> {
    const state = await this.store.readState()
    // 一次读盘，三处消费（事件流投影 / 误伤样本 / revision 事实）：
    // 快照是**一个时刻**的事实，重复读盘会让三块内容来自不同时刻。
    const journalTail = this.store.readJournalSync(1000)
    const recentEvents = journalTail
      .slice(-40)
      .map((e) => ({ t: e.t, kind: e.kind, bundle: e.bundle, detail: e.detail }))
    // 面板重载确认条只消费安装形态；复用 60s 缓存的构建新鲜度，避免每 5s
    // 轮询都递归扫 src/。stale/revision 仍来自同一份事实，不另算一套。
    const fresh = this.buildFreshness()
    return buildPanelSnapshot({
      profile: this.profileName,
      projectKey: this.projectKey,
      reload: { stale: fresh.stale, revision: fresh.revision, installMode: installModeOf(fresh), hmr: probeHmr(this.ctx) },
      stage: this.machine.stage,
      transitions: this.machine.transitions,
      // v0.18 T16-14：执行动作的操作记录上屏（用户要求「插件的执行一定要有
      // 操作记录（可视化）」）。步骤记录只截尾展示，全量在状态机内。
      steps: this.machine.steps.slice(-12),
      stabilityScore: this.machine.stabilityScore(),
      observations: this.observations(journalTail),
      riskInputs: this.riskInputs(journalTail),
      decisionSuspects: this.store.readDecisionSync()?.suspects ?? [],
      cooccurrence: this.cooccurrenceView(),
      journal: journalTail,
      // 基线轮数取配置值：面板显示的「校准后轮数」必须与宿主实际采用的
      // 阈值同源，否则面板说的和系统做的是两回事。
      confirmRoundsBase: this.config.confirmRounds,
      restored: state.restored,
      lastRecoveryVerdict: state.lastRecoveryVerdict,
      autoDisabled: state.autoDisabled.map((d) => ({
        name: d.name,
        reason: d.reason,
        crashSeq: d.crashSeq,
        disabledAt: d.disabledAt,
      })),
      partitions: readPartitionIndex(this.profileDir),
      backupPolicy: {
        versionedBackups: this.config.versionedBackups,
        retain: this.config.backupRetain,
        // customRoot 的判定：环境变量或配置了自定义根 ⇒ resolveBackupsDir
        // 会把备份指到分区目录之外。用「备份根不在分区内」反推，避免在
        // 这里重复维护一条 backupRoot 解析规则（单一真相在 store）。
        customRoot: !staysInside(this.store.partitionPath, this.store.backupsRoot),
        root: this.store.backupsRoot,
        configEditorAvailable: this.configEditorAvailable,
      },
      registeredExposedAs: [...this.actuallyRegistered],
      recentEvents,
      // 声明式冲突（T14-03）：面板与命令窗口看同一份数据面字段。
      conflicts: this.scanConflictsSync(),
      unresolved: this.store.readDecisionSync()?.unresolved ?? [],
      // RQ3 预防性读数（T15-01）：journal 是唯一事实源；只预警不行动。
      preventive: projectPreventive(journalTail),
      // T15-03：schema 版本降级事实（未知版本 ⇒ 安全空态，必须可见）。
      corruption: this.store.corruptionReport(),
      // revision 的事实基座（v0.12 乐观并发）：全部取自上面已经读过的状态，
      // 只多一次 readDecisionSync —— 决策文件是几十十字节的小 JSON，
      // 而它是「下次启动会不会拦住插件」的真值，不读它就等于用一份
      // 可能过期的名单派生凭证。journal 尾复用 recentEvents（同一份读盘结果）。
      // revision 的事实基座：与 currentRevision() **同一个装配函数**，
      // 所以「面板发出去的凭证」与「宿主核对用的凭证」派生自同一组字段。
      revisionFacts: this.revisionFactsFrom(state, recentEvents.length > 0 ? recentEvents[recentEvents.length - 1].t : ''),
      diagnostics: {
        pluginVersion: this.selfPackage.version,
        hostVersion: readHostVersion(),
        repositoryUrl: this.selfPackage.repositoryUrl,
        issuesUrl: this.selfPackage.issuesUrl,
        // 产物新鲜度（v0.19）：「我跑的到底是哪份代码」的白盒事实。
        // 缺了它，「改了没生效」会被误判成代码问题，而真相是产物是旧的。
        buildFreshness: this.buildFreshness(),
        // journal 坏行计数（v0.20.0）：面板据此显示 degraded 卡（0=完整）。
        // recentEvents 已在上文消费同一份 journal 读盘结果，这里直接取计数。
        journalMalformed: this.store.journalMalformed,
      },
    })
  }

  async graphData(): Promise<unknown> {
    return buildGraphDataFor(buildCapabilityGraph())
  }

  async partitionSnapshot(key: string): Promise<unknown> {
    return buildPartitionSnapshot(
      {
        profileDir: this.profileDir,
        profileName: this.profileName,
        config: {
          versionedBackups: this.config.versionedBackups,
          backupRetain: this.config.backupRetain,
          configEditorAvailable: this.configEditorAvailable,
          // Store 保存的是构造时实际生效的覆盖值（环境变量已在 index.ts 优先）。
          backupRoot: this.store.backupRoot,
        },
        selfPackage: {
          version: this.selfPackage.version,
          repositoryUrl: this.selfPackage.repositoryUrl,
          issuesUrl: this.selfPackage.issuesUrl,
        },
        buildFreshness: this.buildFreshness(),
      },
      key,
    )
  }

  verifyContract(injectedServices: Iterable<string> = []): {
    ok: boolean
    gaps: Array<{ kind: string; subject: string; detail: string }>
    missing: string[]
    extra: string[]
  } {
    const graph = buildCapabilityGraph()
    const alignment = verifySurfaceAlignment(graph, currentRegistrationSurface(), injectedServices)
    const runtime = verifyCapabilityContract(graph, this.actuallyRegistered)
    if (!alignment.ok) {
      this.ctx.logger.warn(
        `[recency-guard] 能力注册面不一致（${alignment.gaps.length} 处）—— ${alignment.gaps
          .slice(0, 8)
          .map((g) => `${g.kind}:${g.subject}`)
          .join(', ')}`,
      )
    }
    if (!runtime.ok) {
      const missing = runtime.missing.length > 0 ? `清单声明但未注册：${runtime.missing.join(', ')}` : ''
      const extra = runtime.extra.length > 0 ? `已注册但清单未声明：${runtime.extra.join(', ')}` : ''
      this.ctx.logger.warn(`[recency-guard] 能力契约不一致 —— ${missing}${missing && extra ? '；' : ''}${extra}`)
    }
    return {
      ok: alignment.ok && runtime.ok,
      gaps: alignment.gaps,
      missing: runtime.missing,
      extra: runtime.extra,
    }
  }

  reloadView(): Omit<ReloadSummary, 'hmr'> & { hmr: { available: boolean; reason: string } } {
    return {
      ...reloadSummary(this.store.partitionPath, selfPluginRoot() ?? undefined),
      hmr: probeHmr(this.ctx),
    }
  }

  protected decisionEvidenceView(): ReturnType<typeof projectDecisionEvidence> {
    return projectDecisionEvidence(this.store.readDecisionSync()?.suspects ?? [])
  }

  protected cooccurrenceView(): ReturnType<typeof projectCooccurrence> {
    return projectCooccurrence(this.store.readCooccurrenceSync().samples)
  }

  async status(): Promise<unknown> {
    const state = await this.store.readState()
    // 一次读盘，四处消费（排名 / 贝叶斯 / 校准 / 预防性读数）：同一份
    // 状态投影必须来自同一时刻，也避免工具调用时重复读 1000 行 journal。
    // 排名改用 `rankedSuspectsSync(journal)`：旧实现 `rankedSuspects()`
    // 自己又读了一次 journal，且与面板的同步排名路径可能给出不同结果。
    const journal = this.store.readJournalSync(1000)
    const ranked = this.rankedSuspectsSync(journal)
    return buildStatusOutput({
      profile: this.profileName,
      workspace: this.workspace,
      projectKey: this.projectKey,
      dshVersion: safeVersion(),
      pluginVersion: this.selfPackage.version,
      issuesUrl: this.selfPackage.issuesUrl,
      enabled: this.config.enabled,
      state,
      ranked,
      experimentalSuspects: ranked.filter((r) => isExperimentalName(r.bundle)).map((r) => r.bundle),
      decisionFile: DECISION_RELATIVE_PATH,
      decisionEvidence: this.decisionEvidenceView(),
      cooccurrence: this.cooccurrenceView(),
      bayes: projectBayesViews(this.riskInputs(journal)),
      calibration: projectCalibrationView(journal, this.config.confirmRounds),
      lifecycle: this.lifecycleView(),
      configEditorAvailable: this.configEditorAvailable,
      // 数据面全量（不切片）：截断是渲染策略，不是数据策略。
      conflicts: this.scanConflictsSync(),
      unresolved: this.store.readDecisionSync()?.unresolved ?? [],
      // RQ3 预防性读数（T15-01）：与面板快照同一投影函数（口径不漂移）。
      preventive: projectPreventive(journal),
      // T15-03：schema 版本降级事实（与面板同源）。
      corruption: this.store.corruptionReport(),
      // v0.20.1：reloadView 此前零消费。命令窗口的 status 现在与面板共用
      // 同一份「产物新鲜度 + 上次重载」摘要，reload 能力才算闭环。
      reload: this.reloadView(),
    })
  }
}
