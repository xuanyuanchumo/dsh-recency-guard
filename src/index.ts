import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { LifecycleActions } from './host/guard/lifecycle-actions.ts'
import { attachRuntimeSkills, createKnowledgeSurface } from './host/knowledge/wire-knowledge.ts'
// schemastery 是**可选** peer：静态 import 会在缺失时让整个插件 require 崩，
// 因此改由下方 `loadSchemastery()` 惰性解析 + 纯对象降级（v0.13 安装不崩修复）。
import { computeBuildFreshness } from './host/core/build-freshness.ts'
import { finalizeInFlight, markRunningRevision, selfPluginRoot, writeRunningRevision } from './host/core/reload-self.ts'
import { rejectUnknownConfigKeys } from './host/core/config-strict.ts'
// The runtime version is a detail, not a hard dependency: the import is
// resolved lazily so a missing optional peer can never stop the plugin from
// loading.
import { Store } from './host/data/store.ts'
import { cleanStaleLocks } from './host/data/lock-hygiene.ts'
import type { BundleLike } from './host/risk/recency.ts'
import { installExitSentinel } from './host/guard/sentinel.ts'
// 崩溃决策的组装与判定快照提取到 crash-decision.ts（组合根只做取数与落盘）。
// 启动分流提取到 boot-orchestration.ts（判据顺序是语义，搬家不改顺序）。
// 声明式冲突证据（T14-03）：finding 是**决策输入**，隔离计划由 quarantine-plan 算。
import { currentRegistrationSurface } from './host/capability/capability-specs.ts'
// RQ3 预防性读数投影（T15-01）：只预警不行动，绝不进关闭决策。
import { projectKey, readPartitionIndex, registerPartition, writePartitionRef } from './host/core/isolation.ts'
import { wireRoutes } from './host/surface/routes-plugin.ts'
import { registerGuardTool } from './host/surface/tool-registration.ts'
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
 * Schemastery 的**可选**加载（v0.13 安装不崩修复，v0.20.3 宿主兼容加固）。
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
 * ## 为什么也不能 `createRequire()`（v0.20.3 真机缺陷）
 *
 * 0.20.3 tarball 装进全新 profile（schemastery 3.20.0）后，宿主内
 * `require('@deepseek-ai/schemastery')` 抛 `ERR_REQUIRE_ESM_RACE_CONDITION`：
 * schemastery 依赖的 `cosmokit` 正被宿主并行 `import()`，Node 24 的
 * `require(esm)` 无法在「尚未完全加载」时完成 —— 于是 `Config` 退化为
 * 纯对象，Cordis 0.3 `resolveConfig` 硬读 `Config["~standard"].validate`
 * 时抛 `TypeError: Cannot read properties of undefined (reading 'validate')`。
 *
 * 修法：用**动态 `import()`**（原生 ESM，会等待整张依赖图，不存在 require/import
 * 竞态）。Config 必须在模块求值期构造，因此用 top-level await；Cordis 以
 * 原生 `import()` 加载插件，ESM 规范保证 TLA 完成前不会 evaluate 完成。
 *
 * ## 仍保留纯对象降级
 *
 * `import()` 也失败（可选 peer 完全缺失）⇒ 返回标准 schema 形态的降级对象：
 * `{~standard: {validate}}` + 8 个字段。Cordis 读 `~standard.validate` 不崩，
 * 设置页仍能枚举字段（`~standard` 用不可枚举属性，不污染字段表）。
 *
 * 这与 compat-guardian 的做法一致（它根本不依赖 schemastery，配置用普通对象）。
 */
type SchemasteryFactory = {
  object(fields: Record<string, unknown>): unknown
  boolean(): { default(value: boolean): { description(text: string): unknown } }
  number(): { default(value: number): { description(text: string): unknown } }
  string(): { default(value: string): { description(text: string): unknown } }
}

/** 尝试动态解析 schemastery；失败返回 null（绝不抛）。 */
async function loadSchemastery(): Promise<SchemasteryFactory | null> {
  try {
    const mod = (await import('@deepseek-ai/schemastery')) as
      | { default?: SchemasteryFactory }
      | SchemasteryFactory
    const factory = (mod as { default?: SchemasteryFactory }).default ?? (mod as SchemasteryFactory)
    return typeof factory?.object === 'function' ? factory : null
  } catch {
    return null
  }
}

/**
 * 纯对象降级：字段表 + 标准 schema 校验器。
 *
 * Cordis 0.3 的 `resolveConfig` 无条件读取 `Config["~standard"].validate`，
 * 因此降级对象**必须**携带该协议；字段本身仍可直接枚举（设置页降级渲染）。
 */
function fallbackConfigSchema(): Record<string, unknown> {
  const fields: Record<string, { type: string; default: unknown; description: string }> = {
    enabled: { type: 'boolean', default: true, description: '崩溃后自动按“最近更新”关闭嫌疑插件。' },
    includeExperimental: { type: 'boolean', default: true, description: '把 experimental/beta 命名的组合包也算作嫌疑。' },
    maxAutoDisable: { type: 'number', default: 2, description: '单次恢复最多自动关闭的嫌疑插件数。' },
    autoRestore: { type: 'boolean', default: true, description: '稳定启动后自动重新启用非嫌疑插件。' },
    confirmRounds: { type: 'number', default: 2, description: '概率性证据的行动阈值：同一头号嫌疑连续 N 轮崩溃才自动关闭。' },
    versionedBackups: { type: 'boolean', default: true, description: '插件更新时写带版本的时间线备份。' },
    backupRetain: { type: 'number', default: 5, description: '每个插件保留的时间线备份份数。' },
    backupRoot: { type: 'string', default: '', description: '备份自定义目录（留空用 profile 内默认位置）。' },
  }
  const schema: Record<string, unknown> = { ...fields }
  Object.defineProperty(schema, '~standard', {
    enumerable: false,
    value: {
      version: 1,
      vendor: 'dsh-recency-guard',
      validate(value: unknown) {
        if (value === null || value === undefined) {
          return { value: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.default])) }
        }
        if (typeof value !== 'object' || Array.isArray(value)) {
          return { issues: [{ message: 'config must be an object', path: [] }] }
        }
        const out: Record<string, unknown> = { ...(value as Record<string, unknown>) }
        const issues: Array<{ message: string; path: Array<string | number> }> = []
        for (const [key, field] of Object.entries(fields)) {
          const current = out[key]
          if (current === undefined) {
            out[key] = field.default
            continue
          }
          const valid = field.type === 'number' ? typeof current === 'number' && Number.isFinite(current) : typeof current === field.type
          if (!valid) issues.push({ message: `${key} must be a ${field.type}`, path: [key] })
        }
        return issues.length > 0 ? { issues } : { value: out }
      },
    },
  })
  return schema
}

const SchemaFactory = await loadSchemastery()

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

/** 数值配置的安全钳制：非有限数回退默认值，再夹到 [min,max]。 */
function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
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
  // 配置边界钳制（v0.20.1）：schema 不做 min/max 校验，用户写 0 / 负数 /
  // NaN 时会把「最多关 N 个」变成「一个都不关」或「删光全部备份」。
  // 在唯一入口归一化一次，下游（decision/store/backup）不再各自猜。
  const safeConfig: Config = {
    ...config,
    // 只把布尔 false 当成关闭；缺省/字符串等异常值不能悄悄把守护关掉。
    enabled: config.enabled !== false,
    maxAutoDisable: clampInteger(config.maxAutoDisable, 1, 50, 2),
    confirmRounds: clampInteger(config.confirmRounds, 1, 10, 2),
    backupRetain: clampInteger(config.backupRetain, 1, 100, 5),
  }
  const guard = new Guard(
    ctx,
    store,
    pm,
    // configEditor 是**可选**服务，且没写进 inject —— 直接读 `services.configEditor`
    // 会让 Cordis 的追踪代理抛 "cannot get property ... without inject"，
    // 而那个异常发生在 `apply` 里就等于整个插件没激活（沙箱 sb-rg-c5 实测）。
    // 用 tryReadService：缺席就传 undefined，由子 fiber 后续接上。
    tryReadService(ctx, 'configEditor') as ConfigEditorLike | undefined,
    safeConfig,
    profile.dir,
    profile.patchPath,
    profile.name,
    projectKey(workspace),
    workspace,
  )
  guard.beginStep('loader')

  // 退出哨兵必须**尽早**安装（v0.20.2）：它保护的正是「apply 尚未完成、
  // 插件还没注册完」这段窗口。旧位置在工具/路由 effect 之后，如果
  // recordStartup / 路由注册阶段发生未捕获异常，exit 处理器根本不在场，
  // 下一次启动既没有哨兵也没有 bootMarker，整次崩溃静默丢失。
  // 监听器按 partition 幂等（同 profile 重复 install 只替换回调），
  // 因此提前安装不会制造重复监听。
  installExitSentinel(store.partitionPath, (exitCode) => {
    if (safeConfig.enabled) guard.publishDecisionOnCrash(exitCode)
  })

  // v0.20.0 重载闭环①：apply 时标记「本实例跑的是哪个 dist revision」。
  // 没有这个标记，reloadSelf 的判据（实例 revision ⇄ 当前 dist revision）
  // 就只能对 dist 重复确认，永远回答不了「运行中的代码是不是旧的」。
  // 内存标记 + 分区旁路文件双写：路由子 fiber 是另一个模块实例，只靠
  // 内存它读到的恒为 null（anic cycle-81 真机实测）。
  {
    const selfRoot = selfPluginRoot()
    const revision = selfRoot === null ? null : computeBuildFreshness(selfRoot).revision
    markRunningRevision(revision)
    // 即使 revision 为 null 也要覆盖旁路文件：跳过写入会把上一实例的
    // 旧 revision 留在盘上，新实例（产物不可判定）会被误判成「已是最新」。
    writeRunningRevision(store.partitionPath, revision)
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

  // 知识库服务按需惰性索引：apply 只记录根目录，不读盘、不启动定时器。
  const kb = createKnowledgeSurface(selfPluginRoot())
  // skills 是可选宿主服务：子 fiber 延迟挂载，缺席时知识库工具与守护照常工作。
  attachOptionalService(ctx, 'skills', (source) => attachRuntimeSkills(ctx, source, (name) => guard.noteRegistered(name)))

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
  // profile stay isolated: each partition has its own directory, and the
  // profile-level index only holds references. v0.20.3（TD-6）：apply 只写
  // **本分区的引用文件**（无共享读改写，强杀也不会丢别人的条目）；
  // 共享镜像由 boot 的锁内提交补齐，读取端合成两者。
  const { partition } = registerPartition(readPartitionIndex(profile.dir), workspace)
  writePartitionRef(profile.dir, partition)
  // 分区索引根目录的失效锁/claim/临时文件清理（cycle-34）。放在 apply 的同步
  // 段：即便后续 boot 编排还没跑到 commitPartitionIndex（或失败降级），
  // 也不让上一轮崩溃残留长期留在用户 profile 里。失败只忽略，绝不拖垮启动。
  try {
    cleanStaleLocks(join(profile.dir, '.recency-guard'))
  } catch {
    /* best effort */
  }

  // 启动记录必须在**任何 effect / await 之前**完成（v0.20.2 顺序收紧）：
  // 它要读上一轮的崩溃哨兵，而 boot 编排的 `runBootOrchestration` 一旦获得
  // 调度就会 `clearSentinel`。此前它排在 boot effect 之后，靠「store.init
  // 恰好先 await」才没丢哨兵 —— 这是时序巧合，不是契约。
  //
  // 但它已不在 `boot()` 的「绝不外抛」保护圈内：读盘/装守护行的任何异常
  // 都必须在这里就地降级，否则守护自己会把宿主 apply 拖死。
  try {
    guard.recordStartupSync()
  } catch (error) {
    try {
      ctx.logger?.warn?.(`[recency-guard] 启动记录失败（宿主继续启动）：${error instanceof Error ? error.message : String(error)}`)
    } catch {
      /* 日志通道失败也不能抛出 */
    }
  }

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

  // 启动记录已在上方（任何 effect 之前）同步完成；此处不再重复调用。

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

  // 退出哨兵已在 Guard 构造后、任何 effect/await 之前安装。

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
    kb,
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
  const names = ['tools', 'pluginManager', 'profileContext', 'webServer', 'configEditor', 'skills']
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

class Guard extends LifecycleActions {
}
// 自描述/版本事实族（safeJson/safeVersion/optionalRequire/readSelfPackage/
// readHostVersion）已拆到 self-describe.ts —— 复杂度预算按文件计分，
// 旁路事实不该挤占崩溃恢复主线的预算（cycle-5）。

