# 技术债状态表（v0.25.0）

> 数据来源：`.cycles/tech-debt/` 七条 + v0.19 自查新增四条（TD-8 ~ TD-11）+ v0.20.1 自查新增六条（TD-12 ~ TD-17）+ v0.20.2 审计新增六条（TD-18 ~ TD-23）+ v0.20.3 审计新增八条（TD-24 ~ TD-31）+ cycle-27 审计新增四条（TD-32 ~ TD-35）+ cycle-28 审计新增五条（TD-36 ~ TD-40）+ cycle-29/30 审计新增七条（TD-41 ~ TD-47）+ cycle-31 审计新增四条（TD-48 ~ TD-51）+ cycle-32 审计新增九条（TD-52 ~ TD-60）+ cycle-33 审计新增四条（TD-61 ~ TD-64）+ cycle-34 审计新增四条（TD-65 ~ TD-68）+ cycle-36 审计新增四条（TD-72 ~ TD-75）。**本表是结论，不是需求池**：
> 每条给出「现象 / 本轮状态 / 证据（file:line 或测试名）/ 剩余风险」。
> 注：TD-7 是本轮修复「路径逃逸」时**自查登记的新条目**（不是起点六条之一），
> 一并纳入状态表，避免「修一个缺陷生出一个未登记风险」。
> 状态口径：
>
> - **关闭**：本轮代码已修，且有可复核证据（代码路径或测试）；
> - **部分关闭**：常见失败路径被结构性消灭/收窄，但窗口或结构性问题仍在；
> - **保留**：本轮有意不做，或不属于本插件（写明理由与触发条件）。
>
> 复核日期：2027-01-02（北京时间）。状态以本轮最终代码为准；若代码在本表落盘后继续改动，
> 以 `npm test` 与源码行为为准重核。
> **cycle-32 拆分注记**：原 `store.ts` 已按职责拆为 `store-contract.ts`（契约）、
> `backup-store.ts`（备份）、`bundle-identity.ts`（包版本/运行指纹/ mtime）与 `store.ts`
> （journal/state/snapshot/decision）。本表 TD-1 ~ TD-51 中写 `store.ts:行号` 的引用是
> 当轮审计快照，方法仍存在但可能位于上述新文件；测试路径与行为证据不变。

## 1. 总表

| 编号 | 技术债 | 现象 | 本轮状态 | 证据 | 剩余风险 |
| --- | --- | --- | --- | --- | --- |
| **TD-1** | [`state-schema-version`](../../.cycles/tech-debt/state-schema-version.md) | `state.json` / `decision.json` / 归档 manifest 无版本字段；「旧文件」与「被写坏成相似形状」无法区分 | **关闭** | [`schema-version.ts`](../../src/host/data/schema-version.ts)`:22` `SCHEMA_VERSION=1`、`:35-46` / `:55-61` 纯解析（缺失按 v1、未知 ⇒ corruptVersion）、`:64-66` note 文案单一来源；[`store.ts`](../../src/host/data/store.ts)`:301-315` `noteCorruption`（每 `(文件,版本)` 只写一条 `degraded:true` note）、`:527-530` state 安全空态、`:605` decision `null`；写入恒带版本（`store.ts` `writeState` / `writeDecision` / `archive.ts`）；测试 `tests/unit/schema-version.test.ts` | 未知版本会让该轮**按安全空态恢复**（不拦人）——这是有意的「宁可过放行」；若未来真出 v2，必须同时更新 `SCHEMA_VERSION` 与迁移说明 |
| **TD-2** | [`panel-error-boundary-adaptive-poll`](../../.cycles/tech-debt/panel-error-boundary-adaptive-poll.md) | ① 面板渲染抛错白屏；② 轮询固定 5s（稳定也轮、剧变要等） | **关闭** | ① `PanelErrorBoundary.tsx` + `GuardPanel.tsx:454` 包裹（v0.16 已做）；② [`poll-adaptive.ts`](../../src/client/panel/poll-adaptive.ts)`:26-38`（基准 5s / 稳定 10s / 15s 封顶 / 变化回 5s，边界 [3s,30s]）+ `GuardPanel.tsx:223` `nextPollDelay` 递归 `setTimeout` + `clearTimeout`；测试 `tests/client/poll-adaptive.test.ts` | 指纹只对「快照内容」生效；`at` / `diagnostics.snapshotMs` 已剔除。若将来加入高频变化的展示字段而忘记剔除，会退化成固定 5s（有测试钉住剔除清单） |
| **TD-3** | [`output-truncation-reason-codes`](../../.cycles/tech-debt/output-truncation-reason-codes.md) | 文本层有 `omitted` 计数，但无机器可读原因码 / `Next:` 恢复句（dsh-ops 模式） | **保留**（增强项，非缺口） | 现状证据：`tool-render.ts` 的 `omitted` / 截断指标 + `display-truncation.test.ts`；**data 字段始终全量**（「报 N 只列 5」已修） | 原因码是「更好的指路」，不是正确性缺陷；引入需改 `DisplaySection` 契约 + 快照测试，收益低于本轮闭环目标。触发条件：调用方需要在文本层程序化判断截断原因时再做 |
| **TD-4** | [`anic-init-cycle-number-rewind`](../../.cycles/tech-debt/anic-init-cycle-number-rewind.md) | 归档清空 `cycles/` 后 `init-cycle` 从 1 重排，与归档目录撞名 | **保留**（外部技能包，不在本插件修） | 归属 `dsh-anic`（ai-native-iteration-cycle）技能包；本插件侧规避=显式 `--cycle <n>`（cycle-15 即显式建号） | 只能规避，不能根治；根治需改技能包 `getNextCycleNum` 取「现存/归档/状态机」三信号最大值 |
| **TD-5** | [`journal-trim-window`](../../.cycles/tech-debt/journal-trim-window.md) | journal 裁剪的「锁内读最新 → 原子写回」窗口；崩溃路径同步 append 可能落在窗口里被覆盖 | **关闭**（v0.18 轮转根治） | [`journal-io.ts`](../../src/host/data/journal-io.ts)`trimJournalFile()` 改**轮转**：超限 = `renameSync(活动文件 → journal.<epoch>.jsonl)`（元数据操作，无内容读改写）+ `MAX_ROTATED_FILES=3` 控制 `unlinkSync` 删最旧轮转段；读取端 `readMergedJournal(Sync)` 按 epoch 升序合并（store/rescue 双实现对拍 `tests/contract/journal-merge-parity.test.ts`）；交错零丢行 `tests/unit/journal-append-race.test.ts`、`tests/unit/journal-trim-injection.test.ts` | 崩溃路径 appendSync 与轮转的任何交错只有两种落点（随活动文件轮走 / 落新文件），合并读取都在 —— 原窗口**结构性不存在**。剩余：轮转段总量上限 3 份 ×1000 行（超出删最旧轮转段），不影响恢复判定 |
| **TD-6** | [`partition-index-sync-window`](../../.cycles/tech-debt/partition-index-sync-window.md) | `apply()` 的同步首写发生在 boot 加锁提交之前；强杀可丢「工作区曾被登记」的一条引用 | **关闭**（v0.20.3 结构迁移） | [`isolation.ts`](../../src/host/core/isolation.ts) 新增 `PARTITION_REFS_DIRNAME` / `writePartitionRef()`：每分区 `<key>.json` 原子写，只碰自己的键，无共享读改写；`readPartitionIndex()` = 旧镜像 ∪ 引用（同键引用覆盖）；[`index.ts`](../../src/index.ts) 的 `apply()` 改只写本分区引用，boot 的 `writePartitionIndexLocked()` 在锁内补齐镜像并把历史条目迁移为引用；[`rescue.mjs`](../../bin/rescue.mjs) 同口径合成引用，显式键在索引缺失但目录存在时也放行。测试 `tests/unit/atomic-write.test.ts`（引用独立可读/同键覆盖/键不符忽略）、`tests/unit/rescue-cli.test.ts`（引用发现/孤儿目录）、`tests/host/isolation-parallel.test.ts`（并发） | `partitions.json` 降级为**派生镜像**（老读者/旧 rescue 兼容）；旧版本若在新版写引用后降级，看不到只存在于引用里的新分区（只影响可读性，不影响守护）。反向升级无影响：新版读旧镜像照常 |
| **TD-7** | [`path-safe-name-fingerprint`](../../.cycles/tech-debt/path-safe-name-fingerprint.md) | 修「白名单含 `/` ⇒ 路径逃逸」时，把 `/` 折成 `_` 会让 `@scope/pkg` 与 `@scope_pkg` 投到同一文件（观测/备份静默覆盖） | **关闭**（v0.18 双管根治） | [`path-safe.ts`](../../src/host/core/path-safe.ts) `pathSafeName` 指纹 8→**16 hex（64 bit）**，生日碰撞 ≤5.4e-20；`legacyFingerprintName` + `candidateNames()` **双读迁移**（观测快照 `cooccurrence-store.ts` `observationCandidatePaths`、备份 `store.ts readBackup` 三级候选）；测试 `tests/unit/path-sanitize.test.ts` TD-7 组 | 未改写名不受影响（无指纹）；v0.17 的 8 位指纹文件经双读仍可达，下一次覆盖写即迁到 64 位新名。读取双路径永久保留（不批量重命名） |
| **TD-8** | `tool.call.toolview` 未注册 | **内置 Web Client 不消费 host 侧的 `presentCall`/`presentResult`** ⇒ `recency_guard` 调用在命令窗口退化为 generic 行（参数 JSON + 原始文本），**且不报错** | **关闭**（v0.19 根治） | [`ToolViewIntegration.ts`](../../src/client/toolview/ToolViewIntegration.ts)：`ctx.slots.inject('tool.call.toolview', …)` 注册 keyed slot，`key = TOOLVIEW_TOOL_NAME`（与 host 侧 `TOOL_SURFACE.name` 同源）；[`GuardToolCard.tsx`](../../src/client/toolview/GuardToolCard.tsx) 渲染终端卡；[`toolview-model.ts`](../../src/client/toolview/toolview-model.ts) 零 React 依赖的防御式抽取层 | 幂等守卫用 `slots.entries()` 反查（防热重载双挂载）；注册计数用 **getter**（inject 回调是宿主延迟调用的，静态快照会永远停在 0）。测试 `tests/client/toolview-model.test.ts` + `tests/contract/toolview-contract.test.ts`；真机判据 `window.__RECENCY_GUARD_TOOLVIEW__.count === 1`（沙箱 sb-rg-c17 实测） |
| **TD-9** | ANSI 序列负载残留 | 逐码点剥 ESC 会把参数负载留成**可见字面量**（实测 `safe\u001b[31mRED` → `safe[31mRED`）—— 不是「安全了」，是「安全地留下了垃圾」 | **关闭**（v0.19 根治） | [`tool-text.ts`](../../src/host/surface/tool-text.ts) `stripAnsiSequences()` **序列级**剥除（CSI / OSC / DCS / 两字符转义 / 孤立 ESC / 裸 CR），作为 `sanitizeText` 的**第一步**；正常包名 / 版本号 / 时间戳逐字节不变 | 测试 `tests/unit/ansi-strip.test.ts`（24 条：各序列族 + 负载不残留 + 幂等 + 正常文本不变） |
| **TD-10** | 产物新鲜度不可见 | `link:`/`file:` 安装下改了 `src/**` 但忘了重建 ⇒ 宿主跑的是**上一版产物**，插件照常加载、工具照常注册、面板照常出数 —— **只有行为是旧的，且不报错** | **关闭**（v0.19 根治） | [`build-freshness.ts`](../../src/host/core/build-freshness.ts)：构建指纹（sha256 组合，缺产物 ⇒ `null` 不伪造）+ mtime 漂移（严格大于，同毫秒不算过期）；三态上屏（一致 / 已过期 / **无法判定**）；版本取自 `package.json`（不从产物正则捞 —— 产物里到处是 `0.9.0`，正则捞到第一个匹配 = 假事实） | 新鲜度扫描会递归扫 `src/`（启动路径最贵的动作）⇒ 宿主侧 60s TTL 缓存（`index.ts` `FRESHNESS_TTL_MS`），绝不进定时器。测试 `tests/unit/build-freshness.test.ts`（19 条） |
| **TD-11** | 跨分区在途串扰 | 切换查看的分区时，**旧分区还在路上的响应**落地 ⇒ 画面显示旧分区事实。在一个专门做隔离的插件里，用户会据此对**别的项目**的插件做出关闭/恢复决策 | **关闭**（v0.19 根治） | [`epoch-guard.ts`](../../src/client/panel/epoch-guard.ts) 世代守卫：请求发起时记世代号，落地时比对，不匹配即丢弃；[`GuardPanel.tsx`](../../src/client/panel/GuardPanel.tsx) 三处切换点统一走 `selectPartition()`（漏一处就是串扰入口） | 与既有的 `partitionMismatch` **不是同一道防线**：那个比对「请求的分区 vs 响应自称的分区」，这个比对「响应是否已过期」—— 两者都旧但旧得不一样。测试 `tests/client/epoch-guard.test.ts`（含双向竞态顺序） |
| **TD-12** | 崩溃归因错位 | 启动先写 `dsh 启动 pid=N`、再补写「上次运行以退出码 N 结束」；旧观测层按「当前最近启动」归因 ⇒ **下一次启动**被标成崩溃，同一次崩溃双记录被算两次，`confirmRounds` / Weibull 形状 / `recoveryMs` 全部偏移 | **关闭**（v0.20.1 根治） | 写端三条路径补 `pid` / `startedAt`；[`observations.ts`](../../src/host/observe/observations.ts) 四级归因（pid → `at` → detail「启动于 …」→ 事件前最近启动）+ 双记录去重；`hazardShapeFromJournal` 改消费观测层；`recoveryMs` 只在可靠死亡时刻 + 下一轮未再崩溃时给样本；测试 `tests/unit/observations.test.ts` | 老 journal 无 pid 时依赖 detail 解析；解析不出就**不造观测**（宁可缺样本，不造假样本）。异常终止只有检测时刻 ⇒ 标 `crashTimeReliable:false`，不进生存分析 |
| **TD-13** | 刹车状态丢失 | 刹车轮把 `autoDisabled` 替换成「仅 head」，此前已关闭插件从 state 消失；回滚看不到、无法恢复；回滚后又不清 `crashSeq`，下一轮崩溃立即再刹车 | **关闭**（v0.20.1 根治） | [`lifecycle-actions.ts`](../../src/host/guard/lifecycle-actions.ts) 刹车保留完整名单 + `rollbackPrime`；[`recovery-actions.ts`](../../src/host/guard/recovery-actions.ts) 回滚只信有效 prime、清 `rollbackArmed`/`rollbackPrime`/计数；空名单回滚也清标记/计数并回到 `recovered`；`restore` 取名单第一个；`publishDecisionOnCrash` 重新读最新 state，不再覆盖 `lastRecoveryVerdict`；测试 `tests/unit/cascade-brake-rollback.test.ts` | 旧 state 无 `rollbackPrime` ⇒ 回退当前决策 `disable[0]` 或名单第一个；两条刹车通道（哨兵 / 异常终止）共用同一标记语义 |
| **TD-14** | 快照写读非原子 / 读坏静默 | `snapshot.json` 同步写先截断后写，崩溃可留半份 JSON；读坏返回 `{}`，下一次 diff 把全部已装 bundle 当新安装，污染 recency 排名 | **关闭**（v0.20.1 根治） | [`store.ts`](../../src/host/data/store.ts) `writeSnapshotSync` 改 `writeFileAtomicSync`；读坏保留 `.corrupt` + degraded note + `corruptionReport().snapshot`；`recordChanges` / `recordStartup` 跳过本轮 diff、只重建基线；测试 `tests/unit/snapshot-corruption.test.ts` | `.corrupt` 只保留第一份（不覆盖），足够现场复核；读坏当轮不记 install/update，宁可少一条事实也不写假事实 |
| **TD-15** | `enabled=false` 旁路 | 配置说「只记录不关闭」，但异常终止自动恢复与手动 `recover` 仍会禁用插件 | **关闭**（v0.20.1） | `recover()` 入口 gate 返回 `terminatedBy:'disabled'`；`applyAbnormalRecovery` 在写 verdict 后直接 return，不再置刹车标记；`RecoveryRun.terminatedBy` 增 `'disabled'` | 总开关关闭时仍允许 `restore` / `reenable`（显式恢复不是扩大禁用面） |
| **TD-16** | reload 能力未闭环 | 工具有 `reload` action、路由有 `/action/reload`，但面板无入口；`reloadView()` 零消费；`execute` 丢掉 `force` | **关闭**（v0.20.1） | `PanelAction` 增 `reload`、面板按钮 + 确认文案 + 跨分区禁用；`status.reload` 与面板共用 `reloadView()`；`execute` 透传 `force`；工具描述补 `reload`；测试 `tests/host/tool.test.ts` / `guard-observe-dispatch` 的 9 action 列表 | `force` 仅供测试；生产调用不带它，仍走「产物过期 / 实例已最新」两类拒绝 |
| **TD-17** | 风险频率分母退化 | `deriveRiskInputs` 的 `observations` 恒为 1（`ranked` 每个 bundle 只遍历一次）⇒ `suspectHits / observations` 退化成原始命中次数，几次命中就把 0.2 权重顶满，与「历史频率最弱」的模型假设相反；数学文档写的却是比率 | **关闭**（v0.20.1） | [`observations.ts`](../../src/host/observe/observations.ts) 改为统计 journal 中 `dsh 启动 pid=…` note 总数作分母（至少 1，截断时是下界）；测试 `tests/unit/observations.test.ts` 新增「分母 = 启动 note 数 / 无启动时至少 1」；[`02-数学模型白皮书`](../research/02-数学模型白皮书.md) 同步口径 | journal 只保留最近 1000 行 ⇒ 分母可能小于真实历史启动数（比率偏高，保守方向）；没有按 bundle 安装窗口切分母，属可接受的全局暴露近似；v0.20.3 再把比率夹到 `[0,1]`，病理计数不再顶穿 0.2 权重（TD-25） |
| **TD-18** | rescue 逃生通道的「现场保护」不足 | `restore` 对 `applied` 只校验 `beforeHash`，apply 后若用户/另一个 rescue 又改过 `package.json`，按旧 `before` 回插会**静默抹掉后来改动**；畸形 record / `partitions.json` 键 / bundle 名可让 rescue 抛 TypeError 或越界读写；status 读到坏哨兵会打印 `undefined`；`atomicWrite` 只 rename 未 fsync | **关闭**（v0.20.2） | [`rescue.mjs`](../../bin/rescue.mjs)：`cmdRestore` 对 applied 增加 `currentHash === afterHash` 现场校验（目标已全部回插则只销账不写盘）、record `schemaVersion`/字段/整数 index 校验、`safePartitionKey`、`safeBundleName`、status 形状过滤、`atomicWrite` 加 fsync；测试 `tests/unit/rescue-cli.test.ts`（applied 后现场变化拒绝、越界记录拒绝） | 存量 record 若在升级前已 applied 且现场被改，仍会按新规则拒绝（需要人工核对后删记录/重跑 apply）；这是有意的「不静默覆盖」 |
| **TD-19** | 同版本本地 `link:` 改动不可见 | 版本快照只比 `version`；`link:`/`file:` 包改 `dist` 但版本号不变 ⇒ 不产生 install/update，recency 排序看不到「刚改过」 | **关闭**（v0.20.2） | [`store.ts`](../../src/host/data/store.ts) `bundleRuntimeStampsSync()` 只对本地依赖算 `package.json`+入口+`dist`/`lib` JS 的 `mtime|bytes|count`；[`recency-facts.ts`](../../src/host/guard/recency-facts.ts) 同版本 stamp 变化写 `update`（`evidence:'runtime-stamp'`），首次只建基线；stamp 计算失败降级为 note，不阻断版本 diff；测试 `tests/unit/snapshot-corruption.test.ts` | 指纹不是内容哈希（保留 mtime 的复制可能漏报）；只覆盖本地依赖，远程 npm 包不做全量 stat；升级后的首次观测只建基线，不追溯升级前的本地改动 |
| **TD-20** | 磁盘输入形状未校验 | 合法 JSON 的 `null`/数组/标量/缺字段（state、decision、journal 行、snapshot、cooccurrence、reload 历史、归档 manifest、备份、指针文件）会让启动/面板/工具在 `.map`/属性访问处抛错；`current.json` 的 `decisionPath` 可用 `..` 把读取带出 profile；形状坏的 `crashed` 哨兵被当成「无哨兵」跳过并永久残留 | **关闭**（v0.20.2） | [`schema-version.ts`](../../src/host/data/schema-version.ts) 归一化 state/decision/verdict/evidence；[`journal-io.ts`](../../src/host/data/journal-io.ts) 过滤非对象/缺 `t` 行；[`store.ts`](../../src/host/data/store.ts) `isVersionMap`、`readBackup` 形状校验、`packageDir`/`staysInside`；[`archive.ts`](../../src/host/data/archive.ts) manifest 校验、原子 reset；[`decision.ts`](../../src/host/guard/decision.ts) 指针回溯/反斜杠/盘符拒绝；[`boot-orchestration.ts`](../../src/host/guard/boot-orchestration.ts) 以文件存在（而非成功解析）判定崩溃现场，对账后消费；[`routes.ts`](../../src/host/surface/routes.ts) 坏请求体 400 不执行默认动作；测试见 schema/snapshot/cooccurrence/reload/archive/routes/rescue/boot-crashseq 各文件 | 老 journal 无 `t` 的行会被计为 malformed（真实写入恒有 `t`）；未知 schema 仍走「安全空态 + 留痕」而不是迁移 |
| **TD-21** | 启动时序与 PID 复用窗口 | `recordStartupSync` 排在 boot effect 后，靠 `store.init` 先 await 的巧合才没丢哨兵；哨兵在 state 对账前就被清；同 pid 的旧 marker 被当成热重载 ⇒ 真实崩溃清零；崩溃处理器把 marker 的 `startedAt` 改写成退出时刻，年龄诊断恒 0 | **关闭**（v0.20.2） | [`index.ts`](../../src/index.ts) 退出哨兵在 Guard 构造后、任何 effect/await 前安装，`recordStartupSync` 提前；[`boot-orchestration.ts`](../../src/host/guard/boot-orchestration.ts) 对账成功后才 `clearSentinel`；[`recovery-policy.ts`](../../src/host/guard/recovery-policy.ts) 同 pid 用 `currentStartedAt` 区分热重载/PID 复用；[`store.ts`](../../src/host/data/store.ts) `markCrashedSync` 保留真实启动时刻；测试 `tests/host/reload-journey.test.ts` J1b、`tests/unit/schema-version.test.ts` | `process.uptime()` 反推启动时刻有 1 秒容差；极端 pid 复用且时刻不可解析时仍按旧行为（宁可少报崩溃，不误关插件） |
| **TD-22** | 执行记录语义与 WebView 原生确认 | 成功步骤的 `reason` 被丢弃（UI 全是「无摘要」）；reload 的 `refused/unavailable` 被显示成「失败」；reload/archive 用 `window.confirm`，在 DSH 内置 WebView 中挂起页面脚本，自动化探针直接 `DEADLINE_EXCEEDED` | **关闭**（v0.20.2） | [`lifecycle.ts`](../../src/host/core/lifecycle.ts) 成功也保留 `reason`，`StepSpan.skipped` 区分「按判据没做」；[`panel-partition.ts`](../../src/client/panel/panel-partition.ts) 四态投影；[`GuardPanel.tsx`](../../src/client/panel/GuardPanel.tsx) `role="alertdialog"` 内联确认条；[`locale/zh.json`](../../locale/zh.json) / [`locale/en.json`](../../locale/en.json) 新增文案；测试 `tests/client/steps-view.test.ts`、`tests/client/panel-confirm.test.ts` | 内联确认条不是模态遮罩：确认期间轮询仍继续（数据新鲜度优先）；跳过徽标只表达「没有执行」，不推断原因对错 |
| **TD-23** | rescue status 把活进程的 boot 标记误报成崩溃 | `bootMarker` 在当前进程运行期间本来就存在；`status` 无条件写「存在 = 进程没走干净退出」，在桌面真实 profile 上同时显示「上次运行：干净退出」与「没走干净退出」，自相矛盾 | **关闭**（v0.20.2） | [`bin/rescue.mjs`](../../bin/rescue.mjs) 新增零依赖 `pidLive()`（`process.kill(pid,0)`，EPERM 视为存活），按 存活 / 已退出 / 不可判定 三态解释；测试 `tests/unit/rescue-cli.test.ts` 活 pid 断言 | pid 复用给无关进程时只能证明「同 pid 有进程」，不能证明是本宿主；文案明确写「同 pid 进程仍在运行」 |
| **TD-24** | 社区 manifest 与注册面漂移 | `dsh-plugin.json` 的 `x-routes` 只有 9 条，源码注册 10 条（v0.20.1 新增 `/action/reload` 未同步）；该文件会被 `files` 打包并被市场/工具消费；`compat.hosts` 写成三条 `0.2.x+` 快照式下限，无法一眼表达「开放上界」 | **关闭**（v0.20.3） | [`dsh-plugin.json`](../../dsh-plugin.json) 补 reload 路由；`compat.hosts` 改单一 `">=0.2.1-rc.5"`，顶层 `x-host-compat` 声明 `open-ended` / floor / verified / gate；外部 `backupRoot` 单独申报 `fs.write.backups`；[`capability.test.ts`](../../tests/contract/capability.test.ts) 逐条比对 manifest ↔ `ROUTE_SURFACE` / `TOOL_SURFACE` / `PANEL_ID`，并断言 compat 无 `<`/`||` 上界 | `>=` 语法依赖消费方按 semver 解析；若社区工具只认 `x.y.z+`，回退成本是一行 manifest，不影响 `engines.dsh` 安装门禁 |
| **TD-25** | 风险频率比率可越界 | `riskFactors.crashFrequency = suspectHits / observations` 未夹取：journal 轮转把启动 note 裁掉后分母可小于命中数（或同轮重复记 disable），单项可顶穿 0.2 权重，违反「历史频率是最弱信号」的模型假设 | **关闭**（v0.20.3） | [`lifecycle.ts`](../../src/host/core/lifecycle.ts) 先算比率再夹到 `[0,1]`，`NaN`/负值归零；`tests/unit/risk-frequency.test.ts` 新增 9/1、负命中、NaN 三组断言 | 正常输入（命中数 ≤ 启动数）结果逐位不变；夹取只影响病理/裁剪后的计数 |
| **TD-26** | rescue 分区选择与显式键边界 | 默认分区用 `String(lastSeenAt).localeCompare` 选最近活跃：非 ISO 的历史值（如 `t`）会按字典序排在 ISO 之后，选错分区；显式 `--project <key>` 在索引/引用都缺失但分区目录真实存在时被拒绝，恰好是早期崩溃最需要救援的场景 | **关闭**（v0.20.3） | [`bin/rescue.mjs`](../../bin/rescue.mjs) `readPartitions()` 按 `Date.parse` 降序（不可解析排最后）；`pickPartition()` 对显式 key 增加「目录存在即接受」兜底；`tests/unit/rescue-cli.test.ts` 引用发现 / 孤儿目录 / 不存在键三组断言 | 不可解析时间无法判断先后时按「无证据」排最后；显式 key 兜底只接受 `safePartitionKey` 且目录存在，不猜 label |
| **TD-27** | 可选 peer 的 `require(esm)` 宿主竞态（Config / dsh-tools） | tarball 装进全新 profile（schemastery 3.20.0 + `cosmokit` ESM）后，宿主内 `createRequire()` 抛 `ERR_REQUIRE_ESM_RACE_CONDITION`；`Config` 退化为纯对象、缺 `~standard.validate`，Cordis 0.3 `resolveConfig` 抛 `TypeError`，插件不激活（c25 真机）。同因 `dsh-tools` 第一次 `require` 失败、第二次成功，`defineToolAvailable` 与真实注册曾自相矛盾 | **关闭**（v0.20.3） | [`index.ts`](../../src/index.ts) 改模块级 `await import('@deepseek-ai/schemastery')`；[`tool-registration.ts`](../../src/host/surface/tool-registration.ts) 改模块级 `await import('@deepseek-ai/dsh-tools')` 并缓存；fallback 增加不可枚举 `~standard.validate`；[`install-resilience.test.ts`](../../tests/contract/install-resilience.test.ts) 新增 standard-schema 断言 + 无 schemastery 临时目录复现 | TLA 要求宿主以原生 ESM `import()` 加载插件（DSH 0.2+ 满足）；fallback 只提供标准 schema 协议，不提供 schemastery 的字段描述/表单元数据（可接受降级）；`dsh-tools` 缺失时工具定义带 `degraded:true` 原样注册 |
| **TD-28** | `package-lock` 兼容门残留 | `package.json` / `dsh-plugin.json` 已改开放式 `>=0.2.1-rc.5`，但 `package-lock.json` 根节点仍写旧三段上界 `>=0.2.1-rc.5 <0.2.2-0 \|\| … <0.3.0-0`。桌面市场按 lock 里的 engines 判断兼容性，把 0.3.0-rc.1 宿主上的 0.20.3 更新拒绝为 `incompatible-version`；源码 `file:` 安装又以 `dist` 缺失失败 | **关闭**（v0.20.3 收口） | [`package-lock.json`](../../package-lock.json) 根 `engines.dsh` 与 6 个 peer 逐项同步 `package.json`；[`install-resilience.test.ts`](../../tests/contract/install-resilience.test.ts) 新增「lock ↔ package 同值门」+「README 兼容表 ↔ package 同值」+「0.3.0-rc.1 在 includePrerelease 语义下满足下限」；CHANGELOG 与 `verification.md` §8.12/§8.13 记录 | lock 是派生文件，任何后续手改 `package.json` 兼容声明都必须重跑 lock 同步；README 表也是派生物，契约门已钉住；社区工具若只读 lock 而忽略 `dsh-plugin.json`，仍会以 lock 为准。触发条件：升级 peer/engines 时先改 package，再 `npm install --package-lock-only` 或手工同步根节点并跑契约门 |
| **TD-29** | uniform 贝叶斯权重只换一项 | `bayesRisk({blend:'uniform'})` 旧实现只把 `crashFrequency` 换成 `1/3×E[p]`，`recency` / `experimental` 仍用 `0.5×` / `0.3×`；三项和 >1 后被 `clamp01` 压住，对照读数看起来正常、实际不是等权，且掩盖权重写坏 | **关闭**（v0.20.3 审计） | [`risk-bayes.ts`](../../src/host/risk/risk-bayes.ts) `bayesFactors` 分方案构造：uniform 用 `weights × 未加权因子`（除以 `RISK_WEIGHTS` 还原），默认方案保持逐位不变；[`risk-bayes.test.ts`](../../tests/unit/risk-bayes.test.ts) 新增 uniform 两项因子与「三项和 ≤1」断言 | uniform 只作为对照读数，不参与 `riskScore` 决策；`RISK_WEIGHTS` 若将来改动，除法还原依赖其非零，测试会抓零值/漂移 |
| **TD-30** | 跨分区视图谎报备份根 | `partition-snapshot.ts` 硬编码 `customRoot:false`、重建目标 Store 时不传 `backupRoot`；配置 `backupRoot` / `RECENCY_GUARD_BACKUP_ROOT` 后，跨分区视图把自定义根显示成分区内默认路径 | **关闭**（v0.20.3 审计） | [`store.ts`](../../src/host/data/store.ts) 暴露构造时 `backupRoot`；[`partition-snapshot.ts`](../../src/host/surface/partition-snapshot.ts) 按同一覆盖重建 Store，并用 `staysInside` 计算 `customRoot`；[`guard-views.ts`](../../src/host/surface/guard-views.ts) 透传实际生效值；`tests/host/isolation-journey.test.ts` J8 覆盖自定义/默认两态 | 跨分区仍是只读投影；`customRoot` 判据与当前分区一致，若未来允许「分区内自定义子目录」需要重新定义语义 |
| **TD-31** | Windows 盘符路径缺根锚点 | `normalizeWorkspace()` 把 `..` 当作可弹出任意段：`D:/foo/../../bar` 先弹 `foo`、再弹 `d:`，得到相对 `bar` / `../bar`（正确应为 `d:/bar`）；不同工作区可能映射到同一 `projectKey`，破坏隔离判据 | **关闭**（v0.20.3 审计） | [`isolation.ts`](../../src/host/core/isolation.ts) 盘符先剥离为根锚点，根上多余的 `..` 被吸收；`tests/host/isolation-journey.test.ts` J5/J6 增加 5 条边界断言（含 `D:/../bar`、`D:/`、绝对 `/a/../b`） | 盘符相对路径（`D:foo`）按 Windows 语义保留为 `d:foo`，不作为绝对工作区；UNC 路径仍折叠为 POSIX 形态（未在本轮扩展） |
| **TD-32** | 最近备份清单字段形态错配 | `Store.listBackups()` 返回 pathSafeName 后的文件名 stem（字符串），`formatBackups()` 消费 `{bundle, writtenAt}`；真实调用显示 `? · ?`，作用域包 `@scope/pkg` 显示成 `@scope_pkg-<hash>`。备份文件里有原件，展示层却拿不到 | **关闭**（cycle-27 审计） | [`store.ts`](../../src/host/data/store.ts) 新增 `listBackupEntries()` 读取文件内 `bundle` / `savedAt`；损坏文件仍列出但不伪造时间；[`tool-dispatch.ts`](../../src/host/surface/tool-dispatch.ts) `backups` 改用它；`tests/unit/versioned-backup.test.ts` 断言真实包名、非空时间且文本不含 `? · ?` | `listBackups()` 保留旧字符串签名以兼容外部调用；工具/面板不再消费它。损坏文件显示文件名投影 + 未知时间，属诚实降级 |
| **TD-33** | 时间线备份按字典序排序，可能误删新版本 | `listVersionedBackups()` 按文件名 `.sort()`，文件名以版本开头：`1.10.0` 排在 `1.9.0` 前；`pruneVersionedBackups()` 把 `rows` 前段当「最旧」删除 ⇒ 保留策略可能删掉较新的 `1.10.0`。时间线聚合又把 `pathSafeName` 目录名当包名展示 | **关闭**（cycle-27 审计） | [`store.ts`](../../src/host/data/store.ts) 行内读取 `savedAt` 并按 `Date.parse` 升序（无效时间回退文件名）；行携带文件内真实 `bundle`，`listVersionedBackupBundles()` 取最新行原名；`tests/unit/versioned-backup.test.ts` 用 1.9/1.10/1.11 + retain=2 断言保留 1.10/1.11，并断言 `@scope/pkg` 展示原名 | 同毫秒写入时退回文件名字典序决定先后；`savedAt` 被手改成非法值同样退回文件名。旧目录布局不迁移，双读已覆盖 |
| **TD-34** | 注册回报与工具输入边界失真 | `registerRoutes()` 的 `add()` 捕获注册异常后仍无条件 `ctx.onRegister`，能力契约自检会把**注册失败**的路由当成已注册；`history` 的 `limit` 无边界，模型传 0 / 负数得到空历史、传 1e9 可绕过观测面上限 | **关闭**（cycle-27 审计） | [`routes.ts`](../../src/host/surface/routes.ts) `add()` 返回 boolean，只有 `register()` 成功才回报；`tests/host/routes.test.ts` 用重复路由模拟失败并断言不在回报名单；[`tool-dispatch.ts`](../../src/host/surface/tool-dispatch.ts) `normalizeHistoryLimit()` 缺省/非正/NaN 回 40、正数夹到 1~200；`tests/unit/guard-observe-dispatch.test.ts` 断言 40/40/200/3 | `register()` 成功但宿主未真正暴露路由仍会被回报（注册器只承诺「调用未抛」）；200 条上限高于文本展示需求，超出的历史需用 `data`/journal 文件查 |
| **TD-35** | 异步写入绕过属主权限 | sync 决策/指针写用 `0600`，但 state/snapshot/decision/backup 的异步路径仍写 `0644`；同一文件权限取决于最后哪个方法写，多用户 POSIX 上配置备份（可能含插件密钥）可被同机组读 | **关闭**（cycle-27 审计） | [`store.ts`](../../src/host/data/store.ts) `writeBackup` / `writeVersionedBackup` / 异步 `writeState` / `writeSnapshot` / `writeDecision` 统一 `{mode: 0o600}`；`tests/unit/versioned-backup.test.ts` 在非 Windows 平台断言最近/时间线备份 `0600` | Windows 不保留 POSIX mode（测试按平台跳过）；journal 仍 `0644`（不存插件配置，仅路径/事件），如需更严可后续收紧；已存在的旧文件在下一次原子写替换时收紧 |
| **TD-36** | npm tarball 的固定 mtime 冒充构建时刻 | npm pack 固定把包内文件 mtime 写成 `1985-10-26T08:15:00Z`；c25 发布形态实测 `buildFreshness.builtAt=1985…`，面板会显示「产物构建于 1985 年」。若 tarball 解包后另有 `src/`，1985 还会被当成「旧产物」并稳定误报 `stale=true` | **关闭**（cycle-28 审计） | [`build-freshness.ts`](../../src/host/core/build-freshness.ts) 识别 npm 哨兵：`builtAt=null`、`stale=null`、`driftMs=null`，原因说明 mtime 不可用；有源码时也不拿 1985 做比较；`tests/unit/build-freshness.test.ts` 覆盖发布态与有源码态 | 哨兵按精确值识别；若 npm 改哨兵值则退回旧行为（会显示真实 mtime，而不是伪造）。指纹仍正常，不影响 `revision` 比对 |
| **TD-37** | 级联刹车回滚后计数被启动写回 | `boot-orchestration` 先算 `abnormalSeqNext`，执行 `rollbackToPreCrash`（清零 crashSeq/abnormalExitSeq），随后启动统一写 state 时又把回滚前的 `abnormalSeqNext` 写回；下一次崩溃立刻再次触发刹车。回滚后的 `recovering` 也用的是回滚前旧名单 | **关闭**（cycle-28 审计） | [`boot-orchestration.ts`](../../src/host/guard/boot-orchestration.ts) 回滚后重读 state，`rollbackDone` 时保留回滚写入的计数；后续恢复/异常分支跳过重复动作；`tests/unit/boot-crashseq-race.test.ts` 用 `abnormalSeqNext=5` + 回滚标记断言最终 `abnormalExitSeq=0`、不再调用 `applyAbnormalRecovery` | 回滚本身抛错仍走启动外层降级（状态可能停在中间）；同一毫秒的并发崩溃写入仍以 state 锁/GUARD 路径的既有边界为准 |
| **TD-38** | 对账补 `autoDisabled` 改变头号嫌疑顺序 | `reconcileCrashedState` 把缺失项 append 到末尾：decision `disable=[head,secondary]`、state 只剩 `[secondary]` ⇒ 得到 `[secondary,head]`；`restoreDisabledExceptPrime` 取 `auto[0]` 作首要嫌疑，会把真正的 head 放回来、把次级继续关着，违背「首要嫌疑不恢复」 | **关闭**（cycle-28 审计） | [`state-reconcile.ts`](../../src/host/guard/state-reconcile.ts) 以决策 `disable` 为主序合并，state 中不在决策里的旧条目排后且不删除；`tests/unit/state-reconcile.test.ts` 断言补账后顺序为 `["head","secondary"]` | 决策文件若被手改成重复名字会保留重复；state 旧条目顺序不保证时间序（它们不是本轮决策对象） |
| **TD-39** | 跨分区只读视图会改对方目录 | `buildPartitionSnapshot` 用普通 Store 读目标分区；目标 state 损坏时 `noteCorruption()` 会在**对方**目录复制 `.corrupt` 并追加 journal note —— 「只读观察」实际产生写痕迹，破坏隔离否定性证据 | **关闭**（cycle-28 审计） | [`store.ts`](../../src/host/data/store.ts) 增加只读构造选项，`noteCorruption()` 在只读模式只留内存降级标记；[`partition-snapshot.ts`](../../src/host/surface/partition-snapshot.ts) 以 `{readOnly:true}` 重建 viewer；`tests/host/isolation-journey.test.ts` J9 断言无 `.corrupt`、无 journal note | 只读视图不展示目标分区 corrupt 标记（当前字段未投影）；坏 state 仍按空态读，需后续把 corruption 只读投影进跨分区视图 |
| **TD-40** | 已有隔离的异常终止永远不再升级 | boot 恢复分支先判 `recovering` 再判 `exitClass==='abnormal'`：一旦 `autoDisabled` 非空，异常终止只累加 `abnormalExitSeq`、永不调用 `applyAbnormalRecovery`。真机现场 `abnormalExitSeq=5`（已越刹车阈值）仍 `rollbackArmed=false`、`autoDisabled` 只有 1 个、`lastRecoveryVerdict` 停在旧轮 | **关闭**（cycle-28 审计） | [`boot-orchestration.ts`](../../src/host/guard/boot-orchestration.ts) 把 `exitClass==='abnormal'` 分支移到 `recovering` 之前：有名单只说明「已隔离过一个」，不说明「崩溃已过」；哨兵通道仍由 `crashedLastRun` 优先 hold；`boot-crashseq-race.test.ts` 断言 seq 2→3 仍调用升级（stub 收到 3）、且不触发自动恢复 | 自动关闭名单后若用户连续强杀，仍会在第 2 轮概率性升级（原有 abnormal 通道证据纪律）；本修复只恢复「不永久停住」，不改变概率阈值 |
| **TD-41** | 请求体上限只截断错误、不截断内存 | `readBody` 越过 64 KiB 只 `reject`：Promise 已结算，`data` 监听器仍把后续每个分片 push 进 `chunks`。敌意客户端发 1 GiB 分片仍被完整缓存 —— 一个「有上限」的读取器实际无上限 | **关闭**（cycle-29 审计） | [`routes.ts`](../../src/host/surface/routes.ts) `readBody` 增加 `settled` 写入门：超限即置位、`chunks.length=0` 释放已缓冲、`resume()` 排空剩余报文（不 destroy，响应还要写出去）；`tests/host/routes.test.ts` 断言超限回 400、`resume` 只调一次 | `resume()` 只是排空；若宿主 `req` 不提供 `resume`，后续分片仍会被 `settled` 挡住（不累积），只是 socket 会自然背压；未做 413 语义（动作路由统一 400，契约不变） |
| **TD-42** | patch 回读「可解析但缺行」谎报成功 | `appendPatchText` 回读复核只区分「字节相同」与「不可解析」；并发写入把文件覆盖成**别的合法 YAML** 时照样返回 `ok:true`，`installGuardedRows` 记成「守护行已安装」—— 崩溃时那行不存在，日志全绿 | **关闭**（cycle-29 审计） | [`guarded-rows.ts`](../../src/host/guard/guarded-rows.ts) 抽出 `judgeLanded` 三态：一致 ⇒ 成功；可解析且包含全部刚追加行 ⇒ 成功（`next` 取盘上事实）；缺行 ⇒ 失败且**不回滚**（避免抹掉并发写入）；不可解析 ⇒ 失败 + 回滚；`tests/unit/patch-safety.test.ts` 9 条断言 | 「包含全部行 id」是语义判据，不校验行内容/顺序：并发者把某行改成别的表达式也会按成功计（下一步启动会用坏表达式，但那属于用户改动，不是本插件写坏）；不可解析仍回滚到 previous |
| **TD-43** | 归档清单晚于搬迁 ⇒ 中途死亡留下不可见归档 | `archiveAndReset` 先 `rename` 条目、后写 `manifest.json`；进程死在中间时 archive 目录里有完整产物却没有清单，`listArchives` 直接跳过 —— 用户看到「归档了但列表为空」，产物等于静默失踪 | **关闭**（cycle-29 审计） | [`archive.ts`](../../src/host/data/archive.ts) 先写 `incomplete:true` 计划清单（条目预先 stat），搬迁后原子覆盖为 `incomplete:false`；搬迁期间新写入的条目记 `skipped`；`listArchives` 透出 `incomplete`，`formatArchives` 标注「未完成」；`tests/unit/core.test.ts` 用注入 `writeManifest` 断言「清单先于搬迁」+「中途死亡仍可见且自曝未完成」 | 计划清单里的 `bytes` 是搬迁前 stat 值（rename 不改大小）；若进程死在搬迁循环中途，清单仍写着全部计划条目而部分未搬 —— `incomplete:true` 已表达这一不确定性，精确到条目的进度需要额外 journal |
| **TD-44** | dev 依赖的 React 类型落后于宿主运行时 | 宿主 0.2.3+ 的客户端运行时是 React 19，插件 dev 依赖仍钉 `react@18.3` / `@types/react@18.3`：类型面与真实运行时不同代，React 19 移除/改型的 API 在编译期不会被发现（客户端只经模块表取宿主 React，不会打包第二份） | **关闭**（cycle-29 审计） | [`package.json`](../../package.json) dev 依赖升到 `react@^19.3.1` / `@types/react@^19.3`；`npm run lint` / `npm run build` / 全量测试在 React 19 类型下零改动通过（客户端只用 hooks，无 `ReactDOM` / `findDOMNode` / `defaultProps`） | 只对齐类型与运行时大版本，不引入 React 19 新 API（`use`/Actions）；旧宿主（0.2.1）若仍是 React 18 运行时，hooks 子集仍兼容 —— 真正的不兼容面需要等客户端用到 19 专属 API 时再评估 |
| **TD-45** | 环境性退出与插件崩溃在退出码上不可区分 | 真机现场：旧宿主被强杀后留下 `~/.dsh/env/.dsh-env.owner`（pid 已不存在），`dsh-env-general` 以 `E_STATE_LOCKED` 让宿主连续 3 次 `exit 1`。本插件只能看到退出码，把这 3 次计入 `crashSeq` 并把「最近更新」的 `@linxin666/dsh-client-ui-skill-explorer` 推成头号嫌疑（`lastRecoveryVerdict.act=true`）；若再来一次崩溃，概率证据会按阈值关闭这个无辜插件 | **保留**（影响可控，按右列处置） | 面板/工具文案已把证据标成「相关非因果」且 `evidence:'probabilistic'`；真机排障顺序固定为「先看宿主 `crash-*-host.log` 的 `fatal load failure`，再决定是否让守护恢复」；`verification.md` §8.16 记录本次现场与「先核验 pid 已退出、再删 marker」的安全顺序 | 不采用「短命启动（<15s）不计入升级」：真实插件在启动早期崩溃正是本插件最该抓的形态，用时长阈值会把主场景一起放过。可评估的后续方向是从宿主导出结构化启动失败原因（需宿主 API），而不是在本插件里猜日志格式 |
| **TD-46** | npm `latest` 仍是带旧上界的 0.20.0 | 仓库已把 `engines.dsh` 改为开放下限并连过多轮沙箱，但 `npm view dsh-recency-guard` 的 `latest` 仍是 **0.20.0**；市场按 `latest` 安装时读到的还是三段上界，于是 0.3.0-rc.x 宿主照样被拒绝。发布前本机 `npm whoami` 返回 401，没有本地发布凭证 | **关闭**（2026-12-15 由 CI 发布） | `v0.20.3` tag 触发 Release 流水线：`npm publish --provenance` 成功，`latest=0.20.3`、`engines.dsh=">=0.2.1-rc.5"`、shasum `13cfbc21…`、GitHub Release 附 tarball；另建干净 profile 从 npm 安装 0.20.3，在宿主 `0.3.0-rc.2` 上快照 `25/14`、`gaps=[]`、`stale=null` | 市场条目描述更新尚未提交（见 README「插件市场」）；下次发版仍走 tag，不要再回到「本机 `npm login` + 手跑 publish」的旧路径 |
| **TD-47** | 开发依赖停在旧宿主代际，CI 曝光后才修正 | `@deepseek-ai/dsh-*` 全部钉在 0.2.2-rc.1，本机 `runtime/` 恰好也是 0.2.2，于是「测试代际 = 装机代际」门一直是绿的；宿主升到 0.3.0-rc.2 后，在干净 runner 上同一道门立刻失败。修依赖时又发现：少装 `dsh-error` 等 0.3.0 新增 peer 会让 `defineTool` 解析失败并**静默走降级注册**，schema 变空，而旧断言只报「actions 为空」 | **关闭**（cycle-30） | 全部 `@deepseek-ai/dsh-*` 升 0.3.0-rc.2、cordis 4.2.0 / plugin 1.2/1.2/1.3 / schemastery 3.20.0，并补 `dsh-error` / `dsh-hmr` / `dsh-home-paths` / `dsh-launch-environment` / `dsh-subprocess` / `dsh-typert-protocol` / `dsh-host-plugin-inventory`；`npm ci` 干净安装 + 102/102 在 rc.2 运行时下通过；`tool.test.ts` 增加 `degraded !== true` 直断言 | 宿主再升级时仍要同步 devDeps 与 `DSH_RUNTIME_VERSION`，否则同一条门会再次变红（这是设计意图：让「测的是哪代宿主」可见）。人为绕过方式只剩降级注册，已被直断言挡住 |
| **TD-48** | 休哈特控制带只算下越界，上越界被写成「过程受控、均在带内」 | 单值-MR 图有双侧控制限，`ControlBand.breaches` 只收 `gap < LCL`。构造 `[1s,1s,1s,1s,1000s]`：`x̄=200.8s`、`σ̂=221.41s`、`UCL=865.03s`，第 5 个间隔越 UCL，旧读数 `breaches=[]` + label「过程受控：5 个间隔均在 [0, 860s] 带内」—— 与事实相反，且「特殊原因」信号整类丢失 | **关闭**（cycle-31 审计） | [`control-band.ts`](../../src/host/observe/control-band.ts) 新增 `upperBreaches: number[]`（上越界间隔序号，互斥于 `breaches`）；「过程受控」只在双侧皆空时成立，label 分「失控（变密）」「失控（变稀）」「失控（变密 + 变稀）」；`inputs` 补两个越界计数；`tests/unit/observability-math.test.ts` 新增 4 条断言 | `breaches` 语义不变（下越界，向后兼容）；`ControlBand` 只增字段，快照 JSON 向后兼容。σ̂=0（全等间隔）时带宽为 0 且间隔恒等于中心线，既不落 `breaches` 也不落 `upperBreaches` |
| **TD-49** | 马尔可夫平稳分布的幂法乘四位小数取整概率，概率质量泄漏 | `markovAnalysis` 的幂法直接乘展示层 `row.probabilities`（4 位小数）。1/3 三向分流 → `0.3333×3 = 0.9999`，每轮漏 0.01% 概率质量：实测三分循环链（30×5 条迁移）`converged:false`、平稳分布和 `0.9941`、`monitoring 0.2964`（真值 0.3）；只要取整行有正平稳质量，就永远过不了 `‖π_{k+1}−π_k‖∞ < 1e-9` | **关闭**（cycle-31 审计） | [`markov.ts`](../../src/host/observe/markov.ts) 新增 `transitionMatrix(rows)`，幂法改用精确 `counts / total`（无迁出阶段仍吸收态自环 1）；`probabilities` 保持四位小数展示不变；`tests/unit/observability-math.test.ts` 新增 3 条断言（三分链收敛、`0.3/0.1/0.1`、展示仍是 `0.3333`） | 展示态 `stationary` 仍按四位小数输出，各分量四舍五入之和可能有 ±0.0003 的尾差（4 位小数固有）；`samples = 0` 仍返回 `stationary:null`，`converged:false` 只在 200 轮内真的未收敛时出现 |
| **TD-50** | 加载耗时 EWMA 低于 LCL 时仍写「在带内」 | `loadTimeEwma` 的 `alert` 只看向上越界（变快不是风险，语义正确），但 label 在 `level < LCL` 时仍拼「加载耗时受控：EWMA … 在 [LCL, UCL]ms 带内」。构造 8 个稳定样本 + 3 个 700ms：EWMA `837ms` < `LCL 987ms`，旧文案声称它在 `[987, 1009]` 带内 | **关闭**（cycle-31 审计） | [`preventive.ts`](../../src/host/observe/preventive.ts) 非预警分支再分叉：`level < lower` ⇒「加载耗时低于下控制限（变快，非风险）：EWMA … < LCL …」；`tests/unit/observability-math.test.ts` 新增 3 条断言（不预警、837/987、label 报「低于下控制限」且不含「带内」） | `alert` 仍为 `false`（不把变快当风险）；`lowerMs` 仍是夹到 ≥0 的四舍五入展示值，分支判定用未取整的 `lower`，边界上 `level === lower` 视为带内 |
| **TD-51** | CI/Release 的官方 Action 停在 v4（Node 20 目标） | cycle-30 首次实跑在 runner 上得到注解：`checkout@v4` / `setup-node@v4` / `upload-artifact@v4` 以 Node 20 为目标被强制跑在 Node 24；非阻塞，但主版本落后三代且弃用注解会随 runner 清理 Node 20 兼容层而变成硬失败 | **关闭**（cycle-31 审计） | `.github/workflows/{ci,release}.yml` 统一升到 `actions/checkout@v7`（v7.0.1）、`actions/setup-node@v7`（v7.2.0）、`actions/upload-artifact@v7`（v7.0.2）；逐个核对三者的 `action.yml` 仍接受本仓库用到的输入；`push main` 触发的 CI run `49731006592` 实跑验收：Node 22/24 双矩阵与 package 全绿，四个 check-run `annotations_count=0` | 用移动主标签（`@v7`）而非钉 commit SHA，与既有口径一致；后续 runner 再升 Node 大版本时只需看是否有新主版本，不必改工作流语义。checkout v7 禁 fork PR 的 `pull_request_target`/`workflow_run` 行为与本仓库 `push`/`pull_request` 触发面不相交 |
| **TD-52** | 自动恢复定时器跨拆卸泄漏 | `scheduleAutoRestore()` 裸调 `setTimeout(...).unref()` 并丢弃句柄；面板重载/插件卸载落在 1.5s 窗口内时，旧实例仍触发 `restore()`，对已 dispose 的上下文写状态与决策 | **关闭**（cycle-32） | `auto-restore-scheduler.ts` 单句柄幂等调度 + `dispose()` 永久关闸；`lifecycle-actions.ts` 构造调度器并在 `shutdown()` 先置 `disposed`、同步取消定时器；`tests/unit/auto-restore-scheduler.test.ts` 覆盖触发/取消/dispose/异常隔离与接线断言 | 已开始执行的 `restore()` 本身不强杀（避免 HMR 事务半途）；只在未触发前结构性消灭泄漏。重启后的自动恢复仍由新一轮 boot 负责 |
| **TD-53** | 标签页隐藏期间轮询仍在打宿主 | `poll-adaptive.ts` 注释承诺隐藏时暂停，但 `GuardPanel` 的 `afterLoad` 只判断 `polling`，定时器每 5–15s 继续请求快照与图谱 | **关闭**（cycle-32） | `shouldSchedulePoll(polling, visible)` 纯函数闸门；`GuardPanel.tsx` 隐藏时不再排下一轮，`visibilitychange` 先清定时器、可见时立即 `run()` 续接；`tests/client/poll-adaptive.test.ts` 新增真值表与结构断言 | 隐藏时已在途的单次请求不中止（自然落地后停住）；后台期间数据变化只在恢复可见时补拉，不做推送 |
| **TD-54** | 稳定性评分只累计迁移次数、永不随时间恢复 | `stabilityScore` 取历史末尾 6 条迁移做指数衰减，迁移永不过期；恢复后累计 6 次迁移评分永久停在 `0.9×0.25=0.225`，长期落 alarm 带 | **关闭**（cycle-32） | `lifecycle.ts` 衰减只统计最近 `STABILITY_RECENCY_WINDOW_MS = 10min` 内迁移（坏时间戳忽略、未来时间保守计入）；`stabilityScore(now)` 支持注入时刻；`tests/unit/stability-recency.test.ts` 覆盖窗口内/窗口后/恢复阶段/坏时间戳 | 10 分钟窗口是经验参数（覆盖启动与恢复事务时长）；极慢的恢复流程若跨过窗口会提前回到阶段权重，可后续按步骤耗时自适应，当前不引入额外状态 |
| **TD-55** | 本地 `link:` 包嵌套 chunk 改动漏检 | 运行指纹只 `readdirSync(dist/lib)` 顶层 JS；拆包产物位于 `dist/chunks/*.js` 时，同版本只改嵌套 chunk 不会写 `update`，recency 排序失明 | **关闭**（cycle-32） | `bundle-identity.ts` 有界递归（深度 4 / 文件上限 256 / 跳过符号链接 / 排序确定性）扫描 `.js/.mjs/.cjs`；`tests/unit/store-robustness.test.ts` 覆盖嵌套 chunk 变化检出、`.js.map` 忽略、文件计数 | 仍是指纹不是内容哈希（保留 mtime 的复制可能漏报）；超过 256 文件/深度 4 的超大产物只保证前段有界采样，这是启动性能预算内的明确边界 |
| **TD-56** | journal 半行尾部吞掉下一次追加 | 进程写一行中途被杀留下无换行半行；下一次 `append/appendSync` 直接拼接，新记录粘在坏行尾部一起变成坏行（连自愈动作也被吞） | **关闭**（cycle-32） | `store.ts` 追加前用 O(1) 读取活动文件最后一个字节，非 `\n` 时先补换行（同步/异步同语义，读取失败不阻断）；`tests/unit/store-robustness.test.ts` 覆盖同步/异步/正常结尾不多插空行 | 已有半行本身仍计 1 条 malformed（不篡改证据，轮转时自然消失）；并发轮转与尾部检查之间仍属极小窗口，最坏多一个空行（解析器忽略），不影响记录 |
| **TD-57** | `store.ts` 单文件超复杂度预算 | 1317 行、band-detector 复杂度 136（预算 100）；契约、备份 IO、包身份/指纹与主存储混在一个类文件里，评审与单测边界模糊 | **关闭**（cycle-32） | 拆为 `store-contract.ts`（8）、`backup-store.ts`（29）、`bundle-identity.ts`（67）、`store.ts`（42）；公开导出面由 `store.ts` 再导出保持稳定；契约/域边界/导入图测试全绿 | 备份与包身份模块已无 Store 实例依赖；历史文档中的旧行号按技术债顶部注记视为当轮快照 |
| **TD-58** | `snapshot.json` 损坏事实在面板断链 | 存储层已报告 `corruption.snapshot` 与文件清单，但 `buildPanelSnapshot` 只投影 state/decision，诊断卡也从不渲染 `corrupt`，快照损坏对用户不可见 | **关闭**（cycle-32） | `snapshot.ts` 投影 snapshot/files（files 截 8 条；无 corruption 输入保持旧两字段兼容）；`panel-decisions.ts` 诊断卡新增 integrity 行；`locale/{zh,en}.json` 同步文案；`tests/contract/snapshot-calibration-bayes.test.ts`、`tests/client/corruption-diagnostics.test.ts` 覆盖 | 诊断行只表达「检测到损坏 + .corrupt 现场已保留」，不内嵌修复按钮；修复动作仍由下一轮启动自动重建基线完成 |
| **TD-59** | 工作流配置 `e2e_cmd` 指向不存在的脚本 | `.cycles/config.yml` 写 `npm run test:tool`，`package.json` 无此脚本；e2e 门禁照配置跑会直接 command not found，属治理配置漂移 | **关闭**（cycle-32） | `.cycles/config.yml` 改为实际存在的 `npm run test:e2e`（`tests/host/tool.test.ts`）；`npm run test:e2e` 实跑通过 | 历史 cycle 归档保留了当时的命令文本，不回写；以当前 config 为真相源 |
| **TD-60** | 读路由缺方法守卫 | 5 条 GET 读路由 handler 不检查 `req.method`；沙箱实测 `POST /recency-guard/api/snapshot` 返回 200，与 `ROUTE_SURFACE` 的 GET 声明不一致，跨站方法误用被当合法读取 | **关闭**（cycle-32） | `surface/route-method.ts` 叶子模块（零路由依赖）统一 `rejectWrongMethod(req,res,allowed)`（读面 GET / 动作面 POST）；读面非 GET → 405 + `allow: GET`；`routes.ts` 复杂度 101→92；`tests/host/routes.test.ts` 遍历 5 条读路由断言 405/allow/文案；c36 tarball 实测 405 | 只做方法守卫，不替代宿主认证（未鉴权请求仍由宿主回 401）；HEAD 不单独放行，保持与 `ROUTE_SURFACE` 声明一一对应 |
| **TD-61** | GitHub 源码安装无构建产物 | `github:xuanyuanchumo/dsh-recency-guard#<sha>` 拉取的是源码提交，`.gitignore` 排除 `dist/` 且此前无 `prepare`；安装目录有 `package.json` 无 `dist/index.js`，宿主装载报 `ModuleNotFoundError`（verification §8.12 实录） | **关闭**（cycle-33） | [`package.json`](../../package.json) 新增 `scripts.prepare = node scripts/build.mjs --quiet`；[`scripts/build.mjs`](../../scripts/build.mjs) 用 `import.meta.url` 定位包根、动态加载 esbuild 并给出缺失提示、暂存目录 `try/finally` 清理、`--quiet` 静默 info 日志；`scripts/release-check.mjs` 增加 prepare/README/DSH peers 无上界门禁；`tests/contract/github-install.test.ts` 钉住准备链；`sb-rg-c40` 实测 GitHub 安装首轮被 pnpm allowBuilds 拦下，写入报错键后 prepare 生成 `dist/{index,host,client}.js` 并成功加载宿主 0.3.0-rc.5 | 每次 GitHub 安装/换 commit 需重新批准 `allowBuilds`（键钉 codeload tarball commit）；prepare 依赖临时检出内 `npm install` 全部 devDependencies（实测 98 包 / 约 42s），换取不入库 dist、避免产物漂移。构建仍需 esbuild devDependency，离线环境不适用 |
| **TD-62** | packaged 副本的 reload 语义与升级路径不清 | 安装形态只有 `dist/`（npm 或 GitHub prepare 后）时，面板「重载插件」与 `guard.govern.reload` 仍只回复「实例已是最新产物（无需重载）」，用户易误以为能拉到新版本；面板无安装形态提示 | **关闭**（cycle-33） | [`reload-self.ts`](../../src/host/core/reload-self.ts) 新增 `installModeOf`/`ReloadSummary.installMode`（workspace/packaged/unknown），packaged 拒绝文案追加「升级请重新安装目标版本（桌面端 HMR 会热替换）」；[`status-view.ts`](../../src/host/surface/status-view.ts) 投影该字段；[`snapshot.ts`](../../src/host/surface/snapshot.ts) + [`guard-views.ts`](../../src/host/surface/guard-views.ts) 复用 60s 缓存构建新鲜度投影 `PanelSnapshot.reload`（不增加轮询扫描）；[`GuardPanel.tsx`](../../src/client/panel/GuardPanel.tsx) 仅在 packaged 显示确认条提示；`tests/unit/install-mode.test.ts` + `tests/client/panel-confirm.test.ts`；`sb-rg-c40` POST reload 实测 200 refused 文案带重装提示 | 面板提示依赖宿主 SPA 刷新后加载新版 client；宿主 HMR 热替换本身由 DSH 插件管理器/`reconcileProfile` 负责，本插件不越权调用 `updateBundle`；`installMode` 是进程内静态判定，不追踪运行中人为替换文件 |
| **TD-63** | Git 副本热更新与 allowBuilds 变更文档缺失/旧述漂移 | README 只有 npm/本地源码安装；`docs/agents/update-guide.md` §4 仍写「改 `src/index.ts` 必须重启」，与 v0.20 HMR 热重载能力矛盾；未说明 Git 副本 `updateBundle` 钉完整 commit、更新先 remove+install、新 commit 需重新批准 allowBuilds 与失败回滚 | **关闭**（cycle-33） | README 新增「GitHub 源码安装（DSH 桌面端）」「从 GitHub 热更新（DSH 桌面端）」两节（钉 40 位 commit、桌面「允许这些脚本并重试」/CLI allowBuilds 实测键形态、HMR 热替换与 restart-required 边界）；[`update-guide.md`](../../docs/agents/update-guide.md) 增加路径 C 并重写 §4 三类触发面；[`design.md`](../../docs/agents/design.md) §27 与 [`api.md`](../../docs/agents/api.md) v0.22.0 补充同口径；`tests/contract/github-install.test.ts` 断言 README 关键事实；DSH 0.3.0-rc.5 plugin-manager 文档核对 `updateBundle` 规则 | DSH 桌面端插件页 UI 文案随宿主版本变化（本仓库只能文档钉语义，无法钉宿主 UI 字符串）；GitHub 仓库被删/私有化/网络不可达时依赖宿主连接检查与回滚；旧 allowBuilds 键不会自动清理（宿主已知行为） |
| **TD-64** | `prepare` 日志污染 `npm pack --json/--silent` 导致首轮 CI/Release 打包失败 | 新增 `prepare` 后，首轮 CI（run `51895287206`）`npm pack --json --dry-run` 解析失败、Release（run `51895293451`）`npm pack --silent` 把 `build: host + client ready` 当 tarball 名；npm 10.9.8 实测即使加 `--ignore-scripts`，`npm pack` 仍会执行 `prepare`（安全/兼容行为与预期不符） | **关闭**（cycle-33） | [`scripts/build.mjs`](../../scripts/build.mjs) 增加 `--quiet`（`logLevel: quiet ? 'error' : 'info'`，仅静默 info 进度与结尾提示，错误仍走 stderr）；`package.json.scripts.prepare = node scripts/build.mjs --quiet`；`.github/workflows/{ci,release}.yml` 的 `npm pack` / `npm publish` 同时补 `--ignore-scripts` 双保险；`scripts/release-check.mjs` 与 `tests/contract/github-install.test.ts` 增加静默 prepare + 工作流 `--ignore-scripts` 契约；本地按工作流原样验证 `npm pack --json --dry-run` 可解析（13 文件 / 375,540 B）、`npm pack --silent` 单行文件名；修复后 CI `51896469380` / Release `51896487230` 全绿 | 依赖 npm `prepare` 在 pack/publish 生命周期运行属 npm 标准行为，不改用 `prepack`；若未来 npm 调整 lifecycle 输出通道，仍以「日志走 stderr / 静默 stdout」为稳定边界 |
| **TD-65** | profile 根目录锁/接管声明/临时文件长期残留，阻塞分区索引写入 | 真机桌面 `.recency-guard/` 根目录遗留 `partitions.json.lock`（6B，死 PID）与 `partitions.json.lock.takeover-0c48a16909886c70`（0B），mtime 停在 2026-12-22/23；旧 `cleanStaleLocks` 只处理 `*.lock`，不认 takeover claim 与 `*.lockwrite.tmp`，且分区 store 目录才调用、根目录无人清理；每次启动/写入在锁处等待 3s 后降级 | **关闭**（cycle-34） | [`lock-hygiene.ts`](../../src/host/data/lock-hygiene.ts) 识别 `.lock` / `.lock.takeover-<16hex>` / `.lockwrite.tmp`（统一 5s 最小年龄、活 PID 保留、死/空/非法 PID 删除、临时文件超龄删除）；[`isolation.ts`](../../src/host/core/isolation.ts) 在 `writePartitionIndex` / `writePartitionIndexLocked` 的 `mkdir` 后加锁前清理；[`index.ts`](../../src/index.ts) `apply()` 在写入分区引用后同步清理 profile 根目录；[`store-lock.test.ts`](../../tests/unit/store-lock.test.ts) 扩展 17 条断言（含根目录自愈） | 5s 最小年龄用于避免清理者与刚创建锁的进程竞态；跨主机共享文件系统（NFS）时钟偏差不在支持面内；死 PID 探测在极少数复用 PID 场景会保守保留锁，等进程退出后自然释放 |
| **TD-66** | 卸载/重装（含 codeload 安装失败回滚）后守护行残留 | 真机桌面 `cordis.patch.yml` 2081 行中仍留 19 条旧 `disabled: !!js "... .recency-guard/current.json ..."`，`.orig` 也含 15 处引用；旧 `installGuardedRows` 对已存在 rowId 直接跳过、卸载路径没有清理；残留表达式继续读旧决策，用户卸载后插件仍可能被关 | **关闭**（cycle-34） | [`guarded-rows.ts`](../../src/host/guard/guarded-rows.ts) 新增 `stripGuardedRowsFromText`（按顶层序列块识别单行/多行折叠 `!!js` 表达式，只删同时含指针标记的行）、`removeGuardedRows`（YAML 校验→原子写→回读复核→失败回滚）、`cleanupGuardedRowsIfUninstalled`（dependencies 与 `dsh.profile.bundles` 均不含本插件才删，清单缺失/损坏保守跳过）；[`lifecycle-actions.ts`](../../src/host/guard/lifecycle-actions.ts) `shutdown()` 调用并留痕；新增 [`guarded-row-cleanup.test.ts`](../../tests/unit/guarded-row-cleanup.test.ts) 20 条断言 | 若宿主在卸载时未触发插件 `dispose`/`shutdown`（例如离线手工改 profile 且宿主未运行），需下一次启动本插件或额外 CLI 才能触发清理；并发编辑导致回读不一致时返回阻断且不覆盖；旧表达式本身语义仍兼容，本轮不主动重写已存在但格式旧的有效守护行 |
| **TD-67** | 单体样式与模板字符串超长，领域边界与维护性不足 | `src/client/styles.css` 2060 行，且 `styles.ts` 内 370 行 `GRAPH_CSS` 模板混入卡片布局覆盖（历史上与 CSS 并行改动形成双来源）；单文件超过常见 500 行维护阈值，静态契约测试只读 `styles.ts` 的模板导致误判 | **关闭**（cycle-34） | 拆为 `src/client/styles/{base,controls,cards,details,graph,recovery,insights,graph-overlay}.css`（67–453 行，各带同名 `.d.css.ts`）；[`styles.ts`](../../src/client/styles.ts) 只做按原顺序拼接 `PANEL_CSS` 与 `GRAPH_CSS`；逐字符比对拆分前后主 CSS 与图谱增量样式完全一致；新增 [`css-source.ts`](../../tests/client/css-source.ts) 统一层叠顺序，修正 `panel-card-layout.test.ts` 取最后生效规则与标题 `overflow-wrap: normal` 断言 | 后续新增样式需放到对应领域 CSS，避免再回潮到单文件；`.rg-card-title` 在基础样式与最终覆盖各有一份（与原文件一致），合并保留以不改变层叠结果 |
| **TD-68** | 剩余集成型单文件仍超过 500 行维护阈值 | 完成 CSS 与三个纯函数/数据模块拆分后，仍有 16 个集成型 TS/TSX 文件 >500 行：`GuardGraph.tsx` 1315、`GuardPanel.tsx` 869、`observability.ts` 841、`store.ts` 718、`GraphParts.tsx` 703、`snapshot.ts` 701、`risk-calibration.ts` 686、`lifecycle-actions.ts` 674、`viewport.ts` 593、`graph-model.ts` 574、`isolation.ts` 552、`lifecycle.ts` 550、`index.ts` 530、`routes.ts` 526、`recovery-policy.ts` 521、`tool-text.ts` 501 | **部分关闭**（cycle-34） | 已关闭 `risk-bayes.ts` 797（→304/175/373）、`capability-specs.ts` 760（→466/308）、`tool-render.ts` 820（→320/223/298+31 barrel）与全部 CSS（原 2060+370 模板→8 份 67–453 行）；导入图、相关单测与契约门全绿 | 剩余文件以长组件/状态编排为主，拆分需逐个做浏览器/真机视觉与行为回归；下轮优先边界最清晰的 `observability.ts`（指标纯函数）、`graph-model.ts`/`viewport.ts`（图几何）与 `tool-text.ts`（文本边界），再处理 `GuardGraph.tsx`/`GuardPanel.tsx` 组件子树。当前 README 不声称「全仓单文件均 <500 行」 |

## 2. 逐条说明（为什么是这个状态）

### TD-1 · 状态 schema 版本 —— 关闭

- **修法**：`GuardState` / `PrebootDecision` 加 `schemaVersion?: 1`（与 cooccurrence、归档 manifest 同口径）；
  写入恒带 `SCHEMA_VERSION`；读取端：**缺失 ⇒ 按 v1 宽容读**（老 profile 兼容）、
  **未知值 ⇒ 安全空态/`null` + `corrupt:true` + `degraded:true` journal note，且不覆盖文件**。
- **为什么不能静默重建**：`crashSeq` / `autoDisabled` / `disable` 的语义可能在新版本里变过；
  按旧语义解释会做出错误恢复决策（关错人或全放行）。保留现场 + 上屏损坏标记，才能让人判断。
- **剩余风险**：安全空态意味着这一轮不拦人 —— 这是「宁可过放行，不可过拦截」的既有取舍，
  不是漏修；v2 出现时必须同步迁移逻辑。

### TD-2 · 错误边界 + 自适应轮询 —— 关闭

- **错误边界（v0.16）**：`PanelErrorBoundary` 捕获渲染异常，给「重试加载」按钮，不拖垮宿主侧栏。
- **自适应轮询（v0.17）**：内容指纹（稳定序列化 + FNV-1a，剔除 `at` / `snapshotMs`）驱动退避；
  变化优先；`setTimeout` 递归避免双定时器；暂停/卸载 `clearTimeout` + `cancelled` 防在途回挂。
- **证据**：`tests/client/poll-adaptive.test.ts`（退避阶梯、夹紧、坏输入、指纹剔除易变字段、
  组件必须用递归 `setTimeout` 的结构断言）。
- **剩余风险**：指纹遗漏「高频变化字段」会退化；测试已钉住当前剔除清单，新增字段需同步。

### TD-3 · 输出截断原因码 —— 保留（增强项）

- **现状已满足诚实边界**：数据层全量、显示层显式 `omitted` 计数、不可判定有原因；
  缺的只是「机器可读原因码 + Next 句」这种调用方体验增强。
- **为什么不本轮做**：要改 `DisplaySection` 契约与快照测试，和「研究闭环 + 竞态收口」竞争预算；
  它不影响正确性，也不影响评审对「数据是否全量」的判断。
- **触发条件**：工具文本被脚本/AI 程序化消费且需要按原因分支时，再按 dsh-ops 的
  `truncatedBy` + `Next:` 模式落地。

### TD-4 · ANIC 循环号回绕 —— 保留（外部）

- 归属技能包，本插件无法修；本插件侧的规避是**显式传 `--cycle`**（本轮即 `--cycle 15`）。
- 触发条件：技能包维护者修 `getNextCycleNum`（取现存/归档/状态机三信号最大值）。

### TD-5 · journal 裁剪窗口 —— 关闭（v0.18 轮转根治）

- **修法**：`trimJournalFile()` 不再「锁内读最新 → 原子写回」，改为
  `renameSync(活动文件 → journal.<epoch>.jsonl)`（元数据操作，无内容读改写），
  并用 `MAX_ROTATED_FILES=3` 只保留最近三段；读取端 `readMergedJournal(Sync)`
  按 epoch 升序合并活动文件与轮转段（store / rescue 两套实现由
  `tests/contract/journal-merge-parity.test.ts` 对拍）。
- **为什么是结构性消灭**：旧窗口的根因是「读快照 → 写回」之间可能有崩溃路径
  `appendSync` 的新行；轮转只改文件名、不重写内容，任何交错只有两种落点
  （行随活动文件一起轮走，或落在轮转后的新活动文件），合并读取都能看到。
  交错零丢行由 `tests/unit/journal-append-race.test.ts`、
  `tests/unit/journal-trim-injection.test.ts` 钉住。
- **剩余风险**：轮转段总量上限 3 份 ×1000 行；超出时删最旧轮转段，可能让
  `observations` 分母变小的下界（比率偏高，保守方向），不影响崩溃恢复判定。

### TD-6 · 分区索引同步首写窗口 —— 关闭（v0.20.3 结构迁移）

- **修法**：每个分区写独立的 `<key>.json` 引用文件（`writePartitionRef()`，
  原子写，只碰自己的键，无共享读改写）；`readPartitionIndex()` 合成
  旧镜像 ∪ 引用（同键引用覆盖）。`apply()` 只写本分区引用；boot 的
  `writePartitionIndexLocked()` 在锁内补齐派生镜像并把历史条目迁移为引用。
  `rescue.mjs` 同口径合成引用，显式键在索引缺失但目录存在时也放行。
- **为什么不再有同步首写窗口**：原窗口是「`apply()` 先写共享索引、boot 再在
  锁内提交」之间的丢引用窗口；引用文件不读共享状态，写入即独立可见，
  不存在「先写后补」的两阶段依赖。并发证据见
  `tests/host/isolation-parallel.test.ts`（4 个真实子进程 × 6 轮）、
  `tests/unit/atomic-write.test.ts`（引用独立可读 / 同键覆盖 / 键不符忽略）、
  `tests/unit/rescue-cli.test.ts`（引用发现 / 孤儿目录）。
- **剩余风险**：`partitions.json` 降级为派生镜像（供老读者/旧 rescue 兼容）；
  旧版本若在新版写引用后降级，看不到只存在于引用里的新分区（只影响可读性，
  不影响守护）。反向升级无影响：新版读旧镜像照常。

### TD-7 · pathSafeName 指纹碰撞 —— 关闭（v0.18 双管根治）

- **修法**：`pathSafeName` 对**被改写的名称**追加原始名的 16 位 sha256 指纹
  （64 bit，生日碰撞 ≤5.4e-20）；`legacyFingerprintName` + `candidateNames()`
  做双读迁移——观测快照 `cooccurrence-store.ts` 与备份 `store.ts readBackup`
  都按三级候选查找，v0.17 的 8 位指纹文件仍可达；下一次覆盖写自动迁到新名。
- **为什么不是「保留 8 位」**：8 位只有 32 bit，两个都含非法字符的包名在
  大规模 profile 里碰撞概率不可忽略，且碰撞的后果是观测/备份**静默覆盖**。
  16 位把概率压到工程上可忽略，双读又避免了「升级即断存量」。
- **测试**：`tests/unit/path-sanitize.test.ts` TD-7 组（旧名可读、新名 16 位、
  候选顺序、正常名逐字节不变）。读取双路径永久保留（不批量重命名）。

### TD-8 · 命令窗口卡片未注册 —— 关闭（v0.19 根治）

- **根因**：host 侧 `presentCall`/`presentResult` 构造得再完整也没用 ——
  **内置 Web Client 不消费它们**（它们只服务于有能力的 UI，如 dsh-ops 的 TUI 面板）。
  落到内置 Client 时工具调用退化为 generic 行，**且不报错**。
- **修法**：client 半部注册 `tool.call.toolview` keyed slot（key = 工具名）。
  三条纪律：注册必须在 `slots.inject` 里（席位由宿主 ToolCallTree 声明）；
  幂等守卫用 `slots.entries()` 反查；注册计数用 **getter**（inject 回调是延迟调用的）。
- **诚实边界**：卡片只**转述** host 侧 `presentationMeta` 的事实 ——
  不从正文猜结构、不重新决定折叠态、拿不到 exitCode 就显示「未提供」。

### TD-9 · ANSI 序列负载残留 —— 关闭（v0.19 根治）

- **根因**：逐码点的控制字符剥离把 ESC 本身删掉，却把**参数负载**留在原地
  （`safe\u001b[31mRED` → `safe[31mRED`）。终端里本来靠 ESC 生效的颜色
  变成了可见字面量，语义丢失 + 噪声可见。
- **修法**：**序列级**剥除（CSI / OSC / DCS / 两字符转义 / 孤立 ESC / 裸 CR），
  且必须是 `sanitizeText` 的**第一步**（序列被逐码点拆开后，负载已无法识别为序列）。
- **不变式**：正常包名 / 版本号 / 时间戳经此函数**逐字节不变** ——
  「修显示问题反而把正常输出改脏」是最难发现的回归，测试钉住。

### TD-10 · 产物新鲜度不可见 —— 关闭（v0.19 根治）

- **根因**：`link:`/`file:` 安装下改了源码没重建 ⇒ 跑的是旧产物，
  而插件照常工作 —— **只有行为是旧的**。用户会以为「改了没生效」，
  开发者会以为「代码有问题」，真相是产物是旧的。
- **修法**：构建指纹（sha256 组合；缺产物 ⇒ `null`，**不伪造**）+ mtime 漂移判定，
  **三态**上屏（一致 / 已过期 / **无法判定**）。
- **两条自律**：版本取自 `package.json`（不从产物正则捞 —— 产物里到处是 `0.9.0`，
  正则捞到第一个匹配 = 假事实）；新鲜度扫描有 60s TTL（绝不进定时器）。

### TD-11 · 跨分区在途串扰 —— 关闭（v0.19 根治）

- **根因**：切换查看的分区时，旧分区的请求还在路上；它后到 ⇒ 画面显示旧分区事实。
- **修法**：**世代守卫**（发起时记号、落地时比对、不匹配即丢弃）。
  与既有的 `partitionMismatch` 不是同一道防线 —— 那个比对「请求 vs 响应自称」，
  这个比对「响应是否已过期」。
- **为什么不用 AbortController**：它取消**传输**，未必阻止已 resolve 的 `then`；
  「取消」与「不落地」是两件事。世代守卫是纯函数、对不可取消的注入实现同样有效。

## 3. 复核命令

```bash
npm test                                                     # 全量（数字以输出为准）
npx tsx tests/client/poll-adaptive.test.ts                   # TD-2
npx tsx tests/unit/journal-append-race.test.ts               # TD-5
npx tsx tests/host/isolation-parallel.test.ts                # TD-6（4 子进程并发）
npx tsx tests/unit/atomic-write.test.ts                      # TD-6（引用独立可读）
npx tsx tests/unit/path-sanitize.test.ts                     # TD-7
npx tsx tests/unit/observations.test.ts                      # TD-12
npx tsx tests/unit/snapshot-corruption.test.ts               # TD-14
grep -n "SCHEMA_VERSION\|noteCorruption" src/host/data/store.ts   # TD-1
grep -n "commitPartitionIndex\|writePartitionIndexLocked" src/host/guard/boot-orchestration.ts  # TD-6
```

判据：命令全绿；TD-1 的 `schemaVersion` / `noteCorruption` 命中；TD-6 的加锁提交路径在 boot 编排里。

## 4. cycle-35 知识库与规模门（v0.24.0）

### TD-68 · 单文件行数治理 —— 部分关闭（基线精确化 + 新代码门禁）

- **现象**：此前仅 16 个 >500 行文件登记基线，全仓实际有 26 个 >400 行历史文件（含
  `graph-interaction.ts`、`panel-cards-decisions.tsx`、`guarded-rows.ts`、`observability.ts` 等），
  且缺少自动门禁，新增代码可能继续膨胀。
- **本轮**：新增 `scripts/check-boundaries.mjs`（新文件 >400 行失败、>300 行预警；26 个历史文件
  精确行数只减不增基线）；由 `tests/contract/knowledge.test.ts` 与 CI/Release 执行。本轮新增的
  `src/host/knowledge/*`、`kb-tool-actions.ts`、`tool-render-kb.ts` 均低于 400 行。
- **剩余**：26 个历史超长文件仍待按领域拆分（TD-68 未关闭）；基线已锁定不允许增长，后续拆分
  需同步下调或移除基线条目。

### TD-69 · 知识库读取路径安全与结构字段冲突 —— 关闭（v0.24.0）

- **风险**：工具参数 `file` 若拼接文件系统路径可被目录穿越；`kb-read` 结果的 `lines` / `summary`
  与 `ToolOutcome` 保留字段同名，摊平后会静默覆盖业务数据。
- **修法**：读取只按索引白名单键查找并拒绝 `/`、`\`、`..`、NUL、符号链接；扫描设文件数/体积/
  总量上限；业务字段改名 `contentLines` / `docSummary` 并加 Host 层断言。测试
  `tests/unit/knowledge.test.ts`、`tests/host/knowledge-tool.test.ts`。
- **边界**：知识库在工具首次调用时同步构建（约 40 KB，索引有硬上限），不在启动热路径；
  若未来知识库显著增大需改为异步分块/预构建索引。

### TD-70 · 运行时技能注册与宿主服务缺席 —— 关闭（v0.24.0）

- **风险**：直接读取 `ctx.skills` 会让无该服务的宿主整插件不激活；技能文件漂移或单文件损坏
  可能影响守护。
- **修法**：`ctx.inject` 可选子 fiber + `ctx.effect` 绑定注销；只注册 `SKILL_SURFACE` 声明名称；
  单文件校验失败跳过并记日志；`kb:check` 与契约测试校验 `SKILL_SURFACE ↔ skills/*.md ↔ 能力清单`
  三方一致；自检把 `skill-not-registered` / `skill-not-declared` 作为显式缺口。
- **边界**：技能正文在注册时读取，修改技能文件后需重载插件/宿主模板；不提供运行期热重读技能。

### TD-71 · Release 等待 npm 传播窗口过短与重跑覆盖保护冲突 —— 关闭（v0.24.0 发布期）

- **现象**：2027-01-01 发布 v0.24.0 时 `npm publish --provenance` 返回成功后，npm 处理/传播耗时约
  7 分 11 秒（12:03:21 返回 → 12:10:30 registry 可见），原「等 registry 可见」窗口 36×5s=3 分钟
  误判失败，导致后续 GitHub Release/artifact 步骤未执行；且发布步骤遇到「版本已存在」直接失败，
  无法通过重跑收尾。
- **修法**：`.github/workflows/release.yml` 等待窗口延到 180×5s=15 分钟；发布步骤在
  `GITHUB_RUN_ATTEMPT > 1` 且版本已存在时跳过 publish 继续收尾（首次运行仍拒绝覆盖）。
- **本轮补救**：v0.24.0 已实际发布到 npm（`latest=0.24.0`），并手工以同源 npm 打包产物创建
  GitHub Release v0.24.0 与附件；该 workflow 修复进入 main 后随下一次发布生效。

## 5. cycle-36 前端重设计、逻辑缺口与大文件拆分（v0.25.0）

> **TD-68 进度更新（2027-01-02）**：历史基线 26 → **22** 条。本轮退出基线的 4 个文件：
> `observe/observability.ts`（842 → 门面 307 行，拆出 `series-stats.ts` 166 / `interval-models.ts` 296 / `risk-ranking.ts` 127）、
> `observe/preventive.ts`（389 行，改直连 `core/metric.ts` + `series-stats.ts`，不再绕道门面）、
> `surface/tool-text.ts`（502 → 318 行门面 + `tool-text-sanitize.ts` 204 行）、
> `client/graph/viewport.ts`（594 → 288 行视口变换门面 + `graph-geometry.ts` 336 行）；
> `client/panel/GuardPanel.tsx` 870 → 695 行（卡片网格拆出 `PanelCardGrid.tsx` 230 行，行数基线同步下调）。
> TD-68 仍为**部分关闭**：剩余 22 条基线见新条目 TD-75。

### TD-72 · 观测层变点标签与崩溃时刻不同源（错位一位）—— 关闭（v0.25.0）

- **现象**：`observability.computeMetrics` 旧实现 `crashTimes = crashed.map(at).filter(finite)`，
  而 `crashLabels = crashed.map(at)` 未做同样的有限性过滤；只要观测序列里有一条结构合法但 `at`
  损坏（不可 `Date.parse`）的崩溃记录，`crashTimes.length < crashLabels.length`，第 k 个变点会被
  归因到第 k+1 个（乃至更后）崩溃时刻 —— 面板与工具展示的「变点发生在哪次崩溃」是错的。
- **修法**：先同源派生 `crashed = observations.filter(o => o.crashed && Number.isFinite(Date.parse(o.at)))`，
  再分别投影 `crashTimes` 与 `crashLabels`，两者长度恒等、索引一一对应。
- **证据**：`tests/unit/observability-math.test.ts`「损坏 at 的崩溃观测不得错位变点标签（cycle-36）」。
- **剩余风险**：`at` 损坏的那条崩溃不进时间轴（诚实缺失），其余统计（崩溃总数等）仍按
  `observations` 原始崩溃标记计数 —— 两者口径不同是设计选择：计数用事实、回归只用可用时刻。

### TD-73 · 隔离计划对「受保护联动者」只滤不选 —— 关闭（v0.25.0）

- **现象**：`quarantine-plan.planQuarantine` 的依赖闭包含 `protected` 插件（例如官方组件依赖
  某个待隔离的第三方插件）时，旧实现只把 protected 节点从 `fresh`（将停用名单）里过滤掉，
  却仍把该候选选为隔离方案并停用根 —— 受保护插件随后在 import 阶段因依赖被禁用而崩溃，
  等于「保护了它却把它推下悬崖」。
- **修法**：候选的依赖闭包含 `protected` 或缺失插件 ⇒ 该候选**不可选**，顺延下一个候选；
  一个都不剩时 `terminatedBy: 'no-candidate'`（不行动、不误伤）。
- **证据**：`tests/unit/quarantine-plan.test.ts`「受保护联动者：候选不可选，顺延下一个（cycle-36）」。
- **剩余风险**：闭包只覆盖声明式 `imports/requires` 边；运行期动态加载的隐性依赖无法从图上证伪。

### TD-74 · 面板诊断卡裸外链与重复反馈入口 —— 关闭（v0.25.0）

- **现象**：诊断卡的仓库行直接渲染快照里的 `repositoryUrl` 原文，未做协议/主机白名单校验
  （`javascript:` / `data:` / 仿冒主机字符串都可能被宿主 WebView 渲染成可点击链接）；
  Issues 按钮同时出现在诊断卡与新卡片中，两处文案与回退逻辑各写一遍。
- **修法**：新增纯模型 `github-card-model.ts`：`parseGitHubRepo` 只认
  `https://github.com/<owner>/<repo>[.git]`（允许 `git+` 前缀、单个尾斜杠；拒绝 http/ssh/其它主机/
  userinfo/端口/查询串/子页面/`..`/控制字符/bidi/超长/非字符串），`safeGitHubUrl` 校验子路径与
  简单 `#anchor`（拒查询串/空段/`..`）；反馈入口统一收敛到置顶 `GitHubCard`（5 链接全部
  `target="_blank" rel="noopener noreferrer"`），诊断卡仓库行改用白名单 `baseUrl` 并删除重复按钮。
- **证据**：`tests/client/github-card.test.ts`（模型边界 20+ 条 + 组件静态契约 + 置顶位置 +
  样式焦点/窄形态/减动效 + 诊断卡清理 + 双语键集一致）。
- **剩余风险**：白名单只覆盖 GitHub 仓库地址；若未来支持自建 Gitea/GitLab 仓库，需要新增独立解析器。

### TD-75 · 残余历史超长文件（基线锁定，分周期拆）—— 保留（基线锁定）

- **现状**：`check-boundaries` 基线 22 条（2027-01-02），主要残余：`GuardGraph.tsx` 1316、
  `snapshot.ts` 702、`GraphParts.tsx` 704、`GuardPanel.tsx` 695、`store.ts` 719、`graph-model.ts` 575。
  基线只减不增，新文件 >400 行直接失败。
- **理由**：这些文件多为 React 渲染壳或已有内部段注释的单文件多职责，继续拆需要跨测试契约与
  CSS 选择器同步，本轮只拆了「纯函数密度最高、拆分零行为变化」的四组模块；残余留待后续周期。
- **触发条件**：下一次触碰对应文件的功能迭代时顺带按职责拆分并同步下调基线。
