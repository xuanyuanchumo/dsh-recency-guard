/**
 * GuardState —— Guard 继承链的最底层：实例字段 + 构造 + 生命周期步骤。
 *
 * cycle-21 从 index.ts 按功能域拆出（单链继承，零行为变更）。
 * 字段由 private 改为 protected 仅为让上层类通过 this 访问（语义不变）。
 * 构造器参数属性同理。方法体逐字搬迁。
 */
import type { Context } from '@deepseek-ai/cordis'
import { StageMachine, type LifecycleStepName } from '../core/lifecycle.ts'
import { readSelfPackage } from '../core/self-describe.ts'
import type { BuildFreshness } from '../core/build-freshness.ts'
import type { Store } from '../data/store.ts'
import type { ConfigEditorLike, PluginManagerLike } from './guard-types.ts'
import type { Config } from '../../index.ts'

export class GuardState {
  /**
   * The profile directory, captured at startup.
   *
   * The crash handler runs from the `process.on('exit')` listener, long after
   * the plugin's fiber was disposed — at that point the cordis context is
   * INACTIVE and reading `ctx.profileContext` throws. Everything the crash
   * handler needs must therefore be captured while the context is alive.
   */
  protected readonly profileDir: string

  /** The profile's patch file, where the guarded rows are written. */
  protected readonly patchPath: string

  /** The profile's name, reported by the status action. */
  protected readonly profileName: string

  /**
   * 生命周期状态机 —— 让「守护现在处于什么状态」只有一个答案。
   *
   * 此前这个状态由多个布尔量拼出（crashed / recovering / stabilized），
   * 于是「既崩溃又稳定」这类不可能组合在真实运行中确实会发生。
   * 状态机让非法组合**无法表示**，并把合法迁移显式写死。
   */
  protected readonly machine = new StageMachine('idle')

  /** 当前工作区的分区键（多项目隔离的锚点）。 */
  protected readonly projectKey: string

  /** 当前项目（工作区）的规范化路径。 */
  protected readonly workspace: string

  /**
   * 实际注册出去的对外名称（工具名 + 各路由暴露名）。
   *
   * 由**注册处**收集（不是手写常量表）：工具名来自注册表 `TOOL_SURFACE`
   * （`ctx.tools.register` 用的就是它），路由名由 `wireRoutes` 在**真的**
   * 注册成功时回调登记。启动时用 `verifyContract` 与能力清单**双向**比对 ——
   * 清单有而没注册（漏登）、注册了而清单没提（虚登）都会被自动发现并记录。
   *
   * cycle-21 从 Guard 类上移至此：panelSnapshot(视图层) 与 noteRegistered(动作层)
   * 双侧访问 —— 单链继承中父类看不到子类字段，故公共字段必须放最底层。
   */
  protected readonly actuallyRegistered = new Set<string>()

  /** 插件自描述包（版本 + 反馈链接，R12/R18）：读不到时字段为 null，诚实降级。 */
  protected readonly selfPackage = readSelfPackage()

  /**
   * 产物新鲜度缓存（v0.19）。
   *
   * 为什么必须缓存：`buildFreshness()` 会**递归扫 `src/`** 取最新 mtime ——
   * 那是启动路径上最贵的动作（CLAUDE.md 已有「mtime 扫描绝不进定时器」的纪律）。
   * 而快照是 5~15s 轮询一次的 ⇒ 不缓存就是每轮一次全树扫描。
   *
   * TTL 取 60s：足以覆盖「改了代码忘了重建」的反馈窗口，
   * 又不会让用户改完代码后等太久才看到「产物已过期」。
   */
  protected freshnessCache: { at: number; value: BuildFreshness } | null = null

  protected configEditor?: ConfigEditorLike
  /**
   * 接上一个配置编辑服务来源（`ctx` 或 `ctx.inject` 给的子 context）。
   *
   * 形状校验必须在**接入时**做：拿不到 `configuration()` 的来源等于没有服务，
   * 早失败比在崩溃路径上才发现「备份函数不存在」便宜得多。
   */
  attachConfigEditor(source: unknown): boolean {
    const candidate = (source as { configEditor?: unknown } | undefined)?.configEditor
    if (candidate && typeof (candidate as ConfigEditorLike).configuration === 'function') {
      this.configEditor = candidate as ConfigEditorLike
      return true
    }
    return false
  }

  /** 配置编辑服务是否可用（诚实报告，不假装有）。 */
  get configEditorAvailable(): boolean {
    return this.configEditor !== undefined
  }

  /** Snapshot a bundle's merged config (inherited + override) from the config editor. */
  protected snapshotConfig(bundle: string): unknown {
    // 服务缺席（可选依赖）⇒ 没有备份，而不是抛异常：备份是 best-effort，
    // 关闭嫌疑插件的业务动作不该因为拿不到配置就中断。
    if (!this.configEditor) return undefined
    const rows = this.configEditor.configuration()
    const match = rows.filter((r) => r.entry?.name === bundle)
    if (match.length === 0) return undefined
    return match.map((r) => ({ entry: r.entry, inherited: r.inherited, override: r.override }))
  }

  /** 进入一个生命周期步骤。 */
  beginStep(name: LifecycleStepName): void {
    this.machine.beginStep(name)
  }

  /** 退出一个生命周期步骤。 */
  endStep(name: LifecycleStepName, ok = true, reason?: string): void {
    this.machine.endStep(name, ok, reason)
  }

  /** 一步到位的步骤记录（同步路径用；skipped 表示按判据跳过，不是失败）。 */
  recordStep(name: LifecycleStepName, ok: boolean, reason?: string, durationMs = 0, skipped = false): void {
    this.machine.recordStep(name, ok, reason, durationMs, skipped)
  }

  /**
   * 生命周期视图 —— 面板与路由消费的「步骤流 + 迁移史 + 被拒迁移」。
   *
   * 三样东西放在一起才是可诊断的：只看当前阶段回答不了「为什么没恢复」，
   * 只看迁移史看不出「哪一步卡了多久」。
   */
  lifecycleView(): {
    stage: string
    stabilityScore: number
    transitions: readonly unknown[]
    steps: readonly unknown[]
    openSteps: readonly string[]
    rejected: readonly unknown[]
  } {
    return {
      stage: this.machine.stage,
      stabilityScore: this.machine.stabilityScore(),
      transitions: this.machine.transitions,
      steps: this.machine.steps,
      openSteps: this.machine.openSteps(),
      rejected: this.machine.rejectedTransitions,
    }
  }
  constructor(
    protected readonly ctx: Context,
    protected readonly store: Store,
    protected readonly pm: PluginManagerLike,
    configEditor: ConfigEditorLike | undefined,
    protected readonly config: Config,
    profileDir: string,
    patchPath: string,
    profileName: string,
    projectKey: string,
    workspace: string,
  ) {
    this.profileDir = profileDir
    this.patchPath = patchPath
    this.profileName = profileName
    this.projectKey = projectKey
    this.workspace = workspace
    this.attachConfigEditor(configEditor)
  }
}
