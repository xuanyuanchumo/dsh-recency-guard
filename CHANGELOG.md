# Changelog

本项目的全部重要变更记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。
此前版本（0.19.0 及更早）的叙述散落在 GitHub Release body 与
`docs/agents/design.md` 的各版本章节里；自 0.20.0 起统一收拢到本文件，
避免「三处版本叙述各说各话」。

## [0.25.0] - 2027-01-02

本轮主题：**面板重设计（置顶 GitHub 信息与链接卡片）、逻辑缺口修复与超大文件按职责拆分**（治理 cycle-36）。
继续不设 DSH 宿主版本上界（`engines.dsh >=0.2.1-rc.5`、`dsh-plugin.json.x-host-compat.policy=open-ended`）。

### Added

- **置顶 GitHub 信息卡**：面板顶部新增 `GitHubCard`（`src/client/panel/GitHubCard.tsx` + 纯模型
  `github-card-model.ts`），展示 owner/repo、当前插件版本 chip 与 5 个跳转链接（仓库 / Issues /
  Releases / Changelog / 文档），全部 `target="_blank" rel="noopener noreferrer"`；
  仓库地址走白名单解析 `parseGitHubRepo`（仅 `https://github.com/<owner>/<repo>[.git]`，允许 `git+`
  前缀与单个尾斜杠；拒绝 http/ssh/其它主机/userinfo/端口/查询串/子页面/`..`/控制字符/bidi 与非字符串），
  非法 `issuesUrl` 回退 `<base>/issues`，无合法仓库地址时整卡不渲染；子路径链接与锚点经 `safeGitHubUrl` 校验。
  新增样式域 `src/client/styles/github-card.css`（主题变量、auto-fit 链接网格、hover/focus-visible、
  窄形态 `[data-form='narrow']`、`prefers-reduced-motion`）。诊断卡移除重复的反馈按钮与裸仓库链接，
  改为白名单 baseUrl。
- **前端视觉刷新**：卡片 hover 过渡与阴影、KPI 顶部品牌细线、顶栏 hairline 与标题字距、图谱分组标题品牌竖条 —
  均不改变盒模型，不引入横向溢出。i18n 新增顶层 `github` 段（zh/en 键集一致）。

### Fixed

- **观测层变点标签错位**（`observability.computeMetrics`）：`crashTimes` 已按 `Number.isFinite(Date.parse(at))`
  过滤，而 `crashLabels` 仍用未过滤的 `crashed.map(at)`，一条损坏 `at` 会让后续所有变点归因错位一位；
  现改为同源派生 `crashed` 再分别投影，附回归测试。
- **隔离计划受保护联动者漏洞**（`quarantine-plan.planQuarantine`）：候选依赖闭包含 `protected` 插件
  （或缺失插件）时旧实现只把 protected 从 `fresh` 滤掉、仍停用根，导致受保护插件 import 时崩溃；
  现改为该候选不可选并顺延下一个，一个不剩时 `terminatedBy:'no-candidate'`，附回归测试。
- **文档漂移**：`lifecycle.ts` 的 `crashTrend` / `TrendResult.rawSlope` 注释原写「崩溃数/天」，
  实际实现对相邻崩溃间隔回归（x=间隔序号、y=间隔小时，单位 小时/次），已改正并注明 `samples`=崩溃数−1。
- **文本完整性**：修复 `epoch-guard.ts` 与 `tool-text.ts` 两处 U+FFFD 乱码；清理重复/错位 JSDoc 与重复 CSS 块。

### Changed

- **超大文件按领域边界拆分**（`check-boundaries` 历史基线 26 → 22 条，全部为精确行数）：
  - `observe/observability.ts` 842 行 → 门面 + `series-stats.ts`（RingBuffer/tailWindow/中位数/MAD/分位数/EWMA）、
    `interval-models.ts`（崩溃间隔统计/趋势/CUSUM 变点/崩溃压力）、`risk-ranking.ts`（风险分级与排序）；门面 re-export 旧符号不变。
  - `observe/preventive.ts` 改为直接依赖 `core/metric.ts` 与 `series-stats.ts`，不再绕道门面，退出基线。
  - `surface/tool-text.ts` 502 行 → 保留宽度/折行/有界列表/路径与时间投影，拆出 `tool-text-sanitize.ts`
    （ANSI/CSI 剥离、控制字符清洗、行首与 Markdown 转义），门面 re-export 原语。
  - `client/graph/viewport.ts` 594 行 → 拆出 `graph-geometry.ts`（命中网格、裁剪、曲线/平行边几何、节点匹配与检索摘要），
    `viewport.ts` 保留视口变换并 re-export，仅 `import type` 无值依赖环。
  - `client/panel/GuardPanel.tsx` 870 → 695 行：卡片网格 JSX 拆至 `PanelCardGrid.tsx`；静态契约测试同步读取两文件。
- **仓库清理**：删除根目录未跟踪杂物（`debug.log`、`.tmp-sb-gui.log`、`.tmp/` 约 130MB 旧沙箱草稿）。

### Tests / Docs

- 新增 `tests/client/github-card.test.ts`（URL 白名单模型边界、组件静态契约、置顶位置、样式注册/焦点/窄形态/减动效、
  诊断卡重复入口清理、双语文案键集一致）；`observability-math.test.ts`、`quarantine-plan.test.ts` 各增补回归小节；
  全量测试 112→113/113（Core 56 / Host 12 / Client 32 / Contract 13）。
- 文档集同步：README、CHANGELOG、docs/agents（README/architecture/api/capabilities/conventions/design/tech-debt/
  verification/market-submission）、kb/架构总览·面板与图谱、docs/research/11 号研究与索引，版本锚点 0.25.0。

## [0.24.0] - 2027-01-01

本轮主题：**内置中文知识库、运行时专业技能与代码规模边界门**（治理 cycle-35）。
继续不设 DSH 宿主版本上界（`engines.dsh >=0.2.1-rc.5`、`dsh-plugin.json.x-host-compat.policy=open-ended`）。

### Added

- **中文知识库 `kb/`**：10 篇索引文档（快速入门、架构总览、风险与恢复模型、可观测性指标、
  数据与隔离、工具与路由、面板与图谱、安全与边界、排障指南、维护与发布）+ 不索引的编写规范；
  配置 `index: false` 的文档说明作者规范。每篇带 title/summary/tags/updated frontmatter。
- **知识库运行时（`src/host/knowledge/`）**：`kb-parse` / `kb-search` / `kb-read` / `kb-service` /
  `kb-skills` / `wire-knowledge`。中文二元组 + ASCII 词分词，五字段 BM25（title 3 / summary 2.2 /
  tags 2 / headings 1.6 / body 1）；目录指纹缓存、只在工具调用时惰性建索引；单文件 128 KiB、
  64 篇、总量 512 KiB 上限；读取只按索引白名单查相对路径，拒绝绝对路径、`..`、反斜杠与符号链接；
  读取窗口 1–200 行。
- **工具 action 扩展**：`recency_guard` 新增 `kb-search`（空 query 列目录，limit 1–10）与
  `kb-read`（file/line/limit），带 `query`/`file`/`line` schema 参数与展示标题；
  调用错误用 `RG_KB_MISSING_QUERY` / `RG_KB_MISSING_FILE` + 补救提示；业务失败返回规范化
  `ok:false`（`RG_KB_UNAVAILABLE` / `RG_KB_FILE_NOT_FOUND` / `RG_KB_BAD_REQUEST`），不抛给宿主框架；
  `kb-read` 顶层使用 `contentLines` / `docSummary` 避免与 `ToolOutcome.lines` / `summary` 结构字段冲突。
- **runtime skills `skills/`**：`recency-guard-architecture` 与 `recency-guard-ops`；宿主可选
  `skills` 服务通过 `ctx.inject` 子 fiber 自动注册，使用 `ctx.effect` 绑定生命周期，支持
  `{{KB_ROOT}}` / `{{PLUGIN_VERSION}}` 模板变量与 `resourceBase`；服务缺席、文件缺失或格式非法
  均诚实降级并写警告日志，不影响守护与工具。
- **能力模型扩展**：新增 `knowledge` 事实类型、`SKILL_SURFACE` 技能注册面与 4 条能力
  （`guard.observe.knowledge` / `guard.tool.kb-search` / `guard.tool.kb-read` / `guard.present.skills`）；
  能力清单 25→29 条、对外暴露 14→17 条、工具 action 9→11 个；`verifySurfaceAlignment` 增加
  `skill-not-registered` / `skill-not-declared` 双向缺口并参与自检。
- **知识治理门禁**：`scripts/kb-lib.mjs` / `kb-build.mjs` / `kb-check.mjs` 校验 frontmatter、
  中文文件名、标题唯一、正文行数、禁止未完成标记、相对 Markdown 链接、技能 frontmatter 与
  `SKILL_SURFACE` 三方一致、`kb/索引.json` 确定性同步；`scripts/check-boundaries.mjs` 对新代码
  执行 400 行硬上限、300 行预警，26 个历史 >400 行文件纳入精确只减不增基线（TD-68）；
  `.gitattributes` 统一 LF；CI 与 Release 接入门禁，`package.json.files` 纳入 `kb` 与 `skills`。

### Tests / Docs

- 新增 `tests/unit/knowledge.test.ts`（解析、分词、中文检索、安全读取、缓存自愈、技能加载与降级）、
  `tests/host/knowledge-tool.test.ts`（action 分派、渲染、错误码、降级）、
  `tests/contract/knowledge.test.ts`（门禁脚本、能力图与注册面对齐、包白名单）；
  全量测试 109→112/112（Core 56 / Host 12 / Client 31 / Contract 13）。
- 文档集同步：README、docs/agents（README/architecture/capabilities/api/design/conventions/
  tech-debt/verification/ci-cd/update-guide）、market-submission 标题与版本锚点，版本 0.24.0。

## [0.23.0] - 2027-01-01（已发布；npm `latest`，shasum `f0aed0b35729bf094e3bf59322cf849b490ff73f`）

本轮主题：**DSH 0.4.0-rc.2 兼容基线、锁与守护行残留自愈、样式按领域拆分**（治理 cycle-34）。
继续不设 DSH 宿主版本上界（`engines.dsh >=0.2.1-rc.5`、`dsh-plugin.json.x-host-compat.policy=open-ended`）。

### Added

- **DSH 0.4 兼容声明**：`package.json.dsh.compatibility.dshReleases` 增加 `0.4.0-rc.2+`；
  `dsh-plugin.json.x-host-compat.verified` 增加 `0.4.0-rc.2`；CI / Release 的
  `DSH_RUNTIME_VERSION` 与 `scripts/ci-runtime.mjs` 默认运行时切到 `0.4.0-rc.2`，
  契约门新增 0.4 声明与真实宿主满足性断言。
- **锁残留自愈扩展**：`cleanStaleLocks` 除 `*.lock` 外识别 `.lock.takeover-<16hex>` 与
  `.lockwrite.tmp`（5s 最小年龄、存活 PID 保留、死/空/非法 PID 清理）；分区索引写入
  （`writePartitionIndex` / `writePartitionIndexLocked`）与 `apply()` 根目录路径都会先清理
  陈旧锁，消除 `.recency-guard/` 根目录残留导致的启动 3s 超时降级。
- **卸载残留守护行清理**：新增 `stripGuardedRowsFromText` / `removeGuardedRows` /
  `cleanupGuardedRowsIfUninstalled`；`shutdown()` 在 profile 清单不再声明本插件（dependency
  与 `dsh.profile.bundles` 均无）时，按顶层序列块剥离只属于本插件的多行/单行 `!!js` 守护行，
  写入前经 YAML 校验、原子替换并回读复核；清单缺失/损坏时保守不动文件。新增
  `tests/unit/guarded-row-cleanup.test.ts` 覆盖多行折叠表达式、用户行/注释保留与清单判定。

### Fixed

- **运行时夹具提取偏移（0.4 asar）**：`scripts/extract-runtime.mjs` 的 header 数据起点改为
  `8 + headerPickleSize`（旧 `16 + headerSize` 少 2 字节，会把所有文件截坏）；脚本改为按
  `import.meta.url` 定位仓库根、支持 `DSH_ASAR_PATH` 覆盖源路径、全量重建 `runtime/`、
  校验越界/写入失败/manifest 解析并禁止吞错；0.4.0-rc.2 桌面 asar 实测提取 11880 文件。
- **桌面 profile 历史残留**：`.recency-guard/` 根目录遗留的 `partitions.json.lock` 与
  `.lock.takeover-*` 由新清理逻辑覆盖；卸载/重装后残留的 19 条旧守护表达式由卸载清理路径覆盖。

### Changed

- **样式按领域拆分**：删除 2060 行 `src/client/styles.css` 与 370 行 `src/client/styles.ts` 模板，
  拆为 `src/client/styles/{base,controls,cards,details,graph,recovery,insights,graph-overlay}.css`
  （单文件 67–453 行，均低于 500 行）及各同名 `.d.css.ts`；`styles.ts` 按原层叠顺序拼接
  `PANEL_CSS` / `GRAPH_CSS`，构建产物与拆分前逐字符等价（已校验）；样式契约测试改为经
  `tests/client/css-source.ts` 合并读取，并修正 `ruleBody` 按最终生效规则（最后一块）取值。
- **纯函数/数据模块按职责拆分**：`risk-bayes.ts` 797 行拆为 `beta-distribution.ts`（304 行，纯 Beta
  数值内核）+ `bayes-calibration.ts`（175 行，校准聚合）+ `risk-bayes.ts`（373 行，风险读数与
  公开导出面，原导出全部 re-export 兼容）；`capability-specs.ts` 760 行拆为
  `capability-specs-data.ts`（466 行，纯数据清单）+ `capability-specs.ts`（308 行，图构造/契约校验）；
  `tool-render.ts` 820 行拆为 `tool-render-core.ts`（320 行）+ `tool-status-format.ts`（223 行）+
  `tool-render-formatters.ts`（298 行），`tool-render.ts` 成为 31 行兼容 barrel。导入图无环、
  `risk-bayes` / 渲染 / 能力契约 / 截断回归全部通过。剩余集成型大文件登记 **TD-68（部分关闭）**。
- **依赖与测试基线升级**：`@deepseek-ai/dsh-atomic-write` 升到 `0.4.0-rc.2`；devDependencies
  的 26 个 `@deepseek-ai/dsh-*` 升到 `0.4.0-rc.2`，cordis `4.3.0`、cordis-plugin 系列
  loader/include/group `1.3.0`、timer `1.4.0`、schemastery `3.21.0`（新增显式 devDep
  `@deepseek-ai/cordis-plugin-group`），`package-lock.json` 重建；`extract-runtime` 夹具
  重建为真实 0.4.0-rc.2 运行时。
- **文档基线同步**：README / docs/agents / CHANGELOG / 市场投稿标题版本统一到 `0.23.0`；
  README 兼容表、CI 描述、`docs/agents/{README,api,design,tech-debt,verification,ci-cd}.md`
  同步新代际、测试数（109/109）与 cycle-34 记录。

## [0.22.0] - 2026-12-26（已发布；npm `latest`，shasum `913bc031ef5b3ff6e760014f40165f20fdca6ad0`）

本轮主题：**DSH 桌面端 GitHub 源码安装与热更新闭环**（审计 cycle-33）。在保持 DSH 宿主版本
开放上界（`engines.dsh >=0.2.1-rc.5`、`@deepseek-ai/dsh-*` peers 无上界）不变的前提下，
补齐 GitHub 源码安装缺失的构建链，并把「重载当前 dist」与「重新安装新版本 + HMR 热替换」
两条路径在状态、面板与文档里明确区分。

### Added

- **GitHub 源码安装构建链（`prepare`）**：`github:xuanyuanchumo/dsh-recency-guard#<commit>`
  拉取的是源码提交，仓库 `.gitignore` 排除 `dist/`；此前安装目录没有 `dist/index.js`，宿主
  加载报 `ModuleNotFoundError`。现在 `package.json` 增加 `"prepare": "node scripts/build.mjs --quiet"`，
  pnpm（经桌面插件管理器或 CLI）安装 Git 依赖时在临时检出内运行 `prepare`，现场构建
  `dist/index.js`、`dist/host.js`、`dist/client.js`；`scripts/build.mjs` 改为按脚本位置定位包根
  （cwd 无关）、缺失 esbuild 给出可操作提示、失败时清理 `.client-cjs.tmp` 暂存目录。
- **`allowBuilds` 授权链文档与校验**：README 新增「GitHub 源码安装（DSH 桌面端）」与
  「从 GitHub 热更新（DSH 桌面端）」两节，写明钉完整 40 位 commit、桌面端
  「允许这些脚本并重试」/CLI 写入确切 `allowBuilds` 键（实测为 codeload tarball 键并钉 commit）、
  新 commit 需重新批准、失败回滚与 `restart-required` 边界。`scripts/release-check.mjs` 新增
  `prepare`、README 安装指引、DSH peers 无上界三项门禁；新增契约测试
  `tests/contract/github-install.test.ts`。
- **安装形态投影（`installMode`）**：`reloadSummary` / `status.reload` 新增
  `installMode: 'workspace' | 'packaged' | 'unknown'`；`packaged`（只有 dist 的 npm 或 GitHub
  `prepare` 安装副本）在 reload 拒绝文案与面板确认条明确提示「升级请重新安装目标版本，桌面端
  HMR 会热替换；reload 只重读磁盘上的 dist」。新增 `panel.reloadPackagedHint` 中英文文案与
  CSS；新增单测 `tests/unit/install-mode.test.ts`。

### Changed

- **静默 `prepare` 兼容 `npm pack` / `npm publish`**：npm 10.9.8 实测 `npm pack` 即使带
  `--ignore-scripts` 仍会执行 `prepare`，构建日志污染 `npm pack --json` / `--silent` 输出，
  导致首轮 CI（`51895287206`）与 Release（`51895293451`）在打包步骤失败；`scripts/build.mjs`
  增加 `--quiet`（info 静默、错误仍走 stderr），工作流 `npm pack` / `npm publish` 补
  `--ignore-scripts` 双保险，`release-check` 与契约测试钉住。
- **面板快照携带安装形态**：`PanelSnapshot.reload` 复用 Guard 60s 缓存构建新鲜度投影
  `stale` / `revision` / `installMode` / `hmr`，不增加每 5s 轮询的源码递归扫描；旧夹具缺省字段
  保持兼容。
- **热更新文档纠正**：`docs/agents/update-guide.md` 增加 GitHub 路径（路径 C）与三类热更新
  触发面（本地 `reload`、Git 副本 `updateBundle` / 重装 + HMR、无 HMR 时 `restart-required`），
  移除「改 `src/index.ts` 必须重启」这一与 v0.20 HMR 能力不符的旧说法。

### Verified

- 全量测试 **108/108**（Core 54 / Host 11 / Client 31 / Contract 12），`typecheck` / `lint` 0，`build` 成功；
  `scripts/build.mjs` 从非仓库 cwd 运行成功；`release-check --require-dist` ALL PASS。
- 独立 `DSH_HOME` + 新 profile `sb-rg-c40` 实测 `github:...#3d0a6aa`：
  首次被 pnpm 构建脚本闸门拦下（预期），写入报错打印的 `allowBuilds` 键后重试安装成功（42.4s）；
  安装目录含 `dist/{index,host,client}.js`、无 `src/` / `scripts/`；宿主 0.3.0-rc.5 启动快照
  `plugin=0.21.0`、`capability=25`、`gaps=[]`、`installMode=packaged`、HMR available；
  `POST /recency-guard/api/action/reload` 返回 `refused` 并携带 packaged 重新安装提示。
- 本机真实 GitHub HTTPS `git ls-remote` 超时（>30s）：探针对 `bce37ad` 调 `updateBundle` 在
  5000ms 连接检查处失败（`failedAt:"spec-host"`、`kind:"timeout"`），profile 未改、旧版继续运行。
- 本地 Git 远端 `sb-rg-c41`（`v021→3d0a6aa`、`main→bce37ad`）：新 commit 未批准时
  `updateBundle` 报 `pendingBuilds` + `kind:"build-blocked"` 并 `restore` 回 0.21.0（独立快照
  `plugin=0.21.0`、`installMode=packaged`）；批准新键后重试 `application:"applied"`、
  `changed:true`、`version:"0.22.0"`，`prepare` 输出 `build: host + client ready`，宿主 PID 10700
  全程未重启，更新后快照 `plugin=0.22.0`、`installMode=packaged`、`gaps=[]`、`hmr.available:true`。
- 全新 profile `sb-rg-c42` 实测桌面 `pluginManager.installBundle` 等价流程：首次返回
  `application:"failed"` + `pendingBuilds`；带 `approvedBuilds` 重试返回 `application:"applied"`、
  `version:"0.22.0"`，宿主 PID 9420 未重启，快照 `plugin=0.22.0`、`capability=25`、`gaps=[]`。
- 桌面真机只读核验：宿主 PID 1028 监听 3081 未动，desktop profile Junction 解析版本 `0.22.0`；
  一次性沙箱与探针已清理。
- 首轮 CI（`51895287206`）/ Release（`51895293451`）暴露 `prepare` 日志污染 `npm pack --json` /
  `--silent` 输出（TD-64）；静默 `prepare` + 工作流 `--ignore-scripts` 修复后本地按工作流原样
  命令验证：`npm pack --json --dry-run --ignore-scripts` 解析 13 文件 / 375,540 B，
  `npm pack --silent --ignore-scripts` 输出单行文件名；全量 108/108 与 `release-check` 通过。
- CI 复跑（`7fd6c09`）run `51896469380`：`verify (node 22)` / `verify (node 24)` /
  `package (main)` 全部 `success`；Release run `51896487230`：lint / build / 108 测试 /
  tag=version / `npm publish --provenance` / registry 可见 / GitHub Release 全过；annotated tag
  `v0.22.0` 指向 `7fd6c09`。npm 侧 `latest=0.22.0`（published `2026-12-26T04:29:07.590Z`）、
  shasum `913bc031ef5b3ff6e760014f40165f20fdca6ad0`、13 文件、unpackedSize 1,356,511；
  GitHub Release 附 `dsh-recency-guard-0.22.0.tgz`（375,613 B）。
- 从 npm 安装真机：新建干净 profile `sb-rg-c43` 安装 registry 的 `dsh-recency-guard@0.22.0`，
  在宿主 `0.3.0-rc.5` 启动（端口 3098）：stderr 仅 crashpad；未鉴权快照 401，带 Cookie
  `POST /api/snapshot` 405；快照 `plugin=0.22.0`、`installMode=packaged`、`capability=25`、
  `gaps=[]`、`journalMalformed=0`、`corrupt=false`、`hmr.available:true`。

## [0.21.0] - 2026-12-26（已发布；npm `latest`，shasum `d010866a5323f74ba1176a84c9d75f5ca03532d2`）

本轮主题：**生命周期、隐藏页性能与存储健壮性治理**（审计 cycle-32）。不新增用户能力面，
修掉 7 处真实运行缺陷 / 契约断链、1 处治理配置漂移与 1 处复杂度超预算，并补齐对应回归。

### Fixed

- **自动恢复定时器跨拆卸泄漏（生命周期 P0）**：`scheduleAutoRestore()` 原先裸调
  `setTimeout(...).unref()` 且丢弃句柄；面板重载 / 插件卸载落在 1.5s 窗口内时，旧实例
  仍会触发 `restore()`，对已 dispose 的上下文写状态与决策。现在由
  `AutoRestoreScheduler` 单句柄幂等调度，`shutdown()` 先置 `disposed` 再同步 `dispose()` 取消
  定时器，之后不再排程。新增 `tests/unit/auto-restore-scheduler.test.ts`。
- **标签页隐藏期间轮询仍在请求宿主**：`poll-adaptive.ts` 文档承诺「隐藏时暂停」，但
  `GuardPanel` 的 `afterLoad` 只判断 `polling`，后台仍每 5–15s 拉快照与图谱。现在
  `shouldSchedulePoll(polling, pageVisible())` 闸门阻断隐藏轮询；`visibilitychange`
  先清定时器，恢复可见时立即补拉并重新续接轮询链。
- **稳定性评分永不随时间愈合**：`stabilityScore` 只取历史末尾 6 条迁移做衰减，迁移永不过期
  ⇒ 恢复后累计 6 次迁移，评分永久停在 `0.225`（长期 alarm）。现在衰减只统计最近 10 分钟
  窗口内的迁移（坏时间戳忽略、不产生 NaN），窗口过后回到阶段权重（`recovered = 0.9`）。
  新增 `tests/unit/stability-recency.test.ts`，数学模型文档同步。
- **本地包嵌套 chunk 改动漏检**：运行指纹原先只读 `dist` / `lib` 顶层 JS，拆包产物位于
  `dist/chunks/**` 时同版本改代码不写 `update` 事件。现在有界递归（深度 4、最多 256 个文件、
  跳过符号链接、按名称排序）收集 `.js/.mjs/.cjs`。
- **journal 半行尾部吞掉下一条事件**：崩溃留下无换行半行后，下一次追加会粘在坏行尾部一起
  变成坏行。现在追加前读最后一个字节，非换行先补 `\n`（同步/异步同语义，读取失败不阻断）；
  正常结尾不插空行。新增 `tests/unit/store-robustness.test.ts`。
- **`snapshot.json` 损坏对面板不可见**：存储层已报告 `corruption.snapshot`，但快照投影只保留
  state/decision、诊断卡从不渲染 `corrupt`。现在快照投影 `snapshot/files`（文件清单有界 8 条，
  无 corruption 输入保持旧两字段兼容），诊断卡新增「持久化文件完整性」行，中英文文案同步。
- **治理配置漂移**：`.cycles/config.yml` 的 `e2e_cmd` 从不存在的 `npm run test:tool` 改为
  `npm run test:e2e`（`tests/host/tool.test.ts`）。
- **读路由方法守卫缺失**：5 条 GET 读路由（snapshot/graph/isolation/lifecycle/archives）
  的 handler 不检查 `req.method`，`POST /recency-guard/api/snapshot` 实测返回 200；
  虽无写入副作用，但运行行为偏离 `ROUTE_SURFACE` 的 `method: 'GET'` 声明，也把跨站
  方法误用当成合法读取。现在读面统一 `rejectWrongMethod(req, res, 'GET')`：非 GET
  返回 405 + `allow: GET`，与动作路由对称；`tests/host/routes.test.ts` 遍历全部 5 条读
  路由断言 405/allow/文案。

### Changed

- **`store.ts` 按领域边界拆分（复杂度 136 → 42）**：1317 行超预算文件拆为
  `store-contract.ts`（持久化契约/默认值/形状守卫，复杂度 8）、`backup-store.ts`
  （最近与版本时间线备份，复杂度 29）、`bundle-identity.ts`（包版本/运行指纹/mtime，复杂度 67）、
  `store.ts`（journal/state/snapshot/decision 与损坏留痕，666 行，复杂度 42）。
  `store.ts` 公开导出面保持不变，历史 import 零改动。
- **测试规模**：102 → **106/106**（Core 53 / Host 11 / Client 31 / Contract 11）。

## [0.20.4] - 2026-12-16（已发布；npm `latest`，shasum `f0589a53ee7f8b8b0a5e43b4bab38cea1c626f41`）

本轮主题：**数学模型读数的诚实性与数值正确性**（审计 cycle-31）。不新增能力，
修掉三处「读数与标签互相矛盾 / 迭代精度泄漏」的模型缺陷，并把 CI/Release 的
官方 Action 升到 v7（Node 24 运行时）。

### Fixed

- **cycle-31 审计：控制带只算下越界，上越界被写成「过程受控、均在带内」**：
  休哈特单值-MR 图的双侧控制限都承载「特殊原因」信号，旧实现只看 `gap < LCL`，
  一个异常变长的间隔（崩溃变稀）会得到 `breaches: []` 与「过程受控：N 个间隔均在
  [LCL, UCL] 带内」的假陈述。现在 `ControlBand` 新增 `upperBreaches: number[]`
  （上越界间隔序号），「过程受控」只在**双侧**都没有越界时成立；label 分别给出
  「失控（变密）」「失控（变稀）」「失控（变密 + 变稀）」三种结论与白盒数值。
  兼容性：只增字段（快照 JSON 向后兼容），`breaches` 语义不变（下越界）。
- **cycle-31 审计：马尔可夫平稳分布的幂法用四位小数取整概率，概率质量泄漏**：
  `markovAnalysis` 的幂法直接乘展示层 `row.probabilities`（1/3 → 0.3333，行和
  0.9999），每轮漏掉 0.01% 概率质量 —— 实测三分循环链平稳分布和 0.9941、
  `monitoring` 0.2964 而非 0.3、`converged:false` 的伪「未收敛」。现在幂法改用
  内部**精确**转移矩阵 `counts / total`（无迁出阶段仍按吸收态自环 1），展示字段
  `probabilities` 保持四位小数不变；实测同一三分链 `converged:true`、
  `monitoring 0.3 / crashed 0.1 / deciding 0.1`。
- **cycle-31 审计：加载耗时 EWMA 低于 LCL 时仍写「在带内」**：`loadTimeEwma`
  的 `alert` 只看向上越界（变快不是风险，语义正确），但 label 在
  `level < LCL` 时仍声称「在 [LCL, UCL]ms 带内」。现在该分支如实输出
  「低于下控制限（变快，非风险）：EWMA … < LCL …」，受控文案只在带内时出现。

### Changed

- **CI / Release 的官方 Action 升到 v7**：`actions/checkout@v7`（v7.0.1）、
  `actions/setup-node@v7`（v7.2.0）、`actions/upload-artifact@v7`（v7.0.2），
  消除 v4 在 Node 24 runner 上的 Node 20 弃用注解。已核对三者 `action.yml`
  仍接受本仓库用到的输入（`fetch-depth` / `node-version` / `cache` /
  `registry-url` / `name` / `path` / `if-no-files-found` / `retention-days`）；
  checkout v7 的禁 fork PR（`pull_request_target`/`workflow_run`）行为与本仓库
  `push`/`pull_request` 触发面不冲突。实跑验收：CI run `49731006592`
  （verify node 22/24 与 package (main) 全绿，0 annotations）、Release run
  `49731534525`（publish + GitHub Release 全绿）；npm `latest=0.20.4`
  （13 文件、provenance），从 registry 干净安装到 `sb-rg-c33` 后在宿主
  `0.3.0-rc.2` 上快照 `25/14`、`gaps=[]`、`snapshotMs=4`。

### Tests

- `tests/unit/observability-math.test.ts`：新增 10 条回归断言 —— 变稀过程上越界
  点名第 5 个间隔且 label 不冒充受控；受控过程上越界为空；三分循环链幂法收敛
  且平稳分布 0.3/0.1/0.1（展示概率仍是 0.3333）；持续变快 EWMA 837ms < LCL 987ms
  且 label 报「低于下控制限」。测试文件基线仍为 **102/102 全绿**（Core 50 /
  Host 11 / Client 30 / Contract 11）。

## [0.20.3] - 2026-12-15（已发布；npm `latest`，shasum `13cfbc21af7da65cc14cd19d58edec197594c0ef`）

本轮主题：**结构收口与清单机器门**（审计 cycle-25）。不新增能力，关闭 TD-6
（分区索引共享读改写窗口），并给社区 manifest 加机器比对；真实 tarball 安装
复验又发现并关闭 TD-27（Config 可选 peer 的 `require(esm)` 宿主竞态）。

### Added

- **GitHub Actions CI/CD**：`ci.yml` 在 push `main` / PR 上跑 Node 22/24 双矩阵
  （`npm ci` → lint → build → test → `release:check` → 打包冒烟），`main` 额外产出可安装
  tarball artifact；`release.yml` 由 `v*` tag 驱动，校验 `tag == package.version` 后
  `npm publish --provenance`、轮询 registry 可见性、创建带 tarball 的 GitHub Release。
  发布不再依赖某台机器的 `npm login`（本机 401 也能发版）。
- **`scripts/release-check.mjs`**：把版本五落点（package / lock 两处 / manifest /
  CHANGELOG / README 兼容表）与「`engines.dsh` 开放下限、`compat.hosts` 同源、
  `.npmrc` 无明文 token、`dist` 双产物存在」折成一条可执行门；`--tag` 校验 tag，
  `--notes` 从 CHANGELOG 抽出 Release body。`npm run release:check` 可直接跑。
- **`docs/agents/ci-cd.md`**：两条流水线、`NPM_TOKEN` Secret、tag 发版步骤、失败排障
  （EOTP / 403 覆盖 / provenance）与回滚口径。
- **`scripts/ci-runtime.mjs`**：CI 没有 DSH 桌面安装，从 npm 拉公开的
  `@deepseek-ai/dsh@0.3.0-rc.2` 到 `runtime/dsh`，再装最小 harness 并扁平化，
  让 Host / Contract 层（含故障注入）在托管 runner 上**真跑**而不是跳过。
- **宿主开发依赖对齐 0.3.0-rc.2**：`@deepseek-ai/dsh-*` 全部从 0.2.2-rc.1 升到
  0.3.0-rc.2，cordis 4.2.0 / cordis-plugin-{loader,include,timer} 1.2/1.2/1.3、
  schemastery 3.20.0；补 `dsh-error` / `dsh-hmr` / `dsh-home-paths` 等 0.3.0
  新增 peer。`npm ci` 在干净树上可复现，102/102 在 rc.2 运行时下通过。
- **降级注册的直断言**：`tool.test.ts` 新增「tool.degraded !== true」。此前少装一个
  peer 会让 `defineTool` 解析失败、静默走降级注册（schema 变空），后续断言只报
  「actions 为空」，根因被掩盖。

- **每分区引用文件**：`.recency-guard/partitions/<key>.json`（16 位 hex 文件名 +
  原子写）；`apply()` 只写本分区引用，`partitions.json` 降级为派生镜像；
  `readPartitionIndex()` 读取镜像 ∪ 引用（同键引用覆盖），「引用已写、镜像未写」
  的分区仍然可见。
- **rescue 分区合成**：`bin/rescue.mjs` 同时读镜像与引用；显式 `--project <key>`
  在索引/引用缺失但分区目录存在时仍放行。
- **manifest 机器门**：`capability.test.ts` 逐条比对 `dsh-plugin.json` 的
  `x-routes` / 工具名 / 面板 id / 权限 / `compat.hosts` 与真实注册面。
- **`x-host-compat`**：社区 manifest 顶层声明 `open-ended` / floor / verified /
  gate；`compat.hosts` 改单一 `">=0.2.1-rc.5"`。
- **`fs.write.backups` 权限**：显式申报外部 `backupRoot` / `RECENCY_GUARD_BACKUP_ROOT`
  的写权限（未配置时休眠）。
- **`event-watch` 直接测试**：`tests/unit/event-watch.test.ts` 覆盖订阅缺席降级、
  500ms 尾缘防抖、dispose 清定时器/幂等、detect 失败走 onError。

### Fixed

- **cycle-29 审计：超大请求体不再继续吃内存**：`readBody` 旧实现越过 64 KiB
  只 `reject`（Promise 结算），`data` 监听器仍在把后续分片 push 进数组 ——
  「上限」只截断了错误信息，没截断内存。现在超限即停止累积、释放已缓冲内容
  并 `resume()` 排空剩余报文（不 destroy，响应还要写出去）。
- **cycle-29 审计：patch 回读「可解析但缺行」不再谎报成功**：并发写入把
  profile patch 覆盖成别的合法内容时，旧实现只要「还能解析」就返回 `ok:true`，
  调用方记成「守护行已安装」，崩溃时那行根本不存在。现在三态判定：一致 /
  含全部刚追加的行（重排也算成功，审计以盘上为准）/ 缺行（失败且**不回滚**，
  免得抹掉他人的合法改动）；不可解析才回滚。
- **cycle-29 审计：归档清单先于搬迁落盘**：旧顺序「先 rename 条目、后写
  manifest」，进程死在中间会留下有产物却没清单的目录，`listArchives` 直接
  跳过 —— 用户看到「归档了但列表为空」。现在先写 `incomplete:true` 计划清单，
  搬完再原子覆盖为完成态；`listArchives` / `archives` 工具会标注未完成。
- **cycle-29 审计：React 类型对齐宿主 0.3 的 React 19**：dev 依赖从
  `react@18.3` / `@types/react@18.3` 升到 19.x（客户端只经模块表取宿主
  React，运行时不打包第二份），与 DSH 0.2.3+ 的 React 19 客户端运行时一致。
- **cycle-28 审计：npm tarball 不再冒充 1985 年构建**：npm pack 固定把 `dist` 的
  mtime 写成 `1985-10-26T08:15:00Z`，c25 发布形态实测 `builtAt=1985…`；现在识别
  该哨兵，`builtAt=null`、`stale=null`，有源码时也不拿 1985 做「旧产物」比较。
- **cycle-28 审计：回滚后计数不被启动写回**：级联刹车回滚已清零
  `crashSeq` / `abnormalExitSeq`，但启动收尾又用回滚前算出的 `abnormalSeqNext`
  覆盖，下一次崩溃立刻再次触发刹车；现在回滚后重读 state，保留回滚写入的计数，
  并跳过同轮重复恢复/禁用分支。
- **cycle-28 审计：状态对账保持头号嫌疑顺序**：`reconcileCrashedState` 旧实现把
  缺失项 append 到末尾，`[secondary]` + decision `[head, secondary]` 得到
  `[secondary, head]`；现在以决策 disable 为主序合并，保证 head 仍是 `auto[0]`。
- **cycle-28 审计：已有隔离的异常终止不再永远 hold**：恢复分支先判
  `recovering`，一旦 `autoDisabled` 非空就跳过 `applyAbnormalRecovery`；
  `abnormalExitSeq=5` 已越刹车阈值仍不置 `rollbackArmed`。现在异常终止分支优先：
  有名单只说明「已隔离过一个」，不说明「崩溃已过」，继续升级/到顶回滚；
  哨兵通道仍由 `crashedLastRun` 优先 hold。
- **cycle-28 审计：跨分区只读视图不再写对方目录**：读目标分区损坏 state 时，
  `noteCorruption` 会复制 `.corrupt` 并追加 journal note；viewer 改只读模式后
  只留内存降级标记，J9 断言无写痕迹。
- **cycle-27 审计：最近备份清单不再显示 `? · ?`**：`Store.listBackups()` 返回的是
  pathSafeName 后的文件名，`formatBackups()` 要的是 `{bundle, writtenAt}`；新增
  `Store.listBackupEntries()` 读取备份文件内的原件，`tool backups` 改用它。
  作用域包 `@scope/pkg` 不再显示成 `@scope_pkg-<hash>`；损坏备份仍列出但不伪造时间。
- **cycle-27 审计：时间线按 `savedAt` 排序**：旧实现按文件名（版本号开头）字典序，
  `1.10.0` 会排在 `1.9.0` 前，`pruneVersionedBackups()` 可能把较新的版本当最旧删掉；
  现在行内读取 `savedAt` 升序、无效时间回退文件名，`retain` 保留真正最新的版本。
- **cycle-27 审计：注册回报只说真话**：`registerRoutes()` 的 `add()` 捕获注册异常后
  仍会回报 `onRegister`，契约自检会把注册失败的路由当已注册。现在只有
  `register()` 成功才回报；失败进 `logError`。
- **cycle-27 审计：history limit 边界**：0/负数/NaN 回退默认 40，正数向下取整并封顶
  200，避免空历史假象或超大读取；新增纯函数与单测。
- **cycle-27 审计：备份/状态异步写权限收紧**：配置备份可能含插件密钥，异步写入
  从 `0644` 统一为 `0600`（与 sync 决策/指针写一致）；非 Windows 平台测试断言。
- **TD-6 关闭**：`apply()` 的同步首写不再触碰共享索引；强杀窗口结构性消失。
- **风险频率越界**：`riskFactors().crashFrequency` 夹到 `[0,1]`，病理计数不再
  顶穿 0.2 权重。
- **rescue 选错分区**：默认分区按 `Date.parse(lastSeenAt)` 降序，非 ISO 时间
  （如 `t`）不再因字典序排在 ISO 之后；不可解析时间排最后。
- **manifest 漏路由**：`x-routes` 补 `/recency-guard/api/action/reload`，
  与源码 10 条一致。
- **TD-27 Config 兼容**：`createRequire()` 在全新 profile（schemastery 3.20 +
  `cosmokit` ESM）里触发 `ERR_REQUIRE_ESM_RACE_CONDITION`，`Config` 退化为
  无 `~standard.validate` 的纯对象，Cordis 0.3 `resolveConfig` 抛 TypeError，
  插件不激活。改为模块级 `await import()`（TLA）并给 fallback 补标准 schema
  校验器；新增「标准 schema 协议」与「无 schemastery 临时目录」两道契约门。
- **`dsh-tools` 同样去 `require` 竞态**：`loadDefineTool()` 改动态 `import()`
  并模块级缓存，`defineToolAvailable` 与真实注册读同一个事实（c25 实测第一次
  `require` 失败、第二次成功，诊断曾自相矛盾）。
- **事件订阅 dispose 幂等**：`watchPluginChanges` 的 disposer 加 `disposed`
  幂等门；dispose 后的事件不再起定时器。
- **源码安装兼容门同步**：`package-lock.json` 根部的 `engines.dsh` 与
  lockstep peer 范围仍残留 `<0.3.0-0` 三段上界；`file:` / 源码安装读 lock 时
  会被旧门挡住。已与 `package.json` 的开放式下限同步，并新增契约回归门
  （lock 根声明必须与 `package.json` 同值）。
- **README 兼容表与 semver 语义门**：README 仍写着旧三段上界，与
  `package.json` 的 `>=0.2.1-rc.5` 不一致；新增契约门同时断言 README 表与
  `engines.dsh` 同值、当前 `0.3.0-rc.1` 在
  `includePrerelease:true` 语义下满足开放下限。
- **Windows 盘符根锚点**：`normalizeWorkspace()` 旧实现把 `..` 当作可弹出
  任意段，`D:/foo/../../bar` 会得到相对路径 `bar`（正确应为 `d:/bar`），
  让不同工作区可能落到同一分区键。现在盘符先剥离为根锚点，根上的 `..`
  被吸收；`tests/host/isolation-journey.test.ts` 增加 5 条边界断言。
- **uniform 贝叶斯权重**：`bayesRisk(blend:'uniform')` 旧实现只替换
  `crashFrequency`，`recency` / `experimental` 仍用 0.5 / 0.3 的旧权重，
  三项和超过 1 后被 clamp 掩盖。现在 uniform 三项都按 1/3 乘**未加权**因子；
  `tests/unit/risk-bayes.test.ts` 增加两项因子与「三项和 ≤1」回归。
- **跨分区备份根**：`partition-snapshot.ts` 旧实现硬编码
  `backupPolicy.customRoot:false`，且重建目标分区 Store 时不传 `backupRoot`；
  配置了自定义根的环境里，跨分区视图会谎报默认备份路径。现在
  `GuardViews` 透传实际生效的 `Store.backupRoot`，视图按同一判据计算
  `customRoot`；`tests/host/isolation-journey.test.ts` J8 覆盖自定义/默认两态。

### Docs

- 新增 design §25（含 §25.6 Config 可选 peer 兼容）、api §0.0n、verification
  §8.11；TD-6 改关闭，新增 TD-24~27；README / tech-debt / conventions /
  market-submission / research 版本锚点同步 0.20.3。
- cycle-29：`x-host-compat.verified` 补 `0.3.0-rc.2`（真机实测宿主），契约门对
  `0.3.0-rc.1` / `0.3.0-rc.2` 各断言一次；verification §8.16 记录本轮四修复与
  两代 rc 宿主、真机 env 锁现场；tech-debt 新增 TD-45（环境性退出与插件崩溃
  在退出码上不可区分）与 TD-46（npm `latest` 仍是 0.20.0，发布待凭证）。

## [0.20.2] - 2026-12-13（仓库版；npm 尚未发布）

本轮主题：**现场保护、磁盘读取边界与启动窗口**（审计 cycle-24）。不新增能力，
把已有 25 项能力的失败面补成可复核的闭环。

### Added

- **runtime stamp**：`link:` / `file:` / `workspace:` / 相对路径依赖在版本号不变时，
  用 `package.json` + 入口 + `dist`/`lib` JS 的 `mtime|bytes|count` 指纹识别本地产物
  变化，写 `update` 并标 `evidence:'runtime-stamp'`；首次只建基线，远程 npm 包不扫描。
- **`StepSpan.skipped`**：执行记录区分「成功 / 失败 / 已跳过 / 执行中」；reload 的
  `refused` / `unavailable` 不再显示成失败。
- **内联危险动作确认**：reload / archive 改用 `role="alertdialog"` 面板内联确认条，
  不再调用会冻结 DSH WebView 的原生 `confirm`。

### Fixed

- **rescue 现场保护**：`restore` 对 `applied` 记录要求 `currentHash === afterHash`；
  apply 后现场被外部改动时拒绝回插；record / 分区键 / bundle 名逐字段校验；
  `status` 按 pid 存活解释 boot 标记，不再把运行中进程误报成未干净退出。
- **磁盘输入形状**：state / decision / verdict / evidence / snapshot / journal /
  cooccurrence / reload 历史 / 归档 manifest / 备份 / 指针文件全链路校验；
  `decisionPath` 拒绝 `..`、反斜杠、盘符与绝对路径；依赖名与 patch 路径必须留在
  bundle 内。
- **坏请求体**：POST body 超过 64 KiB、截断 JSON、非对象一律 400，不再当空参数
  执行默认动作。
- **原子写**：哨兵、state、decision、归档 manifest/reset 统一 fsync 原子写；
  同毫秒备份/归档目录追加序号，避免互相覆盖。
- **corruption 标记闭环**：对应文件成功重写后清除 state/decision/snapshot 的
  corruption 标记（`.corrupt` 现场与 journal note 保留），长驻会话不再因一次坏文件
  永久关闭变更检测。
- **启动窗口**：退出哨兵在 Guard 构造后、任何 await/effect 前安装；启动记录提前，
  失败只 warn；哨兵等 state 对账成功落盘后才消费；形状坏的 `crashed` 文件仍按崩溃现场处理，\n  对账后消费，不再永久残留。
- **PID 复用**：观测层按 pid 多值归因；同 pid 旧 marker 按启动时刻判 `pidReused`，
  不误判 self-reload；`markCrashedSync` 保留真实启动时刻，崩溃年龄不再恒 0。
- **成功步骤摘要**：`endStep` / `recordStep` 成功时也保留 `reason`，面板不再全是
  「无摘要」。

### Security

- 依赖名、bundle 名、分区键、rescue `--project` / `--bundle`、指针路径、patch 路径
  全部做越界拒绝；`archive.directoryBytes` 改用 `lstat`，不跟随符号链接。

## [0.20.1] - 2026-12-13（仓库版；npm 尚未发布）

本轮主题：**崩溃归因与刹车状态机的闭环修复**（审计 cycle-23）。

### Fixed

- **崩溃归因错位**：`crash-detected` 写端新增 `pid` / `startedAt` 锚点；
  `deriveObservations` 改为 pid → `at` → detail「启动于 …」→ 事件前最近启动
  四级归因。旧实现把「上次运行以退出码 N 结束」记到**下一次启动**头上，
  同一次崩溃的退出时 + 启动时双记录还会被算两次，扭曲 `confirmRounds`、
  Weibull 形状与恢复耗时。可靠死亡时刻（带 `exitCode` 的哨兵 `at`）优先，
  检测时刻不覆盖；异常终止标 `crashTimeReliable:false`，不参与生存分析。
- **`recoveryMs` 真正可判定**：只在「可靠死亡时刻 → 下一次启动，且下一轮
  最终未崩溃」时给样本；不可判定保持缺席，绝不补 0。
- **级联刹车名单丢失**：刹车轮不再把 `autoDisabled` 替换成「仅 head」，
  保留完整名单并写 `rollbackPrime`；回滚只信 prime（其次决策 `disable[0]`、
  名单第一个），不再从末尾猜。回滚成功后清零 `crashSeq` / `abnormalExitSeq`，
  否则下一轮崩溃立即再次刹车。
- **`restore` 保留错对象**：首要嫌疑改取名单第一个（写入顺序 head 在前），
  旧实现取最后一项，稳定后会把真正的 head 放回来，崩溃循环复发。
- **`lastRecoveryVerdict` 被覆盖**：`publishDecisionOnCrash` 重新读最新 state，
  不再用崩溃前读到的 `...state` 盖掉刚写入的 verdict。
- **`enabled=false` 旁路**：`recover()`（含工具与异常终止路径）在总开关关闭时
  返回 `terminatedBy:'disabled'`，只记录不关闭；刹车分支也不再置回滚标记。
- **`reload.force` 丢失**：工具 `execute` 真正透传 `force`；工具描述补 `reload`。
- **面板跨分区动作**：查看其它分区时 recover/restore/archive/reload 按钮禁用，
  `runAction` 内兜底拒绝并提示（动作只作用于宿主当前分区）。
- **快照写读**：`snapshot.json` 同步写改 `writeFileAtomicSync`；读坏时保留
  `.corrupt`、写 degraded note、跳过本轮 install/update diff，只重建基线
  （旧实现静默返回 `{}`，会把全部已装 bundle 当新安装，污染 recency 排名）。
- **配置边界**：`maxAutoDisable` / `confirmRounds` / `backupRetain` 入口归一化；
  `pruneVersionedBackups` 对 `retain<0` 至少保留 1 份（旧实现会删光全部备份）。
- **空名单恢复/回滚半闭环**：`restore` 与 `rollbackToPreCrash` 在
  `autoDisabled=[]` 时不再直接返回；清回滚标记、清崩溃计数（仅回滚）、
  发布空决策，并把状态机从 `stabilizing` 收回 `recovered`。旧实现会让
  面板永远停在「恢复中」，回滚标记也可能永久挂着。
- **回滚 prime 有效性**：显式 head / `rollbackPrime` 必须是 `autoDisabled`
  里真实存在的一项，陈旧 prime 会回退到名单第一个；否则循环无一项命中
  「头号」，会把全部插件放回，违背「保留头号嫌疑」。
- **文档口径**：能力 25（14 exposed）/ 工具 9 action / 路由 10 条 / 测试 100；
  修正 `survival.ts` 形状阈值注释与 `markov.ts` 未收敛契约注释；research/06
  如实标注「同版本本地改动不可见」盲区。

### Added

- **面板 reload 入口**：`PanelAction` 增 `reload`，按钮带确认；`status.reload`
  与面板共用 `reloadView()`，`reloadView` 不再零消费。
- **观测归因直接测试**：`tests/unit/observations.test.ts`（四级归因、双记录去重、
  恢复耗时口径、孤立记录不造观测）。
- **快照损坏测试**：`tests/unit/snapshot-corruption.test.ts`（`.corrupt` 现场、
  degraded note 去重、原子重建基线）。
- **状态机补测**：`cascade-brake-rollback` 补 `rollbackPrime` / 计数清零 /
  `restore` 首要嫌疑取第一个；`versioned-backup` 补 `retain≤0/NaN`。

### Changed

- **面板/命令单次读 journal**：`panelSnapshot` 一次读 1000 行后把同一份结果
  传给排名/观测/风险/校准/预防性读数；`status` 同样单次读盘。`recentEventsFloor`
  改用 journal 窗口长度，不再把 1000 条窗口谎报成 16 条。
- **风险频率分母**：`deriveRiskInputs` 的 `observations` 从恒为 1 改为
  journal 启动 note 总数；`suspectHits / observations` 不再退化成原始计数
  （旧实现几次命中就把频率项顶满，与「历史频率最弱」的模型假设相反）。
  journal 截断时该分母是下界，至少为 1。
- **版本派生锚点**：`package-lock.json` 根部与 `packages[""].version` 从
  `0.16.0` 同步到 `0.20.1`；发版核对命令加入 lockfile 一致性检查。

## [Unreleased]

### Changed（cycle-22，未发布）

- **client 侧大文件拆分（零行为变更，拆实现留桶）**：
  - `PanelCards.tsx`（1159 → 21 行）：卡片按组拆到 `panel-cards-{format,core,risk,decisions,calibration}.tsx`，
    原文件保留纯 re-export 桶，GuardPanel 等消费方零改动。
  - `panel-model.ts`（901 → 12 行）：投影函数按功能域拆到 `panel-{format,stage,metrics,decisions,partition}.ts`，
    原文件保留纯 re-export 桶，测试桶 `panel-model-export.ts` 与各卡片零改动。
- **client 侧静态源码扫描测试更新**：两个读源文件文本的测试（panel-card-layout、preventive-card、
  panel-snapshot-nullability）把文件定位指到拆分后的实现文件，断言语义不变。
- 拆分后最大 client/panel 文件 779 行；client 边界（不 import host/node）由契约测试保持。

### Changed（cycle-21，未发布）

- **拆分巨型 `src/index.ts`（2101 → 449 行，零行为变更）**：`class Guard` 按功能域拆成
  单链继承，方法体逐字搬迁（仅 `private → protected` 让上层经 `this` 访问）：
  `guard-state`（字段/构造/生命周期/注册面集合）→ `recency-facts`（嫌疑排名/冲突/崩溃历史的
  同步+异步变体）→ `surface/guard-views`（只读投影：panelSnapshot/status/graphData 等）
  → `lifecycle-actions`（boot/崩溃决策/恢复/隔离/归档/重载动作）→ `index.ts` 空壳 Guard。
  Loader 四件套（name/inject/Config/apply）按 dsh 规范留在包根（`package-surface.zh.md` +
  postmortem 0001：多导出会丢 inject），导出面仍只有四件套（契约测试逐名核对）。
  继承链单向无环；崩溃同步路径（publishDecisionOnCrash 闭包）未引入 await。
  验证：tsc/lint/build 零错、98/98 测试全绿。

### Changed（cycle-20，未发布）

- **宿主版本兼容性改为开放式下限**：`engines.dsh` 从枚举三分支+`<0.3.0-0` 上限改为
  `>=0.2.1-rc.5`，6 个 `@deepseek-ai/dsh-*` peers 改为 `>=0.2.2-rc.1`。
  宿主实测用 `semver.satisfies(v, range, {includePrerelease:true})`，枚举式要解决的
  预发布排除根因已消失；开放下限让 0.3+/未来 rc 都能安装。cordis/schemastery
  大版本契约不动。`dsh.compatibility.dshReleases` 收敛为单条开放声明 + `policy`。
- **运行时 fail-soft 兜底**：`pm.listBundles/listPlugins` 抛错时落 `degraded`
  journal note 并返回空，守护 fiber 不崩（开放式版本兼容的风险对冲）。
- **功能域纯净化**：顶层 `src/adapters/patch/` 收口层从**零消费方死 re-export**改为
  真实入口 —— `guarded-rows.ts` 改经它引用（不再绕过直连 host 内部实现）。
  保留 adapter 域是评估器 Q5「外部服务隔离」硬判据所需；新增契约测试钉死
  `src/` 顶层域封闭（host/client/shared/adapters，无第五域）+ adapter 有真实消费方。

## [0.20.0] - 2026-11-14

本轮主题：**吸收参考插件精华补真实差距 + 发布链闭环**（cycle-18）。
取经来源：dsh-anic（重载三铁律）、dsh-compat-guardian（fsync 原子写 / CAS）、
dsh-ops（坏行容错 / 错误码词表）、dsh-context（seq 地板契约）。

### Added

- **热重载闭环**（取经 dsh-anic 三铁律）：新工具 action `reload` 与路由
  `POST /recency-guard/api/action/reload`。判据是「运行实例 revision ⇄ 当前
  dist revision」（不是 dist 是否比 src 旧）；三态 `scheduled / refused /
  unavailable` 诚实降级——headless 无 hmr 服务时返回 unavailable 且零写入。
  in-flight 握手先落盘再触发（跨实例状态机：重载后的新实例启动时把上一实例
  的请求补记为 reloaded，幂等）。史账有界 FIFO 50，损坏文件先备份 `.corrupt`
  再重建（静默销毁证据不允许）。
- **产物新鲜度判据升级**：apply 时记录本实例加载的 dist revision
  （内存 + 分区旁路文件双载体，TTL 24h），重载判据不再对 dist 重复确认。
- **journal 坏行计数（degraded 白盒）**（取经 dsh-ops fold.js）：解析层返回
  `malformed` 计数，面板诊断卡新增「事件日志完整性」行——三态严格区分
  `null`（旧宿主未报 = 未知）/ `0`（本次读取确认完整）/ `>0`（N 行读不出，
  行保留在盘上、轮转时自然愈合）。坏行不是消失，是计数。
- **seq 地板契约**（取经 dsh-context）：面板快照新增 `recentEventsFloor`——
  客户端由此如实表达「快照里第一条事件之前还有多少条被裁掉」。与省略计数
  互补：计数说「少了多少」，地板说「从哪开始」。数据流卡的 journal 环节
  显示地板数。
- **错误码 + 补救词表**（取经 dsh-ops bash-runtime-failure）：工具调用类错误
  升级为 `[RG_UNKNOWN_ACTION]` / `[RG_MISSING_BUNDLE]` 前缀 + 「补救：…」
  尾注——code 供模型/脚本按枚举分支，remedy 指名下一步。
- **图谱功能域维度**：能力节点携带 `domain`（observe/decide/recover/present/
  govern/tool，shared 契约层字段）；图例新增第四个正交开关「功能域」
  （chip 首字徽标 + 计数，计数取原始图不随过滤缩水）。
  `filterGraph` 支持 `hiddenDomains`。
- **防御修复**：`filterGraph` 的 `onlyConnectedWith` 收到运行时 `undefined`
  （JS 调用方/旧回放不受类型约束）时按 null（不过滤）归一，不再把 undefined
  当中心点取闭包导致整图静默滤空。

### Changed

- **原子写断电幸存三件**（取经 dsh-compat-guardian）：`writeFileAtomicSync`
  从「tmp + rename」升级为「`'wx'` 独占创建 + 循环写满 + `fsyncSync` + rename +
  0600 权限」。rename 原子性只保证名字换过去，不保证数据落盘——断电后
  rename 的目标可能是空文件；崩溃决策文件恰是断电后重启最需要完整的载荷。
  行为变更：故障点从 `writeFileSync`（EISDIR）挪到 `openSync('wx')`（EEXIST），
  相关测试断言已按新故障点更新（不变式不变：抛出的必须是原始错误码）。
- patch 三件套（patch / patch-yaml / patch-scalar）归位 `src/host/adapters/patch/`
  —— 它们就是 YAML↔patch-row 的外部格式适配器，adapter 层是语义归位而非
  迎合评估器（Q5「No adapter layer」的修复走的是真结构，不是应付）。
- 能力清单 24 → 25（新增 `guard.govern.reload`）；工具 action 8 → 9；
  路由 9 → 10；步骤名新增 `reload-self`（scheduled/refused 都留痕）。

### Fixed

- **Q5 循环依赖假阳性（根因修复）**：`patch.ts:143` 注释里的同形文本
  `` `from './patch.ts'` `` 被基于正则的 import 图工具当成 import 边构成自环。
  注释措辞改写消除假阳性；契约测试注释同步修正（此前的「basename 前缀匹配」
  归因是错的——判据自己也会骗人，归因必须来自实测）。
- **README 发布事实漂移**：npm shasum 更正为 registry 实况
  `ef564eb0…`（此前误抄本地 pack 的临时值）、发布日期更正为 2026-11-13、
  PR #14917 归属更正为 v0.18.1 描述更新。预防纪律：shasum/日期这类
  「发布后才存在的事实」一律以 registry 为源，不再手抄进 README。

### Security

- 原子写产物权限收紧到 0600（守护决策/指针文件含 profile 路径等本机信息）。

## [0.19.0] - 2026-11-13

cycle-17：命令窗口显示根修复（tool.call.toolview keyed slot 卡片 +
ANSI 序列级剥离）、产物新鲜度三态、失败退避阶梯、跨分区串扰双向竞态修复、
归档重置（manifest 先读后搬 + 不继承旧结论）、桌面热重载旅程。
详见 GitHub Release v0.19.0 与 `docs/agents/design.md` §21。

## [0.18.1] - 2026-11-12

描述修订版（无代码变更）；awesome-dsh-plugin 条目描述更新（PR #14917）。

## [0.18.0] - 2026-11-12

研究闭环落地 + 崩溃循环级联刹车兜底：刹车判据单源化
（`escalationExhausted`）、刹车豁免确定性证据、刹车回滚语义、
零依赖救援 CLI（bin/rescue.mjs + 宽度对拍）。

[Unreleased]: https://github.com/xuanyuanchumo/dsh-recency-guard/compare/v0.20.0...HEAD
[0.20.0]: https://github.com/xuanyuanchumo/dsh-recency-guard/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/xuanyuanchumo/dsh-recency-guard/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/xuanyuanchumo/dsh-recency-guard/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/xuanyuanchumo/dsh-recency-guard/compare/v0.17.0...v0.18.0
