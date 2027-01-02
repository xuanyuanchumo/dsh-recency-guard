# 插件更新规范（dsh-recency-guard → 桌面端 dsh）

> 本文回答「改完这个仓库的代码后，怎么把新版装进桌面端 dsh」。
> 面向 agent 与维护者；所有命令都在本仓库根目录执行。

## 1. 发布前置检查（每次更新必跑）

```bash
npm test          # 四层分层测试（Core 53 / Host 11 / Client 31 / Contract 11 = 106；以输出为准）
npm run lint      # tsc --noEmit --noUnusedLocals --noUnusedParameters
npm run build     # esbuild 双产物 dist/index.js + dist/client.js
npx tsc --noEmit  # 类型检查（lint 的超集验证）
```

四项全零错误才允许进入打包。宿主层测试需要 `runtime/`（`npm run extract-runtime` 可重建）。
发布面校验（四锚点 / manifest / 市场 YAML）见
[verification.md](./verification.md) §7。

## 2. 版本同步纪律（四锚点）

`package.json` 的 `version` 是**安装侧唯一真相源**，但发布面有四个必须同值的锚点：

| 锚点 | 文件 |
| --- | --- |
| 1 | `package.json` → `version` |
| 2 | `README.md` 顶部版本行 |
| 3 | `docs/agents/` 的当前版本引用（`api.md` / `design.md` / `architecture.md` 标题） |
| 4 | `dsh-plugin.json` → `version` |

**顺序固定**（反了会造出 npm 上不存在的版本）：

```text
改四锚点 → build/typecheck/lint/test 全绿 → git tag v<version> → npm publish → GitHub release
```

- 先 publish 后改锚点 ⇒ npm 上是新版本、仓库里是旧版本，用户按源码装到的东西与 npm 不一致；
- 先 tag 后改锚点 ⇒ tag 指向的提交里 `package.json` 还是旧值；
- 四锚点漏一个 ⇒ README / 安装器 / manifest 各说各话（v0.14.0 起点就是这个形态：
  `package.json 0.14.0` / 提交信息 `v0.15.0` / tag `v0.11.4` / npm `latest 0.12.1`）。

核对命令见 [conventions.md](./conventions.md) §6.2。每轮循环升一次 minor（功能）或 patch（修复）；
ANIC eval-runner 以版本变化作为评估缓存失效信号之一，版本没变会误用旧缓存。
文档同步点：`README.md`（版本记录一行）、`docs/agents/api.md`（契约变更一句话清单）、
`.cycles/intent/intent.md`（需求表，若本轮有需求变更）。

## 3.1 紧急修复流程（v0.11.1 事故复盘，2026-11-08）

宿主自动升级后插件被移出 profile / 启动致命时按此顺序处理：

1. **先读崩溃日志**（`%APPDATA%\@deepseek-ai\dsh-desktop\logs\crash-*.log`），
   找 `fatal load failure` 的栈 —— 它直接指向是哪个插件、哪一行。
2. **核对宿主运行时版本**：`strings app.asar | grep '"@deepseek-ai/dsh-tools"'`，
   与 `engines.dsh` / peer 范围对照。cycle-20 起范围为开放式下限
   （`>=0.2.1-rc.5` / `>=0.2.2-rc.1`），不再需要为每个预发布分支加枚举行；
   宿主用 `includePrerelease:true` 放行预发布。若装不上，优先查是否低于下限，
   而不是版本线没枚举。
3. **止血**：插件管理器禁用崩溃嫌疑插件（`plugin_manager set_plugin`），
   并确认 profile `dsh.profile.bundles` 里本插件仍在（被闸门移除时手动补回）。
4. **修代码**（本次三类缺陷：预发布范围、boot 抛出、失效写锁）。
5. **干净沙箱验证**：用与宿主**完全相同**的 dsh 版本安装 + 启动 + 看 journal。
6. 版本号 patch +1（示例 0.11.1）→ **改四锚点** → 测试/构建 → `git tag v<version>` → npm publish → GitHub release
   （顺序见 §2；先 publish 后改锚点会造出仓库里不存在的版本）。

## 3.2 更新到桌面端 dsh（三种路径）

### 路径 A：npm 发布后更新（推荐，生产形态）

发布动作已交给 GitHub Actions（见 [`ci-cd.md`](./ci-cd.md)），本机不再需要 `npm login`：

```bash
npm test && npm run build && npm run release:check   # 发布前置（§1）
git push origin main                                  # 先让 tag 指向已对齐四锚点的提交
git tag v0.25.0 && git push origin v0.25.0            # 触发 Release：publish + GitHub Release
```

流水线里已经包含 lint / build / test / `tag == package.version` 校验 / `npm publish --provenance`，
发布说明直接取自 CHANGELOG。只需在仓库配置一次 Secret `NPM_TOKEN`（Automation 类型）。

发布后核对（registry 侧事实）：

```bash
gh run list --workflow release.yml --limit 3
npm view dsh-recency-guard version
npm view dsh-recency-guard dist-tags.latest
```

> 应急时仍可本地发布：`npm publish --access public`（仓库根 `.npmrc` 用 `${NPM_TK}` 注入令牌）。
> 不要用 `npm unpublish` 回滚；同版本不可覆盖，错误版本应 deprecate 后立刻发修复版。

然后在桌面端 dsh：

```bash
dsh plugin --profile desktop add dsh-recency-guard
# 已安装时更新：
dsh plugin --profile desktop update dsh-recency-guard

# 锁定版本（推荐，避免 latest 落后/超前于文档）：
dsh plugin --profile desktop add dsh-recency-guard@latest   # 或显式 @<已发布版本>
```

### 路径 B：本地直装（开发验证形态）

```bash
npm run build
dsh plugin --profile desktop add file:/D/Projects/TraeProjects/dsh-recency-guard
```

本地直装**必须先 build**：`dsh plugin add file:` 只跑 `files` 里声明的产物拷贝，
不执行构建；`dist/` 过期会装进旧代码。（`npm install` 会顺带触发 `prepare` 构建一次，
但改了源码后仍要显式重跑 `npm run build`。）

### 路径 C：GitHub 源码安装与热更新（桌面端）

不经过 npm 发版，直接从 GitHub 源码提交安装；`dist/` 不入库，由 `package.json` 的
`prepare -> node scripts/build.mjs --quiet` 在安装期现场构建（自包含、cwd 无关，只依赖 esbuild）：

1. 取完整 40 位 commit：`git ls-remote https://github.com/xuanyuanchumo/dsh-recency-guard.git refs/heads/main`。
2. 桌面端 **Plugins → 安装插件 → Git 仓库** 粘贴 `github:xuanyuanchumo/dsh-recency-guard#<40位commit>`；
   CLI 等价于 `dsh plugin --profile <沙箱profile> add github:xuanyuanchumo/dsh-recency-guard#<commit>`。
3. 首次安装会被 pnpm 依赖脚本闸门拦下：桌面端点 **「允许这些脚本并重试」**；CLI 把报错里打印的
   确切包键写入 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds:` 后重试（键按报错原文复制，会钉 commit）。
   若失败后该文件留下 `...: set this to true or false` 占位行，改为 `true` 或删除后再重试（避免重复键）。
4. 更新 Git 副本：Discover 中插件索引若给出同仓库、同目录、钉完整 commit 的新 spec，点更新；
   或卸载后以新 commit 重装。插件管理器走 `updateBundle`（Git 副本）或 remove + install：
   先停旧实例、再装新提交并重跑 `prepare`；有 HMR 时由 `reconcileProfile` 热替换，无需重启；
   失败时回滚旧副本。没有 HMR / `package-moved` / 不可热替换模块会返回 `restart-required`。
5. 移到新 commit 后 `allowBuilds` 旧键不再覆盖新键，更新时会再次要求批准；这是 pnpm 对
   Git 依赖按提交授权的安全边界，不是插件故障。

> 面板「重载插件」/`guard.govern.reload` 只重读当前安装目录磁盘上的 `dist`，不会拉取新提交；
> packaged 副本（npm 或 GitHub `prepare` 后只有 `dist/` 无 `src/`）会在确认条与
> `status.reload.installMode === 'packaged'` 明确提示走重新安装 + HMR。

## 3.3 宿主起不来时的离线救火（可写 rescue，v0.16）

崩溃循环导致宿主起不来时，面板/工具/路由全不可达；用 rescue 离线把决策里的插件从
profile bundle 列表摘掉，让宿主能重新启动：

```bash
# 1) 先只读看现场（绝不写盘）
node bin/rescue.mjs status   --profile-dir "<profile目录>"
node bin/rescue.mjs decision --profile-dir "<profile目录>"
node bin/rescue.mjs rescues  --profile-dir "<profile目录>"

# 2) 看计划（dry-run，默认不写）
node bin/rescue.mjs apply --profile-dir "<profile目录>" --reason "崩溃循环止血"

# 3) 确认后落盘，再启动宿主
node bin/rescue.mjs apply --profile-dir "<profile目录>" --yes

# 4) 事后回插（按原 index 精确复原；中断后 --resume）
node bin/rescue.mjs restore --profile-dir "<profile目录>" --resume --yes
```

判据与纪律：

- 不带 `--yes` **绝不写** profile；不要手工编辑 `package.json` 绕过两阶段记录
  （restore 依赖记录里的原 index，手改会让回插位置错位）。
- 退出码 `3` = 现场已变 / 记录不可信 ⇒ **停下来人工核对**，不要反复重试。
- 记录在 `<profile>/.recency-guard/rescue/<uuid>.json`，`rescues` 可读；
  它们是审计事实，不要手动删除。

## 4. 热更新重载

- **三类触发面**（不要混为一谈）：
  1. 本地 `link:`/`file:` 改完 `npm run build` 后，点面板「重载插件」或调用
     `guard.govern.reload`（工具 `reload` action / `POST /recency-guard/api/action/reload`）：
     先校验产物 freshness 与运行实例 revision，通过后 `hmr.runExclusive(() => reconcileProfile())`；
     旧实例先把 `in-flight` 落 `reload-history.json`，新实例启动时补记 `reloaded`。
  2. GitHub 源码安装（Git 副本）：由插件管理器 `updateBundle` 换新 commit（或卸载后重装新 commit），
     `prepare` 重建 `dist`，HMR 自动热替换；插件自身的 `reload` 只重读当前安装目录的 `dist`，
     **不能**拉取 GitHub 新提交（packaged 副本会在确认条和 `status.reload.installMode` 说明）。
  3. 宿主没有 `hmr` 服务（headless/SDK）或 HMR 报告不可热替换：动作返回 `unavailable` 或
     管理器返回 `restart-required`，按提示人工重启；本插件不硬 inject `hmr`。
- 重载纪律（本插件特有）：守护行、journal、分区索引、重载史账全部在 profile 目录下，
  重载/重启都不丢；但**崩溃路径上的状态只认磁盘**——任何「先改内存再落盘」的
  改法都违反本插件的同步 IO 铁律。

## 4.1 归档重置（升级 / 事故复盘后重新开始）

- **何时做**：宿主代际升级后旧决策不可比；或一次事故复盘完成，要从**最新 node_modules 事实**
  重新推嫌疑（不继承旧结论）。
- **怎么做**：面板的「归档重置」按钮，或工具
  `{ "action": "archive", "reason": "升级宿主后重新基线" }`；
  HTTP 动作是 `POST /recency-guard/api/action/archive`（只接受 POST；带过期 `expectedRevision` 返回 409 且不执行）。
- **语义**：归档 = **搬走 + 留档**。manifest 必须在 rename **之前**读取（搬走后再读，摘要会永远报 0：
  crashSeq / autoDisabled / journalEvents 全空）；重置后从当前磁盘事实重建，不继承旧结论。
- **只读核对**（宿主活着 / 挂了都能用）：

  ```bash
  node bin/rescue.mjs archives --profile-dir "<profile目录>"
  ```

- **不要**手工删除 `.recency-guard/` 来"重置"：那会丢掉崩溃证据链与审计行，也让分区索引失配。
  归档是唯一保留证据的重置方式。

## 5. 更新后验证（最小用户旅程）

1. 重启/重载后打开面板（侧栏 → 插件守护）；
2. 诊断卡确认「插件版本」= 刚发布的版本号；
3. 跑 `recency_guard` 工具 `action=status`，确认 facts 里有「插件版本」「问题反馈」两行；
4. 若本轮改了守护行/决策逻辑：在沙箱 profile（sb-rg-*）跑一次崩溃注入旅程后再上桌面端。

## 6. 沙箱纪律

- 沙箱验证用独立 profile（`sb-rg-*` 前缀），绝不碰 desktop/web 主力 profile。
- 沙箱崩溃是预期行为（注入假插件触发守护），崩溃后检查 `.recency-guard/projects/<键>/`
  的 journal/decision/state 三件套与 rescue CLI 输出。
