/**
 * LifecycleActions —— Guard 继承链的功能域层（cycle-21 从 index.ts 拆出，零行为变更）。
 * 父层：GuardViews。方法体逐字搬迁，private → protected 仅为上层通过 this 访问。
 */
import { GuardViews } from '../surface/guard-views.ts'
// schemastery 是**可选** peer：静态 import 会在缺失时让整个插件 require 崩，
// 因此改由下方 `loadSchemastery()` 惰性解析 + 纯对象降级（v0.13 安装不崩修复）。
import { safeJson, safeVersion } from '../core/self-describe.ts'
import { reloadSelf, selfPluginRoot, type ReloadResult } from '../core/reload-self.ts'
// The runtime version is a detail, not a hard dependency: the import is
// resolved lazily so a missing optional peer can never stop the plugin from
// loading.
import { bundleVersionsSync } from '../data/store.ts'
import { pickSuspects, describeError } from '../risk/recency.ts'
import type { RecencyEntry } from '../risk/recency.ts'
import { writePointer } from '../guard/decision.ts'
import { abnormalRecoveryVerdict } from '../guard/abnormal-boot.ts'
import { restoreDisabledExceptPrime, reenableOne, rollbackToPreCrash, type RecoveryDeps } from '../guard/recovery-actions.ts'
import { watchPluginChanges } from '../guard/event-watch.ts'
import { cleanupGuardedRowsIfUninstalled } from '../guard/guarded-rows.ts'
import { AutoRestoreScheduler } from '../guard/auto-restore-scheduler.ts'
import { environmentChanged, reconcilePrepared } from '../guard/recovery-policy.ts'
// 崩溃决策的组装与判定快照提取到 crash-decision.ts（组合根只做取数与落盘）。
import { composeCrashDecision, verdictPatch } from '../guard/crash-decision.ts'
// 启动分流提取到 boot-orchestration.ts（判据顺序是语义，搬家不改顺序）。
import { runBootOrchestration } from '../guard/boot-orchestration.ts'
// 声明式冲突证据（T14-03）：finding 是**决策输入**，隔离计划由 quarantine-plan 算。
import { errorFindings, type ConflictFinding } from '../guard/conflict-metadata.ts'
import { planQuarantine, type RecoveryRun } from '../guard/quarantine-plan.ts'
// RQ3 预防性读数投影（T15-01）：只预警不行动，绝不进关闭决策。
import { recordStartup } from '../guard/startup-record.ts'
import { archiveAndReset, listArchives, readArchiveManifest } from '../data/archive.ts'

export class LifecycleActions extends GuardViews {
  /** 自动恢复调度器：首次需要时创建，shutdown 时同步 dispose（cycle-32）。 */
  protected autoRestoreScheduler: AutoRestoreScheduler | null = null
  /** 拆卸闸门：置位后禁止再安排新的延后恢复。 */
  protected disposed = false

  protected reconcilePreparedOnBoot(): void {
    try {
      const decision = this.store.readDecisionSync()
      if (decision?.phase !== 'prepared' || decision.disable.length === 0) return
      const stateNow = this.store.readStateSync()
      const disabledNow = new Set(stateNow.autoDisabled.map((d) => d.name))
      const reconciled = reconcilePrepared(
        decision.disable.map((bundle) => ({ bundle, preparedAt: decision.capturedAt, crashSeq: decision.crashSeq ?? 0 })),
        new Map(decision.disable.map((b) => [b, !disabledNow.has(b)] as const)),
      )
      for (const r of reconciled) {
        this.store.appendSync({
          kind: 'note',
          detail: `两阶段对账：${r.bundle} → ${r.outcome === 'confirmed' ? '关闭已生效（confirmed）' : '未生效（reverted，重启后重试或人工 reenable）'}`,
        })
      }
    } catch (err) {
      this.ctx.logger?.warn?.(`[recency-guard] prepared 对账失败：${describeError(err)}`)
    }
  }

  recordStartupSync(): void {
    // 实现见 startup-record.ts（同步、best-effort、5 个分支集中在一处）。
    recordStartup({
      profileDir: this.profileDir,
      patchPath: this.patchPath,
      store: this.store,
      recordStep: (name, ok, reason) => this.recordStep(name, ok, reason),
      pid: process.pid,
    })
  }

  publishDecisionOnCrash(exitCode: number): void {
    try {
      this.machine.transition('deciding', `退出码 ${exitCode} 触发恢复决策`)
      const state = this.store.readStateSync()
      const seq = state.crashSeq + 1
      const ranked = this.decisionRankedSuspectsSync()
      // 声明式冲突（T14-03）：同步扫描第三方插件的 dshCompat / dsh-plugin.json。
      // 必须在崩溃路径上做，且必须同步 —— 异步扫描会输给正在进行的崩溃。
      const findings = this.scanConflictsSync()
      const history = this.readCrashHistory()
      const envChanged = environmentChanged(history[history.length - 1], safeVersion(), ranked)
      // 决策组装（计划 / 判定 / 目标 / 残余）全部在 crash-decision.ts 的纯函数里：
      // 组合根只负责「取数 → 组装 → 落盘」，不再承担决策内部的分支。
      const decision = composeCrashDecision({
        seq,
        maxAutoDisable: this.config.maxAutoDisable,
        confirmRounds: this.config.confirmRounds,
        ranked,
        candidates: this.candidatesFromRanked(ranked),
        findings,
        history,
        envChanged,
        hazardDirection: this.hazardShapeSync(),
      })
      const { verdict } = decision
      const targets = decision.targets
      this.store.appendSync({ kind: 'note', detail: `恢复判定：${verdict.label}` })
      this.store.appendSync({
        kind: 'crash-detected',
        detail: `第 ${seq} 次崩溃（退出码 ${exitCode}）`,
        exitCode,
        suspects: targets.map((t) => t.bundle),
        // v0.20.1：崩溃归因锚点。退出处理器当场写的这条记录必须带 pid，
        // 否则观测层只能按「事件前最近一次启动」猜，启动时补写的第二条
        // 记录会把下一次启动误标成崩溃。
        ...(state.bootMarker === null ? {} : { pid: state.bootMarker.pid }),
      })
      // 级联刹车（v0.18 T16-12）：升级步数用满 ⇒ 决策只保留头号嫌疑，
      // 其余交由**下一轮启动**的 boot 编排回滚（崩溃路径只能同步落盘，
      // 回滚要调插件管理器的异步接口，无法在 exit 处理器里完成）。
      const headSuspect = decision.targets[0]?.bundle ?? decision.disable[0] ?? null
      const disableList = verdict.rollback ? (headSuspect !== null ? [headSuspect] : []) : decision.disable
      // 共现采集（v0.13 方向④）：**只采集不改判定**（理由见 decision-views 头注）。
      this.recordCooccurrenceSync(ranked, verdict.act ? targets.map((t) => t.bundle) : [])
      // 两阶段：act=false 只写 prepared（disable 为空 = 全放行）；act=true = quarantined。
      // 「为什么是确定性证据」随决策一起落盘 —— 崩溃后宿主可能起不来，
      // 此刻磁盘上的 decision.json 就是唯一还能被 rescue / 面板读到的事实。
      this.store.writeDecisionSync({
        capturedAt: new Date().toISOString(),
        suspects: this.decisionSuspectsFor(ranked, history),
        disable: disableList,
        reason: 'crash-recovery',
        phase: verdict.rollback ? 'rollback' : verdict.act ? 'quarantined' : 'prepared',
        crashSeq: seq,
        ...(decision.deterministicEvidence === undefined ? {} : { deterministicEvidence: decision.deterministicEvidence }),
        ...(decision.unresolved.length === 0 ? {} : { unresolved: decision.unresolved }),
      })
      // 判定快照：观察轮与行动轮共用同一个构造函数（形状不许漂移）。
      this.store.writeStateSync({
        ...this.store.readStateSync(),
        lastRecoveryVerdict: verdictPatch(seq, verdict, targets, decision.deterministicEvidence),
      })
      if (!verdict.act) {
        // 观察轮：不关任何插件，但崩溃证据链完整保留 —— 这是下次判定的输入。
        this.recordStep('crash-decision', true, `第 ${seq} 次崩溃 → 观察轮（未关闭插件）：${verdict.label}`)
        return
      }
      // 指针必须与决策**同时**落地：守护行的表达式在下次启动时只读 profile 目录下的指针。
      writePointer(this.profileDir, this.projectKey, this.store.partitionPath)
      // v0.18 T16-12：刹车轮把被自动禁用的名单记入 state，回滚动作由
      // 下一轮 boot 编排消费（崩溃路径无法调插件管理器的异步接口）。
      // v0.20.1 修复：这里曾用 `...state` 覆盖写 —— 既把刚写入的
      // `lastRecoveryVerdict` 盖回旧值，也在刹车轮用「仅 head」替换整个
      // autoDisabled 名单，丢掉此前已自动关闭的插件（回滚后它们仍关着，
      // state 却查不到）。现在重新读最新状态并合并，不覆盖无关字段。
      const fresh = this.store.readStateSync()
      const now = new Date().toISOString()
      const entryOf = (t: { bundle: string; version?: string }) => ({
        name: t.bundle,
        version: t.version,
        disabledAt: now,
        reason: 'auto-recency' as const,
        crashSeq: seq,
      })
      const headEntry =
        headSuspect === null
          ? undefined
          : {
              bundle: headSuspect,
              version:
                targets.find((t) => t.bundle === headSuspect)?.version ??
                fresh.autoDisabled.find((d) => d.name === headSuspect)?.version,
            }
      // 头号嫌疑排第一（restore 以第一个为 prime）；保留历史名单，追加本轮
      // 新目标（去重）。刹车轮只新增 head，其余交给回滚恢复。
      const nextAuto =
        headEntry === undefined
          ? fresh.autoDisabled
          : [
              entryOf(headEntry),
              ...fresh.autoDisabled.filter((d) => d.name !== headEntry.bundle),
              ...targets.filter((t) => t.bundle !== headEntry.bundle).map(entryOf),
            ]
      this.store.writeStateSync({
        ...fresh,
        crashSeq: seq,
        stabilized: false,
        autoDisabled: nextAuto,
        ...(verdict.rollback
          ? { rollbackArmed: true, rollbackPrime: headEntry?.bundle }
          : { rollbackArmed: undefined, rollbackPrime: undefined }),
      })
      // 崩溃路径是**同步**的：进入/退出由一条闭合区间表达（进程随时会死，
      // 留一条永远闭合不了的区间反而是假数据）。
      this.recordStep('crash-decision', true, `第 ${seq} 次崩溃 → 关闭 ${targets.map((t) => t.bundle).join(', ') || '无'}`)
    } catch (error) {
      // 崩溃路径失败必须留痕（步骤 + stderr 双通道）：决策没发出去意味着
      // 下次启动还会重演同一次崩溃，这是最需要被看见的失败。
      this.recordStep('crash-decision', false, describeError(error))
      // The crash is already recorded by the sentinel; report why the decision
      // could not be published, because a silent failure here means the crash
      // will repeat on the next boot.
      try {
        process.stderr.write(
          `dsh-recency-guard: publishing the recovery decision failed: ${String(error)}\n${(error as Error)?.stack ?? ''}\n`,
        )
      } catch {
        /* stderr is gone; nothing more to do */
      }
    }
  }

  async boot(): Promise<void> {
    this.beginStep('boot')
    try {
      await this.bootInner()
      this.endStep('boot', true, '启动流程完成')
    } catch (error) {
      // v0.11.1 紧急修复：boot **绝不向外抛**（此前 rethrow 直接把宿主拖进
      // `dsh: fatal load failure`，实测：崩溃遗留的 0 字节 state.json.lock
      // 让 updateState 等满 3s 超时，异常冒到 loader 即宿主退出码 1）。
      //
      // 本插件的全部价值都建立在「观测/恢复设施不能拖垮主流程」之上：
      // 守护自己起不来时正确姿势是**降级留痕**（步骤记失败 + 警告日志），
      // 让宿主照常启动；下一个启动周期可以继续尝试恢复。
      this.endStep('boot', false, describeError(error))
      try {
        this.ctx.logger?.warn?.(`[recency-guard] 守护启动降级（宿主继续启动）：${describeError(error)}`)
      } catch {
        /* 日志通道失败也不能抛出 */
      }
    }
  }

  protected async bootInner(): Promise<void> {
    await runBootOrchestration({
      store: this.store,
      profileDir: this.profileDir,
      workspace: this.workspace,
      machine: this.machine,
      warn: (message) => this.ctx.logger.warn(message),
      reconcilePrepared: () => this.reconcilePreparedOnBoot(),
      recordChanges: () => this.recordChanges(),
      observeOfficialExperimental: () => this.observeOfficialExperimental(),
      scheduleAutoRestore: () => this.scheduleAutoRestore(),
      applyAbnormalRecovery: (next) => this.applyAbnormalRecovery(next),
      executeRollback: () => this.executeRollback(),
    })
  }

  protected async executeRollback(): Promise<void> {
    const state = await this.store.readState()
    // 头号嫌疑：刹车时显式记录的 prime 最可信；其次当前决策 disable 的第一个；
    // 最后才是名单第一个（旧 state 没有 prime 时的兼容回退）。绝不取末尾：
    // autoDisabled 按「head 在前、次级追加」写入，末尾是次级。
    const decision = this.store.readDecisionSync()
    const head =
      state.rollbackPrime ??
      decision?.disable?.[0] ??
      state.autoDisabled[0]?.name ??
      null
    try {
      const result = await rollbackToPreCrash(this.recoveryDeps(), head)
      this.endStep('rollback', true, `回滚：重新启用 ${result.reenabled.length} 个，保留 ${result.keptDisabled.length} 个嫌疑`)
    } catch (error) {
      this.endStep('rollback', false, describeError(error))
      throw error
    }
  }

  protected scheduleAutoRestore(): void {
    if (!this.config.autoRestore || this.disposed) return
    if (this.autoRestoreScheduler === null) {
      this.autoRestoreScheduler = new AutoRestoreScheduler({
        delayMs: 1500,
        run: async () => {
          await this.restore()
        },
        onError: (err) => {
          this.ctx.logger.warn(`[recency-guard] 自动恢复配置失败：${describeError(err)}`)
        },
      })
    }
    this.autoRestoreScheduler.schedule()
  }

  protected async applyAbnormalRecovery(abnormalSeqNext: number): Promise<void> {
    const head = this.decisionRankedSuspectsSync()[0]?.bundle ?? null
    const judged = abnormalRecoveryVerdict(
      abnormalSeqNext,
      this.config.confirmRounds,
      this.config.maxAutoDisable,
      head,
    )
    this.store.appendSync({ kind: 'note', detail: judged.detail })
    await this.store.updateState((s) => ({ ...s, lastRecoveryVerdict: judged.verdict }))
    // `enabled=false` 的契约是「只记录、不关闭」：观测轮可以继续记证据，
    // 但不能进入任何会自动禁用/回滚插件的动作。此前这里绕过了 gate，
    // 导致关闭总开关后异常终止仍会关插件。
    if (!this.config.enabled) return
    // 级联刹车（v0.18 T16-12）：升级步数用满 ⇒ 不再新增禁用，置回滚标记，
    // 由下一轮启动的 boot 编排执行回滚。与哨兵通道的 rollbackArmed 同一套
    // 标记语义 —— 两条通道各写一套「到顶怎么办」迟早漂移，必须共用。
    if (judged.rollback) {
      const state = await this.store.readState()
      if (state.autoDisabled.length === 0) return
      const headEntry = state.autoDisabled.find((d) => d.name === head) ?? state.autoDisabled[0]
      await this.store.updateState((s) => ({
        ...s,
        // v0.20.1：保留完整名单（不能只留 head —— 回滚需要看到被误伤的插件）。
        autoDisabled: s.autoDisabled,
        rollbackArmed: true,
        rollbackPrime: headEntry?.name,
      }))
      return
    }
    if (judged.act && head !== null) {
      await this.recover(judged.targets)
    }
  }

  async recover(crashSeq: number): Promise<RecoveryRun> {
    // `enabled=false`：只记录崩溃证据，不关闭任何插件（契约见 config）。
    // 这里也拦手动 `recover` action —— 总开关关闭时，用户仍可用 reenable/
    // restore 显式操作，但守护不会主动扩大禁用面。
    if (!this.config.enabled) {
      return {
        quarantine: [],
        unresolved: [],
        steps: [],
        terminatedBy: 'disabled',
        note: '守护已禁用（enabled=false）：只记录崩溃，不关闭插件。',
      }
    }
    // v0.18 T16-14：执行动作必须有操作记录。此前 recover 是**唯一**
    // 没有步骤留痕的核心执行动作（restore/rollback/boot/loader 都有），
    // 用户要求「插件的执行一定要有操作记录（可视化）」——漏一条，
    // 面板与日志就少了一次可复核的执行事实。beginStep 在动作**开始前**，
    // 结束时无论成败都 endStep（成功带结果、失败带原因）。
    this.beginStep('recover')
    try {
      const run = await this.recoverInner(crashSeq)
      this.endStep('recover', true, run.note)
      return run
    } catch (error) {
      this.endStep('recover', false, describeError(error))
      throw error
    }
  }

  protected async recoverInner(crashSeq: number): Promise<RecoveryRun> {
    const ranked = await this.decisionRankedSuspects()
    const cap = Math.max(1, this.config.maxAutoDisable)
    const findings = this.scanConflictsSync()
    // 无任何声明 ⇒ **完全走旧行为**（按 recency 关 N 个，N = min(crashSeq, cap)）。
    // 这不是兼容层而是纪律：没有可复核证据时，「最近更新」仍是本插件唯一
    // 能用的相关性信号；让隔离计划在无声明时返回空计划会静默地什么都不关，
    // 崩溃循环原地复活（tool 回归实测抓到过）。
    const legacyTargets =
      findings.length === 0 ? pickSuspects(ranked, Math.min(Math.max(1, crashSeq), cap)) : []
    const plan = findings.length === 0 ? undefined : planQuarantine(this.candidatesFromRanked(ranked), findings, { maxDisable: cap })
    // 计划为空（无 error 可治）时退回旧行为；计划非空则由它接管（含依赖联动）。
    const toDisable = plan !== undefined && plan.quarantine.length > 0 ? plan.quarantine : legacyTargets.map((t) => t.bundle)
    const already = new Set((await this.store.readState()).autoDisabled.map((d) => d.name))

    const disabledNow: string[] = []
    for (const name of toDisable) {
      // 已经在停用名单里的不重复执行：disableBundle 会重写备份与 journal，
      // 对「已经关着」的插件重做一遍只会制造噪声事件（且覆盖更早的证据时间）。
      if (already.has(name)) continue
      await this.disableBundle(name, 'auto-recency', crashSeq)
      disabledNow.push(name)
    }

    // 执行后重扫：这一刻的 error finding 才是「仍然治不了」的真相。
    // 例如一条冲突只涉及受保护插件 —— 计划器永远关不掉它，它必须上屏。
    const unresolved = errorFindings(this.scanConflictsSync())

    // Publish the decision for the pre-boot helper, so the next boot can keep
    // the suspect off even if this process dies again before it can persist.
    const disabledNames = [...already, ...disabledNow]
    await this.publishDecision(
      ranked,
      disabledNames,
      disabledNames.length > 0 ? 'crash-recovery' : 'none',
      crashSeq,
      unresolved,
      findings,
    )
    const legacy = plan === undefined
    const note = legacy
      ? '已关闭最近更新的嫌疑插件。重启 dsh 后若仍崩溃，将自动关闭最近更新的 2 个。'
      : toDisable.length === 0
        ? unresolved.length > 0
          ? `没有可动的候选，仍有 ${unresolved.length} 条确定性冲突未解决（涉及受保护组件或无候选）。`
          : '没有可关闭的嫌疑插件。'
        : `按声明式冲突与依赖联动停用 ${disabledNow.length} 个插件${unresolved.length > 0 ? `；仍有 ${unresolved.length} 条未解决` : ''}。重启 dsh 后生效。`
    return {
      quarantine: disabledNames,
      unresolved,
      steps: plan?.steps ?? [],
      terminatedBy: plan?.terminatedBy ?? 'executed',
      note,
    }
  }

  async recoverNow(): Promise<unknown> {
    const run = await this.recover(1)
    return {
      disabled: run.quarantine,
      unresolved: run.unresolved,
      note: run.note,
    }
  }

  protected async publishDecision(
    suspects: RecencyEntry[],
    disable: string[],
    reason: 'none' | 'crash-recovery',
    crashSeq?: number,
    unresolved: readonly ConflictFinding[] = [],
    findings: readonly ConflictFinding[] = [],
  ): Promise<void> {
    // 因子证据需要崩溃历史来算 streak：恢复路径上它来自既有 journal。
    const history = this.readCrashHistory()
    const errors = errorFindings(findings)
    const decision = {
      capturedAt: new Date().toISOString(),
      suspects: this.decisionSuspectsFor(suspects, history),
      disable,
      reason,
      ...(crashSeq === undefined ? {} : { crashSeq }),
      // 只有在「确实按声明关人」时才写确定性证据：否则 disable 为空却带一份
      // 「确定性」标记，读的人会以为系统是因为冲突才停手的。
      ...(errors.length === 0 || disable.length === 0
        ? {}
        : {
            deterministicEvidence: {
              findings: errors,
              targets: [...disable],
            },
          }),
      ...(unresolved.length === 0 ? {} : { unresolved: [...unresolved] }),
    }
    try {
      await this.store.writeDecisionLocked(decision)
    } catch (err) {
      this.ctx.logger.warn(`[recency-guard] 决策文件加锁写失败，退回同步原子写：${describeError(err)}`)
      this.store.writeDecisionSync(decision)
    }
    // 同步写指针：守护行的表达式只认 profile 目录下的指针，
    // 由它再找到**本分区**的决策文件（分区键表达式算不出来）。
    writePointer(this.profileDir, this.projectKey, this.store.partitionPath)
  }

  async disableBundle(bundle: string, reason: 'auto-recency' | 'manual', crashSeq: number): Promise<void> {
    // Snapshot config before disabling so a later re-enable can restore it.
    try {
      const snap = this.snapshotConfig(bundle)
      if (snap !== undefined) await this.store.writeBackup(bundle, snap)
    } catch (err) {
      this.ctx.logger.warn(`[recency-guard] 备份 ${bundle} 配置失败：${describeError(err)}`)
    }

    // Disable every addressable plugin row the bundle contributes. The bundle
    // layer itself is deselected too, so a fresh boot does not re-add the row.
    const rows = await this.suspectRows([{ bundle, lastChangeAt: '', lastKind: 'install' }])
    const results: unknown[] = []
    for (const row of rows) {
      try {
        results.push(await this.pm.setPluginEnabled(row.entryId, false))
      } catch (err) {
        this.ctx.logger.warn(`[recency-guard] 关闭插件 ${row.moduleName} 失败：${describeError(err)}`)
      }
    }
    try {
      results.push(await this.pm.setBundleEnabled(bundle, false))
    } catch (err) {
      this.ctx.logger.warn(`[recency-guard] 关闭组合包 ${bundle} 失败：${describeError(err)}`)
    }

    await this.store.append({ kind: 'disable', bundle, detail: reason, result: safeJson(results) })
    await this.store.updateState((s) => {
      if (s.autoDisabled.some((d) => d.name === bundle)) return s
      return {
        ...s,
        autoDisabled: [
          ...s.autoDisabled.filter((d) => d.name !== bundle),
          {
            name: bundle,
            disabledAt: new Date().toISOString(),
            reason,
            crashSeq: reason === 'auto-recency' ? crashSeq : 0,
          },
        ],
      }
    })
    this.ctx.logger.warn(`[recency-guard] 已关闭嫌疑插件 ${bundle}（${reason}）。重启后生效。`)
  }

  async restore(): Promise<unknown> {
    this.beginStep('restore')
    try {
      const result = await this.restoreInner()
      this.endStep('restore', true, `恢复 ${(result as { reenabled?: string[] })?.reenabled?.length ?? 0} 个`)
      return result
    } catch (error) {
      this.endStep('restore', false, describeError(error))
      throw error
    }
  }

  protected async restoreInner(): Promise<unknown> {
    return restoreDisabledExceptPrime(this.recoveryDeps())
  }

  async reenable(bundle: string): Promise<unknown> {
    return reenableOne(this.recoveryDeps(), bundle)
  }

  protected recoveryDeps(): RecoveryDeps {
    return {
      store: this.store,
      pluginManager: this.pm,
      suspectRows: (entries) => this.suspectRows(entries),
      publishDecision: (suspects, disable, reason) =>
        this.publishDecision(
          suspects.map((x) => ({ bundle: x.bundle, lastChangeAt: x.lastChangeAt, lastKind: x.lastKind })),
          disable,
          reason,
        ),
      transition: (stage, reason) => this.machine.transition(stage, reason),
      warn: (message) => this.ctx.logger.warn(message),
      toJson: (value) => safeJson(value),
    }
  }

  async shutdown(): Promise<void> {
    // 先关闸并取消延后恢复：否则重载/卸载落在 1.5s 窗口内时，旧实例会在
    // dispose 之后触发 restore()，把已拆掉的守护重新写入状态与决策。
    this.disposed = true
    this.autoRestoreScheduler?.dispose()
    this.autoRestoreScheduler = null
    // cycle-34：卸载（而非重载/正常退出）时 profile 清单已不再声明本插件；
    // 此时移除 profile patch 里本插件写入的守护行，避免残留表达式继续
    // 读取旧决策、把用户已卸载守护后仍留在 profile 里的插件关掉。
    // 清单仍声明本插件（正常退出/HMR 重载）⇒ 什么都不做；清单不可读 ⇒ 保守跳过。
    let cleanupNote = ''
    try {
      const cleanup = cleanupGuardedRowsIfUninstalled(this.profileDir, this.patchPath)
      if (cleanup.removed.length > 0) cleanupNote = `；已移除卸载残留守护行 ${cleanup.removed.length} 条`
      else if (cleanup.blocked !== undefined) {
        this.ctx.logger?.warn?.(`[recency-guard] 卸载残留守护行未清理：${cleanup.blocked}`)
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[recency-guard] 卸载残留守护行清理失败：${describeError(error)}`)
    }
    try {
      await this.store.updateState((s) => ({ ...s, bootMarker: null }))
      this.recordStep('shutdown', true, `退出清理完成${cleanupNote}`)
    } catch (error) {
      /* best-effort: a crashed run simply leaves the marker for the next boot */
      this.recordStep('shutdown', false, describeError(error))
    }
  }

  watchPluginChanges(): () => void {
    return watchPluginChanges(this.ctx, () => this.recordChanges(), (message) => {
      this.recordStep('watch-events', true, message)
    }, (message) => {
      this.recordStep('watch-events', false, message)
    })
  }

  noteRegistered(name: string): void {
    this.actuallyRegistered.add(name)
  }

  async archiveReset(reason: string): Promise<unknown> {
    this.beginStep('archive')
    try {
      const result = archiveAndReset(this.store.partitionPath, this.workspace, reason)
      this.machine.reset(`归档重置：${reason}`)
      await this.store.append({
        kind: 'note',
        detail: `归档重置（${reason}），归档目录 ${result.archiveDir}${
          result.skipped.length > 0 ? `，留在原地：${result.skipped.join(', ')}` : ''
        }`,
      })
      this.endStep('archive', true, `搬走 ${result.count} 项`)
      // 无等待地继续重跑：归档的语义是「重新开始执行」，不是「归完就停」。
      const basis = await this.rerunWithCurrentFacts(`归档后按最新事实重跑（${reason}）`)
      return {
        ok: true,
        archiveDir: result.archiveDir,
        count: result.count,
        skipped: result.skipped,
        manifest: result.manifest,
        basis,
      }
    } catch (error) {
      this.endStep('archive', false, describeError(error))
      throw error
    }
  }

  async rerunWithCurrentFacts(reason: string): Promise<{
    at: string
    workspace: string
    projectKey: string
    bundles: Array<{ name: string; version?: string }>
    journalEvents: number
    archived: number
  }> {
    this.beginStep('rerun')
    try {
      const current = bundleVersionsSync(this.profileDir)
      const bundles = Object.entries(current)
        .map(([name, version]) => ({ name, version }))
        .sort((a, b) => a.name.localeCompare(b.name))
      // 新快照 = 当前事实；旧快照已随归档搬走（不继承）。
      this.store.writeSnapshotSync(current)
      writePointer(this.profileDir, this.projectKey, this.store.partitionPath)
      this.store.appendSync({
        kind: 'note',
        detail: `新循环基线（${reason}）：${bundles.length} 个已安装插件，工作区 ${this.workspace}`,
      })
      const journalEvents = this.store.readJournalSync(1000).length
      const archived = listArchives(this.store.partitionPath).length
      const basis = {
        at: new Date().toISOString(),
        workspace: this.workspace,
        projectKey: this.projectKey,
        bundles,
        journalEvents,
        archived,
      }
      this.endStep('rerun', true, `基线：${bundles.length} 个插件 · ${archived} 份归档`)
      return basis
    } catch (error) {
      this.endStep('rerun', false, describeError(error))
      throw error
    }
  }

  async archives(): Promise<unknown> {
    // T15-03：未知 schemaVersion 的清单不解释、不覆盖，只记一条 degraded note
    // （归档清单读取频率低 —— 工具动作才读一次 —— 不需要去重）。
    return {
      archives: listArchives(this.store.partitionPath, (dir, version) => {
        this.store.appendSync({
          kind: 'note',
          detail: `[recency-guard] 归档清单 ${dir} 的 schemaVersion=${String(version)} 不受支持（只认 1）；已跳过解释，文件未被修改。`,
          degraded: true,
        })
      }).map((a) => ({
        ...a,
        summary: readArchiveManifest(a.dir)?.summary,
      })),
    }
  }

  reloadSelfNow(reason: string, actor: string, force = false): ReloadResult {
    const result = reloadSelf(this.ctx, {
      dir: this.store.partitionPath,
      pluginRoot: selfPluginRoot() ?? undefined,
      reason,
      actor,
      force,
    })
    // 重载请求本身也是一次可复核的执行动作：无论 scheduled/refused/unavailable
    // 都落一条生命周期步骤（v0.18 教训：recover() 漏留痕 = 面板少一次执行事实）。
    // refused/unavailable 是判据或环境导致的「没做」，不是失败：标 skipped 并保留摘要。
    this.recordStep(
      'reload-self',
      result.action === 'scheduled',
      `${result.action}：${result.reason}`,
      0,
      result.action !== 'scheduled',
    )
    return result
  }
}
