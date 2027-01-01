/**
 * 能力清单数据（CAPABILITY_SPECS）—— 从 capability-specs.ts 按职责拆出（cycle-34）。
 *
 * 本文件只声明「有哪些能力、谁生产、谁消费」；图构造、契约校验与阶段分组
 * 留在 capability-specs.ts。能力 id 命名：guard.<域>.<名>，域取
 * observe / decide / recover / present / govern / tool。
 */

import type { CapabilityRecord } from './capability.ts'
import { KNOWLEDGE_CAPABILITY_SPECS } from './capability-specs-knowledge.ts'

/** 能力清单。 */
export const CAPABILITY_SPECS: readonly CapabilityRecord[] = [
  // ---------- 观察面 ----------
  {
    id: 'guard.observe.journal',
    title: '安装更新日志',
    summary: '记录插件安装与更新的时间线',
    produces: 'journal',
    carrier: 'file',
    consumes: [],
    consumedBy: [
      'guard.observe.metrics',
      'guard.present.panel',
      'guard.tool.history',
      'guard.recover.evidence',
      'guard.decide.suspects',
      'guard.govern.archive',
      // 凭证派生要读 journal 尾部（同一份事实变化 ⇒ 同一枚 revision）。
      'guard.govern.revision',
    ],
    stage: 'monitoring',
    exposed: false,
    hostServices: ['pluginManager', 'profileContext'],
  },
  {
    id: 'guard.observe.crash',
    title: '崩溃检测',
    summary: '以退出码判定上次运行是否异常结束',
    produces: 'crash',
    carrier: 'event',
    consumes: [],
    consumedBy: ['guard.decide.suspects', 'guard.observe.metrics', 'guard.observe.lifecycle'],
    stage: 'crashed',
    exposed: false,
  },
  {
    id: 'guard.observe.state',
    title: '生命周期状态',
    summary: '守护所处的阶段与合法迁移历史',
    produces: 'state',
    carrier: 'remote',
    consumes: [],
    consumedBy: [
      'guard.present.panel',
      'guard.present.graph',
      'guard.observe.lifecycle',
      'guard.govern.reset',
      'guard.govern.isolation',
      'guard.govern.archive',
      'guard.tool.status',
      // 凭证的两个输入之一（crashSeq / stabilized / restored 都在 state 里）。
      'guard.govern.revision',
    ],
    stage: 'monitoring',
    exposed: false,
  },
  {
    id: 'guard.observe.lifecycle',
    title: '生命周期步骤流',
    summary: '每个阶段/步骤的进入、退出、耗时与失败原因',
    produces: 'state',
    carrier: 'remote',
    consumes: ['guard.observe.state', 'guard.observe.crash', 'guard.observe.metrics'],
    consumedBy: ['guard.present.panel', 'guard.present.graph'],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency-guard.lifecycle',
  },
  {
    id: 'guard.observe.config',
    title: '配置快照读取',
    summary: '从 configEditor 读出插件当前生效的配置，供关闭前备份',
    produces: 'backup',
    carrier: 'file',
    consumes: [],
    consumedBy: ['guard.recover.evidence', 'guard.tool.backups'],
    stage: 'monitoring',
    exposed: false,
    hostServices: ['configEditor'],
  },
  {
    id: 'guard.observe.metrics',
    title: '量化指标',
    summary: '崩溃率、恢复耗时、检出率与隔离纯度',
    produces: 'metric',
    carrier: 'remote',
    consumes: ['guard.observe.crash', 'guard.observe.journal', 'guard.govern.isolation'],
    consumedBy: ['guard.present.panel', 'guard.present.graph', 'guard.tool.status', 'guard.observe.lifecycle'],
    stage: 'monitoring',
    exposed: false,
  },
  {
    /**
     * v0.19：产物新鲜度。
     *
     * 为什么是一条独立能力：它回答的是「**我跑的到底是哪份代码**」——
     * 一条与守护判定无关、但决定「用户看到的行为对不对」的事实。
     * `link:`/`file:` 安装下改了 `src/**` 但忘了重建时，它照常工作、
     * 照常出数，只是行为是旧的 —— 没有这条事实，那种状态**不可见**。
     *
     * 三态是这条能力的核心：`true` = 确认过期；`false` = 确认不旧；
     * `null` = **无法判定**（发布态无 `src/` 可比）。
     */
    id: 'guard.observe.freshness',
    title: '产物新鲜度',
    summary: '构建指纹与源码/产物漂移（一致 / 已过期 / 无法判定）',
    produces: 'metric',
    carrier: 'remote',
    consumes: [],
    consumedBy: ['guard.present.panel', 'guard.govern.reload'],
    stage: 'monitoring',
    exposed: false,
  },

  // ---------- 决策面 ----------
  {
    id: 'guard.decide.suspects',
    title: '嫌疑排序',
    summary: '按最近更新与实验性标记给插件排风险',
    produces: 'decision',
    carrier: 'file',
    consumes: ['guard.observe.crash', 'guard.observe.journal'],
    consumedBy: [
      'guard.recover.apply',
      'guard.recover.manual',
      'guard.present.graph',
      'guard.present.panel',
      'guard.tool.status',
      'guard.decide.risk',
      // 决策文件的 disable 名单是凭证的输入（拦截真值变了 ⇒ 凭证必须变）。
      'guard.govern.revision',
    ],
    stage: 'deciding',
    exposed: false,
    hostServices: ['pluginManager', 'profileContext'],
  },
  {
    id: 'guard.decide.risk',
    title: '风险评分',
    summary: '把变更时间、命名与历史折成可比较的风险分',
    produces: 'metric',
    carrier: 'remote',
    consumes: ['guard.decide.suspects'],
    consumedBy: ['guard.present.panel', 'guard.present.graph'],
    stage: 'deciding',
    exposed: false,
  },

  // ---------- 恢复面 ----------
  {
    id: 'guard.recover.apply',
    title: '自动关闭嫌疑插件',
    summary: '按崩溃次数递增关闭最近更新的插件',
    produces: 'decision',
    carrier: 'event',
    consumes: ['guard.decide.suspects'],
    consumedBy: ['guard.recover.evidence'],
    stage: 'deciding',
    exposed: false,
    hostServices: ['pluginManager'],
  },
  {
    id: 'guard.recover.evidence',
    title: '配置备份与证据链',
    summary: '关闭前备份配置并保留完整恢复证据',
    produces: 'backup',
    carrier: 'file',
    consumes: ['guard.recover.apply', 'guard.observe.config', 'guard.observe.journal'],
    consumedBy: ['guard.recover.restore', 'guard.recover.reenable', 'guard.tool.backups'],
    stage: 'stabilizing',
    exposed: false,
    hostServices: ['configEditor'],
  },
  {
    id: 'guard.recover.restore',
    title: '恢复被关闭的配置',
    summary: '稳定后重新启用非首要嫌疑插件',
    produces: 'state',
    carrier: 'tool',
    consumes: ['guard.recover.evidence', 'guard.govern.revision'],
    // 方向铁律（CLAUDE.md）：consumes = 我消费谁；consumedBy = 谁消费我。
    // 管理面板会展示并触发 restore，所以「我」被面板消费 —— 这条必须写在
    // consumedBy 上。清单原文两侧都要写全：buildCapabilityGraph 会补镜像，
    // 而契约测试刻意核对**原文**，正是为了让这种单向声明无处可藏。
    consumedBy: ['guard.present.panel'],
    stage: 'recovered',
    exposed: true,
    exposedAs: 'recency_guard',
    // v0.11：restore 同时作为**动作路由**暴露（/action/restore），面板的
    // 「恢复非嫌疑插件」按钮走这条路由 —— 名称必须声明，契约测试双向核对。
    exposedAlsoAs: ['recency-guard.restore'],
    exposedActions: ['restore'],
    hostServices: ['tools', 'pluginManager'],
  },
  {
    id: 'guard.recover.reenable',
    title: '手动重新启用插件',
    summary: '把某个插件重新打开，并报告是否存在配置备份',
    produces: 'state',
    carrier: 'tool',
    consumes: ['guard.recover.evidence', 'guard.govern.revision'],
    consumedBy: [],
    stage: 'recovered',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedAlsoAs: ['recency-guard.reenable'],
    exposedActions: ['reenable'],
    hostServices: ['tools', 'pluginManager'],
  },
  {
    id: 'guard.recover.manual',
    title: '手动恢复触发',
    summary: '立即按最近更新执行一次恢复关闭',
    produces: 'decision',
    carrier: 'tool',
    consumes: ['guard.decide.suspects', 'guard.govern.revision'],
    consumedBy: [],
    stage: 'deciding',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedAlsoAs: ['recency-guard.recover'],
    exposedActions: ['recover'],
    hostServices: ['tools', 'pluginManager'],
  },

  // ---------- 治理面 ----------
  {
    id: 'guard.govern.archive',
    title: '归档与留档',
    summary: '把当前产物搬走并留下清单（先读后搬），供对照与举他',
    produces: 'archive',
    carrier: 'file',
    consumes: ['guard.observe.state', 'guard.observe.journal'],
    consumedBy: ['guard.govern.reset', 'guard.present.panel'],
    stage: 'recovered',
    exposed: true,
    exposedAs: 'recency-guard.archives',
    exposedAlsoAs: ['recency_guard'],
    exposedActions: ['archives'],
    hostServices: ['tools'],
  },
  {
    id: 'guard.govern.reset',
    title: '归档重置',
    summary: '归档产物后按最新事实重跑自举（不继承旧结论）',
    produces: 'state',
    carrier: 'tool',
    consumes: ['guard.govern.archive', 'guard.observe.state', 'guard.govern.revision'],
    consumedBy: [],
    stage: 'recovered',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedAlsoAs: ['recency-guard.reset'],
    exposedActions: ['archive'],
    hostServices: ['tools'],
  },
  {
    id: 'guard.govern.isolation',
    title: '项目隔离',
    summary: '多工作区并存时状态与决策互不串扰',
    produces: 'state',
    carrier: 'remote',
    consumes: ['guard.observe.state'],
    consumedBy: ['guard.present.panel', 'guard.observe.metrics'],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency-guard.isolation',
    hostServices: ['webServer', 'profileContext'],
  },
  {
    /**
     * v0.20.0：热重载本插件。
     *
     * 为什么是一条独立能力：它的**判据与消费方都独立** —— 判据回答
     * 「运行实例 ⇄ 当前 dist」（guard.observe.freshness 只回答产物侧），
     * 消费方是「宿主 hmr 服务」（probeHmr 可选探测，绝不硬 inject）。
     * 三态语义（scheduled/refused/unavailable）是诚实降级的全部形态；
     * headless 下 unavailable + 零写入，绝不假装重载成功。
     */
    id: 'guard.govern.reload',
    title: '热重载本插件',
    summary: '请求宿主重载本插件以加载新构建（in-flight 先落盘 + hmr 可选探测）',
    produces: 'state',
    carrier: 'tool',
    consumes: ['guard.observe.freshness', 'guard.govern.revision'],
    // v0.20.1：`status.reload` 与面板共用 reloadView()，命令窗口确实消费
    // 这条能力的投影；此前 consumedBy 为空，图上报「无人消费」是假缺口。
    consumedBy: ['guard.tool.status'],
    stage: 'recovered',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedAlsoAs: ['recency-guard.reload'],
    exposedActions: ['reload'],
    hostServices: ['tools', 'webServer'],
  },
  {
    id: 'guard.govern.revision',
    title: '乐观并发凭证',
    summary: '从写状态派生 revision；动作携带过期凭证时被 409 拦下，不执行',
    // produces 'state'：revision 不是新事实，而是 state + decision + journal 尾部
    // 的**投影**（哈希）。把它登记成独立事实种类会让「谁生产了状态」这个问题
    // 出现两个答案，契约层的过度生产判定也就失去意义。
    produces: 'state',
    carrier: 'remote',
    // 内部能力（exposed:false）：它没有自己的 HTTP 面 —— 凭证随面板快照下发，
    // 核对发生在**别人的**动作路由里。因此它靠消费关系表达，而不是靠暴露名。
    consumes: ['guard.observe.state', 'guard.observe.journal', 'guard.decide.suspects'],
    consumedBy: [
      'guard.present.panel',
      'guard.recover.restore',
      'guard.recover.reenable',
      'guard.recover.manual',
      'guard.govern.reset',
      // v0.20.0：reload 是**运维动作**，不核对分区快照的 revision（它的对象
      // 是插件自身而非分区状态），但它**读** revision 判据（实例 ⇄ dist），
      // 因此在数据流上消费本能力 —— 消费 ≠ 要带凭证，方向声明如实写。
      'guard.govern.reload',
    ],
    stage: 'monitoring',
    exposed: false,
  },

  // ---------- 展示面 ----------
  {
    id: 'guard.present.panel',
    title: '管理面板',
    summary: '状态、指标、排名与图谱的统一视图',
    produces: 'graph',
    carrier: 'remote',
    consumes: [
      'guard.observe.metrics',
      'guard.observe.state',
      'guard.observe.lifecycle',
      'guard.observe.journal',
      // 产物新鲜度在诊断卡上屏（v0.19）：「我跑的到底是哪份代码」。
      'guard.observe.freshness',
      'guard.decide.suspects',
      'guard.decide.risk',
      'guard.recover.restore',
      'guard.govern.archive',
      'guard.govern.isolation',
      // 面板显示 revision 并在动作请求里回传它 —— 凭证的消费方之一。
      'guard.govern.revision',
    ],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency-guard.panel',
    hostServices: ['webServer', 'profileContext'],
  },
  {
    /**
     * v0.19：命令窗口卡片。
     *
     * 为什么单列一条能力（而不是并进 `guard.present.panel`）：
     * 它的**消费方与生产方都不同** —— 消费的是 host 侧的
     * `presentationMeta`（工具输出投影），生产的是**命令窗口**这个渲染面，
     * 而管理面板消费的是 HTTP 快照。两者走的是完全不同的通道：
     * 面板走 `/recency-guard/api/*`，卡片走 `tool.call.toolview` keyed slot。
     *
     * 关键事实：**内置 Web Client 不消费 `presentCall`/`presentResult`** ——
     * 那两条钩子只服务于有能力的 UI。因此没有这条能力，工具调用在命令窗口
     * 退化成 generic 行（且不报错）。这条能力登记的就是那个修复面。
     */
    id: 'guard.present.toolview',
    title: '命令窗口卡片',
    summary: '工具调用在命令窗口里的标题、状态、事实与明细折叠',
    produces: 'graph',
    carrier: 'remote',
    consumes: ['guard.tool.status'],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    // 对外名称 = keyed slot 的 key（宿主按工具名查表）。
    exposedAs: 'recency_guard',
    // 卡片注册的席位名（客户端 bundle 的第三种注册面；宿主的 tool/route
    // 注册表看不到它，故放 clientExposedAs，不参与宿主双向比对）。
    clientExposedAs: ['tool.call.toolview'],
  },
  {
    id: 'guard.present.graph',
    title: '可交互图谱',
    summary: '能力生产消费关系与生命周期流动的可视化',
    produces: 'graph',
    carrier: 'remote',
    consumes: [
      'guard.observe.metrics',
      'guard.observe.state',
      'guard.observe.lifecycle',
      'guard.decide.risk',
      'guard.decide.suspects',
    ],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency-guard.graph',
    hostServices: ['webServer'],
  },

  // ---------- 工具面 ----------
  {
    id: 'guard.tool.status',
    title: '守护状态查询',
    summary: '查询崩溃状态、嫌疑排名与自动关闭记录',
    produces: 'metric',
    carrier: 'tool',
    consumes: ['guard.observe.metrics', 'guard.observe.state', 'guard.decide.suspects', 'guard.govern.reload'],
    // v0.19：命令窗口卡片消费本工具的展示投影（presentationMeta 的 facts/sections）。
    // 卡片不重新解析正文 —— 它转述的就是这里产出的规范值。
    consumedBy: ['guard.present.toolview'],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedActions: ['status'],
    hostServices: ['tools'],
  },
  {
    id: 'guard.tool.history',
    title: '事件时间线查询',
    summary: '按时间顺序读安装/更新/崩溃/恢复事件',
    produces: 'journal',
    carrier: 'tool',
    consumes: ['guard.observe.journal'],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedActions: ['history'],
    hostServices: ['tools'],
  },
  {
    id: 'guard.tool.backups',
    title: '配置备份清单',
    summary: '列出关闭前留下的配置备份',
    produces: 'backup',
    carrier: 'tool',
    consumes: ['guard.observe.config', 'guard.recover.evidence'],
    consumedBy: [],
    stage: 'stabilizing',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedActions: ['backups'],
    hostServices: ['tools'],
  },
  // ---------- 知识库与运行时技能（cycle-35） ----------
  ...KNOWLEDGE_CAPABILITY_SPECS,
]

/**
 * 构建能力图。
 *
 * 连线由清单的 `consumes` 声明驱动：`connect(consumer, upstream)` 的语义是
 * 「consumer 消费 upstream 的产出」，与清单的方向一致。`connect` 会**双向**
 * 登记（consumes 与 consumedBy），因此关系不会只在一侧存在。
 *
 * 注意：这里补镜像只保证**索引自洽**，不赦免清单写错方向 —— 契约测试另外
 * 逐条核对 `consumedBy` 在对方的 `consumes` 里（镜像补齐前就核对）。
 */
