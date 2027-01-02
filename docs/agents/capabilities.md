# 能力清单与双向比对口径（v0.25.0）

> 本文回答三个问题：**这个插件对外承诺了哪些能力**、**每条能力在注册面/生产面/消费面的落点**、
> **"清单没漏、注册没虚"这件事由谁证明**。
>
> 事实基座纪律：本文的能力 id、对外名称、代码路径全部来自
> [`capability-specs.ts`](../../src/host/capability/capability-specs.ts)、
> [`capability.ts`](../../src/host/capability/capability.ts)、
> [`routes.ts`](../../src/host/surface/routes.ts) 与
> [`tool-registration.ts`](../../src/host/surface/tool-registration.ts)；
> 任何一条都能在这些文件里逐字 grep 到。

## 1. 三层关系（Definition / Provider / Consumer）

| 层 | 在哪里 | 是什么 |
| --- | --- | --- |
| Definition | `src/shared/graph-contract.ts` + `capability.ts` 的 `CapabilityRecord` | 能力 / 事实 / 载体的词汇与类型 |
| Provider | 注册处：`TOOL_SURFACE`（工具）、`ROUTE_SURFACE`（路由）、`client/index.ts`（面板席位） | 真正"把名字交给宿主"的地方 |
| Consumer | 工具 action 分派、面板轮询、图谱渲染、CLI 只读/可写 | 读事实并呈现 / 行动的地方 |

**能力的真相在 Provider 的注册处，不在清单里。** 清单只是投影——它让"有哪些能力"这个问题
可以被测试回答，而不是靠人读 60 个文件。

### 1.1 实现模块 ≠ 能力（v0.16 口径）

v0.16 新增的 `conflict-declarations.ts` / `conflict-findings.ts` / `conflict-metadata.ts` /
`quarantine-plan.ts` / `crash-decision.ts` / `boot-orchestration.ts` / `state-reconcile.ts` /
`lock-hygiene.ts` 是**既有能力的实现拆分**，不是新能力 id：

- `conflict-*` 与 `crash-decision` 喂给 `guard.decide.suspects` / `guard.recover.apply`；
- `quarantine-plan` 是 `guard.recover.apply` / `guard.recover.manual` 的计划器；
- `boot-orchestration` 是启动编排（`guard.observe.crash` / `guard.observe.state` 的消费者）；
- `state-reconcile` 是崩溃状态补账（决策文件为真相，`guard.observe.state` 的写后修复）；
- `lock-hygiene` 属于 `guard.observe.state` 的写安全；
- `schema-version` / `journal-io` 是 `guard.observe.state` 的数据文件版本判据与 journal 文本层；
- `preventive-view` 是 `guard.observe.metrics` 的生产消费者（RQ3 闭环：只预警不行动字段进
  `PanelSnapshot` / `status` / 面板）；`preventive` 自身仍不是能力 id —— 能力清单按**对外名称/action/路由**
  比对，数据字段的新增不改变能力条数。

### 1.2 v0.19 / v0.20 新增能力（cycle-17、v0.20）

本轮**新增了 2 条能力 id**（此前连续几轮都是「只拆实现、不加 id」）：

| id | 为什么不是「实现拆分」 |
| --- | --- |
| `guard.present.toolview` | 它有**独立的对外名称**（`recency_guard` 作 keyed slot 的 key）与**独立的消费方**（命令窗口的终端卡）。面板消费 HTTP 快照，卡片消费 host 侧的 `presentationMeta` —— 两条完全不同的通道，各算一条能力 |
| `guard.observe.freshness` | 它回答的是「**我跑的到底是哪份代码**」—— 与守护判定无关，但决定「用户看到的行为对不对」。没有它，`link:`/`file:` 安装下改了源码没重建那种状态**不可见** |
| `guard.govern.reload`（v0.20） | 它的**判据与消费方都独立**：判据回答「运行实例 ⇄ 当前 dist」（freshness 只回答产物侧），消费方是宿主 hmr 服务（可选探测，绝不硬 inject）。三态诚实降级：headless 下 `unavailable` + 零写入 |

因此 `CAPABILITY_SPECS.length` 为 **25**，注册面是
10 路由 + 1 工具名（9 action）+ 2 面板席位 —— 双向比对口径不变，契约测试
`tests/contract/capability.test.ts` 仍以「注册 ⊃ 清单 / 清单 ⊃ 注册」两侧核对。
**只有当对外名称 / action / 路由 / `hostServices` 变化时，才需要新增或改能力 id。**

### 1.3 v0.24 知识库与运行时技能新增能力（cycle-35）

| id | 为什么不是「实现拆分」 |
| --- | --- |
| `guard.observe.knowledge` | 惰性扫描 `kb/*.md` 并建立中文 BM25 索引（知识事实的生产者） |
| `guard.tool.kb-search` | 独立工具 action `kb-search`，消费知识索引并返回带行号片段 |
| `guard.tool.kb-read` | 独立工具 action `kb-read`，按白名单安全读取知识文件行窗口 |
| `guard.present.skills` | 独立宿主服务暴露面 `skills`：注册 `recency-guard-architecture` / `recency-guard-ops`，服务缺席降级 |

因此 `CAPABILITY_SPECS.length` 为 **29**；工具 action 为 **11** 个；新增技能注册面 2 个名称（`SKILL_SURFACE.names`）。

## 2. 对外暴露面（三个注册真值）

### 2.1 工具：`recency_guard`（1 个注册名，11 个 action）

注册真值：[`TOOL_SURFACE`](../../src/host/capability/capability.ts) →
[`registerGuardTool`](../../src/host/surface/tool-registration.ts)。

| action | 承载能力 |
| --- | --- |
| `status` | `guard.tool.status` |
| `history` | `guard.tool.history` |
| `recover` | `guard.recover.manual` |
| `restore` | `guard.recover.restore` |
| `reenable` | `guard.recover.reenable` |
| `backups` | `guard.tool.backups` |
| `archive` | `guard.govern.reset` |
| `archives` | `guard.govern.archive` |
| `reload` | `guard.govern.reload` |
| `kb-search` | `guard.tool.kb-search`（v0.24） |
| `kb-read` | `guard.tool.kb-read`（v0.24） |

### 2.2 运行时技能（2 个名称，宿主可选 `skills` 服务）

注册真值：[`SKILL_SURFACE`](../../src/host/capability/capability.ts) + [`kb-skills.ts`](../../src/host/knowledge/kb-skills.ts) + `skills/*.md`。
宿主有 `skills` 服务时通过 `ctx.inject` 子 fiber 注册并用 `ctx.effect` 绑定生命周期；服务缺席时零注册、只写降级日志。

| 技能名 | 用途 | 文件 |
| --- | --- | --- |
| `recency-guard-architecture` | 源码修改、架构评审、契约与验证链导航 | [`skills/recency-guard-architecture.md`](../../skills/recency-guard-architecture.md) |
| `recency-guard-ops` | 状态检查、恢复动作、安装审批与排障 | [`skills/recency-guard-ops.md`](../../skills/recency-guard-ops.md) |

### 2.3 路由：前缀 `/recency-guard/api`（10 条，读 5 + 写 5）

注册真值：[`ROUTE_SURFACE` / `ROUTE_PATHS`](../../src/host/surface/routes.ts)。
路径是**字面量**，契约测试逐字核对；读路由只接受 GET、动作路由只接受 POST（非允许方法
405 + `allow` 头，实现见 `surface/route-method.ts`），动作路由过期凭证返回 409 且不执行。

| 方法 | 路径 | 对外名 | 承载能力 |
| --- | --- | --- | --- |
| GET | `/recency-guard/api/snapshot` | `recency-guard.panel` | `guard.present.panel` |
| GET | `/recency-guard/api/graph` | `recency-guard.graph` | `guard.present.graph` |
| GET | `/recency-guard/api/isolation` | `recency-guard.isolation` | `guard.govern.isolation` |
| GET | `/recency-guard/api/lifecycle` | `recency-guard.lifecycle` | `guard.observe.lifecycle` |
| GET | `/recency-guard/api/archives` | `recency-guard.archives` | `guard.govern.archive` |
| POST | `/recency-guard/api/action/archive` | `recency-guard.reset` | `guard.govern.reset` |
| POST | `/recency-guard/api/action/reenable` | `recency-guard.reenable` | `guard.recover.reenable` |
| POST | `/recency-guard/api/action/restore` | `recency-guard.restore` | `guard.recover.restore` |
| POST | `/recency-guard/api/action/recover` | `recency-guard.recover` | `guard.recover.manual` |
| POST | `/recency-guard/api/action/reload` | `recency-guard.reload` | `guard.govern.reload` |

### 2.4 面板席位（2 个，客户端注册）

注册真值：[`client/index.ts`](../../src/client/index.ts) 的 `PANEL_ID = 'recency-guard'`：

| 席位 | 形态 | id / key |
| --- | --- | --- |
| `main` | keyed（中央面板） | `recency-guard` |
| `sidebar.panellist` | list（侧栏图标） | `recency-guard` |

两者 id 必须一致，侧栏据此把图标与中央面板对应起来；不一致的症状是"点了图标没反应"。

## 3. 29 条能力：生产 → 消费

字段方向（写反过一次，已在 `capability.ts` 用命名钉死）：

- `consumes` = **我消费谁**（我读它的产出）；
- `consumedBy` = **谁消费我**（它读我的产出）。

| 能力 id | 生产 | 消费 | 对外名 | 代码 | 测试 |
| --- | --- | --- | --- | --- | --- |
| `guard.observe.journal` | journal | 指标 / 面板 / history / 决策 / 归档 / revision | — | [`store.ts`](../../src/host/data/store.ts) | [`core.test.ts`](../../tests/unit/core.test.ts) |
| `guard.observe.crash` | crash | 决策 / 指标 / 生命周期 | — | [`sentinel.ts`](../../src/host/guard/sentinel.ts)、[`abnormal-boot.ts`](../../src/host/guard/abnormal-boot.ts) | [`fault-injection.test.ts`](../../tests/fault-injection/fault-injection.test.ts) |
| `guard.observe.state` | state | 面板 / 图谱 / 生命周期 / 重置 / 隔离 / 归档 / status / revision | — | [`store.ts`](../../src/host/data/store.ts)、[`state-reconcile.ts`](../../src/host/guard/state-reconcile.ts)、[`boot-orchestration.ts`](../../src/host/guard/boot-orchestration.ts)、[`schema-version.ts`](../../src/host/data/schema-version.ts)、[`journal-io.ts`](../../src/host/data/journal-io.ts) | [`state-reconcile.test.ts`](../../tests/unit/state-reconcile.test.ts)、[`pure-projections.test.ts`](../../tests/unit/pure-projections.test.ts)、[`journal-append-race.test.ts`](../../tests/unit/journal-append-race.test.ts)、[`boot-crashseq-race.test.ts`](../../tests/unit/boot-crashseq-race.test.ts) |
| `guard.observe.lifecycle` | state | 面板 / 图谱 | `recency-guard.lifecycle` | [`lifecycle.ts`](../../src/host/core/lifecycle.ts) | [`lifecycle-steps.test.ts`](../../tests/unit/lifecycle-steps.test.ts) |
| `guard.observe.config` | backup | 证据链 / backups | — | [`store.ts`](../../src/host/data/store.ts) | [`versioned-backup.test.ts`](../../tests/unit/versioned-backup.test.ts) |
| `guard.observe.metrics` | metric | 面板 / 图谱 / status / 生命周期 | — | [`observability.ts`](../../src/host/observe/observability.ts)、[`preventive.ts`](../../src/host/observe/preventive.ts)、[`preventive-view.ts`](../../src/host/surface/preventive-view.ts) | [`observability-math.test.ts`](../../tests/unit/observability-math.test.ts)、[`preventive-wiring.test.ts`](../../tests/unit/preventive-wiring.test.ts) |
| `guard.observe.freshness` | metric | 面板（诊断卡「产物新鲜度」行）/ **reload**（v0.20：stale 判据的产物侧输入） | — | [`build-freshness.ts`](../../src/host/core/build-freshness.ts)（构建指纹 + mtime 漂移，三态判定）、[`snapshot.ts`](../../src/host/surface/snapshot.ts)（投影） | [`build-freshness.test.ts`](../../tests/unit/build-freshness.test.ts) |
| `guard.decide.suspects` | decision | 恢复 / 手动恢复 / 图谱 / 面板 / status / 风险 / revision | — | [`recency.ts`](../../src/host/risk/recency.ts)、[`conflict-declarations.ts`](../../src/host/guard/conflict-declarations.ts)、[`conflict-findings.ts`](../../src/host/guard/conflict-findings.ts)、[`crash-decision.ts`](../../src/host/guard/crash-decision.ts) | [`decision-evidence.test.ts`](../../tests/unit/decision-evidence.test.ts)、[`conflict-findings.test.ts`](../../tests/unit/conflict-findings.test.ts)、[`deterministic-evidence.test.ts`](../../tests/unit/deterministic-evidence.test.ts) |
| `guard.decide.risk` | metric | 面板 / 图谱 | — | [`risk-bayes.ts`](../../src/host/risk/risk-bayes.ts)、[`risk-calibration.ts`](../../src/host/risk/risk-calibration.ts) | [`risk-bayes.test.ts`](../../tests/unit/risk-bayes.test.ts) |
| `guard.recover.apply` | decision | 证据链 | — | [`crash-decision.ts`](../../src/host/guard/crash-decision.ts)、[`quarantine-plan.ts`](../../src/host/guard/quarantine-plan.ts)、[`decision.ts`](../../src/host/guard/decision.ts)、[`guarded-rows.ts`](../../src/host/guard/guarded-rows.ts) | [`quarantine-plan.test.ts`](../../tests/unit/quarantine-plan.test.ts)、[`crash-decision.test.ts`](../../tests/unit/crash-decision.test.ts)、[`patch-safety.test.ts`](../../tests/unit/patch-safety.test.ts) |
| `guard.recover.evidence` | backup | 恢复 / 重启用 / backups | — | [`recovery-actions.ts`](../../src/host/guard/recovery-actions.ts) | [`versioned-backup.test.ts`](../../tests/unit/versioned-backup.test.ts) |
| `guard.recover.restore` | state | 面板 | `recency_guard` / `recency-guard.restore` | [`recovery-actions.ts`](../../src/host/guard/recovery-actions.ts) | [`core.test.ts`](../../tests/unit/core.test.ts) |
| `guard.recover.reenable` | state | — | `recency_guard` / `recency-guard.reenable` | [`recovery-actions.ts`](../../src/host/guard/recovery-actions.ts) | [`core.test.ts`](../../tests/unit/core.test.ts) |
| `guard.recover.manual` | decision | — | `recency_guard` / `recency-guard.recover` | [`crash-decision.ts`](../../src/host/guard/crash-decision.ts)、[`quarantine-plan.ts`](../../src/host/guard/quarantine-plan.ts)、[`recovery-actions.ts`](../../src/host/guard/recovery-actions.ts) | [`crash-decision.test.ts`](../../tests/unit/crash-decision.test.ts)、[`tool.test.ts`](../../tests/host/tool.test.ts) |
| `guard.govern.archive` | archive | 重置 / 面板 | `recency-guard.archives` / `recency_guard` | [`archive.ts`](../../src/host/data/archive.ts) | [`core.test.ts`](../../tests/unit/core.test.ts) |
| `guard.govern.reset` | state | — | `recency_guard` / `recency-guard.reset` | [`archive.ts`](../../src/host/data/archive.ts) | [`core.test.ts`](../../tests/unit/core.test.ts) |
| `guard.govern.isolation` | state | 面板 / 指标 | `recency-guard.isolation` | [`isolation.ts`](../../src/host/core/isolation.ts) | [`isolation-journey.test.ts`](../../tests/host/isolation-journey.test.ts) |
| `guard.govern.reload`（v0.20） | state | — | `recency_guard` / `recency-guard.reload` | [`reload-self.ts`](../../src/host/core/reload-self.ts)（三铁律编排）、[`reload-history.ts`](../../src/host/core/reload-history.ts)（跨实例握手史账）、[`routes.ts`](../../src/host/surface/routes.ts)（`/action/reload`）、[`tool-dispatch.ts`](../../src/host/surface/tool-dispatch.ts)（`reload` action） | [`reload-self.test.ts`](../../tests/unit/reload-self.test.ts)、[`routes.test.ts`](../../tests/host/routes.test.ts) |
| `guard.govern.revision` | state | 面板 / restore / reenable / recover / reset / **reload**（v0.20：reload 读 revision 判据「实例 ⇄ dist」；消费 ≠ 带凭证——它的对象是插件自身，不走 409） | —（随快照下发） | [`change-guard.ts`](../../src/host/core/change-guard.ts)、[`store.ts`](../../src/host/data/store.ts)（加锁读） | [`change-guard.test.ts`](../../tests/unit/change-guard.test.ts)、[`decision-concurrency.test.ts`](../../tests/unit/decision-concurrency.test.ts) |
| `guard.present.panel` | graph | — | `recency-guard.panel` | [`GuardPanel.tsx`](../../src/client/panel/GuardPanel.tsx)、[`snapshot-view.ts`](../../src/client/panel/snapshot-view.ts)、[`poll-adaptive.ts`](../../src/client/panel/poll-adaptive.ts)、[`PanelShell.tsx`](../../src/client/panel/PanelShell.tsx) | [`panel-v014.test.ts`](../../tests/client/panel-v014.test.ts)、[`panel-null-snapshot.test.ts`](../../tests/client/panel-null-snapshot.test.ts)、[`poll-adaptive.test.ts`](../../tests/client/poll-adaptive.test.ts) |
| `guard.present.toolview` | graph | `guard.tool.status` | `recency_guard`（keyed slot `tool.call.toolview`） | [`ToolViewIntegration.ts`](../../src/client/toolview/ToolViewIntegration.ts)（席位注册 + 幂等守卫 + getter 计数）、[`GuardToolCard.tsx`](../../src/client/toolview/GuardToolCard.tsx)（终端卡 + CSS 唯一真源）、[`toolview-model.ts`](../../src/client/toolview/toolview-model.ts)（零 React 依赖的防御式抽取层） | [`toolview-model.test.ts`](../../tests/client/toolview-model.test.ts)、[`toolview-contract.test.ts`](../../tests/contract/toolview-contract.test.ts) |
| `guard.present.graph` | graph | — | `recency-guard.graph` | [`GuardGraph.tsx`](../../src/client/graph/GuardGraph.tsx)、[`graph-interaction.ts`](../../src/client/graph/graph-interaction.ts)、[`graph-layout.ts`](../../src/client/graph/graph-layout.ts)、[`graph-palette.ts`](../../src/client/graph/graph-palette.ts) | [`graph-model.test.ts`](../../tests/client/graph-model.test.ts)、[`graph-keyboard.test.ts`](../../tests/client/graph-keyboard.test.ts)、[`graph-hover.test.ts`](../../tests/client/graph-hover.test.ts)、[`graph-drag.test.ts`](../../tests/client/graph-drag.test.ts) |
| `guard.tool.status` | metric | — | `recency_guard` | [`status-view.ts`](../../src/host/surface/status-view.ts)、[`tool-render.ts`](../../src/host/surface/tool-render.ts) | [`tool.test.ts`](../../tests/host/tool.test.ts)、[`unresolved-surfacing.test.ts`](../../tests/unit/unresolved-surfacing.test.ts) |
| `guard.tool.history` | journal | — | `recency_guard` | [`tool-dispatch.ts`](../../src/host/surface/tool-dispatch.ts) | [`tool.test.ts`](../../tests/host/tool.test.ts) |
| `guard.tool.backups` | backup | — | `recency_guard` | [`tool-dispatch.ts`](../../src/host/surface/tool-dispatch.ts) | [`versioned-backup.test.ts`](../../tests/unit/versioned-backup.test.ts) |
| `guard.observe.knowledge` | knowledge | 两个知识工具 + 技能注册 | — | [`kb-service.ts`](../../src/host/knowledge/kb-service.ts)、[`kb-search.ts`](../../src/host/knowledge/kb-search.ts)、[`kb-parse.ts`](../../src/host/knowledge/kb-parse.ts) | [`knowledge.test.ts`](../../tests/unit/knowledge.test.ts) |
| `guard.tool.kb-search` | knowledge | — | `recency_guard` / `kb-search` | [`kb-tool-actions.ts`](../../src/host/surface/kb-tool-actions.ts)、[`tool-render-kb.ts`](../../src/host/surface/tool-render-kb.ts) | [`knowledge-tool.test.ts`](../../tests/host/knowledge-tool.test.ts) |
| `guard.tool.kb-read` | knowledge | — | `recency_guard` / `kb-read` | [`kb-read.ts`](../../src/host/knowledge/kb-read.ts)、[`kb-tool-actions.ts`](../../src/host/surface/kb-tool-actions.ts) | [`knowledge-tool.test.ts`](../../tests/host/knowledge-tool.test.ts)、[`knowledge.test.ts`](../../tests/unit/knowledge.test.ts) |
| `guard.present.skills` | knowledge | 知识索引 | `recency-guard-architecture` / `recency-guard-ops` | [`kb-skills.ts`](../../src/host/knowledge/kb-skills.ts)、[`wire-knowledge.ts`](../../src/host/knowledge/wire-knowledge.ts) | [`knowledge.test.ts`](../../tests/contract/knowledge.test.ts) |

统计口径：截至本文件落盘，**29 条能力**（以 `CAPABILITY_SPECS.length` 为准，新增能力必须同步本表），
其中 **18 条对外暴露**（29 = 18 exposed + 11 内部）；**10 条路由 + 1 个工具名（11 个 action）+ 2 个运行时技能 + 2 个面板席位** 构成注册面。
`tool.call.toolview` 是**客户端 bundle** 注册的席位（`clientExposedAs`），宿主注册表看不到，
因此不参与宿主侧双向比对；它的存在由 `toolview-contract.test.ts` 单独证明。

## 4. 双向比对的四类判据

[`verifySurfaceAlignment`](../../src/host/capability/capability-specs.ts) 一次跑完两侧：

| 方向 | 判据 | 缺口 kind |
| --- | --- | --- |
| 清单 ⊃ 注册 | 声明暴露的能力必须至少有一个注册位点（工具名 / 路由名） | `unregistered-capability` |
| 注册 ⊃ 清单 | 注册面上的 tool action / 路由暴露名必须被某个能力声明 | `action-not-declared` / `undeclared-registration` |
| action 细化 | `exposedActions` 必须与 `TOOL_SURFACE.actions` 双向一致 | `action-not-registered` / `action-not-declared` |
| 宿主依赖 | `hostServices` 与真实 `inject` 面双向一致 | `host-service-not-injected` / `host-service-not-declared` |
| 技能面（v0.24） | 能力依赖 `skills` 服务时声明的技能名必须在 `SKILL_SURFACE`；技能面名称必须被能力声明 | `skill-not-registered` / `skill-not-declared` |

另有连通性分析 [`CapabilityGraph.analyze()`](../../src/host/capability/capability.ts)：

- 消费了不存在 / 不承认我的上游 ⇒ **消费断链**；
- 非暴露能力没有任何下游 ⇒ **过度生产**（产出无人读）；
- 既不生产也不消费 ⇒ **孤立能力**。

## 5. 新增能力时的检查单（五处缺一即缺口）

1. `capability-specs.ts` 加清单条目（id / produces / consumes / consumedBy / stage / hostServices）；
2. 注册处加位点：工具 action 进 `TOOL_SURFACE.actions`，路由进 `ROUTE_PATHS` + `ROUTE_SURFACE`；
3. `tests/contract/capability.test.ts` 跑通（双向比对，不允许只在清单里存在）；
4. 快照 / 工具输出字段有消费点（不允许"生产了但没人读"）；
5. 面板或命令窗口能看到它（否则用户视角等于不存在）。

## 6. 复核命令

```bash
npm test                                              # 106 项（Core 53 / Host 11 / Client 31 / Contract 11；以输出为准）
npx tsx tests/contract/capability.test.ts             # 只跑能力双向比对
npx tsx tests/contract/install-resilience.test.ts     # optional peer 不得静态 import
npx tsx tests/contract/panel-snapshot-nullability.test.ts  # 面板可空契约
npx tsx tests/unit/state-reconcile.test.ts             # 决策文件→state 补账
npx tsx tests/unit/journal-append-race.test.ts         # journal 真追加（不覆盖崩溃事件）
npx tsx tests/unit/preventive-wiring.test.ts           # RQ3 生产消费者 + 关闭链路零依赖
npx tsx tests/contract/width-parity.test.ts            # rescue/宿主宽度跨实现对拍
```

判据：全部 0 失败。契约门只通过、不会失败 = 没有门；每条门都有变异自证记录
（见 [`docs/agents/verification.md`](./verification.md) §1）。