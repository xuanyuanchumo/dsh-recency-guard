# CI / CD 与发布

面向维护者：说明本仓库的两条 GitHub Actions 流水线、发布一个版本的实际步骤，以及失败时怎么排障。
目标只有一个：**发布动作不再依赖某台机器的本地 npm 登录状态**，且「代码 / 清单 / 文档 / tag」四者不一致时发不出去。

---

## 1. 两条流水线

| 文件 | 触发 | 做什么 | 不做什么 |
| --- | --- | --- | --- |
| [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | push `main`、PR、手动 | Node 22/24 双矩阵：`npm ci` → `lint` → `build` → `kb:check` → `check:boundaries` → `test`（112）→ `release-check` → 打包冒烟；`main` 上再产出一份可安装 tarball artifact（保留 30 天） | 不发布、不改版本、不建 Release |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml) | push `v*` tag、手动（默认 dry-run） | 同一套门（含 `kb:check` 与 `check:boundaries`）+ `tag == package.version` 校验 → `npm publish --provenance` → 轮询 registry（最长 15 分钟）→ 建 GitHub Release 并附 tarball | 不在 `main` 上自动发版；首次运行不覆盖已存在版本（失败重跑 `run_attempt>1` 可在版本已存在时跳过 publish 继续收尾） |

为什么只在 `windows-latest` 跑：README 明确写的是「Windows 真机实测，Linux / macOS 未验证」。
用 ubuntu 跑绿会制造一个项目自己不敢承诺的平台结论；Node 22 对齐开发机、24 对齐宿主运行时（`v24.22.3`）。

官方 Action 统一用移动主标签 **v7**（cycle-31 升级，TD-51）：`actions/checkout@v7`（v7.0.1）、
`actions/setup-node@v7`（v7.2.0）、`actions/upload-artifact@v7`（v7.0.2）。v4 在 Node 24 runner 上
会给出「以 Node 20 为目标被强制在 Node 24 跑」的弃用注解；v7 全部以 Node 24 为运行时，
且三者 `action.yml` 仍接受本仓库用到的输入（`fetch-depth` / `node-version` / `cache` /
`registry-url` / `name` / `path` / `if-no-files-found` / `retention-days`）。
checkout v7 新增的「禁止 fork PR 的 `pull_request_target` / `workflow_run` 检出」与本仓库
`push` / `pull_request` 触发面不相交。升级 action 主版本前先核对上述输入面，再让 `main` 的 CI 实跑验收。

Host / Contract 层需要 `runtime/`（真实宿主清单与 harness 包）。托管 runner 上没有 DSH 桌面安装，
所以流水线在测试前跑 `node scripts/ci-runtime.mjs`：从 npm 拉 `@deepseek-ai/dsh@0.4.0-rc.2`
（公开包）解到 `runtime/dsh`，再装最小 harness（cordis 4.3 / loader·include·group 1.3 / timer 1.4 / app-boot / schemastery 3.21 等）
并做扁平化 junction。**不是跳过 Host 层**——`npm test` 仍是完整的分层测试（112 项），包括故障注入。
升级宿主时改 `DSH_RUNTIME_VERSION`（以及 package.json 里对齐的 devDependencies）即可。

`ci-runtime.mjs` 只装白名单：完整 `@deepseek-ai/dsh` 的依赖里有未发布包
（历史上如 `@deepseek-ai/dsh-llm-mock-server@0.3.0-rc.2`），直接 `npm install` 会 ETARGET。

为什么 CI 里还要跑 `release-check`：版本号在 `package.json` / `package-lock.json`（两处）/ `dsh-plugin.json` /
`CHANGELOG.md` / README 兼容表共五个落点，历史上真的漂移过（TD-28、TD-46）。这条门把五个落点折成一次断言：

```bash
npm run release:check                 # 本地，不要求先 build
node scripts/release-check.mjs --require-dist --tag v0.20.3 --notes .tmp/release-notes.md
```

它检查：五处版本同值、`engines.dsh` 仍是开放下限（不含 `<` / `||`）、`compat.hosts` 与 `x-host-compat.floor`
同源、README 兼容表同值、CHANGELOG 有该版本小节、`dist/index.js` / `dist/client.js` 存在、`.npmrc` 不含明文 token。
发布说明直接从 CHANGELOG 的对应小节抽出，避免「Release body 和 CHANGELOG 各写一份」。

---

## 2. 一次性配置（仓库 Secret）

Release 需要仓库 Secret **`NPM_TOKEN`**：npm 账号里创建 **Publish / Automation** 类型的令牌
（Automation 令牌绕过 2FA，CI 必需；普通 Publish 令牌在开启 2FA 的账号上会 `EOTP`）。

```bash
# 在仓库目录执行；令牌从环境变量读，不落盘、不进 shell 历史
gh secret set NPM_TOKEN --repo xuanyuanchumo/dsh-recency-guard --body "$env:NPM_TK"
gh secret list --repo xuanyuanchumo/dsh-recency-guard
```

> 本机 `.npmrc` 用 `${NPM_TK}` 引用令牌、仓库内 `.npmrc` 用 `${NPM_TOKEN}`；Release 步骤会把同一个
> Secret 同时注入 `NODE_AUTH_TOKEN` / `NPM_TOKEN` / `NPM_TK`，两种写法都能工作。

`GITHUB_TOKEN` 由 Actions 自动提供，用于建 Release（`permissions: contents: write`）。
`--provenance` 需要 `id-token: write`（已声明）且仓库公开（当前为 public）。

---

## 3. 发布一个版本

前置：版本已 bump 到 `package.json`、`package-lock.json`（`version` 与 `packages[""].version`）、
`dsh-plugin.json`，CHANGELOG 有 `## [x.y.z]` 小节，README 版本锚点同步（`npm run release:check` 全绿）。

```bash
npm run lint && npm run build && npm test
npm run release:check

git add -A && git commit -m "chore(release): x.y.z"
git push origin main

git tag vx.y.z
git push origin vx.y.z        # ← 这一步触发 Release 流水线
```

流水线跑完后核对：

```bash
gh run list --workflow release.yml --limit 3
gh release view vx.y.z --repo xuanyuanchumo/dsh-recency-guard
npm view dsh-recency-guard version dist-tags --json --registry=https://registry.npmjs.org
```

预发布版本（版本号含 `-`，如 `0.21.0-rc.1`）会自动发到 `next` dist-tag，不动 `latest`。

首次实跑（2026-12-15，0.20.3）：CI run `49469104637`（Node 22/24 各 102/102），
Release run `49469610386`（publish + Release 全绿）；npm 侧 `latest=0.20.3`。
从 registry 安装到干净 profile（`sb-rg-c31`）后在宿主 `0.3.0-rc.2` 上快照 `25/14`、`gaps=[]`。

v7 升级后实跑（2026-12-16，0.20.4）：CI run `49731006592`（verify node 22/24 与
package (main) 全绿）、Release run `49731534525`（publish + Release 全绿）；
四个 check-run 的 `annotations_count` 均为 **0**（v4 的 Node 20 弃用注解消失）；
npm 侧 `latest=0.20.4`（shasum `f0589a53ee7f8b8b0a5e43b4bab38cea1c626f41`、13 文件）。
从 registry 安装到干净 profile（`sb-rg-c33`）后在宿主 `0.3.0-rc.2` 上快照 `25/14`、`gaps=[]`、`snapshotMs=4`。

0.21.0 实跑（2026-12-26）：CI run `51885958805`（Node 22 / Node 24 与 package (main) 全绿）、
Release run `51885976817`（lint / build / 106 测试 / tag 校验 / `npm publish --provenance` / GitHub Release 全绿）；
npm 侧 `latest=0.21.0`（shasum `d010866a5323f74ba1176a84c9d75f5ca03532d2`、13 文件、unpackedSize 1,348,698），
GitHub Release 资产 `dsh-recency-guard-0.21.0.tgz`（372,375 B）。从 registry 安装到干净 profile
（`sb-rg-c39`）后在宿主 `0.3.0-rc.5` 上快照 `25/14`、`gaps=[]`、`journalMalformed=0`、`snapshotMs=4`，
读路由 `POST /api/snapshot` 返回 405。

0.22.0 实跑（2026-12-26）：首轮 CI `51895287206` / Release `51895293451` 暴露
`prepare` 日志污染 `npm pack --json` / `--silent` 输出（TD-64）；静默 `prepare` +
工作流 `--ignore-scripts` 修复并重指 `v0.22.0` 后，CI run `51896469380`
（Node 22 / Node 24 与 package (main) 全绿）、Release run `51896487230`
（lint / build / 108 测试 / tag 校验 / `npm publish --provenance` / GitHub Release 全绿）；
npm 侧 `latest=0.22.0`（published `2026-12-26T04:29:07.590Z`、shasum `913bc031ef5b3ff6e760014f40165f20fdca6ad0`、
13 文件、unpackedSize 1,356,511），GitHub Release 资产 `dsh-recency-guard-0.22.0.tgz`（375,613 B）。
从 registry 安装到干净 profile（`sb-rg-c43`）后在宿主 `0.3.0-rc.5` 上快照 `plugin=0.22.0`、
`installMode=packaged`、`25/14`、`gaps=[]`、`journalMalformed=0`、`corrupt=false`；未鉴权 401、
带 Cookie `POST /api/snapshot` 405。

**只想演练、不发布**：

```bash
gh workflow run release.yml --ref vx.y.z -f dry_run=true
```

`dry_run=true` 仍会跑全部门、打包、上传 artifact，只跳过 publish / Release。

---

## 4. 失败时怎么排障

| 症状 | 原因 | 处置 |
| --- | --- | --- |
| `npm publish` → `EOTP` / `E401` | 令牌是普通 Publish 类型而账号开了 2FA，或 Secret 为空 | 重新创建 **Automation** 令牌，`gh secret set NPM_TOKEN` 后重跑 |
| `403 You cannot publish over the previously published versions` | 同版本已存在 | 不能覆盖：bump 版本；npm 只在 72 小时内允许 unpublish 且限制严格 |
| `--provenance` 报 `id-token` / sigstore 错误 | 仓库转私有，或缺少 `id-token: write` | 私有仓库去掉 `--provenance`；权限块不要删 |
| `tag 版本与 package.version 同值` FAIL | tag 与包版本不一致 | 删 tag（`git tag -d` + `git push origin :vx`）后按正确版本重打；不要靠改 tag 绕过 |
| registry 3 分钟仍不可见 | npm 侧同步延迟 | 流水线会失败在「等 registry 可见」；先用 `npm view` 复核，确认已上架可重跑 Release（会跳过 publish 之后的步骤？不会——重跑会撞「已存在」，改用 `gh release create` 手动补 Release） |
| CI 在干净 runner 上挂某个测试 | 测试依赖了本机路径 / 沙箱 / 宿主 | 优先把环境**造出来**（如 `scripts/ci-runtime.mjs` 装真实宿主）；确实只能在本机验的层，显式标注并说明「CI 未覆盖」，不要伪装通过 |

**发布后的文档收口**：npm 上的 shasum、发布日期属于「发布后才存在的事实」。发布成功后把 README 顶部
「未发布」注记、版本记录表、CHANGELOG 标题里的「npm 尚未发布」一并改掉，再提交一次 `docs(release): x.y.z`。
这条不做，README 会继续对用户说「latest 还是 0.20.0」——那正是 TD-46 记录的漂移形态。

**回滚**：npm 不允许用同版本重发。错误版本的正确处置是 `npm deprecate` 标记 + 立刻发一个修复版本；
`npm unpublish` 只在 72 小时内、且无依赖者时才可能成功，不要把它当常规回滚手段。
GitHub Release 可以删/改，但它不是用户安装的来源，优先级低于 npm。

---

## 5. 没有 CI 时的等价命令

```bash
npm ci
npm run lint
npm run build
npm test
npm run release:check
npm pack                 # 产出 dsh-recency-guard-<version>.tgz
```

本地发布（不推荐，仅应急）：仓库根 `.npmrc` 指向官方 registry 且用 `${NPM_TK}` 注入令牌，
`npm publish --access public` 即可；令牌缺失时会 401，不要改成明文写进 `.npmrc`（`release-check` 会拦）。