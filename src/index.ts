import type { Context } from '@deepseek-ai/cordis'
// schemastery 是**可选** peer：静态 import 会在缺失时让整个插件 require 崩，
// 因此改由下方 `loadSchemastery()` 惰性解析 + 纯对象降级（v0.13 安装不崩修复）。
import { readSelfPackage, readHostVersion, safeJson, safeVersion } from './host/core/self-describe.ts'
import { computeBuildFreshness, type BuildFreshness } from './host/core/build-freshness.ts'
import {
  finalizeInFlight,
  markRunningRevision,
  probeHmr,
  reloadSelf,
  reloadSummary,
  selfPluginRoot,
  writeRunningRevision,
  type ReloadResult,
} from './host/core/reload-self.ts'
import { rejectUnknownConfigKeys } from './host/core/config-strict.ts'
// The runtime version is a detail, not a hard dependency: the import is
// resolved lazily so a missing optional peer can never stop the plugin from
// loading.
import { Store, bundleMtimes, bundleMtimesSync, bundleVersionsSync, declaredDependenciesSync } from './host/data/store.ts'
import {
  suspectBundles,
  rankByRecency,
  pickSuspects,
  diffVersions,
  isOfficial,
  isExperimentalName,
  describeError,
} from './host/risk/recency.ts'
import type { BundleLike, RecencyEntry } from './host/risk/recency.ts'
import type { JournalEvent } from './host/data/store.ts'
import type { GuardState } from './host/data/store.ts'
import { computeRevision, type RevisionFacts } from './host/core/change-guard.ts'
import { DECISION_RELATIVE_PATH, writePointer, type DecisionSuspect } from './host/guard/decision.ts'
import { rankForDecision } from './host/guard/decision-evidence.ts'
import { GUARD_PACKAGE_NAME } from './host/guard/guarded-rows.ts'
import { deriveObservations, deriveRiskInputs } from './host/observe/observations.ts'
import { installExitSentinel } from './host/guard/sentinel.ts'
import { abnormalRecoveryVerdict } from './host/guard/abnormal-boot.ts'
import { restoreDisabledExceptPrime, reenableOne, rollbackToPreCrash, type RecoveryDeps } from './host/guard/recovery-actions.ts'
import { observeOfficialExperimental } from './host/guard/official-observe.ts'
import {
  buildCooccurrenceSample,
  buildDecisionSuspects,
  hazardShapeFromJournal,
  mergeCooccurrenceSample,
  projectCooccurrence,
  projectDecisionEvidence,
  type HazardShape,
} from './host/guard/decision-views.ts'
import { watchPluginChanges } from './host/guard/event-watch.ts'
import { environmentChanged, reconcilePrepared, type CrashHistoryEntry } from './host/guard/recovery-policy.ts'
// 崩溃决策的组装与判定快照提取到 crash-decision.ts（组合根只做取数与落盘）。
import { composeCrashDecision, verdictPatch } from './host/guard/crash-decision.ts'
// 启动分流提取到 boot-orchestration.ts（判据顺序是语义，搬家不改顺序）。
import { runBootOrchestration } from './host/guard/boot-orchestration.ts'
// 声明式冲突证据（T14-03）：finding 是**决策输入**，隔离计划由 quarantine-plan 算。
import { errorFindings, findingActive, findingsFor, readDeclaredPluginsSync, type ConflictFinding } from './host/guard/conflict-metadata.ts'
import { planQuarantine, type CandidatePlugin, type RecoveryRun } from './host/guard/quarantine-plan.ts'
import { StageMachine, type LifecycleStepName } from './host/core/lifecycle.ts'
import { buildCapabilityGraph, verifyCapabilityContract } from './host/capability/capability-specs.ts'
import { currentRegistrationSurface, verifySurfaceAlignment } from './host/capability/capability-specs.ts'
import { buildPanelSnapshot, buildGraphDataFor, type PanelSnapshot } from './host/surface/snapshot.ts'
import { buildStatusOutput } from './host/surface/status-view.ts'
import { projectBayesViews, projectCalibrationView } from './host/surface/status-projections.ts'
// RQ3 预防性读数投影（T15-01）：只预警不行动，绝不进关闭决策。
import { projectPreventive } from './host/surface/preventive-view.ts'
import { recordStartup } from './host/guard/startup-record.ts'
import { buildPartitionSnapshot } from './host/surface/partition-snapshot.ts'
import {
  buildGuardIsolationView,
  type GuardIsolationView,
  projectKey,
  readPartitionIndex,
  registerPartition,
  writePartitionIndex,
} from './host/core/isolation.ts'
import { archiveAndReset, listArchives, readArchiveManifest } from './host/data/archive.ts'
import { wireRoutes } from './host/surface/routes-plugin.ts'
import { registerGuardTool } from './host/surface/tool-registration.ts'
import type { Observation } from './host/observe/observability.ts'
// `intervalSurvival` 的调用已移入 decision-views.ts（hazardShapeFromJournal），
// 这里不再直接依赖生存模型 —— 崩溃路径只消费投影后的形态判定。
export const name = 'dsh-recency-guard'

export interface Config {
  /** Master switch. When false the guard only records; it never disables. */
  enabled: boolean
  /** Whether experimental-named bundles count as recovery suspects. */
  includeExperimental: boolean
  /** Max suspect bundles to disable on a single recovery pass. */
  maxAutoDisable: number
  /** Auto re-enable the needed (non-suspect) bundles after the profile boots clean. */
  autoRestore: boolean
  /**
   * 概率性证据的行动阈值：头号嫌疑连续 N 轮复现才动手（v0.9 置信分级）。
   * 唯一嫌疑不受此限制（确定性证据，第 1 轮即行动）。
   */
  confirmRounds: number
  /**
   * 插件更新时是否写「带版本的时间线备份」（v0.8 备份增强）。
   *
   * 默认开：备份是 best-effort，写失败只降级不报错；关闭则回到只保留
   * 「最近一份」的旧行为。
   */
  versionedBackups: boolean
  /** 每个插件保留几份时间线备份（超出删最旧）。 */
  backupRetain: number
  /**
   * 备份的自定义目录。
   *
   * 空 = 用默认位置（`<profile>/.recency-guard/projects/<分区>/backups`，
   * 随分区隔离）；填绝对路径 = 备份集中到用户指定的目录（分区隔离由
   * 子目录名保证：`<root>/<partitionKey>`）。环境变量
   * `RECENCY_GUARD_BACKUP_ROOT` 优先于本配置 —— 运维脚本比面板配置
   * 更接近机器真相。
   */
  backupRoot: string
}

/**
 * Schemastery 的**可选**加载（v0.13 安装不崩修复）。
 *
 * ## 为什么不能静态 import
 *
 * `@deepseek-ai/schemastery` 在 package.json 里是 `peerDependencies` 且
 * `optional: true` —— 它由宿主（`@deepseek-ai/dsh-base` 等）提供，插件不直接装。
 * 但它的**静态 ESM import 会在模块求值阶段硬失败**：
 *
 * ```
 * Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/schemastery'
 *   imported from .../dist/index.js
 * ```
 *
 * 沙箱实测：只装 `dsh-base` + 本插件的 profile 里，宿主没有把 schemastery
 * 提到可解析位置 ⇒ **插件整个加载失败**（不是功能降级，是 require 就崩）。
 * 对守护插件来说这是致命的：它恰恰要在"宿主环境不完整"时还能加载。
 *
 * ## 修法：动态解析 + 纯对象降级
 *
 * - 能解析 ⇒ 用 schemastery（保留 desc/默认值/校验，宿主设置页可渲染表单）；
 * - 解析不到 ⇒ 用一个**纯对象 schema 占位**：`Config` 仍是可用对象，
 *   但宿主设置页拿不到字段描述（诚实降级，不是崩溃）。
 *
 * 这与 compat-guardian 的做法一致（它根本不依赖 schemastery，配置用普通对象）。
 */
type SchemasteryFactory = {
  object(fields: Record<string, unknown>): unknown
  boolean(): { default(value: boolean): { description(text: string): unknown } }
  number(): { default(value: number): { description(text: string): unknown } }
  string(): { default(value: string): { description(text: string): unknown } }
}

/** 尝试同步解析 schemastery；失败返回 null（绝不抛）。 */
function loadSchemastery(): SchemasteryFactory | null {
  try {
    const req = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule?.('module') as
      | { createRequire?: (p: string) => (id: string) => unknown }
      | undefined
    const createRequire = req?.createRequire
    if (typeof createRequire !== 'function') return null
    // 以本模块自身位置为锚点解析（与打包产物同一查找起点）。
    const localRequire = createRequire(import.meta.url)
    const mod = localRequire('@deepseek-ai/schemastery') as { default?: SchemasteryFactory } | SchemasteryFactory
    const factory = (mod as { default?: SchemasteryFactory }).default ?? (mod as SchemasteryFactory)
    return typeof factory?.object === 'function' ? factory : null
  } catch {
    return null
  }
}

/** 纯对象降级：Config 仍是可枚举的对象，只是没有 schemastery 的表单描述。 */
function fallbackConfigSchema(): Record<string, { type: string; default: unknown; description: string }> {
  return {
    enabled: { type: 'boolean', default: true, description: '崩溃后自动按“最近更新”关闭嫌疑插件。' },
    includeExperimental: { type: 'boolean', default: true, description: '把 experimental/beta 命名的组合包也算作嫌疑。' },
    maxAutoDisable: { type: 'number', default: 2, description: '单次恢复最多自动关闭的嫌疑插件数。' },
    autoRestore: { type: 'boolean', default: true, description: '稳定启动后自动重新启用非嫌疑插件。' },
    confirmRounds: { type: 'number', default: 2, description: '概率性证据的行动阈值：同一头号嫌疑连续 N 轮崩溃才自动关闭。' },
    versionedBackups: { type: 'boolean', default: true, description: '插件更新时写带版本的时间线备份。' },
    backupRetain: { type: 'number', default: 5, description: '每个插件保留的时间线备份份数。' },
    backupRoot: { type: 'string', default: '', description: '备份自定义目录（留空用 profile 内默认位置）。' },
  }
}

const SchemaFactory = loadSchemastery()

export const Config: unknown = SchemaFactory
  ? SchemaFactory.object({
      enabled: SchemaFactory.boolean().default(true).description('崩溃后自动按“最近更新”关闭嫌疑插件。'),
      includeExperimental: SchemaFactory.boolean().default(true).description('把 experimental/beta 命名的组合包也算作嫌疑。'),
      maxAutoDisable: SchemaFactory.number().default(2).description('单次恢复最多自动关闭的嫌疑插件数（崩溃次数递增，封顶此值）。'),
      autoRestore: SchemaFactory.boolean().default(true).description('稳定启动后自动重新启用非嫌疑插件，恢复需要的配置。'),
      confirmRounds: SchemaFactory.number().default(2).description('概率性证据的行动阈值：同一头号嫌疑连续 N 轮崩溃才自动关闭（唯一嫌疑不受限）。'),
      versionedBackups: SchemaFactory.boolean().default(true).description('插件更新时写带版本的时间线备份（可回溯更新前后的配置）。'),
      backupRetain: SchemaFactory.number().default(5).description('每个插件保留的时间线备份份数（超出删最旧）。'),
      backupRoot: SchemaFactory.string().default('').description('备份自定义目录（留空用 profile 内默认位置，随分区隔离）。'),
    })
  : fallbackConfigSchema()

// 注意：**不导出** `schemaProvider` 一类的诊断常量。CLAUDE.md 纪律是
// 「Loader 四件套（name/inject/Config/apply）之外不导出任何东西」，
// 契约测试 `tests/contract/capability.test.ts` 会逐名核对导出面。
// 降级状态改由 `Config` 的形状自证（fallback 是纯对象，schemastery 有 validate）。

/** The subset of `ctx.pluginManager` this plugin uses. */
interface PluginManagerLike {
  listBundles(): Promise<BundleLike[]>
  listPlugins(): Promise<PluginRow[]>
  setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
  setPluginEnabled(entryId: string, enabled: boolean): Promise<unknown>
}

/** One row of `ctx.pluginManager.listPlugins()`. */
interface PluginRow {
  entryId: string
  moduleName: string
  enabled: boolean
  /** Present when the row can be addressed through the profile patch. */
  patchId?: string
  /** Present when the row cannot be changed (management / unaddressable). */
  readOnlyReason?: string
}

/** The subset of `ctx.configEditor` this plugin uses. */
interface ConfigEditorLike {
  configuration(): Array<{
    entry: { id?: string; name?: string }
    inherited: Record<string, unknown>
    override: Record<string, unknown>
  }>
}

/**
 * 硬依赖的宿主服务。
 *
 * `configEditor` **不在**这里：它只在「关闭前备份配置」这一条 best-effort
 * 路径上用到（package.json 里它是 optional peer），把它列成硬依赖会让没有
 * config-editor 的 profile 整条 fiber pending —— 守护、工具、状态机一起失效。
 * 这与 `webServer` 是同一类缺陷（dsh-anic cycle-74 P0），只是它是可选服务，
 * 因此用 `ctx.inject(['configEditor'], cb)` 挂子 fiber：它缺席只影响备份。
 */
export const inject = ['tools', 'pluginManager', 'profileContext']

/**
 * 产物新鲜度缓存的 TTL（毫秒）。
 *
 * 为什么是 60s：新鲜度检测会递归扫 `src/` 取最新 mtime —— 那是启动路径上
 * 最贵的动作，而快照 5~15s 轮询一次。不缓存 = 每轮一次全树扫描。
 * 60s 足以覆盖「改了代码忘了重建」的反馈窗口，又不让用户等太久。
 */
const FRESHNESS_TTL_MS = 60_000

export function apply(ctx: Context, config: Config) {
  // v0.18 T16-01：入口先做**键集合 fail-loud**（学习 dsh-ops §2.5）。
  // 未知键 = 用户写错了配置（如 backupDir ↔ backupRoot），带着错误配置继续跑
  // 守护比「部分配置静默失效」更危险。抛 ConfigError ⇒ 宿主自隔离本 entry
  // 并在日志里点名键名——用户看得见，宿主不崩。
  // 放在一切副作用之前：错误配置下的任何初始化都不该发生。
  rejectUnknownConfigKeys(config)
  // The plugin-manager and config-editor services are declared by the harness
  // through `inject`; the base cordis Context type does not know them.
  const services = ctx as unknown as {
    pluginManager: PluginManagerLike
    profileContext: { name: string; dir: string; patchPath: string; cwd?: string }
  }
  const pm = services.pluginManager
  const profile = services.profileContext
  // 分区的锚点是**项目目录**，不是 profile 目录 ——
  // 同一个 profile 可以在多个项目里工作，用 profile 目录做键会让它们
  // 共用一份日志与状态，互相污染。
  //
  // profileContext 里的项目事实是 `cwd`（launcher 记录的进程工作目录）。
  const workspace = services.profileContext.cwd ?? profile.dir
  // 备份根优先级：环境变量（运维脚本）> 面板配置 > profile 内默认。
  const backupRoot =
    process.env.RECENCY_GUARD_BACKUP_ROOT || (typeof config.backupRoot === 'string' ? config.backupRoot : '')
  const store = new Store(profile.dir, projectKey(workspace), backupRoot)
  const guard = new Guard(
    ctx,
    store,
    pm,
    // configEditor 是**可选**服务，且没写进 inject —— 直接读 `services.configEditor`
    // 会让 Cordis 的追踪代理抛 "cannot get property ... without inject"，
    // 而那个异常发生在 `apply` 里就等于整个插件没激活（沙箱 sb-rg-c5 实测）。
    // 用 tryReadService：缺席就传 undefined，由子 fiber 后续接上。
    tryReadService(ctx, 'configEditor') as ConfigEditorLike | undefined,
    config,
    profile.dir,
    profile.patchPath,
    profile.name,
    projectKey(workspace),
    workspace,
  )
  guard.beginStep('loader')

  // v0.20.0 重载闭环①：apply 时标记「本实例跑的是哪个 dist revision」。
  // 没有这个标记，reloadSelf 的判据（实例 revision ⇄ 当前 dist revision）
  // 就只能对 dist 重复确认，永远回答不了「运行中的代码是不是旧的」。
  // 内存标记 + 分区旁路文件双写：路由子 fiber 是另一个模块实例，只靠
  // 内存它读到的恒为 null（anic cycle-81 真机实测）。
  {
    const selfRoot = selfPluginRoot()
    const revision = selfRoot === null ? null : computeBuildFreshness(selfRoot).revision
    markRunningRevision(revision)
    if (revision !== null) writeRunningRevision(store.partitionPath, revision)
  }

  // v0.20.0 重载闭环②：本实例若是「被重载出来的新实例」，启动时把上一实例
  // 落下的 in-flight 握手补成 reloaded（幂等：最后一条不是 in-flight 就零写入）。
  {
    const finalized = finalizeInFlight(store.partitionPath, selfPluginRoot() === null ? null : computeBuildFreshness(selfPluginRoot()!).revision)
    if (finalized !== null) {
      store.appendSync({
        kind: 'note',
        detail: `热重载握手完成：上一实例请求的重载已生效（dist revision ${finalized.toRevision ?? '未知'}）`,
      })
    }
  }

  // configEditor 走**选择性注入**：缺席时只有这个子 fiber 是 pending，
  // 主插件照常工作（备份降级为「无备份」，不是「插件不加载」）。
  attachOptionalService(ctx, 'configEditor', (source) => guard.attachConfigEditor(source))
  if (tryReadService(ctx, 'configEditor') !== undefined) {
    // 服务已在场上（同步可读）：立即接上，别等子 fiber 的第一轮调度。
    guard.attachConfigEditor(ctx)
  }

  // The pre-boot guard needs no registration: the guarded patch rows read the
  // decision file directly through their `disabled` expression.

  // Register this workspace's partition so multiple projects using the same
  // profile stay isolated: the partition index is the only shared structure,
  // and it holds *references*, not state. Each partition's journal / state /
  // decision live in their own directory.
  const partitionIndex = readPartitionIndex(profile.dir)
  const { partition, index: nextIndex } = registerPartition(partitionIndex, workspace)
  writePartitionIndex(profile.dir, nextIndex)

  // The route surface is a SEPARATE cordis sub-plugin: webServer only exists
  // in the desktop bundle, and listing it as a hard dependency of this plugin
  // would leave the whole fiber pending in headless — taking the tools and
  // the state machine down with it (dsh-anic cycle-74 P0).
  //
  // 登记的是**注册表里的名称**（`ROUTE_SURFACE` / `TOOL_SURFACE`），不是
  // 手写常量：注册面是从真实注册代码消费的那张表投影出来的，清单与它比对
  // 才有意义（自己核对自己永远为真）。
  const surface = currentRegistrationSurface()
  guard.noteRegistered(surface.toolName)
  for (const route of surface.routes) guard.noteRegistered(route.exposedName)

  ctx.effect(
    () => {
      const dispose = wireRoutes(ctx, {
        profileDir: profile.dir,
        workspace: partition.workspace,
        profileName: profile.name,
        projectKey: partition.key,
        snapshot: () => guard.panelSnapshot(),
        snapshotPartition: (key) => guard.partitionSnapshot(key),
        graph: () => guard.graphData(),
        archive: (reason) => guard.archiveReset(reason),
        archives: () => guard.archives(),
        reenable: (bundle) => guard.reenable(bundle),
        restore: () => guard.restore(),
        recover: () => guard.recoverNow(),
        reload: (force, reason) => guard.reloadSelfNow(reason, 'recency-guard.reload', force),
        isolation: async () => guard.isolationView(),
        lifecycle: async () => guard.lifecycleView(),
        // 动作路由的乐观并发基准（v0.12）：只算那枚哈希，不重跑快照投影。
        currentRevision: () => guard.currentRevision(),
        // 路由**真的**注册成功时回报（含 webServer 缺席时的沉默 —— 那也是事实）。
        onRegister: (name) => guard.noteRegistered(name),
        // 路由面是独立子 fiber，拿不到 ctx.logger —— 由父插件桥一条错误通道，
        // 否则注册失败只进 console（宿主日志视图看不见 = 等于没报）。
        logError: (message) => ctx.logger.warn(message),
      })
      // The disposer must be a function (not undefined): cordis treats an
      // undefined return as "no effect", which is fine — but the TYPE has to
      // be uniform, hence the no-op fallback.
      return typeof dispose === 'function' ? dispose : () => {}
    },
    'recency-guard: route surface',
  )

  ctx.effect(
    () => {
      // Boot is fire-and-forget: the plugin must not block the host's startup.
      void guard.boot()
      // 事件驱动加速器（v0.8.1）：宿主的 pluginManager 在每次变更操作
      // （GUI/工具路径的 install/update/enable/disable，含失败）后 emit
      // `plugin-manager/changed`（runtime/dsh-plugin-manager/lib/index.js:2398）。
      // 收到事件就重跑一次变更检测 —— 插件装完/升完**不用等下一次重启**
      // 就进时间线与嫌疑面。
      //
      // 已知盲区（子代理对宿主源码的实证）：CLI `dsh plugin add` 与手工
      // 编辑 patch 不经过 manager，不发此事件 —— 那些路径仍由「每次启动
      // 的同步 diff」兜底。事件是加速器，不是唯一真相。
      //
      // 失败防御：宿主事件面不可用时（旧版/裁剪版宿主）静默降级为纯启动
      // 检测 —— tryReadService 同款纪律，可选能力缺席不拖垮守护。
      const disposeEvents = guard.watchPluginChanges()
      // The disposer MUST return the promise: cordis awaits an async disposer,
      // so the crash marker is cleared before the process exits.
      return () => {
        disposeEvents()
        return guard.shutdown()
      }
    },
    'recency-guard: boot + change-events + clean-shutdown marker',
  )

  // The startup record must be written SYNCHRONOUSLY: the very crash this
  // plugin guards against can happen during this same boot, and the process
  // dies before any awaited write completes. A journal entry that only lands
  // after an await would be lost with the crash it documents.
  guard.recordStartupSync()

  // 启动后做一次能力契约自检：清单 ↔ 实际注册面双向比对。
  // 不一致只记日志（契约缺口要被看见并修，不该拖垮守护流程）。
  ctx.effect(
    () => {
      guard.verifyContract(injectedServiceNames(ctx))
      // 自检没有需要释放的资源；返回 no-op disposer 以满足 cordis 的 Effect 形状。
      return () => {}
    },
    'recency-guard: capability contract self-check',
  )

  // A crash (an unhandled rejection or an uncaught exception) makes the host
  // dispose its fibers BEFORE exiting with code 1 — so the disposer above runs
  // on a crash too, and a disposer alone cannot tell the two apart. The exit
  // code can: a clean shutdown ends with code 0, a crash with code 1.
  //
  // The listener must live at the PROCESS level, not on this fiber: cordis runs
  // disposers in reverse order, so a fiber-level `process.on('exit')` would be
  // removed before the process exits and the signal would be lost.
  //
  // The crash handler publishes the recovery decision, so the NEXT boot's
  // guarded rows keep the suspect plugin from loading at all.
  installExitSentinel(store.partitionPath, (exitCode) => {
    if (config.enabled) guard.publishDecisionOnCrash(exitCode)
  })

  // 工具注册整体在 tool-registration.ts：那里一次接完「名字/action 枚举 +
  // 文本投影 + 三个展示投影」，漏接任何一条都在这个小文件里肉眼可见。
  registerGuardTool(ctx.tools, {
    status: () => guard.status(),
    recoverNow: () => guard.recoverNow(),
    restore: () => guard.restore(),
    reenable: (bundle) => guard.reenable(bundle),
    archiveReset: (reason) => guard.archiveReset(reason),
    archives: () => guard.archives(),
    reloadSelf: (force, reason) => guard.reloadSelfNow(reason, 'recency_guard.reload', force),
    store,
  })

  // Loader 四件套走完：这一轮的「加载」步骤到此闭合（含耗时）。
  guard.endStep('loader', true, 'Loader 四件套就绪（name/inject/Config/apply）')
}

/**
 * 读一个宿主服务 **而不让它把插件拖死**。
 *
 * 为什么不能直接 `ctx.foo`：Cordis 的可追踪代理在**没有 inject 声明**时读未知
 * 服务会抛 `cannot get property "foo" without inject`。这个异常出现在 `apply`
 * 里就等于「整个插件没激活」—— 沙箱实测（sb-rg-c5）正是这样：
 *
 *     dsh: warning: 1 entry did not activate
 *     recency-guard (dsh-recency-guard): Error: cannot get property "configEditor" without inject
 *
 * 一个**可选**依赖不该有这种权力。所以读它必须包在 try 里：读不到就是「不在场」。
 */
function tryReadService(ctx: Context, name: string): unknown {
  try {
    return (ctx as unknown as Record<string, unknown>)[name]
  } catch {
    return undefined
  }
}

/**
 * 读出现场真实存在的宿主服务名 —— 契约自检的 inject 面输入。
 *
 * 为什么不用 `inject` 常量：常量只说明「声明了什么」，而契约要核对的是
 * 「实际能拿到什么」。以 `ctx` 上可读到的服务为准，声明与现实的差距才会
 * 现形（漏 inject 的能力会在自检里报 host-service-not-injected）。
 */
function injectedServiceNames(ctx: Context): string[] {
  const names = ['tools', 'pluginManager', 'profileContext', 'webServer', 'configEditor']
  return names.filter((name) => typeof tryReadService(ctx, name) !== 'undefined')
}

/**
 * 挂一个**可选**宿主服务（官方 `ctx.inject(deps, cb)` 简写形式）。
 *
 * 为什么需要它：可选服务写进 `inject` 数组会让整条 fiber 等它，缺席即插件
 * 全废；用子 fiber 则「服务不在场」只影响依赖它的那一条能力（这里是配置备份）。
 * 宿主没有 `ctx.inject`（stub / 旧代）时静默回落：能力降级，插件照常加载。
 */
function attachOptionalService(ctx: Context, service: string, attach: (source: unknown) => void): void {
  const injectFn = (ctx as unknown as { inject?: (deps: string[], cb: (child: unknown) => void) => unknown }).inject
  if (typeof injectFn !== 'function') return
  try {
    injectFn.call(ctx, [service], (child: unknown) => {
      attach(child)
    })
  } catch {
    /* 回落：可选服务缺席不是错误 */
  }
}

class Guard {
  /**
   * The profile directory, captured at startup.
   *
   * The crash handler runs from the `process.on('exit')` listener, long after
   * the plugin's fiber was disposed — at that point the cordis context is
   * INACTIVE and reading `ctx.profileContext` throws. Everything the crash
   * handler needs must therefore be captured while the context is alive.
   */
  private readonly profileDir: string

  /** The profile's patch file, where the guarded rows are written. */
  private readonly patchPath: string

  /** The profile's name, reported by the status action. */
  private readonly profileName: string

  /**
   * 生命周期状态机 —— 让「守护现在处于什么状态」只有一个答案。
   *
   * 此前这个状态由多个布尔量拼出（crashed / recovering / stabilized），
   * 于是「既崩溃又稳定」这类不可能组合在真实运行中确实会发生。
   * 状态机让非法组合**无法表示**，并把合法迁移显式写死。
   */
  private readonly machine = new StageMachine('idle')

  /** 当前工作区的分区键（多项目隔离的锚点）。 */
  private readonly projectKey: string

  /** 当前项目（工作区）的规范化路径。 */
  private readonly workspace: string

  /** 插件自描述包（版本 + 反馈链接，R12/R18）：读不到时字段为 null，诚实降级。 */
  private readonly selfPackage = readSelfPackage()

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
  private freshnessCache: { at: number; value: BuildFreshness } | null = null

  /**
   * 产物新鲜度（带缓存）。
   *
   * 读不到 / 无法判定都**不抛异常**：诊断信息不得拖垮守护流程。
   */
  private buildFreshness(): BuildFreshness {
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

  /**
   * 配置编辑服务 —— **可选**。
   *
   * 它只服务「关闭前备份配置」这一条 best-effort 路径；服务缺席时备份能力
   * 降级为「没有备份」，而不是整条 fiber 挂起（`ctx.inject` 子 fiber 的结果）。
   */
  private configEditor?: ConfigEditorLike

  constructor(
    private readonly ctx: Context,
    private readonly store: Store,
    private readonly pm: PluginManagerLike,
    configEditor: ConfigEditorLike | undefined,
    private readonly config: Config,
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

  // ---------- 生命周期步骤（进入 / 退出 / 耗时 / 失败原因）----------

  /** 进入一个生命周期步骤。 */
  beginStep(name: LifecycleStepName): void {
    this.machine.beginStep(name)
  }

  /** 退出一个生命周期步骤。 */
  endStep(name: LifecycleStepName, ok = true, reason?: string): void {
    this.machine.endStep(name, ok, reason)
  }

  /** 一步到位的步骤记录（同步路径用）。 */
  recordStep(name: LifecycleStepName, ok: boolean, reason?: string, durationMs = 0): void {
    this.machine.recordStep(name, ok, reason, durationMs)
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

  /**
   * 两阶段对账（v0.9.0，v0.12.1 从 bootInner 抽出以收窄启动路径的分支数）。
   *
   * 语义不变：上一轮可能留下 `phase: 'prepared'` 的决策（崩溃打断或退出没走到
   * 升级）。按磁盘现状归类 —— `autoDisabled` 里有 ⇒ 关闭已走到 pluginManager
   * ⇒ confirmed；不在 ⇒ reverted（证据链保留，重启后重试或人工 reenable）。
   *
   * 失败**绝不拖垮启动**：prepared 记录保持原样，下一轮再对。
   */
  private reconcilePreparedOnBoot(): void {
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

  /**
   * 隔离视图（投影实现在 isolation.ts 的 buildGuardIsolationView）。
   *
   * 这里只做参数绑定：复杂度按文件计分，把投影留在 Guard 里会撑高
   * index.ts 的热点分（实测 14 分支），而它本身与守护流程无关。
   */
  isolationView(): GuardIsolationView {
    return buildGuardIsolationView({
      profileDir: this.profileDir,
      profileName: this.profileName,
      workspace: this.workspace,
      projectKey: this.projectKey,
    })
  }

  // ---------- bundle facts ----------

  /**
   * 采集一条共现样本（v0.13 方向④）—— 同步，崩溃路径专用。
   *
   * 「官方实验插件是否活跃」取自**观测快照**（`official-observe.ts` 每次启动/
   * 事件后写入的那份），不是重新扫描 —— 崩溃路径上不能做全量扫描。
   *
   * 全程 best-effort：任何一步失败都只留痕不抛，共现采集不能拖垮崩溃决策。
   */
  private recordCooccurrenceSync(ranked: readonly RecencyEntry[], disabled: readonly string[]): void {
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

  /**
   * 崩溃间隔的分布形态（v0.13 方向②）—— 同步版，供崩溃路径的置信判定使用。
   *
   * 为什么必须同步：`publishDecisionOnCrash` 跑在 process exit 处理器里，
   * 进程随时会死，这里不能 await。
   *
   * 数据来源：journal 里的 `crash-detected` 事件（带 `t` 时间戳）。
   * 只读最近 1000 条（既有封顶），不额外扫描。
   *
   * 诚实边界：样本不足 / 形状不可辨识时 `intervalSurvival` 返回
   * `defined:false` ⇒ 这里返回 `undefined`，让 `hazardAdjustedRounds`
   * 原样返回 `confirmRounds`（行为与 v0.12 逐位一致）。
   */
  private hazardShapeSync(): HazardShape | undefined {
    return hazardShapeFromJournal(this.store.readJournalSync(1000))
  }

  /**
   * 宿主 service API 的 fail-soft 包装（cycle-20：开放式版本兼容的运行时兜底）。
   *
   * ## 为什么需要它
   *
   engines.dsh 已改为开放式下限（未来宿主都能装），代价是可能遇到 API 签名
   * 变化/服务半初始化的宿主。`pm.listBundles()` / `pm.listPlugins()` 是启动与
   * 守护决策的关键输入 —— 一旦它们抛错且未被捕获，异常会冒泡到 boot 路径，
   * 让整个守护 fiber 失效（比「这一轮没读到数据」严重得多）。
   *
   * ## 降级语义（诚实，不是假装）
   *
   * 捕获异常 → 落一条 journal note（机器可读 `degraded`）+ logger.warn → 返回空。
   * 返回空会让本轮「以为没有可管插件」，但守护进程仍在、下轮还能恢复 ——
   * 这比插件整体崩掉、崩溃循环彻底失去保护要好。note 让降级可复核
   * （CLAUDE.md：「兜底不能只写日志」）。
   */
  private async safeListBundles(): Promise<BundleLike[]> {
    try {
      return await this.pm.listBundles()
    } catch (err) {
      this.noteServiceDegradation('listBundles', err)
      return []
    }
  }

  private async safeListPlugins(): Promise<PluginRow[]> {
    try {
      return await this.pm.listPlugins()
    } catch (err) {
      this.noteServiceDegradation('listPlugins', err)
      return []
    }
  }

  private noteServiceDegradation(api: string, err: unknown): void {
    const detail = `[recency-guard] 宿主服务 ${api} 不可用（版本兼容降级）：${describeError(err)}`
    this.ctx.logger?.warn?.(detail)
    try {
      this.store.appendSync({ kind: 'note', detail, degraded: true })
    } catch {
      // journal 写入本身失败时不能再抛 —— 降级路径的最后一道防线。
    }
  }

  /** Installed bundle -> version map, used for update detection. */
  private async versionMap(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const b of await this.safeListBundles()) {
      if (b.installed !== false && b.version) out[b.name] = b.version
    }
    return out
  }
  /** Record install/update/remove events by diffing against the last snapshot. */
  private async recordChanges(): Promise<void> {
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

  /**
   * 更新发生时抓「更新前」配置快照进时间线备份（v0.8）。
   *
   * 放在 append 之后：先保证事件链完整，备份是锦上添花（best-effort，
   * 失败不影响变更记录 —— 那才是崩溃归因的主证据）。
   * 单独成方法：把「遍历 + try/catch + 判空」的分支从 recordChanges
   * 挪出去，让变更记录的主干保持一眼可读。
   */
  private async backupUpdatedConfigs(update: ReadonlyArray<{ name: string; from: string }>): Promise<void> {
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

  /** 官方实验插件观测 —— 实现见 official-observe.ts（index.ts 只做编排）。 */
  private async observeOfficialExperimental(): Promise<void> {
    const bundles = await this.safeListBundles()
    await observeOfficialExperimental(bundles, this.store, {
      versionedBackups: this.config.versionedBackups,
      backupRetain: this.config.backupRetain,
    }, (message) => this.ctx.logger?.warn?.(message))
  }

  /**
   * 从 journal 抽崩溃历史（置信分级的输入）。
   *
   * 每条 crash-detected 事件的 suspects 字段就是当时的嫌疑名单快照；
   * runtime 版本取事件时刻附近的 note（简化：用当前版本 —— 宿主升级
   * 必然伴随重启，note 里 pid 变化 + 版本字段足以断代）。
   */
  private readCrashHistory(): CrashHistoryEntry[] {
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

  /** Journal-derived recency map: most recent install-or-update per bundle. */
  private async journalRecency(): Promise<Map<string, { at: string; kind: 'install' | 'update'; version?: string }>> {
    const events = await this.store.readJournal(1000)
    const map = new Map<string, { at: string; kind: 'install' | 'update'; version?: string }>()
    for (const e of events) {
      if ((e.kind === 'install' || e.kind === 'update') && e.bundle) {
        map.set(e.bundle, { at: e.t, kind: e.kind, version: e.version })
      }
    }
    return map
  }

  /**
   * Install the guarded rows for the profile's third-party plugins.
   *
   * The pre-boot protection only works if every plugin that could crash has a
   * patch row whose `disabled` expression consults the decision file. Those
   * rows live in the profile's own patch file, which is the layer the plugin
   * manager persists to and the layer the user edits.
   *
   * The rows are written ONCE, when the plugin is installed; the decision file
   * then decides per boot which of them actually stay off. The row therefore
   * carries no state of its own.
   *
   * A row is only added for a plugin that is (a) not official, (b) not this
   * guard, and (c) addressable through the profile patch — the plugin manager
   * reports the latter as a `patchId`.
   */
  /**
   * Install the guarded rows for the profile's third-party plugins.
   *
   * The pre-boot protection only works if every plugin that could crash has a
   * patch row whose `disabled` expression consults the decision file. Those
   * rows live in the profile's own patch file, which is the layer the plugin
   * manager persists to and the layer the user edits.
   *
   * The installation is SYNCHRONOUS: the rows have to exist before any plugin
   * can crash, and the crash this plugin guards against can happen during this
   * very boot. The row ids come from the installed bundles' own patch files,
   * which are readable without awaiting anything.
   *
   * The rows carry no state of their own: the decision file alone decides, per
   * boot, which of them actually stay off.
   */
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

  /**
   * The suspect ranking computed SYNCHRONOUSLY.
   *
   * It reads the profile's declared dependencies instead of the plugin
   * manager's live inventory, because the recovery decision must be published
   * from the process-level exit handler, where only synchronous APIs exist.
   *
   * The guard itself is never a suspect: disabling it would remove the very
   * mechanism that recovers the profile.
   */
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

  /** Journal-derived recency map, read synchronously. */
  private journalRecencySync(): Map<string, { at: string; kind: 'install' | 'update'; version?: string }> {
    const map = new Map<string, { at: string; kind: 'install' | 'update'; version?: string }>()
    for (const e of this.store.readJournalSync(1000)) {
      if ((e.kind === 'install' || e.kind === 'update') && e.bundle) {
        map.set(e.bundle, { at: e.t, kind: e.kind, version: e.version })
      }
    }
    return map
  }

  /**
   * The rows of the suspect bundles, so a bundle can be disabled at the plugin
   * level (which is addressable through the profile patch) as well as at the
   * bundle level.
   */
  private async suspectRows(targets: RecencyEntry[]): Promise<PluginRow[]> {
    const wanted = new Set(targets.map((t) => t.bundle))
    const rows = await this.safeListPlugins()
    return rows.filter((r) => wanted.has(r.moduleName) && r.enabled && r.readOnlyReason === undefined)
  }

  /**
   * 受保护 bundle —— 永不进隔离计划。
   *
   * 只有两类：本守护自身（关掉它 = 拆掉恢复机制）与官方实验插件
   * （关官方组件 = 卸宿主半边）。官方包本来就被 `rankedSuspects*` 过滤掉，
   * 这里把判据显式写出来，让「为什么它不在候选里」有单一答案，而不是
   * 依赖上游过滤的副作用。
   */
  protectedBundles(): Set<string> {
    return new Set<string>([GUARD_PACKAGE_NAME])
  }

  /**
   * 声明式冲突扫描（同步）。
   *
   * 为什么同步：调用点之一是 `publishDecisionOnCrash`（process exit 处理器），
   * 那里 await 之后进程已经死了。扫描只读 profile 的 package.json 与
   * node_modules/<name>/package.json，几十个插件、几十毫秒，可接受。
   *
   * 失败（没有声明 / 装了一半 / JSON 损坏）⇒ 空数组 ⇒ 决策走旧分支：
   * 把「扫描不出来」当成「有冲突」会把所有老插件打成确定性嫌疑。
   */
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

  /**
   * 由嫌疑排名构造隔离候选（同步）。
   *
   * 候选 = 嫌疑名单本身（已排除官方与守护自身）+ 声明元数据 + 依赖边。
   * 依赖边决定「关 A 时还要关谁」，排序决定「先关谁」—— 两者都不来自
   * 字符串改名，而来自插件自己的 package.json（数据即图）。
   */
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

  // ---------- lifecycle ----------

  /**
   * The synchronous startup record.
   *
   * It runs before any await, so it completes even if a suspect plugin throws
   * during this same boot. It writes:
   *  - the install/update facts read from the profile's package.json
   *  - the crash sentinel of the previous run, so a crash is never lost
   */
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

  /**
   * Publish the recovery decision at CRASH time.
   *
   * This runs inside the process-level exit handler, so it must be fully
   * synchronous. It is the decisive step of the whole design: the next boot's
   * guarded patch rows read the decision file in their `disabled` expression,
   * which the Loader evaluates BEFORE importing the suspect plugin's module —
   * so the suspect never loads and the crash cannot repeat.
   *
   * Publishing at crash time (rather than at the next boot) removes the race:
   * the Loader creates rows concurrently, so a decision written while the guard
   * was loading could arrive after the suspect's row had already been
   * evaluated.
   */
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
      // 名单在决策文件里已经是「仅头号嫌疑」，此处 state 与决策保持一致。
      this.store.writeStateSync({
        ...state,
        crashSeq: seq,
        stabilized: false,
        autoDisabled: verdict.rollback
          ? headSuspect !== null
            ? targets.filter((t) => t.bundle === headSuspect).map((t) => ({
                name: t.bundle,
                version: t.version,
                disabledAt: new Date().toISOString(),
                reason: 'auto-recency' as const,
                crashSeq: seq,
              }))
            : []
          : targets.map((t) => ({
              name: t.bundle,
              version: t.version,
              disabledAt: new Date().toISOString(),
              reason: 'auto-recency' as const,
              crashSeq: seq,
            })),
        ...(verdict.rollback ? { rollbackArmed: true } : {}),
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

  /**
   * Boot: detect a previous crash, and if the profile crashed last run,
   * auto-disable the most-recently-updated suspect(s).
   *
   * The crash signal is the process-level sentinel file, written when the
   * previous run exited with a non-zero code. A fiber disposer cannot be used
   * for this: the host disposes fibers on a crash too.
   */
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

  /** Boot 的实现体（分流逻辑见 boot-orchestration.ts；外层负责计时与失败留痕）。 */
  private async bootInner(): Promise<void> {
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

  /**
   * 级联刹车回滚的执行体（v0.18 T16-12）。
   *
   * 由 boot 编排在检测到 `rollbackArmed` 时调用：把被自动禁用的插件
   * 恢复到崩溃前启动状态，只保留头号嫌疑。投影实现在 recovery-actions.ts
   * 的 `rollbackToPreCrash`，这里只做依赖绑定与头号嫌疑的确定。
   *
   * ## 为什么在启动路径执行而不是崩溃路径
   *
   * 回滚要调插件管理器的 `setBundleEnabled`（异步、HMR 事务），崩溃路径
   * （process exit 处理器）只有同步 IO 预算。崩溃路径能做的只是**置标记 +
   * 落决策**，真正启用插件只能延后到下一轮启动 —— 与 autoRestore 的
   * 1.5s 延后同源（HMR 事务不能嵌套）。
   */
  private async executeRollback(): Promise<void> {
    const state = await this.store.readState()
    // 头号嫌疑：上一轮决策 disable 名单的第一个（崩溃路径已收敛为单元素）。
    const decision = this.store.readDecisionSync()
    const head = decision?.disable?.[0] ?? state.autoDisabled[state.autoDisabled.length - 1]?.name ?? null
    try {
      const result = await rollbackToPreCrash(this.recoveryDeps(), head)
      this.endStep('rollback', true, `回滚：重新启用 ${result.reenabled.length} 个，保留 ${result.keptDisabled.length} 个嫌疑`)
    } catch (error) {
      this.endStep('rollback', false, describeError(error))
      throw error
    }
  }

  /**
   * 延后执行自动恢复（v0.11.2 的时序约束，抽出来供两个调用点共用）。
   *
   * 为什么必须延后：恢复要经过插件管理器的 HMR 事务，而 boot 阶段 Loader
   * 自己可能正在事务中（实测 enable 返回 `HMR transactions cannot be nested`
   * 且 application=failed）。1.5s 后事务已结束；定时器 unref 不拖住宿主退出。
   * 失败由 reenable 的诚实结果兜底（不谎报成功、留在 autoDisabled 下轮重试）。
   */
  private scheduleAutoRestore(): void {
    if (!this.config.autoRestore) return
    const timer = setTimeout(() => {
      void this.restore().catch((err) => {
        try {
          this.ctx.logger.warn(`[recency-guard] 自动恢复配置失败：${describeError(err)}`)
        } catch {
          /* 日志通道失败也不能抛出 */
        }
      })
    }, 1500)
    ;(timer as { unref?: () => void }).unref?.()
  }

  /**
   * 按累计轮数决定「观察还是动手」，并在动手时复用既有恢复通道。
   *
   * 为什么不另写一套关闭逻辑：两条检测通道若各写一套「备份 + 关闭 + 发布决策」，
   * 隔离语义迟早各自漂移（一条加了备份、另一条忘了）。这里只做判定与留痕，
   * 关闭动作一律交给 `recover()`。
   */
  private async applyAbnormalRecovery(abnormalSeqNext: number): Promise<void> {
    const head = this.decisionRankedSuspectsSync()[0]?.bundle ?? null
    const judged = abnormalRecoveryVerdict(
      abnormalSeqNext,
      this.config.confirmRounds,
      this.config.maxAutoDisable,
      head,
    )
    this.store.appendSync({ kind: 'note', detail: judged.detail })
    await this.store.updateState((s) => ({ ...s, lastRecoveryVerdict: judged.verdict }))
    // 级联刹车（v0.18 T16-12）：升级步数用满 ⇒ 不再新增禁用，置回滚标记，
    // 由下一轮启动的 boot 编排执行回滚。与哨兵通道的 rollbackArmed 同一套
    // 标记语义 —— 两条通道各写一套「到顶怎么办」迟早漂移，必须共用。
    if (judged.rollback) {
      const state = await this.store.readState()
      if (state.autoDisabled.length === 0) return
      const headEntry = state.autoDisabled.find((d) => d.name === head) ?? state.autoDisabled[state.autoDisabled.length - 1]
      await this.store.updateState((s) => ({
        ...s,
        autoDisabled: s.autoDisabled.filter((d) => d.name === headEntry?.name),
        rollbackArmed: true,
      }))
      return
    }
    if (judged.act && head !== null) {
      await this.recover(judged.targets)
    }
  }

  /**
   * 贪心最小隔离（T14-04）：取候选 → 标记停用 → 重算 error finding → 再取。
   *
   * ## 为什么不是「按 crashSeq 关 N 个」
   *
   * 旧实现是「关最近更新的 N 个」（N = 崩溃次数）。它有两个问题：
   * 1. 关的**数量**由崩溃次数决定，而不是由「还有几条 error 没解决」决定 ——
   *    关了 1 个就把 3 条冲突里的 1 条治好，剩下 2 条继续让宿主崩；
   * 2. 不看依赖：关掉 A 而留下「需要 A」的 B，下次启动 B 在 import 处抛错，
   *    用户以为「关插件反而更糟」。
   *
   * 现在：
   * 1. 计划器按「error 清零」收敛（内部循环，见 `quarantine-plan.ts`）；
   * 2. 每一步都联动停用依赖者（反向图遍历，环用 visited 防死循环）；
   * 3. 执行完**重扫磁盘真相**再算 `unresolved` —— 计划是「应该」，
   *    管理器的拒绝与受保护组件都不会因为计划而消失。
   *
   * @returns `{quarantine, unresolved, steps, note}`；`unresolved` 必须上屏。
   */
  async recover(crashSeq: number): Promise<RecoveryRun> {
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

  /** recover 的实现体（原方法体，步骤留痕拆到外层包装）。 */
  private async recoverInner(crashSeq: number): Promise<RecoveryRun> {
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

  /** Manual recovery entry point (tool). Runs one pass with crashSeq = 1. */
  async recoverNow(): Promise<unknown> {
    const run = await this.recover(1)
    return {
      disabled: run.quarantine,
      unresolved: run.unresolved,
      note: run.note,
    }
  }

  /**
   * 构造决策文件的 suspects 条目（含因子证据，v0.13 方向③落地）。
   *
   * 崩溃路径上这是**同步**调用，必须短：只读一次 journal（1000 条封顶），
   * 证据按 `decision-evidence.ts` 的纯函数算出。把「证据计算」与「写盘」
   * 放在同一个方法里，是为了让两条决策写入路径（崩溃时同步 + 恢复时异步）
   * **共享同一份 suspects 形状**——否则一处加了 evidence、另一处忘了，
   * 决策文件就会在两个通道之间形状不一致。
   */
  private decisionSuspectsFor(
    ranked: readonly RecencyEntry[],
    history: readonly CrashHistoryEntry[],
  ): DecisionSuspect[] {
    return buildDecisionSuspects(ranked, this.store.readJournalSync(1000), history)
  }

  /**
   * 决策排序口径统一（v0.13）：崩溃路径上的嫌疑排序。
   *
   * 与 `rankedSuspectsSync()`（纯时间戳，供面板展示）的区别：
   * 多嫌疑（概率性证据）时按 `riskScore` 排序头号嫌疑 —— 让「面板显示的风险排名」
   * 与「决策关闭的顺序」是同一套口径（研究文档 09 §5）。
   */
  private decisionRankedSuspectsSync(): RecencyEntry[] {
    return rankForDecision(this.rankedSuspectsSync(), this.store.readJournalSync(1000))
  }

  /** 异步版的决策排序（供 `recover` 路径）。 */
  private async decisionRankedSuspects(): Promise<RecencyEntry[]> {
    return rankForDecision(await this.rankedSuspects(), await this.store.readJournal(1000))
  }

  /**
   * Publish the pre-boot decision file the guarded patch rows consult.
   *
   * ## 为什么常态路径改用加锁写（T14-05）
   *
   * 崩溃路径继续用同步写（`writeDecisionSync`）—— 那里没有 await 的余地。
   * 但这条异步路径（restore / 手动 recover）会出现「两个 dsh 实例同时恢复」：
   * 无锁的 RMW 会让后写者用旧快照把前者刚关掉的插件放回去。`withFileLock`
   * 把整段读改写串行化，锁内仍是原子 rename（读者永不见半份 JSON）。
   *
   * 失败降级：锁超时（活进程持有 / 记录不完整）不拖垮恢复流程，
   * 退回同步原子写 —— 少一道并发保护，但决策本身照样落地。
   */
  private async publishDecision(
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

  /** Disable a single bundle, backing up its config first, and journal it. */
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

  /** Snapshot a bundle's merged config (inherited + override) from the config editor. */
  private snapshotConfig(bundle: string): unknown {
    // 服务缺席（可选依赖）⇒ 没有备份，而不是抛异常：备份是 best-effort，
    // 关闭嫌疑插件的业务动作不该因为拿不到配置就中断。
    if (!this.configEditor) return undefined
    const rows = this.configEditor.configuration()
    const match = rows.filter((r) => r.entry?.name === bundle)
    if (match.length === 0) return undefined
    return match.map((r) => ({ entry: r.entry, inherited: r.inherited, override: r.override }))
  }

  /**
   * Re-enable bundles that were auto-disabled, EXCEPT the top suspect (the most
   * recently updated one, the most likely culprit). Their config is restored
   * from the backup taken before the disable.
   */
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

  /**
   * Restore 的实现体（投影实现在 recovery-actions.ts）。
   *
   * 这里只做依赖绑定：恢复的三条不变式（头号嫌疑不恢复、结果必须如实、
   * 以决策文件为准不重算排名）都在那个模块里，与启动时机无关。
   */
  private async restoreInner(): Promise<unknown> {
    return restoreDisabledExceptPrime(this.recoveryDeps())
  }

  /** Manually re-enable one bundle（实现见 recovery-actions.ts）。 */
  async reenable(bundle: string): Promise<unknown> {
    return reenableOne(this.recoveryDeps(), bundle)
  }

  /** 恢复动作的窄依赖（Guard 只交出能力，不交出自己）。 */
  private recoveryDeps(): RecoveryDeps {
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

  /**
   * Clear the crash marker on teardown.
   *
   * This runs on BOTH a clean exit and a crash, because the host disposes its
   * fibers before exiting with code 1 as well. The crash signal itself lives
   * in the process-level sentinel file, which the exit handler writes; this
   * disposer only keeps the in-state marker tidy.
   *
   * The crash counter is NOT reset here: `shutdown` cannot tell a clean exit
   * from a crash on its own, and the counter must survive until the next boot
   * knows whether the run ended cleanly. The next boot resets it.
   */
  async shutdown(): Promise<void> {
    try {
      await this.store.updateState((s) => ({ ...s, bootMarker: null }))
      this.recordStep('shutdown', true, '退出清理完成')
    } catch (error) {
      /* best-effort: a crashed run simply leaves the marker for the next boot */
      this.recordStep('shutdown', false, describeError(error))
    }
  }

  /** 事件驱动加速器 —— 实现见 event-watch.ts（index.ts 只做编排与降级）。 */
  watchPluginChanges(): () => void {
    return watchPluginChanges(this.ctx, () => this.recordChanges(), (message) => {
      this.recordStep('watch-events', true, message)
    }, (message) => {
      this.recordStep('watch-events', false, message)
    })
  }

  /**
   * 观测记录 —— 从日志推导的启动观测序列。
   *
   * 数据来源：journal 里的 'note'（每次启动）与 'crash-detected'（崩溃）。
   * 一次启动的观测 = 一条 note；其后若出现 crash-detected，则该次启动崩溃。
   */
  private observations(): Observation[] {
    return deriveObservations(this.store.readJournalSync(1000))
  }

  /**
   * 嫌疑插件的风险输入。
   *
   * 历史嫌疑次数来自 journal 里该插件被写入 autoDisabled 的次数，
   * 观测次数是该插件在嫌疑名单里出现过的总次数。
   */
  private riskInputs(): Array<{
    bundle: string
    experimental: boolean
    lastChangeAt: string
    suspectHits: number
    observations: number
  }> {
    return deriveRiskInputs(this.rankedSuspectsSync(), this.store.readJournalSync(1000))
  }

  /**
   * 面板快照 —— 状态、指标、排名、能力矩阵、图谱连通性、分区列表。
   *
   * 纯读：观测面不写任何状态。所有视图渲染同一份快照，
   * 保证界面上的事实互相一致（不会出现「状态是 A 时刻、指标是 B 时刻」）。
   */
  /**
   * revision 事实的**唯一装配处**（v0.12）。
   *
   * 为什么必须是单一函数而不是两处内联：面板快照里的 revision 与动作路由
   * 核对用的 revision 必须是**同一组字段跑同一算法**。两处各自装配时，
   * 将来谁加了一个字段而忘了另一处，结果不是「少核对一项」而是**每次动作都
   * 409**（面板发出去的凭证永远核对不过）—— 把一个可选加强项变成整体失效。
   * 现在两处都只经这里，字段漂移在结构上无法发生（契约层另有比对门）。
   */
  private revisionFactsFrom(state: GuardState, journalTail: string): RevisionFacts {
    return {
      crashSeq: state.crashSeq,
      stabilized: state.stabilized,
      decisionDisable: this.store.readDecisionSync()?.disable ?? [],
      journalTail,
      autoDisabled: state.autoDisabled.map((d) => d.name),
      restored: state.restored,
    }
  }

  /**
   * 当前写状态凭证（v0.12 乐观并发）。
   *
   * 为什么不复用 panelSnapshot：快照要投影指标、风险排名、能力图与马尔可夫
   * 矩阵（几十毫秒），而动作路由**每次 POST** 都要核对一次。这里只读派生
   * revision 必需的三样事实（state / decision / journal 尾），一次同步
   * readState + 一次 readDecisionSync + 一次 journal 末行读，开销小一个量级。
   */
  async currentRevision(): Promise<string> {
    const state = await this.store.readState()
    // 凭证只依赖 journal 的**末行**（写一次就变一次），不需要切片：
    // 取 limit 1 而非复用快照那份 slice(-40)，把「取末行」这个意图写死，
    // 而不是依赖「两份切片的末位恰好相同」这一巧合。
    const tail = this.store.readJournalSync(1)
    return computeRevision(this.revisionFactsFrom(state, tail.length > 0 ? tail[tail.length - 1].t : ''))
  }

  /**
   * 面板快照 —— 状态、指标、排名、能力矩阵、图谱连通性、分区列表。
   *
   * 纯读：观测面不写任何状态。所有视图渲染同一份快照，
   * 保证界面上的事实互相一致（不会出现「状态是 A 时刻、指标是 B 时刻」）。
   */
  async panelSnapshot(): Promise<PanelSnapshot> {
    const state = await this.store.readState()
    // 一次读盘，三处消费（事件流投影 / 误伤样本 / revision 事实）：
    // 快照是**一个时刻**的事实，重复读盘会让三块内容来自不同时刻。
    const journalTail = this.store.readJournalSync(1000)
    const recentEvents = journalTail
      .slice(-40)
      .map((e) => ({ t: e.t, kind: e.kind, bundle: e.bundle, detail: e.detail }))
    return buildPanelSnapshot({
      profile: this.profileName,
      projectKey: this.projectKey,
      stage: this.machine.stage,
      transitions: this.machine.transitions,
      // v0.18 T16-14：执行动作的操作记录上屏（用户要求「插件的执行一定要有
      // 操作记录（可视化）」）。步骤记录只截尾展示，全量在状态机内。
      steps: this.machine.steps.slice(-12),
      stabilityScore: this.machine.stabilityScore(),
      observations: this.observations(),
      riskInputs: this.riskInputs(),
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
      })),      partitions: readPartitionIndex(this.profileDir),
      backupPolicy: {
        versionedBackups: this.config.versionedBackups,
        retain: this.config.backupRetain,
        // customRoot 的判定：环境变量或配置了自定义根 ⇒ resolveBackupsDir
        // 会把备份指到分区目录之外。用「备份根不在分区内」反推，避免在
        // 这里重复维护一条 backupRoot 解析规则（单一真相在 store）。
        customRoot: !this.store.backupsRoot.startsWith(this.store.partitionPath),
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

  /** 图谱数据（能力生产消费关系 + 缺口节点）。 */
  async graphData(): Promise<unknown> {
    return buildGraphDataFor(buildCapabilityGraph())
  }

  /**
   * 跨分区只读快照（v0.11 P0：数据面真正支持 `?partition=` 查询）。
   *
   * 投影实现在 `partition-snapshot.ts`（独立模块：磁盘投影有自己的一条
   * 隔离边界要讲清楚，且 index.ts 复杂度预算 100 不该被它撑破）。
   */
  async partitionSnapshot(key: string): Promise<unknown> {
    return buildPartitionSnapshot(
      {
        profileDir: this.profileDir,
        profileName: this.profileName,
        config: {
          versionedBackups: this.config.versionedBackups,
          backupRetain: this.config.backupRetain,
          configEditorAvailable: this.configEditorAvailable,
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

  /**
   * 实际注册出去的对外名称。
   *
   * 由**注册处**收集（不是手写常量表）：工具名来自注册表 `TOOL_SURFACE`
   * （`ctx.tools.register` 用的就是它），路由名由 `registerRoutes` 在**真的**
   * 注册成功时回调登记。启动时用 `verifyContract` 与能力清单**双向**比对 ——
   * 清单有而没注册（漏登）、注册了而清单没提（虚登）都会被自动发现并记录。
   */
  private readonly actuallyRegistered = new Set<string>()

  /** 登记一个实际注册出去的对外名称（由 apply() 在注册处调用）。 */
  noteRegistered(name: string): void {
    this.actuallyRegistered.add(name)
  }

  /**
   * 启动时的契约自检（**双向**）。
   *
   * 两道门：
   * 1. `verifySurfaceAlignment`：清单 ↔ 注册表（工具名/action、路由、宿主服务依赖）
   *    双向比对 —— 这是**结构**层面的门，不依赖运行时是否真的注册成功；
   * 2. `verifyCapabilityContract`：清单声明的对外名称 ↔ 现场实际注册出来的名称 ——
   *    这是**事实**层面的门（webServer 缺席时路由不注册，这里也不该谎报）。
   *
   * 只记日志不抛异常 —— 契约缺口是要被**看见并修**的，不是要让守护流程挂掉。
   */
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

  /**
   * 归档重置 —— 归档当前产物，然后**以最新项目事实重跑**。
   *
   * 归档不删除证据（manifest 记录归档了什么，含搬不动的条目），但**不继承**
   * 旧结论：崩溃计数归零、决策清空、状态机强制复位，随后立刻按当前
   * node_modules / profile 清单重新推导一轮事实。
   *
   * 为什么复位必须强制（`machine.reset` 而不是 `transition`）：上一轮可能停在
   * `crashed`，而白名单里没有 `crashed → idle` 的路 —— 用 `transition` 会静默
   * 失败，界面继续显示「崩溃」，旧结论换个方式继续生效。
   */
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

  /**
   * 以**最新项目事实**重跑一轮基线（自举 / 举他的共同入口）。
   *
   * 重跑只认当前事实：从 profile 的 package.json + node_modules 重新读出
   * 已安装插件与版本，写进新快照，并落一条基线事件。历史产物不参与 ——
   * 它们已经被归档到 `archive/<时间戳>/`（需要对照时**显式**读取清单）。
   */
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

  /** 列出归档（带 manifest 摘要 —— 举他对照时的事实基线）。 */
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

  /**
   * 请求本插件热重载（v0.20.0；工具 action `reload` 与路由 `/action/reload` 共用）。
   *
   * 编排与判据全在 reload-self.ts（单一实现纪律：两套语义迟早漂移）；
   * 这里只做「取数 → 编排 → 留痕」，并顺带把 probeHmr 一并回给调用方 ——
   * unavailable 时 action 已说明原因，探测结果让「为什么不可用」可被直接
   * 引用而不是猜。
   */
  reloadSelfNow(reason: string, actor: string, force = false): ReloadResult {
    const result = reloadSelf(this.ctx, {
      dir: this.store.partitionPath,
      pluginRoot: selfPluginRoot() ?? undefined,
      reason,
      actor,
      force,
    })
    // 重载请求本身也是一次可复核的执行动作：无论 scheduled/refused 都落一条
    // 生命周期步骤（v0.18 教训：recover() 漏留痕 = 面板少一次执行事实）。
    this.recordStep('reload-self', result.action === 'scheduled', `${result.action}：${result.reason}`)
    return result
  }

  /** 重载面只读摘要（工具/面板共用；不写盘、不触发）。 */
  reloadView(): unknown {
    return {
      ...reloadSummary(this.store.partitionPath, selfPluginRoot() ?? undefined),
      hmr: probeHmr(this.ctx),
    }
  }

  /**
   * 决策因子证据（v0.13 方向③）—— 命令窗口与面板共用的投影。
   *
   * 只读决策文件（几十字节的小 JSON）+ 一次 journal 读，不进崩溃路径。
   * `hasEvidence=false` 是**诚实边界**：旧版决策文件没记因子，
   * 此时不返回一排 0（会被误读成「零风险」），而是显式说明未记录。
   */
  private decisionEvidenceView(): ReturnType<typeof projectDecisionEvidence> {
    return projectDecisionEvidence(this.store.readDecisionSync()?.suspects ?? [])
  }

  /**
   * 共现验证结论（v0.13 方向④）。
   *
   * 返回「共现信号是否有预测力」+「能否据此加权」。当前实现的语义是：
   * **即使验证通过也不自动加权** —— 加权需要额外完成「官方实验插件在崩溃
   * 窗口内确实变更过」的严格化论证（研究文档 09 §4.3 的调和方式）。
   */
  private cooccurrenceView(): ReturnType<typeof projectCooccurrence> {
    return projectCooccurrence(this.store.readCooccurrenceSync().samples)
  }

  async status(): Promise<unknown> {
    const state = await this.store.readState()
    const ranked = await this.rankedSuspects()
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
      bayes: projectBayesViews(this.riskInputs()),
      calibration: projectCalibrationView(this.store.readJournalSync(1000), this.config.confirmRounds),
      lifecycle: this.lifecycleView(),
      configEditorAvailable: this.configEditorAvailable,
      // 数据面全量（不切片）：截断是渲染策略，不是数据策略。
      conflicts: this.scanConflictsSync(),
      unresolved: this.store.readDecisionSync()?.unresolved ?? [],
      // RQ3 预防性读数（T15-01）：与面板快照同一投影函数（口径不漂移）。
      preventive: projectPreventive(this.store.readJournalSync(1000)),
      // T15-03：schema 版本降级事实（与面板同源）。
      corruption: this.store.corruptionReport(),
    })
  }

}
// 自描述/版本事实族（safeJson/safeVersion/optionalRequire/readSelfPackage/
// readHostVersion）已拆到 self-describe.ts —— 复杂度预算按文件计分，
// 旁路事实不该挤占崩溃恢复主线的预算（cycle-5）。

