# 验证手册（dsh-recency-guard）

> 本文件回答一个问题：**「怎么证明这个插件真的能防崩溃」**。
> 只写可执行的命令与可复现的判据。凡不能复现的结论，都不写进来。

## 0. 一句话

本插件的验证必须覆盖三层：**单元/契约层**（逻辑对不对）、**沙箱运行层**
（插件能不能在真实 dsh 里激活）、**对抗层**（崩溃时到底拦不拦得住）。
只跑第一层就宣布"能防崩溃"，是自欺。

---

## 1. 静态与单元层（每次改动必跑）

```bash
npm run build            # esbuild 双产物：dist/index.js + dist/client.js
npx tsc --noEmit         # 类型
npm run lint             # 类型 + 未使用符号
npm run kb:check         # 知识库/技能 frontmatter、链接、SKILL_SURFACE 与索引同步
npm run check:boundaries # 新代码 400 行硬上限 + 历史超长文件只减不增基线
npm test                 # 分层运行器：Core 56 / Host 12 / Client 31 / Contract 13 = 112（以输出为准）
```

判据：**四条全零错误**。分批跑会掩盖相互影响，必须顺序跑完。

补充：复杂度预算（Q7）

```bash
node .dsh/skills/ai-native-iteration-cycle/scripts/band-detector.mjs "<repo>" --threshold 0.15
```

判据：**无 `OVER_BUDGET`**（单文件复杂度不超过预算 100，上限带 115），脚本 report 模式 exit 0。
脚本可能同时输出 `WARNING(N hotspots)` 与 Western Electric 统计漂移告警：拆分/新增文件会改变
文件均值与标准差，历史上正常序列也可能触发规则；这不是超预算，需结合 `COMPLEXITY HOTSPOTS`
最大复杂度与 `overBudgetCount=0` 判读（cycle-32 实测 `routes.ts` 92、`overBudgetCount=0`）。
`patch.ts` 曾因校验器膨胀到 142 被判 OVER_BUDGET，拆分见
[design.md](./design.md) §7。

### 1.1 v0.20.2 审计补丁验证（2026-12-13 实测）

| 检查 | 命令/入口 | 实测结果 |
| --- | --- | --- |
| 类型 + 未使用符号 | `npm run lint` | 0 错误 |
| 双产物构建 | `npm run build` | `dist/index.js` + `dist/client.js` 成功 |
| 全量测试 | `npm test` | **102/102**（Core 50 / Host 11 / Client 30 / Contract 11） |
| 沙箱宿主 | `sb-rg-c23` · `dsh 0.3.0-rc.1` · node `v24.22.3` | 插件 `0.20.2`；`buildFreshness.stale=false` |
| 能力闭环 | `GET /recency-guard/api/snapshot` + `/graph` | 25 项 / 暴露 14 / 缺口 0；节点 25 · 边 54 |
| 数据面 | 5 条 GET | 5/5 = 200；`corrupt` 三项全 false；`journalMalformed=0` |
| 坏请求体 | POST 截断 JSON / 70 KiB body | 均 **400**，不执行默认动作 |
| 危险动作 | POST `reload` 合法 body | 200 `refused`；执行记录为「已跳过」而非「失败」 |
| 坏哨兵 | `boot-crashseq-race` + `rescue-cli` 单测 | 形状坏的 `crashed` 仍路由到 crashed、对账后消费；`rescue status` exit 2 且写明「无法解析」 |
| 面板确认 | 浏览器点「重载插件」/「归档重置」 | 出现 `role="alertdialog"` 内联确认条；取消零副作用；无原生 confirm 冻结 |
| 离线逃生 | `rescue status/history`（sandbox + desktop 只读） | exit 0；desktop 活 pid 显示「同 pid 进程仍在运行」，不再误报未干净退出 |

> 沙箱重启采用强杀进程（无优雅退出），因此 journal 会累积
> `crash-detected` 与级联刹车记录 —— 这是**测试动作的真实证据**，不是产品缺陷；
> 生产判断仍以 `state.crashedRun` / 残留哨兵 / 稳定态为准。

---

## 2. 沙箱运行层（安装与激活）

### 2.1 沙箱必须用 shipped 模板创建，**不要手写版本 pin**

```bash
dsh sb-rg-c5 --from-default-profile web --help    # 只建 profile，不启动
dsh plugin --profile sb-rg-c5 add "link:D:/Projects/TraeProjects/dsh-recency-guard"
dsh --profile sb-rg-c5 --port 3081 --no-open
```

> **为什么不能手写 `@deepseek-ai/dsh-base: 0.2.1-rc.5`**：桌面端运行时是
> `0.2.2-rc.1`，而 0.2.1-rc.5 的官方包与它**不兼容**。实测启动日志会刷出
> 二十余行
> `dsh: disabling profile plugin row "…": Plugin …@0.2.1-rc.5 is incompatible with dsh 0.2.2-rc.1`
> —— 插件不是崩了，而是**整排被静默禁用**。这比崩溃更难查：进程活着、端口在听，
> 功能全没了。
>
> shipped 模板的 `package.json` 里 `dependencies` 是空的，官方 bundle 由运行时
> 自己解析 —— 不存在版本 pin 漂移问题。

### 2.2 启动判据（逐条看日志，缺一不可）

| 判据 | 通过 | 失败意味着什么 |
|---|---|---|
| 无 `dsh: skipping profile bundle` | 必须 | peer 不兼容，插件静默失效 |
| 无 `dsh: disabling profile plugin row` | 必须 | 与运行时版本不兼容 |
| 无 `dsh: warning: N entry did not activate` | 必须 | `apply` 抛异常，整插件未激活 |
| 端口可探活、有 token 行 | 必须 | 没起来 |

**实测踩过的坑**：`apply` 里直接读 `ctx.configEditor`（未写进 `inject`）会抛
`cannot get property "configEditor" without inject`。日志只有一行
`warning: 1 entry did not activate`，端口照常监听 —— 极容易当成"启动成功"。
读可选服务必须包在 try 里，见 [conventions.md](./conventions.md) §5.1。

### 2.3 挂载方式

用 `link:`（Windows 上落成 Junction）。改 `dist/` 后**重启沙箱即生效**，
不必反复 `plugin add`。`file:` 会拷贝，源码改了不生效。

---

## 3. 路由层（运行时数据面）

插件注册 **10 条路由**（5 条 GET + 5 条 POST）。**鉴权以当前宿主实测为准**：在 DSH 桌面
运行时 `0.3.0-rc.5` 上，`Authorization: Bearer <token>` 或 `?token=` 直接打 API 都返回
**401**；必须先用浏览器入口 URL 换取会话 Cookie（`dsh-auth-*`），再用该 Cookie 访问 API
（`?token=` 是登录入口的一次性凭证，不是 API 参数）。逐条探测：

```powershell
$root = "D:\Projects\TraeProjects\dsh-recency-guard"
$line = Get-Content "$root\.tmp\sb-rg-c36.out.log" -First 1   # dsh web: http://.../?token=...
$token = ($line -split 'token=')[1].Trim()
$base = "http://127.0.0.1:3093"
$jar = "$root\.tmp\c36.jar"
curl.exe -s -c $jar -o NUL "$base/?token=$token"               # 换 dsh-auth-* Cookie
$gets = @('/recency-guard/api/snapshot','/recency-guard/api/graph',
          '/recency-guard/api/isolation','/recency-guard/api/lifecycle',
          '/recency-guard/api/archives')
foreach ($p in $gets) {
  $code = curl.exe -s -b $jar -o NUL -w "%{http_code}" "$base$p"
  "$p -> $code"
}
# 未鉴权必须 401；方法守卫：POST 读路由 / GET 动作路由应 405
curl.exe -s -o NUL -w "%{http_code}" "$base/recency-guard/api/snapshot"
curl.exe -s -b $jar -X POST "$base/recency-guard/api/snapshot"        # 405 + allow: GET
curl.exe -s -b $jar "$base/recency-guard/api/action/archive"          # 405 + allow: POST
```

POST 五条（`recover` / `reenable` / `archive` / `restore` / `reload`）用最小合法 body 各打一次
（`curl.exe -b $jar -H "content-type: application/json" --data-binary '{...}'`）。
`reload` 在无 HMR 的 headless 下返回 `unavailable`（**零写入**），不是失败；有 HMR 时
请求会把实例换掉，探针放在最后。

判据：**5 条 GET = 200**、**未鉴权 = 401**、**错方法 = 405 + 对应 allow 头**；POST 动作
按 body 合法性返回 200/400/409。任一 500 都会把面板整块拖黑，属于可观测性设施的可用性缺陷，
不是"小问题"。实测曾出现 `isolation` / `lifecycle` 双双 500（RouteContext 缺
provider），修复后 9/9 通过；v0.20 新增 reload 后为 10/10。

---

## 4. 用户旅程（GUI，浏览器自动化）

### 4.1 步骤

1. 打开 `http://127.0.0.1:<port>/?token=<token>`。
2. **先关掉"预览版说明"对话框**（`button` 文本含「继续」），否则 `#root[inert]`
   会让所有点击超时（`element is inert`）。
3. 点侧栏 `button[aria-label="插件守护"]` 打开面板。

### 4.2 判据（DOM 文本直接对账，比截图更可核对）

| 区块 | 判据 |
|---|---|
| 头部 | 含 `插件守护` + profile 名 + 工作区路径 |
| 生命周期 | 含阶段名（空闲/监控中/崩溃/决策中/稳定中/已恢复）与迁移次数 |
| 量化指标 | 可判定项显示数值；**不可判定项必须显示原因**（"没有崩溃样本"等），不能显示 0 |
| 崩溃决策 | 有记录则列插件，无记录则显示空态文案 |
| 能力清单 | 能力总数 / 对外暴露 / 连通率 / 连通分量 + 注册·生产·消费表 |
| 缺口 | `没有发现能力缺口` |
| 项目隔离 | 分区列表 + 「数据面由宿主按当前工作区返回」说明 |

### 4.3 铁律验证：轮询不得重置用户缩放

```js
// 在页面上下文执行
const g = document.querySelector('svg g[transform]')
const before = g.getAttribute('transform')
ctrlWheel(-240)                           // Ctrl/⌘ + 滚轮 才缩放（v0.7.1 起）
const afterWheel = g.getAttribute('transform')   // 必须变化
await sleep(7000)                         // 覆盖至少一个轮询周期
// 断言：g.getAttribute('transform') === afterWheel
```

判据：`ctrlWheelChangedZoom === true` 且 `zoomSurvivedPolling === true`。
实测：`scale 0.5245 → 0.6032`，7 秒轮询期间 **零变化**。

> 用 Playwright 的 `page.mouse.wheel` 配 `keyboard.down('Control')` 产生**可信**滚轮事件；
> 合成的 `WheelEvent` 不会触发浏览器默认滚动，测不出"普通滚轮能滚动"。

### 4.4 面板必须自己滚动（v0.7.1 实测缺陷）

**症状**：面板下半部分（指标、能力清单、归档）看不到，页面怎么滚都不动。

**根因**（实测链路）：

```text
.centerCol   { overflow-y: hidden }        ← 祖先把溢出裁掉
.mainPanel   { height: 714px; overflow: visible }
.rg-panel    { height: 3965px }            ← 内容自然高度，超出部分被裁
document     { scrollHeight == clientHeight == 714 }   ← 整页不滚
```

**判据**：

```js
const p = document.querySelector('.rg-panel')
p.scrollHeight > p.clientHeight + 1        // 必须为 true
p.scrollTop = p.scrollHeight               // 必须滚得动
Math.abs(p.scrollTop + p.clientHeight - p.scrollHeight) <= 2   // 必须到底
```

并且滚到底后能看到**最后一个区块**（归档）。实测：`clientH=714 / scrollH=4076`，
`scrollTop` 到 `3361`，底部出现「归档」与归档清单。

**修复要点**：`height:100%` + `min-height:0` + `overflow-y:auto` + `overscroll-behavior:contain`
四件套缺一不可（只写 overflow 不限高，flex 子项仍按内容撑开，滚不起来）。

### 4.5 滚轮语义判据（v0.7.1）

| 操作 | 期望 | 实测 |
|---|---|---|
| 指针在图谱上，**普通滚轮** | 面板滚动，缩放不变 | `scrollTop 3057→3362`，transform 不变 |
| 指针在图谱上，**Ctrl/⌘ + 滚轮** | 缩放变化，面板不滚 | `scale 0.5245→0.6032`，scrollTop 不变 |
| 数据轮询期间 | 滚动位置与缩放都不被重置 | 7 秒内 `scrollTop` 与 transform 均稳定 |

滚轮不再默认缩放，是因为面板很高而宿主槽位只有一屏：滚轮被图谱吞掉后，
指针停在图上就**再也滚不到下方数据**。缩放入口保留在工具栏三个按钮上。

### 4.6 控制台判据

看**本次导航之后**的错误（`all: false`），不是整个页面生命周期：

```
Total messages: 0 (Errors: 0, Warnings: 0)
```

历史错误会混入（服务重启导致的 `ERR_CONNECTION_REFUSED`），不要误判。
真实缺陷例：滚轮 `preventDefault` 在 passive 监听器里失效 →
`Unable to preventDefault inside passive event listener invocation`，
后果是缩图同时滚页面。修复见 [conventions.md](./conventions.md) §5.2。

---

## 5. 对抗层（崩溃安全）

### 5.1 写入永远可解析

```powershell
node --import tsx scripts/repair-patch.mjs "$env:USERPROFILE\.dsh\profiles\<p>" --dry-run
```

判据：`现状：校验通过`。若非通过，dry-run 会列出待修行；去掉 `--dry-run` 后
自带 `.bak-<时间戳>` 备份并回读复核。

### 5.2 非法追加必须被拦下且文件不变

`tests/unit/patch-safety.test.ts` 已覆盖（`an invalid append is refused` +
`the file is byte-identical after the refusal`）。手工复核：

```ts
appendPatchText(patchPath, '- id: evil\n  name: @evil/pkg\n')   // => ok:false
```

### 5.3 崩溃重演（需要可崩溃的插件）

1. 在沙箱装一个**故意抛异常**的插件（`apply` 里 `throw`）。
2. 启动 → 进程退出、哨兵写入。
3. 再次启动 → 守护行的 `disabled` 表达式应在模块导入**之前**返回 true。
4. 判据：日志无该插件的崩溃栈，且 `.recency-guard/current.json` 指向的
   `decision.json` 里 `disable` 含该包名。

> 这一项目前由 `.cycles/verify/verify-report.md` 记录，尚未固化为自动化用例 ——
> 属于已知缺口，别当成"已验证"。

---

## 6. 证据归档

每轮循环把执行输出落到 `.cycles/cycles/cycle-<n>/test-reports/*.md`。
**只跑测试不写报告会被评估器判 Q2 FAIL**（`No test reports`），这是实测踩过的坑。

---

## 7. 发布面校验（v0.16.0 新增）

每次发版前，除 §1 的四条命令外，再跑下面三条。**任何一条不通过都不许 tag / publish。**

### 7.1 四锚点同值

```bash
node -e "const a=require('./package.json'),b=require('./dsh-plugin.json');console.log('pkg',a.version,'manifest',b.version,a.version===b.version?'OK':'MISMATCH');if(a.version!==b.version)process.exit(1)"
grep -n "v0\.16\.0\|0\.16\.0" README.md docs/agents/api.md docs/agents/design.md docs/agents/architecture.md dsh-plugin.json
```

判据：`OK`，且 README / 三份 agents 文档 / manifest 全部命中当前版本。

### 7.2 manifest 可解析且符合 schema

```bash
node -e "JSON.parse(require('fs').readFileSync('dsh-plugin.json','utf8'));console.log('parse OK')"
```

完整 JSON Schema 校验（需要网络取 schema；`$schema` 字段里是同一 URL）：

```bash
node -e "(async()=>{const s=await (await fetch(require('./dsh-plugin.json').\$schema)).json();const Ajv=require('ajv');const v=new Ajv({strict:false,allErrors:true}).compile(s);const ok=v(require('./dsh-plugin.json'));console.log('schema',ok?'OK':'FAIL');if(!ok){console.log(JSON.stringify(v.errors,null,2));process.exit(1)}})()"
```

判据：`parse OK` + `schema OK`。字段增删前先想清楚：**写不出代码依据的字段不要写**
（见 [design.md](./design.md) §16.2）。

### 7.3 市场投稿 YAML 可解析

```bash
node -e "const fs=require('fs');const t=fs.readFileSync('docs/market-submission.md','utf8');const m=t.match(/\`\`\`yaml\n([\s\S]*?)\`\`\`/);if(!m)throw new Error('no yaml block');const YAML=require('yaml');const d=YAML.parse(m[1]);console.log('keys',Object.keys(d).join(','));console.log('category',d.category);console.log('url',d.url);console.log('en',typeof d.description.en,'zh',typeof d.description.zh)"
```

判据：

- 能解析出对象，`description.en` 是字符串（该字段是必填）；
- `category` ∈ awesome-dsh-plugin 的合法取值（本项目用 `security`）；
- `url` 与 `package.json` 的 `repository.url` 指向同一仓库；
- 描述里出现 `: `（冒号+空格）时整段**带引号**，否则 YAML 会读成嵌套键；
- **不写** `tarball:` / `npm:` 键（前者会因文件名带版本号而静默 404；后者手写会被校验拒绝）。

### 7.4 `screenshots.json` 路径真实存在

```bash
node -e "const fs=require('fs');const list=require('./screenshots.json');const bad=list.filter(p=>!fs.existsSync(p));console.log('screenshots',list.length,'missing',bad);if(bad.length)process.exit(1)"
```

判据：`missing []`。声明了却 404 的图比不声明更糟 —— 市场详情页会直接破图。

---

## 8. 确定性冲突 / 贪心隔离 / 可写 rescue（v0.16 定稿）

### 8.1 确定性证据必须能回指原文

```bash
npx tsx tests/unit/conflict-findings.test.ts
npx tsx tests/unit/deterministic-evidence.test.ts
npx tsx tests/unit/unresolved-surfacing.test.ts
```

判据：

- 四类 finding（`declared-conflict` / `duplicate-service` / `dsh-version` / `missing-dependency`）
  都有正例与**沉默例**：没声明、范围不可判定、对手不在场 ⇒ 输出里**不出现**；
- 每条 finding 带 `source.file` / `source.line` / `declaration`，可回指原文；
- `unresolved` 能出现在 `status` 输出、`decision.json` 与 `recover` 结果里
  （静默吞掉 = 假装治好）。

### 8.2 贪心隔离与依赖联动

```bash
npx tsx tests/unit/quarantine-plan.test.ts
npx tsx tests/unit/crash-decision.test.ts
```

判据：

- **无声明 ⇒ 纯 recency 顺序逐位不变**（有双向排序夹具）；
- 关 X 会连带关依赖它的插件（闭包；环状依赖不死循环）；
- 配额按**整组**判定：整组放不进 `maxAutoDisable` ⇒ 一个都不动，残余进 `unresolved`；
- 受保护（官方/本插件/只读行）永不隔离；命中但全受保护 ⇒ 不行动，不用 recency 顶替。

### 8.3 可写 rescue（dry-run → 两阶段 → 中断恢复）

```bash
# 默认 dry-run：不写盘，只打印计划（退出码 0）
node bin/rescue.mjs apply --profile-dir "<profile>" --bundle dsh-bad-plugin

# 真正落盘（需显式 --yes）
node bin/rescue.mjs apply --profile-dir "<profile>" --yes
node bin/rescue.mjs rescues --profile-dir "<profile>"     # 只读：记录清单

# 中断恢复
node bin/rescue.mjs restore --profile-dir "<profile>" --resume --yes
```

判据（`tests/unit/rescue-cli.test.ts` 覆盖）：

- 不带 `--yes` **绝不修改** profile `package.json`；
- `prepared` 记录含 `beforeHash` / `afterHash` / 原 index；`restore --resume` 按哈希判定第二步是否生效；
- 回插按原 index 升序，回插后 bundle 顺序与隔离前一致；
- 现场哈希不符 / 记录被篡改 ⇒ 退出码 **3** 拒绝，文件不变（不是"尽力改一下"）。

### 8.4 契约门（v0.16 新增）

```bash
npx tsx tests/contract/panel-snapshot-nullability.test.ts
npx tsx tests/contract/client-host-boundary.test.ts
```

判据：全部 PASS。可空清单只允许放宽**宿主已证明可空**的字段；
client 仍不得运行时 import host（`import type` 豁免）。

### 8.5 竞态与降级（T14-08 真机修复）

```bash
npx tsx tests/unit/journal-append-race.test.ts
npx tsx tests/unit/boot-crashseq-race.test.ts
npx tsx tests/unit/state-reconcile.test.ts
npx tsx tests/unit/boot-degradation.test.ts
npx tsx tests/unit/quarantine-plan.test.ts   # roundBudget / 预算耗尽分支
```

判据：

- **journal append-only**：并发写不会用旧快照覆盖崩溃事件（`crash-detected` 仍在）；
- **state 对账**：哨兵在场且决策文件有 `disable` 时，`crashSeq` / `autoDisabled`
  被补回；无哨兵 / 非 `crash-recovery` / 空名单 ⇒ **不补**（幂等、不猜）；
- **CAS 清零**：干净启动只归零未被本轮崩溃改过的计数；崩溃后的 `crashSeq` 不被覆盖；
- **降级留痕**：启动编排的 catch 落 journal `note` + `degraded:true`，
  `commitPartitionIndex` 注入点可稳定复现失败分支；
- **死分支可断言**：`roundBudget(P)=P+1`，注入更小预算可命中 `terminatedBy:'cap'`。

### 8.6 v0.17 新增门禁（RQ3 / RQ4 / TD）

```bash
npx tsx tests/unit/preventive-wiring.test.ts        # RQ3：生产消费者 + 关闭链路零依赖
npx tsx tests/client/preventive-card.test.ts        # 面板预警卡（诚实空态/不可判定）
npx tsx tests/client/poll-adaptive.test.ts           # 自适应轮询纯函数 + 接线结构
npx tsx tests/contract/width-parity.test.ts          # rescue vs host 宽度逐字符对拍
npx tsx tests/unit/pure-projections.test.ts          # schemaVersion 纯解析/投影
```

判据：

- **RQ3 有生产消费者**：`grep "from.*preventive" src/` > 0（`preventive-view.ts` 消费
  `preventive.ts`），且 `PanelSnapshot.preventive` / `status.preventive` / 面板卡片都能显示；
- **只预警不行动**：关闭决策链路（`crash-decision` / `quarantine-plan` / `recovery-*`）
  对 `preventive` **零依赖**（源码扫描断言）；`composeCrashDecision` 参数无 preventive 字段；
- **代理诚实**：`loadTime` 单位是 `per-minute` 启动频率（不是毫秒加载耗时），
  `source.note` 原样上屏；样本不足 ⇒ `defined:false` + `reason`，不填 0；
- **跨实现对拍**：同一语料下 `rescue.mjs` 与 `tool-text.ts` 的 `displayWidth` /
  `padWidth` 逐条相等，并校验**绝对期望值**（防止「一致地错」）；
- **schema 版本**：`schemaVersion===1` 正常、缺失按 v1、未知 ⇒ 安全空态/`null` +
  `degraded:true` note，且**原文件字节不被改写**；
- **自适应轮询**：5s→10s→15s 封顶、变化回 5s、夹紧 [3s,30s]；指纹剔除 `at` /
  `diagnostics.snapshotMs`；组件必须用递归 `setTimeout`（不是 `setInterval`）。

### 8.7 v0.19 新增判据（命令窗口 / ANSI / 新鲜度 / 退避 / 串扰）

#### 8.7.1 命令窗口卡片（TD-8）

**根因核验（改动前必须先做）**：

```bash
grep -rn "tool.call" src/ | wc -l        # 改动前必须是 0
grep -c "tool.call.toolview" dist/client.js   # 改动后必须 > 0
```

**契约层**（`tests/contract/toolview-contract.test.ts`）钉住 8 条：

- client 半部注册 `tool.call.toolview` 席位；
- key ≡ host 侧 `TOOL_SURFACE.name`（`recency_guard`）；
- 注册经由 `ctx.slots.inject`（**不是**裸 `register` —— 裸注册会撞
  「向未声明 slot 注册」，整个 entry 失败 ⇒ 面板全灭）；
- 幂等守卫存在（`slots.entries()` 反查）；
- **注册计数是 getter**（`get count()`）—— inject 回调是宿主延迟调用的，
  静态快照会永远停在 0；
- client 入口真的调用了 `integrateToolView`；
- CSS 单一样式真源（集成侧不得另持一份）；
- 抽取层零 React 依赖 + 是 `.ts` 文件（结构上不可能含 JSX）。

**真机判据**（沙箱 GUI，浏览器上下文执行）：

```js
({
  toolviewCount: window.__RECENCY_GUARD_TOOLVIEW__?.count,   // 必须是 1
  toolviewError: window.__RECENCY_GUARD_TOOLVIEW__?.error,   // 必须是 null
  toolviewSkipped: window.__RECENCY_GUARD_TOOLVIEW__?.skipped, // 必须是 null
  cssInDom: !!document.getElementById('rg-toolview-css'),    // 必须是 true
  panelRegistered: window.__RECENCY_GUARD__?.registered,      // 必须是 true
})
```

> **证据强度诚实标注**：上述判据证明「席位已注册 + 卡片样式已入 DOM + 抽取层
> 53 条断言全绿」，但**不等于**「卡片在命令窗口真的渲染过一次」——
> 那需要一次真实的工具调用（沙箱需配 provider）。本轮的最大证据缺口就在这里，
> 下一轮第一候选补齐。

#### 8.7.2 ANSI 序列级剥离（TD-9）

```bash
npx tsx tests/unit/ansi-strip.test.ts    # 24 条全绿
```

关键判据（**负载不残留**是核心）：

- `stripAnsiSequences('safe\u001b[31mRED\u001b[0m').text === 'safeRED'`
  —— **不是** `'safe[31mRED'`（逐码点剥除的缺陷形态）；
- OSC 必须有终止符（BEL 或 `ESC \`）—— 没有终止符时不能「匹配到 ESC] 就停」
  （那正是缺陷本身）；
- 两字符转义按 ECMA-48 是**三字节**（`ESC ( B` 全是序列，`B` 不是可见文本）；
- 正常包名 / 版本号 / 中文**逐字节不变**（`@scope/pkg`、`0.0.0-dev`）；
- 幂等：剥过一次再剥，文本不变且 `removed === 0`。

#### 8.7.3 产物新鲜度（TD-10）

```bash
npx tsx tests/unit/build-freshness.test.ts    # 19 条全绿
curl -s http://127.0.0.1:<port>/recency-guard/api/snapshot | grep -o '"buildFreshness":{[^}]*}'
```

判据：

- **三态严格区分**：`true` = 确认过期；`false` = 确认不旧；`null` = **无法判定**
  （发布态无 `src/` 可比）—— 绝不把「无法判定」显示成「正常」（那是假绿）；
- 版本取自 `package.json`（**不从产物正则捞** —— 产物里到处是 `0.9.0`，
  正则捞到第一个匹配 = 假事实）；
- 缺产物 ⇒ 指纹 `null`（**不伪造**）；
- 根定位**与 cwd 无关**（默认起点是模块自身位置 —— 插件的 cwd 是用户工作区）；
- 同毫秒的改动不算过期（严格大于）；
- 面板诊断卡显示该行（真机：`产物新鲜度：产物与源码一致`）。

#### 8.7.4 轮询失败退避 + 隐藏页暂停

```bash
npx tsx tests/client/poll-failure-backoff.test.ts    # 17 条全绿
```

- 阶梯 `5/10/20/40/60s`，封顶 60s；
- **`+Infinity` ⇒ 封顶档**（不是首档！失败无穷多次恰恰最该退避到底）；
- `NaN` ⇒ 首档（不可知 ≠ 很糟）；
- 所有延迟恒为**有限正数**（直接喂 `setTimeout`，NaN 会让轮询永久停摆）；
- 隐藏页不拉取；`visibilitychange` 转回可见时**立即补拉**（定时器不销毁）。

#### 8.7.5 跨分区在途串扰（TD-11）

```bash
npx tsx tests/client/epoch-guard.test.ts    # 15 条全绿
```

- **双向竞态顺序**都要过：旧响应**先到**与**后到**，画面最终都必须是最新选择；
- 过期响应**不落地**（`applyIfCurrent` 返回 false 且不调用落地函数）；
- 三处分区切换点统一走 `selectPartition()`（漏一处就是串扰入口）。

#### 8.7.6 归档重置（插件自身的动作）

```bash
curl -s -X POST -H "Content-Type: application/json" -d '{"reason":"验证"}' \
  http://127.0.0.1:<port>/recency-guard/api/action/archive
curl -s http://127.0.0.1:<port>/recency-guard/api/archives
curl -s http://127.0.0.1:<port>/recency-guard/api/snapshot
```

判据：

- archive 返回 `ok:true` + `count > 0` + **manifest 摘要非零**
  （`journalEvents > 0`）—— 「先读 manifest 再搬走」；
  （老坑：归档清单在搬走**之后**读 ⇒ 摘要永远报 0）；
- 重置后 `stage=idle`、`autoDisabled=[]`、`restored=[]` ⇒ **不继承旧结论**；
- `/archives` 能列出该归档。

#### 8.7.7 桌面主力热重载（不重启宿主）

```bash
# 插件管理器：关闭 ⇒ 路由 404；开启 ⇒ 200 且版本变新
curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:55312/recency-guard/api/snapshot
```

判据：切换后 `diagnostics.pluginVersion` 为新版本；`capability.total` 增加；
`buildFreshness.stale === false`。

### 8.8 全量基线（v0.20.1 当时）

`npm test` = **100/100**（Core 49 / Host 11 / Client 29 / Contract 11）；
`npx tsc --noEmit` 0；`npm run lint` 0；`npm run build` 双产物成功。
本轮新增直接测试：`tests/unit/observations.test.ts`（崩溃归因四级匹配 + 双记录去重 +
`recoveryMs` 口径 + 风险频率分母 = 启动 note 数）、`tests/unit/snapshot-corruption.test.ts`
（读坏快照保留 `.corrupt` + 原子重建基线）；`cascade-brake-rollback` 补
`rollbackPrime` / 计数清零 / `restore` 首要嫌疑取第一个 / 空名单恢复与回滚闭环；
`versioned-backup` 补 `retain≤0/NaN`。

#### 8.9 v0.20.1 实测记录（2026-12-13，沙箱 sb-rg-c23）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态 | `npm run build` 双产物成功；`npx tsc --noEmit` 0；`npm run lint` 0；`npm test` 100/100 | ✅ |
| 沙箱安装 | `dsh plugin --profile sb-rg-c23 add link:...` → `dsh-recency-guard 0.20.1` | ✅ |
| 启动 | `dsh --profile sb-rg-c23 --port 3083 --no-open`，token 行产出，无 skipping/disabling/warning 行 | ✅ |
| GET 路由 | snapshot / graph / isolation / lifecycle / archives 全部 200 | ✅ 5/5 |
| 动作路由 | recover / restore / archive 200；reload 200 `refused`（实例已最新）；`force:true` 200 `scheduled` 且 revision 变化 | ✅ 5/5 |
| 空名单恢复 | `autoDisabled=[]` 时 POST restore 200，note「没有自动关闭记录」；阶段保持 `monitoring`（`monitoring` 不允许直接迁移 `recovered`，稳态即正常） | ✅ |
| 快照事实 | `diagnostics.pluginVersion=0.20.1`、`capability=25/14`、`capability.gaps=[]`、`buildFreshness.stale=false` | ✅ |
| 图谱 | 面板显示 `节点 25 · 边 54`（新增 status→reload 消费边后；此前为 53） | ✅ |
| 面板 UI | 头部有「重载插件」按钮；诊断卡显示产物与源码一致；无错误边界/降级提示 | ✅ |
| 归档 | `archive` 返回 count=8、manifest journalEvents=15；`/archives` 能列出 | ✅ |

> 桌面主力 profile 已 `link:` 本仓库，但本轮未重启桌面宿主；沙箱是真实 dsh 运行时
> （非 mock），桌面端热重载上屏需在下一次桌面重启/重载时按 §8.7.7 复验。

#### 8.10 v0.20.2 实测记录（2026-12-13，沙箱 sb-rg-c23 + 桌面只读）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态 | `npm run build` 成功；`npm run lint` 0；`npm test` **101/101** | ✅ |
| 沙箱版本 | `diagnostics.pluginVersion=0.20.2`；宿主 `0.3.0-rc.1`；node `v24.22.3`；`buildFreshness.stale=false` | ✅ |
| 能力/图谱 | `capability=25/14`、`gaps=0`；`nodes=25`、`edges=54` | ✅ |
| 数据面 | 5 条 GET 全 200；`corrupt` 三项 false；`journalMalformed=0` | ✅ |
| 坏请求体 | 截断 JSON / 70 KiB body 均 400，未执行默认动作 | ✅ |
| reload | 合法 body 200 `refused`（实例已最新）；执行记录为「已跳过」，摘要保留判据 | ✅ |
| 内联确认 | 浏览器点「重载插件」→ `alertdialog`「确认危险动作」；取消零副作用；确认后页面不冻结 | ✅ |
| 成功后摘要 | loader / install-guarded-rows / startup-record / boot / watch-events 均显示 reason | ✅ |
| 离线逃生 | sandbox + desktop 只读 `rescue status/history` exit 0；desktop 活 pid 显示「同 pid 进程仍在运行」 | ✅ |

> 本轮沙箱验证通过**强杀进程 + 重启**制造崩溃窗口，journal 中出现连续的
> `crash-detected` 与级联刹车记录，属测试现场，不是产品回归。桌面 profile 当前
> **未安装本插件**（2026-12-13 17:41 CST 移除；deps / bundles / node_modules 均无），
> 其历史数据仅用于 rescue 离线只读兼容性验证；桌面面板/路由未验收，新产物需用户
> 重新安装并重启桌面宿主后按 §8.7.7 复验。

#### 8.11 v0.20.3 实测记录（2026-12-13，c23 link + c25 tarball + 桌面只读）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态 | `npm run lint` 0；`npm run build` 成功（host 392.3kb / client 355.1kb）；`npm test` **102/102** | ✅ |
| c23 版本 | `diagnostics.pluginVersion=0.20.3`；宿主 `0.3.0-rc.1`；node `v24.22.3`；`buildFreshness.stale=false` | ✅ |
| c23 数据面 | `snapshot/graph/isolation/lifecycle/archives` 5 条 GET 全 200；`journalMalformed=0`；`snapshotMs=1` | ✅ |
| c23 能力/图谱 | `capability=25/14`、`gaps=[]`；`nodes=25`、`edges=54` | ✅ |
| c23 请求边界 | 坏 JSON POST `/action/archive` → **400** `{"ok":false,"reason":"请求体不是合法 JSON"}`；`/action/reload` → 200 `refused`（dist 未变） | ✅ |
| 分区引用 | c23 / c25 均有 `.recency-guard/partitions/59ce36e13a01163b.json`（213B），`partitions.json` 镜像同键同内容 | ✅ |
| c25 安装 | `npm pack` → `dsh plugin --profile sb-rg-c25 add <tgz>`：包 0.20.3 落盘（pnpm 仅因 `koffi@3.1.1` ignored build scripts 返回 exit 1）；profile `@deepseek-ai/schemastery` 为 **3.20.0** | ⚠️ 装机成功，命令退出码受第三方脚本影响 |
| c25 修复前 | 宿主 stderr：`TypeError: Cannot read properties of undefined (reading 'validate')` at `resolveConfig`；插件未激活 | ❌ 已由 TD-27 修复 |
| c25 修复后 | 无 `TypeError` / `did not activate`；插件四件套加载，5 条 GET 全 200（snapshot 21311B、graph 11686B、isolation 915B、lifecycle 977B、archives 15B） | ✅ |
| c25 诊断 | `pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.1`、`journalMalformed=0`、`snapshotMs=0`；`buildFreshness.stale=null`（发布形态只有 dist，无可比对源码） | ✅（stale 为 null 是诚实降级） |
| c25 能力/图谱 | `capability=25/14`、`gaps=[]`、`graphConnectivity={components:1,largest:25,isolated:0}`；`nodes=25`、`edges=54` | ✅ |
| c25 请求边界 | 坏 JSON POST `/action/archive` → 400；`/action/reload` → 200 `refused`（发布形态判据） | ✅ |
| Config 契约门 | `install-resilience` ALL PASS：真实形态断言 `~standard.validate`；无 schemastery 临时 ESM 目录断言 `validate({})` 填满 8 个默认值、错误类型返回 `issues` | ✅ |
| 可选 peer 解析 | c25 嵌入式 node `v24.22.3`：`import('@deepseek-ai/dsh-tools').defineTool` 为 function、`import('@deepseek-ai/schemastery').object` 为 function；插件内两者均为模块级 TLA 单次解析 | ✅ |
| 离线逃生 | rescue `status` 对 c23 / c25 / desktop 均 exit 0；desktop 只读显示崩溃计数 0、干净退出、保持关闭 1 个 `dsh-free-search` | ✅ |
| 桌面真机 | desktop `package.json` 无 `dsh-recency-guard`、bundles 无它、`node_modules` 不存在；journal 末条 `remove` @ `2026-12-13T09:41:43.488Z` | 未加载，仅离线只读验证 |

> c25 的 `stale=null` 是发布形态的正常结果：tarball 只有 `dist/`，没有 `src/` 可
> 比对，`buildFreshness` 明确写「无法判定」而不是伪装成 `false`。c25 的
> `dsh-recency-guard` 需手动加入 `dsh.profile.bundles`（`dsh plugin add` 因 pnpm
> 对 `koffi` 脚本的 exit 1 未完成这一步）；这是装载器的已知行为，不是插件缺陷。

#### 8.12 桌面 profile 源码安装与 lock 兼容门（2026-12-13，cycle-26）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| GitHub 源码安装 | desktop 依赖 `github:xuanyuanchumo/dsh-recency-guard`；安装目录有源码/资源但**无 `dist/`**，宿主 import `dist/index.js` 报 `ModuleNotFoundError` | ❌ 源码归档不含 gitignored 的构建产物 |
| 修复安装 | 改为 `file:D:/Projects/TraeProjects/dsh-recency-guard`；`node_modules/dsh-recency-guard` 为 Junction，`dist/index.js` / `dist/client.js` 均存在；版本 `0.20.3` | ✅ |
| lock 兼容门 | `package-lock.json` 根 `engines.dsh` 与 6 个 lockstep peer 仍停在旧三段上界 `<0.3.0-0`；`package.json` 已是开放式 `>=0.2.1-rc.5` / peers `>=0.2.2-rc.1` | ❌ 源码 / `file:` 安装会被旧 lock 门挡住 |
| 修复 | lock 根声明与 `package.json` 同步；`install-resilience.test.ts` 新增 lock ↔ package 逐项同值门；`npm test` **102/102**、`lint` 0、`build` 成功 | ✅ |
| 宿主兼容 | `dsh plugin --profile desktop list` 不再对 `dsh-recency-guard` 报 incompatible；仅剩 `dsh-ops` / `dsh-mcp-connector` 的既有版本门 | ✅ 当前 0.20.3 通过安装闸门 |
| 市场更新 | 市场把 `latest` 0.20.0 当更新目标；0.20.0 声明 `<0.3.0-0`，宿主拒绝，市场回滚因依赖是 `file:` 无法按精确版本重建 | ❌ 预期失败；npm 0.20.3 未发布前不要点更新 |
| 桌面路由 | 宿主 `127.0.0.1:3081` 的全局 web auth 在路由前拦截：`/recency-guard/api/snapshot` 与任意不存在路径都返回 401；未取得 token，不能凭状态码证明路由已注册 | ⏳ 面板/路由待认证后验收 |

> 本节只证明「安装形态 + 兼容门 + 宿主 CLI 不再报 incompatible」；桌面面板的
> 认证后数据面尚未逐项复验。市场更新失败是 **npm `latest` 仍为 0.20.0** 与
> `file:` 依赖不可回滚叠加，不是当前 0.20.3 的运行时缺陷。

#### 8.13 cycle-26 边界修复与真机复验（2026-12-14）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态 | `npm run lint` 0；`npm run build` 成功（host 393.6kb / client 355.1kb）；`npm test` **102/102**（Core 50 / Host 11 / Client 30 / Contract 11） | ✅ |
| 兼容声明门 | `install-resilience` 新增：`engines.dsh` 无 `<`/`||` 上界；`0.3.0-rc.1` 在 `includePrerelease:true` 下满足；README 兼容表与 `engines.dsh` 同值 | ✅ |
| Windows 盘符根 | `isolation-journey` J5/J6 新增 5 条：`D:/foo/../../bar` ⇒ `d:/bar`、`D:/../bar` ⇒ `d:/bar`、`D:/` ⇒ `d:/`、`projectKey` 不再撞相对键；绝对 `/a/../b` ⇒ `/b` | ✅ 修复有效 |
| uniform 贝叶斯 | `risk-bayes` 新增 uniform 两项因子断言与「三项和 ≤1」断言，145 条断言 ALL PASS；默认方案逐位不变 | ✅ 修复有效 |
| 跨分区备份根 | `isolation-journey` J8：自定义 `backupRoot` ⇒ `customRoot:true` 且 `root=<customRoot>/<key>`；未配置 ⇒ `customRoot:false` 且 `root=<partition>/backups` | ✅ 修复有效 |
| c23 link 数据面 | 宿主 `0.3.0-rc.1`、插件 `0.20.3`、node `v24.22.3`；snapshot/graph/isolation/lifecycle/archives + `?partition=` 共 6 条 GET 全 200；`capability=25/14`、`gaps=[]`；`buildFreshness.stale=false` | ✅ |
| c23 请求边界 | GET `/action/archive` → **405** `{"ok":false,"reason":"动作路由只接受 POST（收到 GET）"}`；空体 POST archive 按既有语义执行并返回 `ok:true`（面板按钮形态） | ✅ 方法守卫有效；空体语义为设计允许 |
| c25 tarball 安装 | `npm pack` 13 文件（361.4 kB，shasum `6f038a11…`）；`dsh plugin add <tgz>` 落盘 0.20.3，但 pnpm 因 `koffi@3.1.1` ignored build scripts 返回 exit 1，未自动写入 bundles | ⚠️ 装机成功、命令退出码受第三方脚本影响（与 8.11 同因） |
| c25 手动启用 | 将 `dsh-recency-guard` 加入 `dsh.profile.bundles` 后重启；snapshot 200、`pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.1`、`capability=25/14`、`gaps=[]`、`buildFreshness.stale=null`（发布形态正常） | ✅ 包内容可激活 |
| 桌面真机重启 | 关闭旧桌面主进程（PID 16616）并启动新实例；新宿主 PID 2464；`state.bootMarker={pid:2464,startedAt:…04:56:38Z}`；journal 出现 `dsh 启动 pid=2464` 与 `update dsh-recency-guard 0.20.3 runtime-stamp`；`partitions.json` / 分区引用目录 mtime 同步刷新 | ✅ 桌面插件已激活并观察到本版产物变化 |
| 桌面历史数据 | `autoDisabled=[dsh-free-search]` 保留；`crashSeq=0`；强制重启被记为异常终止 2 轮（测试现场），`crashedRun=false` | ✅ 历史状态未被覆盖；测试副作用如实记录 |
| 桌面 HTTP 面板 | 3081 仍有全局 web auth，未取得桌面 token；本轮不以 401/200 猜测路由，面板交互仍待认证后按 §8.7.7 复验 | ⏳ 未验收 |
| 桌面 profile 管理 | `dsh plugin --profile desktop list` 仍不列 `dsh-recency-guard`（`pnpm-lock.yaml` 无该条），但 bundles + node_modules Junction 足以激活；市场无法按精确版本回滚 | ⚠️ 已知生命周期缺口，不影响当前运行 |

> 本轮 c23 的 `POST /action/archive` 是在沙箱内验证动作语义；它按面板空体按钮
> 路径执行了一次归档，属于预期行为，不是误触发。桌面强制重启产生的
> `crash-detected` 是测试现场，不是产品回归；真实崩溃检测已在既有
> `fault-injection` 与 `boot-crashseq` 测试覆盖。

#### 8.14 cycle-27 审计（2026-12-14）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证 | `npm run lint` 0；`npm run build` 成功（host 395.7kb / client 355.1kb）；`npm test` **102/102**（Core 50 / Host 11 / Client 30 / Contract 11） | ✅ |
| 最近备份清单 | `tests/unit/versioned-backup.test.ts`：`@scope/pkg` 真实包名、`writtenAt` 非空、工具文本不含 `? · ?`；损坏文件仍列出但不伪造时间 | ✅ TD-32 |
| 时间线排序 | 同测试：1.9.0 / 1.10.0 / 1.11.0 + `retain=2` ⇒ 保留 1.10.0 / 1.11.0；聚合显示 `@scope/pkg` 原名，不再回退 pathSafeName | ✅ TD-33 |
| 注册回报 | `tests/host/routes.test.ts` 模拟 duplicate route：失败路由不进入 `onRegister` 回报名单，其余路由照常回报，失败进 `logError` | ✅ TD-34 |
| 工具输入边界 | `tests/unit/guard-observe-dispatch.test.ts`：`history.limit` 缺省/负数 ⇒ 40，1e9 ⇒ 200，3.8 ⇒ 3 | ✅ TD-34 |
| 文件权限 | 非 Windows 平台断言最近/时间线备份 `0600`；Windows 本机按平台跳过（POSIX mode 不适用） | ✅ TD-35（条件断言） |
| c23 link 真机 | `snapshot` 200：`pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.1`、`capability=25/14`、`gaps=[]`、`buildFreshness.stale=false`、`journalMalformed=0` | ✅ 修复版可激活 |
| c25 tarball 真机 | 新包 `npm pack` 13 文件、362.8 kB、shasum `de0aba9…`；`dsh plugin add` 仍因 `koffi@3.1.1` ignored builds exit 1，按 tarball 内容同步到 profile 后启动：`snapshot` 200、`pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.1`、`capability=25/14`、`gaps=[]`、`buildFreshness.stale=null`（发布形态）；GET `/action/archive` ⇒ 405 | ✅ 包内容可激活；安装器退出码仍是已知宿主/pnpm 边界 |
| 桌面真机 | 重启后宿主 `pid=5280`、3081 监听；journal 新增 `dsh 启动 pid=5280` 与 `update dsh-recency-guard 0.20.3 runtime-stamp`；state 的 `bundleStamps['dsh-recency-guard']=0.20.3\|…`、`autoDisabled=[dsh-free-search]`、`crashSeq=0` | ✅ 插件已随新构建激活 |
| 桌面 HTTP 面板 | 3081 仍有全局 web auth；未取得桌面 token，不以 401/200 猜测路由注册 | ⏳ 待认证后按 §8.7.7 复验 |

> 本轮桌面重启由测试脚本强制结束旧实例，`abnormalExitSeq` 从 2 增到 4（测试现场），
> `crashSeq` 仍为 0、历史 `autoDisabled` 未被覆盖；这是真机测试副作用，不是产品回归。
> c25 的 `dsh plugin add` 退出码问题与 8.11 同因（`koffi` ignored build scripts），
> 本轮用 tarball 内容同步后验证包本身可激活；正式发布仍应优先修复安装器或改用不依赖
> `koffi` 的安装路径。

#### 8.15 cycle-28 审计（2026-12-14）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证 | `npm run lint` 0；`npm run build` 成功（host 398.0kb / client 355.1kb）；`npm test` **102/102**（Core 50 / Host 11 / Client 30 / Contract 11） | ✅ |
| npm 固定 mtime | `tests/unit/build-freshness.test.ts`：发布态 `builtAt=null` 且 reason 含 `npm`；有源码但 dist 为 1985 哨兵时 `stale=null`、`driftMs=null`、原因含 `1985` | ✅ TD-36 |
| 回滚计数收口 | `tests/unit/boot-crashseq-race.test.ts`：`abnormalSeqNext=5` + `rollbackArmed` ⇒ 回滚后 `abnormalExitSeq=0`、`crashSeq=0`、不再调用 `applyAbnormalRecovery`、只保留头号 | ✅ TD-37 |
| 异常终止升级 | `tests/unit/boot-crashseq-race.test.ts`：`autoDisabled=[a]`、`abnormalExitSeq 2→3` ⇒ 仍调用 `applyAbnormalRecovery(3)`、`scheduleAutoRestore` 0 次；旧分支会永久 hold | ✅ TD-40 |
| 对账顺序 | `tests/unit/state-reconcile.test.ts`：state `[secondary]` + decision `[head,secondary]` ⇒ 补账后 `["head","secondary"]` | ✅ TD-38 |
| 跨分区只读 | `tests/host/isolation-journey.test.ts` J9：目标 state 坏 JSON ⇒ viewer 不生成 `.corrupt`、不追加 journal note | ✅ TD-39 |
| c23 link 真机 | `snapshot` 200：`diagnostics.pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.1`、`capability=25/14`、`gaps=[]`；`buildFreshness={stale:false,builtAt:2026-12-14T06:31:29.215Z,revision:14d8c2476ce71266}` | ✅ 修复版可激活且源/产物同代 |
| c25 tarball 真机 | 新包 13 文件 / 364.4kB / shasum `316a6b10…`；同步 tarball 内容后启动：`diagnostics.pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.1`、`capability=25/14`、`gaps=[]`；`buildFreshness={stale:null,builtAt:null,revision:14d8c2476ce71266,reason:"…npm 打包固定值…"}`；GET `/action/archive` ⇒ 405 | ✅ 包内容可激活；npm 哨兵修复在真实发布形态可见 |
| 桌面真机 | 重启后宿主 `pid=14304`、3081 监听；journal 写 `dsh 启动 pid=14304` 与 `update dsh-recency-guard 0.20.3 runtime-stamp`；state `bundleStamps['dsh-recency-guard']=0.20.3\|…` | ✅ 新构建随桌面宿主激活 |
| 桌面全局 auth | 3081 仍未取得桌面 token，未用 401/200 猜测面板路由 | ⏳ 待认证后按 §8.7.7 复验 |

> 本轮桌面 `abnormalExitSeq=5` 是连续三次强制结束旧实例产生**测试现场**（每次
> 重启被异常终止通道累计）；`crashSeq=0`、`autoDisabled=[dsh-free-search]` 与
> `bundleStamps` 未被覆盖。它还暴露了 TD-40：旧分支先判 `recovering`，所以
> `abnormalExitSeq` 已越刹车阈值仍 `rollbackArmed=false`、`lastRecoveryVerdict`
> 停在旧轮。TD-40 已由 boot 分支重排修复，但桌面当前加载的是修复前构建，
> 未再用「连续强杀到阈值」复验（真机强杀次数已足够多，改用单测钉住 2→3）；
> 这是测试现场与真实缺口的重叠，不是产品回归。
> c25 仍因 `koffi@3.1.1` ignored build scripts 在 `dsh plugin add` 退出 1，
> 按 tarball 内容同步后验证的是包本身可激活；安装器退出码留作已知宿主/pnpm 边界。

#### 8.16 cycle-29 审计（2026-12-15）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证 | `npm run lint` 0；`npm run build` 成功（host 401.3kb / client 355.1kb）；`npm test` **102/102**（Core 50 / Host 11 / Client 30 / Contract 11） | ✅ |
| 请求体内存上限 | `tests/host/routes.test.ts`：70 KB body ⇒ 400 `请求体超过 65536 字节上限`；`req.resume()` 恰好调用 1 次；超限后不再累积分片 | ✅ TD-41 |
| patch 三态回读 | `tests/unit/patch-safety.test.ts`：9 条断言覆盖「字节一致 / 重排但含全部新行 / 缺行不回滚 / 不可解析才回滚」 | ✅ TD-42 |
| 归档清单顺序 | `tests/unit/core.test.ts`：计划清单先落盘且 `incomplete:true`；搬迁中途死亡后 `listArchives` 仍可见并标未完成；完成后 `incomplete:false` 且 `skipped` 含搬迁期间新增项 | ✅ TD-43 |
| React 类型代际 | `react`/`@types/react` 升 19.x 后 lint/build/test 全绿、零代码改动；客户端只经模块表取宿主 React，不打包第二份 | ✅ TD-44 |
| 兼容声明扩展 | `dsh-plugin.json.x-host-compat.verified` 增 `0.3.0-rc.2`；`package.json` 兼容表增 `0.3.0-rc.2+`；契约门对 `0.3.0-rc.1` / `0.3.0-rc.2` 各断言一次 | ✅ 开放上界在两代 rc 上都成立 |
| c23 link 真机 | 宿主 **`0.3.0-rc.2`**（上一轮记录为 rc.1）：`pluginVersion=0.20.3`、`capability=25/14`、`gaps=[]`、`buildFreshness={stale:false,builtAt:2026-12-15T03:32:27.255Z,revision:4baa356bc07f4aa6}`、`snapshotMs=6`；70 KB `POST /action/archive` ⇒ 400 且 body 与单测文案一致；`GET /api/archives` ⇒ `{"archives":[]}` | ✅ 新宿主无需改代码即可加载 |
| c29 tarball 真机 | 新包 `npm pack` 13 文件 / 366001 B / shasum `b45c8a0a…`（含 `verified` 补 rc.2 后的最终物）；新建干净 profile（只依赖 tarball，不 pin 宿主包）：`pluginVersion=0.20.3`、`hostVersion=0.3.0-rc.2`、`capability=25/14`、`gaps=[]`、`journalMalformed=0`、`buildFreshness={stale:null,builtAt:null,builtVersion:0.20.3,reason:"无可比对的源码…"} `、`snapshotMs=4`；`GET /action/archive` ⇒ 405；`POST` 后 `ok:true`、`count:6`、`skipped:[]`、`manifest.incomplete=false`，`/api/archives` 返回同一 `incomplete:false` 与 `summary.journalEvents=15` | ✅ 发布形态与归档闭环均可在新宿主复验 |
| c25 沙箱 | `sb-rg-c25` 启动失败：profile pin 的 `@deepseek-ai/dsh-web-app@0.3.0-rc.1` 与宿主 `0.3.0-rc.2` 的 `dsh-shell-env` 不兼容（`2 required plugins did not activate`） | ⚠️ profile 版本 pin 冲突，不是本插件缺陷；改用 c29 承担 tarball 验证 |
| 桌面真机 | 宿主 `pid=20384`、3081 监听；journal 新增 `dsh 启动 pid=20384`；`bundleStamps['dsh-recency-guard']=0.20.3\|1797305547434.336:1190804:5`（本版产物） | ✅ 插件随桌面宿主激活 |
| 桌面启动阻塞（外部） | 旧宿主被强杀后留下 `C:\Users\86156\.dsh\env\.dsh-env.owner`（pid 17528 已不存在）；`dsh-env-general` 以 `E_STATE_LOCKED` 让宿主 `exit 1`，连续 3 次。确认 pid 已退出并删除该 marker 后一次启动成功 | ⚠️ 第三方插件状态锁的现场残留；见下方 TD-45 |
| 桌面宿主版本门（外部） | 同一启动日志显示 `dsh-ops@0.5.7` 与 `dsh-mcp-connector@0.2.126` 被宿主按 `engines` 跳过（`skipping profile bundle`），与本插件无关 | ⚠️ 记录为环境事实，不归因本插件 |
| 分发面 | `npm view dsh-recency-guard` 的 `latest` 仍是 **0.20.0**（仍是旧的三段上界），本轮 `npm whoami` 返回 **401**，本机无发布凭证 ⇒ 0.20.3 无法上传 npm；市场按 `latest` 安装仍会复现「兼容上界低于宿主」的拒绝 | ⚠️ 未闭环：需 `npm login`（含 2FA）后发布 0.20.3，或改走 `file:`/tarball 安装 |

> 本轮桌面连续 `exit 1` 被计入崩溃序列（`crashSeq=2`，`lastRecoveryVerdict.act=true`，
> 头号嫌疑 `@linxin666/dsh-client-ui-skill-explorer`）。真实死因是环境目录锁，
> 而本插件的嫌疑名单只能给「最近更新」的相关性——这条差距登记为 **TD-45**：
> 环境性退出与插件崩溃在退出码上不可区分，概率证据可能把无辜插件推到行动阈值。
> 现场未触发自动关闭；`autoDisabled` 仍只有 `dsh-free-search`，`crashSeq` 留给下一次
> 干净退出归零。真机验证时已确认：先核验 pid 已退出，再删除 env marker，是安全顺序。

#### 8.17 cycle-30 CI/CD 与 0.20.3 发布（2026-12-15）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| CI 首次跑（e28b729） | `windows-latest` Node 22/24 双矩阵：lint / build 全过，`npm test` 失败——Host 5 个文件缺 `runtime/`，Capability 也因无 runtime 失败 | ✅ 暴露了「托管 runner 没有 DSH 安装」这个真实前置 |
| CI 运行时夹具 | `scripts/ci-runtime.mjs` 从 npm 拉 `@deepseek-ai/dsh@0.3.0-rc.2` 解到 `runtime/dsh`，装最小 harness（cordis 4.2 / loader 1.2 / include 1.2 / timer 1.3 / app-boot / schemastery / cosmokit）并做扁平 junction；`npm ci` 干净树可复现 | ✅ Host 11 + Contract 11 + 故障注入全部真跑 |
| CI 绿灯（b0d4b8c） | run `49469104637`：Node 22、Node 24 都 **102/102**；`release-check --require-dist` ALL PASS；打包冒烟 13 文件；`package (main)` 上传 tarball artifact | ✅ |
| 依赖代际漂移 | 升级 rc.2 后发现 devDeps 停在 0.2.2-rc.1；补 `dsh-error` 等 peer 前 `defineTool` 解析失败并静默降级（schema 变空），`tool.test.ts` 的 `degraded !== true` 直断言正是为此加 | ✅ TD-47 关闭 |
| Release 绿灯（v0.20.3） | run `49469610386`：lint / build / 102 测试 / tag=version / `npm publish --provenance` / registry 可见 / GitHub Release 全过 | ✅ |
| npm 事实 | `latest=0.20.3`、`engines.dsh=">=0.2.1-rc.5"`、shasum `13cfbc21af7da65cc14cd19d58edec197594c0ef`、13 文件；Release 附 `dsh-recency-guard-0.20.3.tgz` | ✅ TD-46 关闭 |
| 从 npm 安装真机 | 新建 `sb-rg-c31`（只依赖 `dsh-recency-guard: 0.20.3`，registry 安装），宿主 `0.3.0-rc.2` 启动：快照 `plugin=0.20.3`、`host=0.3.0-rc.2`、`25/14`、`gaps=[]`、`stale=null`、`snapshotMs=10` | ✅ 原始「组件启用失败 / 兼容上界」现场闭环 |
| tag 重指 | `v0.20.3` 原指向 `35ef093`（cycle-25），该版本从未上 npm、也没有 GitHub Release；发布前删除并在 `b0d4b8c` 重建，Release 正文/资产都指向最终提交 | ⚠️ 仅限「首次发布前」；一旦有发布物，tag 不可再移动 |
| 注解 | Actions 提示 `checkout@v4` / `setup-node@v4` / `upload-artifact@v4` 仍以 Node 20 为目标、被强制跑在 Node 24；当前不影响结果，升级 action 主版本时一并处理 | ⚠️ 非阻塞 |

#### 8.18 cycle-31 数学模型诚实性与数值修正（2026-12-16）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证 | `npm run lint` 0；`npm run build` 成功（host 402.4kb / client 355.3kb）；`npm test` **102/102**（Core 50 / Host 11 / Client 30 / Contract 11）；`node scripts/release-check.mjs --require-dist` ALL PASS | ✅ |
| 控制带双侧越界 | `tests/unit/observability-math.test.ts`：`[1s×4, 1000s]` ⇒ `upperBreaches=[4]`、`breaches=[]`、label「过程失控（变稀）…高于 UCL …」不含「受控」；稳定序列 `upperBreaches=[]`；旧断言（受控/骤缩/倒序/全等）全部保留通过 | ✅ TD-48 |
| 马尔可夫精确矩阵 | 三分循环链（30×5 条迁移）：修前 `converged=false`、平稳分布和 `0.9941`、`monitoring 0.2964`；修后 `converged=true`、`monitoring 0.3 / crashed 0.1 / deciding 0.1`，展示概率仍 `0.3333` | ✅ TD-49 |
| 加载耗时 EWMA 标签 | `[1000,1010,990,1005,995,1002,998,1001,700,700,700]`：`alert=false`、`levelMs=837 < lowerMs=987`、label「加载耗时低于下控制限（变快，非风险）：EWMA 837ms < LCL 987ms…」且不含「带内」 | ✅ TD-50 |
| 沙箱 tarball 形态 | `npm pack` 0.20.4（367,322 B，sha1 `2ece4004…`）→ 新 profile `sb-rg-c32`（只依赖 tarball，`npm install` 干净安装）在宿主 `0.3.0-rc.2` 启动（端口 3087）：快照 200、`pluginVersion=0.20.4`、`hostVersion=0.3.0-rc.2`、`capability=25/14`、`gaps=[]`、`journalMalformed=0`、`buildFreshness={stale:null,builtVersion:0.20.4}`、`snapshotMs=19`；`graph/archives/isolation/lifecycle` 全 200（graph 25 节点/54 边/6 列），`GET /action/archive` ⇒ 405 | ✅ 发布形态可在真宿主加载 |
| 沙箱 link 形态 | `sb-rg-c23`（`link:D:/Projects/TraeProjects/dsh-recency-guard`，端口 3083）：快照 200、`pluginVersion=0.20.4`、`hostVersion=0.3.0-rc.2`、`snapshotMs=5`、`buildFreshness={stale:false,builtAt:2026-12-16T05:50:16Z,builtVersion:0.20.4}`、`25/14`、`gaps=[]` | ✅ 链接形态与构建新鲜度判定同步 |
| 桌面真机现场 | 桌面宿主 `pid=11112` 监听 3081 仍在运行（不带 token 访问 `/recency-guard/api/snapshot` ⇒ 401，鉴权在岗）；`desktop/node_modules/dsh-recency-guard` Junction → 本仓库，解析 `package.json.version=0.20.4`。桌面进程启动于 12:50（`bundleStamps['dsh-recency-guard']=0.20.3\|…`），本轮**未强杀/重启**桌面（其 boot 观察中 1/2 轮，强杀会把异常终止计数推到 2/2 并留下 `~/.dsh/env/.dsh-env.owner`，见 TD-45）；下次正常退出重启即载入 0.20.4 并记 `update dsh-recency-guard 0.20.4 runtime-stamp` | ⚠️ 桌面宿主沿用 12:50 启动的 0.20.3 进程；新产物已由两个真宿主沙箱（link + tarball）验证 |
| 实验：窗口关闭≠退出 | 对桌面主窗口（pid 13128）调用 `CloseMainWindow()` 只隐藏到托盘（pid 11112 仍存活、3081 仍监听、`~/.dsh/env/.dsh-env.owner` 未释放）；再启动 exe 恢复原窗口（单实例）。因此本轮无法用「关窗口」做桌面重启 | ⚠️ 记录为宿主行为；未强杀 |
| CI 实跑（f6bca97） | run `49731006592`：verify（node 22 / node 24）各 **102/102**、`release-check --require-dist` ALL PASS、打包冒烟 13 文件，`package (main)` 上传 tarball；提交的四个 check-run `annotations_count=0`（v4 的 Node 20 注解消失，TD-51 关闭） | ✅ |
| Release 实跑（v0.20.4） | run `49731534525`：lint / build / 102 测试 / tag=version / `npm publish --provenance` / registry 轮询 / GitHub Release 全过；annotated tag `v0.20.4` 指向 `f6bca97` | ✅ |
| npm 事实 | `latest=0.20.4`、`engines.dsh=">=0.2.1-rc.5"`、shasum `f0589a53ee7f8b8b0a5e43b4bab38cea1c626f41`、13 文件、unpackedSize 1,335,819；Release 附 `dsh-recency-guard-0.20.4.tgz` | ✅ |
| 从 npm 安装真机 | 新建 `sb-rg-c33`（只依赖 `dsh-recency-guard: 0.20.4`，registry 安装 6 包）在宿主 `0.3.0-rc.2` 启动（端口 3088）：快照 200、`pluginVersion=0.20.4`、`hostVersion=0.3.0-rc.2`、`25/14`、`gaps=[]`、`journalMalformed=0`、`buildFreshness={stale:null,builtVersion:0.20.4}`、`snapshotMs=4` | ✅ 原始「组件启用失败 / 兼容上界」现场在新版持续闭环 |

#### 8.19 cycle-32 生命周期、隐藏页性能与存储健壮性治理（2026-12-26）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证 | `npm run build` 成功（host 407.8kb / client 356.0kb）；`npm run lint` 0；`npm test` **106/106**（Core 53 / Host 11 / Client 31 / Contract 11）；`npm run test:e2e` **ALL TOOL CHECKS PASS**；`npm run release:check` **ALL PASS** | ✅ |
| 复杂度门 | `band-detector --threshold 0.15`：`fileCount=108`、`totalScore=3234`、`avgScore=29.94`、`overBudgetCount=0`、最高 `routes.ts` **92**（<100）；输出 `WARNING(10 hotspots)` / Western Electric 漂移告警来自拆分后的均值移动，report 模式 exit 0，非 OVER_BUDGET | ✅ 无超预算 |
| TD-52 自动恢复调度器 | 新 `tests/unit/auto-restore-scheduler.test.ts`：单句柄幂等、取消、`dispose()` 永久关闸、异常走 `onError`；`lifecycle-actions.ts` 接线断言通过 | ✅ |
| TD-53 隐藏页停轮询 | 真实浏览器（内置浏览器打开 link 沙箱 Web UI）：面板正常渲染（标题/子标题/阶段/指标/诊断，`console warn/error=[]`，无错误边界）；点「暂停轮询」后 6.2s 快照请求 **Δ0**，点「恢复轮询」立即 **Δ+1**；模拟 `visibilitychange` 隐藏 6.5s **Δ0**，恢复可见立即 **Δ+1** | ✅ 真 UI 闭环 |
| TD-54 稳定性时效窗口 | 新 `tests/unit/stability-recency.test.ts`：10 分钟窗口内/窗口后回阶段权重、坏时间戳忽略、未来时间保守计入；两沙箱快照 `stabilityScore=0.7937`（monitoring 单次迁移）与公式一致 | ✅ |
| TD-55 嵌套 chunk 指纹 | 新 `tests/unit/store-robustness.test.ts`：`dist/chunks/nested/*.js` 改动可检出、`.js.map` 忽略、有界递归/排序确定性；`bundle-identity.ts` 承接 | ✅ |
| TD-56 journal 半行自愈 | 同测试文件：同步/异步追加遇到无换行尾行先补 `\n`；正常结尾不插空行；读取失败不阻断追加 | ✅ |
| TD-57 存储域拆分 | `store.ts` 1317 行/复杂度 136 → `store-contract.ts`（8）+ `backup-store.ts`（29）+ `bundle-identity.ts`（67）+ `store.ts`（42）；旧公开导出与 import 零改动，域边界/导入图契约绿 | ✅ |
| TD-58 损坏事实上屏 | 新 `tests/client/corruption-diagnostics.test.ts` + `snapshot-calibration-bayes.test.ts`：`corrupt.snapshot/files` 投影（files≤8、旧输入兼容）、诊断卡 `integrity` 行、中英文案；健康沙箱浏览器实测不显示该行（不假绿也不噪声） | ✅ |
| TD-59 治理配置漂移 | `.cycles/config.yml` 的 `e2e_cmd` 改 `npm run test:e2e`；本轮实跑 ALL TOOL CHECKS PASS | ✅ |
| TD-60 读路由方法守卫 | 沙箱初测发现 `POST /api/snapshot` 曾 200；新增叶子模块 `surface/route-method.ts`（零路由依赖），读面非 GET → 405 + `allow: GET`，动作面非 POST → 405 + `allow: POST`；`tests/host/routes.test.ts` 遍历 5 条读路由断言；`routes.ts` 复杂度 101→92 | ✅ |
| link 沙箱（最终构建） | `sb-rg-c37`（`link:D:/Projects/TraeProjects/dsh-recency-guard`，端口 3094，宿主 **0.3.0-rc.5**）：stderr 仅 1 行 crashpad、无 `skipping profile bundle`/`did not activate`；未鉴权 `/api/snapshot` **401**；5 条 GET 全 **200**；`POST /api/snapshot` **405** `{"ok":false,"reason":"读路由只接受 GET（收到 POST）"}`；快照 `plugin=0.21.0`、`host=0.3.0-rc.5`、`stage=monitoring`、`stabilityScore=0.7937`、`capability=25/14`、`gaps=[]`、`corrupt=false/false/false`、`journalMalformed=0`、`buildFreshness={stale:false,builtVersion:0.21.0,builtAt:2026-12-26T02:35:01Z}`、`snapshotMs=4`、`revision=01853b273f1a` | ✅ 链接形态与产物新鲜度 |
| tarball 沙箱（最终物） | `npm pack`：`dsh-recency-guard-0.21.0.tgz` **371,953 B** / 解包 1,341,942 B / **13 文件** / shasum `edb4021dadc928d262a19800237d33e841d48d8c`；全新 profile `sb-rg-c38` 安装最终 tarball（端口 3095，宿主 0.3.0-rc.5）：stderr 仅 crashpad / 无跳过告警，未鉴权 **401**、5 条 GET 全 **200**、`POST /api/snapshot` **405** `读路由只接受 GET`；快照 `plugin=0.21.0`、`host=0.3.0-rc.5`、`stage=monitoring`、`stabilityScore=0.7937`、`25/14`、`gaps=[]`、`corrupt` 三项 false、`journalMalformed=0`、`buildFreshness={stale:null,builtVersion:0.21.0}`、`snapshotMs=5`、`revision=e6ecf44162dd`。前一轮同代码包 c36 亦验 `GET /api/action/archive` **405**、坏 JSON `POST /api/action/archive` **400** | ✅ 发布形态可在新宿主加载 |
| tarball 面板真实渲染（c35） | 重建前一轮 tarball 用真实 Web UI 打开：面板标题「插件守护」、子标题 profile `sb-rg-c35`、页脚版本 `0.21.0`、无错误边界、`console warn/error=[]`；该沙箱上一实例被强杀后二次启动显示「异常终止观察中（1/2 轮）」与 50% 启动崩溃率，证明哨兵→观察路径在真宿主可见（沙箱清理，最终 c36 已复验路由） | ✅ |
| CI 实跑（50cd04f） | run `51885958805`：`verify (node 22)` / `verify (node 24)` / `package (main)` 全部 `success` | ✅ |
| Release 实跑（v0.21.0） | run `51885976817`：lint / build / 106 测试 / tag=version / `npm publish --provenance` / 等 registry 可见 / GitHub Release 全过；annotated tag `v0.21.0` 指向 `50cd04f` | ✅ |
| npm 事实 | `latest=0.21.0`（published `2026-12-26T02:50:02.807Z`）、shasum `d010866a5323f74ba1176a84c9d75f5ca03532d2`、integrity `sha512-zaT8kKxjaByF8dBvVHrDzsjo383qkKkWIdXP11wYHoATDziO7coUrxtI12E1WMicBC63o1xe95eMcSYH64y++w==`、13 文件、unpackedSize 1,348,698；GitHub Release 附 `dsh-recency-guard-0.21.0.tgz`（372,375 B） | ✅ |
| 从 npm 安装真机 | 新建干净 profile `sb-rg-c39` 安装 registry 的 `dsh-recency-guard@0.21.0`，在宿主 `0.3.0-rc.5` 启动（端口 3096）：stderr 仅 crashpad、无跳过告警；未鉴权 401；5 条 GET 全 200；`POST /api/snapshot` 405；快照 `plugin=0.21.0`、`host=0.3.0-rc.5`、`25/14`、`gaps=[]`、`corrupt` 三项 false、`journalMalformed=0`、`buildFreshness={stale:null,builtVersion:0.21.0}`、`snapshotMs=4`、`revision=8d26aa84f08c` | ✅ 发布物真机闭环 |
| 鉴权流程实测（文档漂移修正） | 当前宿主 `0.3.0-rc.5`：`Authorization: Bearer <token>` 或 `?token=` 直接打 API 均 **401**；必须先用 `/?token=<token>` 换 `dsh-auth-*` Cookie 再带 Cookie 访问。§3 探测示例已改为 Cookie 流程，并保留未鉴权 401/错方法 405 判据 | ✅ 文档与宿主行为同步 |
| 桌面真机（只读） | 桌面宿主 `pid=1028`（`DeepSeek Harness.exe`）监听 3081 未动；未鉴权 `/api/snapshot` ⇒ **401**；`desktop/package.json` 依赖 `dsh-recency-guard: file:D:/Projects/TraeProjects/dsh-recency-guard`；`desktop/node_modules/dsh-recency-guard` Junction → 本仓库，解析 `package.json.version=0.21.0`。本轮**未强杀/未重启**桌面；运行中进程的下一次正常重启会载入最终 `dist` | ✅ 真机在岗、只读边界守住 |
| 沙箱清理 | `sb-rg-c34/c35/c36/c37/c38/c39` 对应端口 3091–3096 均已停止监听；六个一次性 profile 已删（c34/c37 先解除指向仓库的 Junction 再删目录，仓库文件完整）；桌面 3081/PID 1028 全程未受影响 | ✅ 无残留进程/profile |

#### 8.20 cycle-33 GitHub 源码安装与桌面端热更新闭环（2026-12-26）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证 | `npm run build` 成功（host 408.5kb / client 356.9kb）；`npm run typecheck` 与 `npm run lint` 0；`npm test` **108/108**（Core 54 / Host 11 / Client 31 / Contract 12）；`npm run release:check -- --require-dist` ALL PASS。复跑时先暴露一个真实漂移：Contract `capability.test.ts` 报 `docs/market-submission.md` 标题仍为 `v0.21.0`；同步标题为 `v0.22.0`、测试数 106→108，并修正 README / conventions 中残留的 106/106 基线后全绿 | ✅ 测试抓住漂移并收口 |
| 版本与契约门 | `package.json` / `package-lock.json`（根与 `packages[""]`）/ `dsh-plugin.json` 均为 `0.22.0`；`engines.dsh=">=0.2.1-rc.5"` 与 6 个 `@deepseek-ai/dsh-*` peers 无 `<` / `||`；`scripts/release-check.mjs` 新增 GitHub `prepare` / README 授权指引 / peers 无上界门禁全 PASS；`tests/contract/github-install.test.ts` 24 项、`tests/unit/install-mode.test.ts`、`tests/client/panel-confirm.test.ts` 扩展全通过 | ✅ 宿主开放上界不变 |
| CI/Release 首轮打包失败与修复（TD-64） | 首轮 main CI（`51895287206`）在打包冒烟失败：`npm pack --json --dry-run` 因 `prepare` 输出 `build: host + client ready` 解析 JSON 失败；首轮 `v0.22.0` Release（`51895293451`）在打包步骤失败：`(npm pack --silent).Trim()` 把 `build: host + client ready` 当成 tarball 名（`Test-Path` 报 `Cannot find drive 'build'`）。npm 10.9.8 实测即使 `npm pack --ignore-scripts` 仍会执行 `prepare`（`--ignore-scripts=true` / env 同）；修复：`scripts/build.mjs` 增加 `--quiet`（info 静默、错误仍走 stderr）、`prepare = node scripts/build.mjs --quiet`，工作流 pack/publish 补 `--ignore-scripts` 双保险，`release-check` 与契约测试钉住。本地按工作流原样命令验证：JSON 可解析（13 文件 / 375,540 B）、`--silent` 为单行 `dsh-recency-guard-0.22.0.tgz`（sha256 `42061995…`）；registry `0.22.0` 仍 404、`latest=0.21.0` | ✅ 修复已本地验证；复跑结果见下行 |
| CI 复跑（7fd6c09） | run `51896469380`：`verify (node 22)` / `verify (node 24)` / `package (main)` 全部 `success`；推 main 前本地全量 **108/108**、`typecheck` / `lint` 0、`release-check --require-dist` ALL PASS | ✅ |
| Release 实跑（v0.22.0） | run `51896487230`：lint / build / 108 测试 / tag=version / `npm publish --provenance` / 等 registry 可见 / GitHub Release 全过；annotated tag `v0.22.0`（对象 `f3432f34…`）指向 `7fd6c09`；首轮失败 run 在 npm publish 之前中止，registry 无残留 | ✅ |
| npm 事实 | `latest=0.22.0`（published `2026-12-26T04:29:07.590Z`）、shasum `913bc031ef5b3ff6e760014f40165f20fdca6ad0`、integrity `sha512-FTZDxgOTLUtga52AuCEo6jiRdB+Rz54LoErzlz4XEykOoHUY33lWb8gp3/m3ofmBIOUtgaXDXOHryymPRxCRtA==`、13 文件、unpackedSize 1,356,511；GitHub Release 附 `dsh-recency-guard-0.22.0.tgz`（375,613 B） | ✅ |
| 从 npm 安装真机（sb-rg-c43） | 全新 `DSH_HOME` + 干净 profile 安装 registry 的 `dsh-recency-guard@0.22.0`（`dsh plugin add` exit 0，pnpm v11.28.5 1.2s），在宿主 `0.3.0-rc.5` 启动（端口 3098）：stderr 仅 crashpad；未鉴权快照 **401**、带 Cookie `POST /api/snapshot` **405**；快照 `plugin=0.22.0`、`host=0.3.0-rc.5`、`stage=monitoring`、`installMode=packaged`、`capability=25`、`gaps=[]`、`journalMalformed=0`、`corrupt=false`、`hmr:{available:true,reason:"ok"}`、`buildFreshness.builtAt=2026-12-26T03:53:43.580Z`（pnpm 内容寻址存储复用同内容对象 mtime） | ✅ 发布物真机闭环 |
| 构建脚本 cwd 无关 | `scripts/build.mjs` 以 `import.meta.url` 定位包根并 `process.chdir(root)`；在 `%TEMP%` 作为 cwd 执行 `node <repo>/scripts/build.mjs` 成功（exit 0），输出 `build: host + client ready`；临时目录 `.client-cjs.tmp` 由 `try/finally` 清理 | ✅ `prepare` 可在 pnpm 临时检出内工作 |
| 真实 GitHub 源码安装（sb-rg-c40） | 独立 `DSH_HOME` + 新 profile，spec `github:xuanyuanchumo/dsh-recency-guard#3d0a6aa9b9c5add2fc522be4ee77135c43df0840`；首轮预期失败 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，报错键 `dsh-recency-guard@https://codeload.github.com/xuanyuanchumo/dsh-recency-guard/tar.gz/3d0a6aa...`；写入 profile `pnpm-workspace.yaml` 的 `allowBuilds` 后重试成功（exit 0，pnpm v11.28.5，42.4s）；pnpm 临时检出内 `npm install`（98 包，约 16s）→ `prepare` → `node scripts/build.mjs`（`build: host + client ready`）；安装目录含 `dist/{index,host,client}.js` 与白名单文件、**无 `src/` 与 `scripts/`**；profile 依赖为 `github:xuanyuanchumo/dsh-recency-guard#3d0a6aa...`，bundles 含 `dsh-recency-guard` | ✅ GitHub 源码提交可安装并现场构建 |
| packaged 运行快照与 reload 边界 | `sb-rg-c40` 在 3097 启动（宿主 0.3.0-rc.5）：stdout 含 `dsh web: http://127.0.0.1:3097/?token=...`，stderr 仅 crashpad；换 Cookie 后 `/api/snapshot` 200：`pluginVersion=0.21.0`、`host=0.3.0-rc.5`、`stage=monitoring`、`capability=25`、`gaps=[]`、`reload={stale:null, revision:"03ba5425ed58267e", installMode:"packaged", hmr:{available:true,reason:"ok"}}`、`diagnostics.buildFreshness={stale:null,builtAt:"2026-12-26T03:53:43.577Z",builtVersion:"0.21.0",reason:"无可比对的源码（发布形态只有 dist/）—— 无法判定是否过期"}`；`POST /recency-guard/api/action/reload` HTTP 200 返回 `action:"refused"`，理由含「当前是打包安装副本（无 src/），GitHub/npm 升级请重新安装目标版本（桌面端 HMR 会热替换），reload 只重读磁盘上已有 dist」，`history.ok:true` | ✅ packaged 语义与面板提示后端闭环 |
| 真实 GitHub 更新连接超时（环境边界） | 用临时探针 bundle 在 `sb-rg-c40` 对 `bce37ad...` 调 `pluginManager.updateBundle`：本机 `git ls-remote https://github.com/...` 挂起 >30s，DSH 连接检查 5000ms 超时 ⇒ `updateResult={from:"0.21.0",to:"0.22.0",step:"install",result:{stage:"install",target:"dsh-recency-guard",failedAt:"spec-host",packageResult:{kind:"timeout",timedOut:true,error:"dsh: connection to github.com timed out after 5000ms"},changed:false}}`；profile 未被改动，旧版继续运行。通过 SSH 443 改写 `url.ssh://git@ssh.github.com:443/...insteadOf` 约 4.38s 可通，但注入 `GIT_CONFIG_COUNT` 在 Git 侧报缺键，未继续该路径 | ⚠️ 网络受限下 fail-safe 无副作用；真实 GitHub 成功更新未现场复现，改由下一行本地 Git 远端完整验证 `updateBundle` |
| 本地 Git 远端更新：未批准新 commit（sb-rg-c41） | 裸仓库含 `v021 → 3d0a6aa`（0.21.0）与 `main → bce37ad`（0.22.0）；profile 依赖 `git+file:///D:/Projects/TraeProjects/dsh-recency-guard/.tmp/rg-git-remote.git#3d0a6aa...`，首轮同样被 `allowBuilds` 拦、写入键后安装成功（13.5s）。探针加载 `listBundles` 得 `{version:"0.21.0",update:"git",enabled:true}`；调 `updateBundle('dsh-recency-guard','0.22.0',{spec})` 未批准新键：`stage:"enable", application:"failed", packageResult.kind:"build-blocked", pendingBuilds:["dsh-recency-guard@git+file:///...bce37ad..."]`，`restore:{stage:"enable",application:"applied",bundle:"dsh-recency-guard",version:"0.21.0"}`；回滚后独立快照 200：`pluginVersion=0.21.0`、`installMode=packaged`、`revision=46b81b9b25f5ddc2`。失败更新另在 profile `pnpm-workspace.yaml` 留下 `set this to true or false` 占位行，测试中手工清理后写入 `true` | ✅ 新 commit 未批准时安装失败并恢复旧版 |
| 本地 Git 远端更新：批准后 HMR 热替换（sb-rg-c41） | 批准 `bce37ad...` 键后重试：`updateResult={from:"0.21.0",to:"0.22.0",step:"install",result:{stage:"enable",target:"dsh-recency-guard",enabled:true,changed:true,application:"applied",bundle:"dsh-recency-guard",version:"0.22.0",packageResult:{exitCode:0,...}}}`；`packageResult.output` 含 `> dsh-recency-guard@0.22.0 prepare` → `> node scripts/build.mjs` → `build: host + client ready`，pnpm 13.2s；探针 `pid=10700` 与监听 3097 的 `OwningProcess=10700` 一致（更新全程未重启宿主）；更新后独立快照 200：`pluginVersion=0.22.0`、`host=0.3.0-rc.5`、`stage=monitoring`、`installMode=packaged`、`reload.stale=null`、`hmr:{available:true,reason:"ok"}`、`capability=25`、`gaps=[]`、`corrupt` 三项 false、`journalMalformed=0`。`revision` 与 `builtAt` 仍为 `46b81b9b25f5ddc2` / `03:53:43.580Z`：B 提交只改版本与文档、`src/` 未变，pnpm 内容寻址存储复用了同内容旧 mtime；`pluginVersion 0.21.0→0.22.0` 证明新清单实例已热加载 | ✅ 批准后 remove+install+prepare+HMR 热更新成功 |
| 桌面插件管理器 installBundle 流程（sb-rg-c42） | 全新 profile 仅装探针 bundle；首次 `installBundle(spec,{expected})` 返回 `stage:"install", application:"failed", packageResult.kind:"build-blocked", pendingBuilds:[<新键>]`；随后带 `approvedBuilds: pendingBuilds` 重试返回 `stage:"enable", application:"applied", changed:true, bundle:"dsh-recency-guard", version:"0.22.0", approvedBuilds:[<新键>]`；探针 `pid=9420` 与监听 3097 的 `OwningProcess=9420` 一致；快照 200：`pluginVersion=0.22.0`、`installMode=packaged`、`capability=25`、`gaps=[]`、`corrupt.state=false`；profile 依赖更新为 `git+file:///...#bce37ad...`，bundles 含 `dsh-recency-guard`，`pnpm-workspace.yaml` 只含 `bce37ad` 键 `true` | ✅ 等价桌面「允许这些脚本并重试」按钮链路：安装被拦→带批准重试→HMR 热启用 |
| 桌面真机（只读） | 桌面宿主 `pid=1028` 监听 3081 未动；`C:\Users\86156\.dsh\profiles\desktop\package.json` 依赖 `dsh-recency-guard: file:D:/Projects/TraeProjects/dsh-recency-guard`；`desktop/node_modules/dsh-recency-guard` Junction 解析 `package.json.version=0.22.0`。本轮**未强杀/未重启/未改 desktop profile**；运行中进程保持原状 | ✅ 真机在岗、只读边界守住 |
| 沙箱清理 | 3097 / 3098 均已无监听；一次性 `DSH_HOME`（含 `sb-rg-c40/c41/c42/c43`）、临时探针 `.tmp/probe-github`、本地裸远端 `.tmp/rg-git-remote.git`、`.tmp/pnpm-git-probe` 已移除；关键 JSON / 日志证据保留在 `.tmp/sb-rg-c40-*`、`.tmp/sb-rg-c41-*`、`.tmp/sb-rg-c42-*`、`.tmp/sb-rg-c43-*`（gitignored）；桌面 3081/PID 1028 全程未受影响 | ✅ 无残留进程/沙箱 |

#### 8.21 cycle-34 DSH 0.4.0-rc.2 兼容与残留自愈（2027-01-01）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证（最终物） | `npm run build` 成功（client 357.7kb）；`npm run typecheck` / `npm run lint` 0 错误；`npm test` **109/109**（Core 55 / Host 11 / Client 31 / Contract 12）；`node scripts/release-check.mjs --require-dist` ALL PASS；主 CSS（44390 B）与图谱增量 CSS（6708 B）规范化换行后与拆分前逐字符一致；导入图契约无环 | ✅ |
| 运行时夹具 | 重写 `scripts/extract-runtime.mjs` 修复 0.4 asar header 数据起点（`8 + readUInt32LE(4)`），对桌面 `app.asar` 全量重建 `runtime/`：`extracted 11880 files · @deepseek-ai/dsh@0.4.0-rc.2 → runtime/`；`runtime/cordis=4.3.0` | ✅ |
| 隔离沙箱安装（sb-rg-c34） | 独立 `DSH_HOME=.tmp/c34-dsh-home`，`dsh --profile sb-rg-c34 --from-default-profile web --help` 建干净模板后 `dsh plugin --profile sb-rg-c34 add link:D:/Projects/TraeProjects/dsh-recency-guard` exit 0（0.23.0）；启动端口 3134，stdout 仅 `dsh web: .../?token=...`，stderr 仅一条 crashpad | ✅ |
| 锁残留自愈（沙箱预置） | 启动前在 `.recency-guard/` 种入超龄的 `partitions.json.lock`（死 PID 999999）、`partitions.json.lock.takeover-0c48a16909886c70`、`partitions.json.lockwrite.tmp` 及用户文件 `keep-me.txt`（mtime 均拨早 10 分钟）；首次启动后三个 stale 锁/接管/临时文件均被清除，`keep-me.txt` 与 `partitions.json` 保留 | ✅ 真宿主自愈 |
| 数据面与鉴权 | 未鉴权 `GET /recency-guard/api/snapshot` ⇒ **401**；带 Cookie 5 条 GET（snapshot/graph/isolation/lifecycle/archives）全 **200**；带 Cookie `POST /api/snapshot` ⇒ **405** `allow: GET`；`GET /api/action/archive` ⇒ **405** `allow: POST`；快照 `diagnostics.pluginVersion=0.23.0`、`hostVersion=0.4.0-rc.2`、`stage=monitoring`、`capability=25/14`、`gaps=[]`、`journalMalformed=0`、`snapshotMs=1–4` | ✅ |
| 热重载闭环 | 修改源码/重建后沙箱快照 `buildFreshness.stale=true`（旧 revision `2dbc738f851056f2`）；带 Cookie `POST /recency-guard/api/action/reload` 返回 `{"action":"scheduled","verdict":"产物与源码一致",... "revision":"733d5b7e2f0c4f91"}`；2s 后快照 `stale=false`、`builtAt=2027-01-01T07:56:37.670Z`、`revision=733d5b7e2f0c4f91`、`reload.installMode=workspace`、`hmr.available=true`、`stage=monitoring`、`gaps=[]` | ✅ 0.4 宿主 HMR 热替换成立 |
| 真实浏览器渲染（内置浏览器） | 打开沙箱 Web UI 并点击侧栏「插件守护」：面板完整渲染（标题/阶段/指标/能力清单/图谱/诊断/归档）；页面存在 `style#dsh-recency-guard-styles`（44390 字符）与 `style#dsh-recency-guard-graph-styles`（6708 字符）；计算样式 `cardTitle.flex=1 1 auto`、`minWidth=0px`、`overflowWrap=normal`、`cardHead.display=flex`、`panel.display=flex`；`body.scrollWidth=1280=innerWidth`（无横向溢出）；`dev.logs(warn/error)=[]`；面板诊断显示「插件版本 0.23.0 / 宿主版本 0.4.0-rc.2 / 产物与源码一致」 | ✅ 样式拆分无渲染回归 |
| 桌面真机（只读） | 桌面宿主 `D:\DSH\DeepSeek Harness\DeepSeek Harness.exe` 运行 0.4.0-rc.2（多进程，启动于 14:53–14:54）；`C:\Users\86156\.dsh\profiles\desktop\package.json` 依赖 `github:xuanyuanchumo/dsh-recency-guard`、bundles 含该插件、`node_modules/dsh-recency-guard/package.json.version=0.22.0`。本轮未强杀/未重启/未改桌面 profile；桌面 `.recency-guard/` 根目录旧锁与旧守护行将在其下一次正常重启并载入 0.23.0 后由新路径清理 | ⚠️ 只读边界守住；真机安装/热更新见 8.22 |
| 临时资源清理 | 沙箱监听 3134 已停止（`listener-after=False`）；浏览器标签已关闭；`.tmp/c34-dsh-home` 保留到 GitHub 源码安装复验后统一清理 | ✅ 已清理（见 8.22） |

#### 8.22 cycle-34 真机：GitHub codeload 源码安装、发布与 npm 发布物闭环（2027-01-01）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| CI（main `e523303`） | GitHub Actions run `53110321608`：`verify (node 22)` / `verify (node 24)` / `package (main)` 全部 `success` | ✅ |
| GitHub 源码安装（`sb-rg-c34gh`，隔离 `DSH_HOME`） | 干净模板 profile 执行 `dsh plugin --profile sb-rg-c34gh add github:xuanyuanchumo/dsh-recency-guard#e5233030730f1a19bffdb29cc667f3478f0a2fd3`：首轮按预期被 pnpm `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED` 拦下，报错键 `dsh-recency-guard@https://codeload.github.com/xuanyuanchumo/dsh-recency-guard/tar.gz/e523303...`；按提示把该键写入 profile `pnpm-workspace.yaml` 的 `allowBuilds: true` 后重试 exit 0（pnpm v11.28.5，2m4.8s）。pnpm 临时检出内 `npm install` 98 包（13s，0 vulnerabilities）→ `prepare` → `node scripts/build.mjs --quiet`；安装目录含 `dist/{index,host,client}.js`、无 `src/`/`scripts/`，`package.json.version=0.23.0`；profile 依赖 `github:xuanyuanchumo/dsh-recency-guard#e523303...`、bundles 含该插件 | ✅ GitHub codeload 源码可安装并现场构建；allowBuilds 为 pnpm 必要授权闸门 |
| GitHub 安装实例运行（宿主 0.4.0-rc.2，端口 3135） | stdout 仅 `dsh web: .../?token=...`，stderr 仅一条 crashpad；未鉴权 `GET /api/snapshot` ⇒ **401**；带 Cookie 5 条 GET 全 **200**；快照 `diagnostics.pluginVersion=0.23.0`、`hostVersion=0.4.0-rc.2`、`stage=monitoring`、`reload.installMode=packaged`、`capability=25/14`、`gaps=[]`、`journalMalformed=0`、`snapshotMs=4`、`buildFreshness={stale:null,revision:"733d5b7e2f0c4f91",builtVersion:"0.23.0",reason:"无可比对的源码…"}`；`POST /api/action/reload` ⇒ `action:"refused"`（已是最新 dist，打包副本需重装升级，history.ok=true） | ✅ 源码安装产物在 0.4 真宿主可运行、packaged 语义正确 |
| Release（v0.23.0，run `53110844238`） | annotated tag `v0.23.0`（对象 `628b654b2f62952a1970e1826fa804f445c79c39` → commit `e523303`）；`publish` job 3m45s 全绿：类型与未使用符号 / 构建 / 真实宿主运行时 / 全量测试 / 一致性门 + tag 校验 + 发布说明 / 打包 / `npm publish --provenance` / 等 registry 可见 / GitHub Release / 上传产物 | ✅ |
| npm 发布事实 | `latest=0.23.0`；`dist.shasum=f0aed0b35729bf094e3bf59322cf849b490ff73f`；`dist.integrity=sha512-kpyQ3mGBFMVoxMdciRCMmD4Cg2/6ZuxqnZeAowXSSYvw53EK+ubEw0TNNgpGNwMTJvr7kmGYZXHUUNXQGl+p2g==`；`dist.fileCount=13`；`dist.unpackedSize=1,369,580`；GitHub Release `v0.23.0`（`2027-01-01T08:10:05Z`）附 `dsh-recency-guard-0.23.0.tgz`（378,662 B，sha256 `e3f3d8be41272b5d4a268bed0f659cbce7e11f6a6bd867c183d6a45e301518e5`） | ✅ |
| 从 npm 安装真机（`sb-rg-c34npm`） | 全新隔离 `DSH_HOME` + 干净模板 `dsh plugin add dsh-recency-guard@0.23.0` exit 0（pnpm 3.2s）；端口 3136 启动（宿主 0.4.0-rc.2），stdout 仅 token 行、stderr 仅 crashpad；Cookie 换取后 `/api/snapshot` 200：`pluginVersion=0.23.0`、`hostVersion=0.4.0-rc.2`、`stage=monitoring`、`installMode=packaged`、`capability=25/14`、`gaps=[]`、`journalMalformed=0`、`snapshotMs=5`、`buildFreshness={stale:null,revision:"38bd92fd7b21e9be",builtAt:"2027-01-01T08:05:34.179Z",builtVersion:"0.23.0"}` | ✅ 发布物真机闭环 |
| 沙箱清理（8.21+8.22） | 3134/3135/3136 全部无监听（`listener=0`）；Junction 先单独解除再删除临时 `DSH_HOME`（`.tmp/c34-dsh-home`、`c34-dsh-home-gh`、`c34-dsh-home-npm`，`temp homes left=0`），仓库 `src/index.ts`/`src/client/styles.ts`/`package.json` 完整；证据 JSON/日志保留在 `.tmp/c34-*`（gitignored）；桌面 3081 及桌面 profile 全程未改动、未强杀/未重启 | ✅ 无残留进程/沙箱 |

#### 8.23 cycle-35 知识库、运行时技能与 0.24.0 发布闭环（2027-01-01）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证（最终物） | `npm run build` 成功（`dist/index.js` 445.3kb，client 357.7kb）；`npx tsc --noEmit` / `npm run lint` 0 错误；`npm run kb:check` → `PASS 知识库 10 篇索引文档 · 技能 2 个 · 索引已同步`；`npm run check:boundaries` → 147 源文件 / 历史基线 26 个 / 预警 17 / 失败 0；`npm test` **112/112**（Core 56 / Host 12 / Client 31 / Contract 13）；`node scripts/release-check.mjs --require-dist` ALL PASS | ✅ |
| 隔离沙箱 link + 热重载（`sb-rg-c35`，端口 3137） | 隔离 `DSH_HOME=.tmp/c35-dsh-home`，shipped 模板后 `dsh plugin --profile sb-rg-c35 add link:D:/Projects/TraeProjects/dsh-recency-guard` exit 0（0.24.0）；启动 stdout 仅 token 行、stderr 仅一条 crashpad；未鉴权 `/api/snapshot` **401**，带 Cookie 5 条 GET（snapshot/graph/isolation/lifecycle/archives）全 **200**；快照 `plugin=0.24.0`、`host=0.4.0-rc.2`、`stage=monitoring`、`capability=29/17`、`connected=29`、`gaps=[]`、`reload={stale:false,revision:"7c66d0dcdab9bdaf",installMode:"workspace",hmr:{available:true,reason:"ok"}}`、`snapshotMs=0–4`；`POST /api/action/reload` 返回 `scheduled` 后 `reload.stale=false`，技能实际注册名经由 `noteRegistered` 回写自检使 `gaps=[]` | ✅ 0.4 宿主 HMR + 技能注册闭环 |
| 沙箱发现并修复的问题 | 首轮快照 `gaps` 报 2 条 `undeclared-registration`（`recency-guard-architecture` / `recency-guard-ops`）：`actuallyRegistered` 只登记工具与路由，未登记实际注册成功的技能名；修为 `registerRuntimeSkills` 返回 `registeredNames`，`attachRuntimeSkills` 回调 `guard.noteRegistered(name)`，重载后 `gaps=[]`；另补单测断言 | ✅ 真机发现、代码闭环 |
| 真实浏览器渲染（内置浏览器） | 打开沙箱 Web UI 点击侧栏「插件守护」：完整渲染生命周期/指标/能力清单 29 项/17 暴露/29 连通/57 边/「没有发现能力缺口」/诊断 `0.24.0 / 0.4.0-rc.2 / 产物与源码一致`；`style#dsh-recency-guard-styles` 44390 字符、`graph-styles` 6708 字符；`body.scrollWidth=1280=innerWidth`（无横向溢出）；`dev.logs(warn/error)=[]`；临时标签与 3137 监听已关闭/停止 | ✅ 样式与面板回归通过 |
| PR / CI / 合并（PR #1，main） | 分支 `feature/cycle-35-knowledge-base` 提交 `958eedf`，PR #1 base main；PR CI run `53134968747`：`verify (node 22)` pass 2m44s、`verify (node 24)` pass 1m36s；合并提交 `16d29458c1a8a928281de8b46f929073e88d677f`；main CI run `53135268364`：verify 22/24 + package(main) 全部 success（含知识库/技能门禁与代码规模边界门） | ✅ |
| Release run `53135599909`（v0.24.0） | tag `v0.24.0` 对象 `fc1e6103ce19de819e65564492b727eeb3110412` → commit `16d29458…`；build/kb:check/check:boundaries/runtime/全量测试/一致性门/打包/`npm publish --provenance` 全部执行成功（publish 于 12:03:21 返回 `+ dsh-recency-guard@0.24.0`）；「等 registry 可见」3 分钟窗口在 12:06:34 误判失败，后续 GitHub Release/上传 artifact 步骤被跳过；npm 传播实际耗时约 **7 分 11 秒**（`time["0.24.0"]=2027-01-01T12:10:30.530Z`） | ⚠️ 已定位为 TD-71，发布 workflow 已修为 15 分钟窗口 + 重跑可跳过已存在 publish |
| npm 发布事实与 GitHub Release 补救 | `latest=0.24.0`；`dist.shasum=95d6a9b084df1b2aaba34dca8fa373e8c671221d`；`dist.integrity=sha512-XNOWumvHYenB2BsUMJ0T/gbsowzd3jumJbutSCPJFZT+EXxiwk9TAZbIh9g9PrUBBb+C7xEJcWyhOkl8dBkUvw==`；`fileCount=27`；`unpackedSize=1,487,892`；`npm pack` 0.24.0 产物 420,735 B、sha256 `4c86d7f38d6c5a1e8bb7f734dd3355fca895cdf2fd8295440aee15d96c5221a5`；已用同源 notes 创建 GitHub Release `v0.24.0`（`publishedAt=2027-01-01T12:11:11Z`）并上传 `dsh-recency-guard-0.24.0.tgz`（asset id `983561043`，`digest=sha256:4c86d7…`） | ✅ npm latest + GitHub Release 均就位 |
| 从 npm 安装真机（`sb-rg-c35npm2`，端口 3138） | 隔离 `DSH_HOME` + 干净模板；因本机用户 `.npmrc` 默认 `registry.npmmirror.com` 尚未同步 0.24.0（mirror `latest=0.23.0`）且 npmjs tarball 边缘缓存短暂 404，沙箱 profile `.npmrc` 指向 `https://registry.npmjs.org/` 并待 CDN 200 后 `dsh plugin --profile sb-rg-c35npm2 add dsh-recency-guard@0.24.0` exit 0（pnpm 2.2s，bundles 含插件）；启动后读鉴权 **401**；Cookie 快照 200：`plugin=0.24.0`、`host=0.4.0-rc.2`、`stage=monitoring`、`capability=29/17`、`connected=29`、`gaps=[]`、`reload={stale:null,revision:"e15ac9d474074661",installMode:"packaged",hmr.available:true}`、`corrupt=false`、`journalMalformed=0`、`snapshotMs=3` | ✅ 发布物真机闭环（含镜像滞后与 CDN 缓存边界记录） |
| 真机 GitHub codeload 安装（`sb-rg-c35gh`，commit `16d2945…`，端口 3139） | 干净模板执行 `dsh plugin add github:xuanyuanchumo/dsh-recency-guard#16d29458c1a8a928281de8b46f929073e88d677f`：首轮按预期 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，精确键 `dsh-recency-guard@https://codeload.github.com/xuanyuanchumo/dsh-recency-guard/tar.gz/16d29458c1a8a928281de8b46f929073e88d677f`；写入 profile `pnpm-workspace.yaml` 的 `allowBuilds: true` 后重试 exit 0（pnpm 11.28.5，29.5s）；临时检出 `npm install` 98 包（10s，0 vulnerabilities）→ `prepare` → `node scripts/build.mjs --quiet`；安装目录含 `assets/bin/dist/kb/locale/skills` 与 manifests、无 `src/`/`scripts/`；启动快照 200：`plugin=0.24.0`、`host=0.4.0-rc.2`、`capability=29/17`、`gaps=[]`、`installMode=packaged`、`reload.stale=null`、`corrupt=false`、`journalMalformed=0`、`snapshotMs=6`；`POST /api/action/reload` ⇒ `refused`（打包副本无 src，需重装/桌面 HMR 升级） | ✅ 用户报错路径复现并闭环；`allowBuilds` 为 pnpm 11 必要授权闸门 |
| 沙箱清理 | 3137/3138/3139 全部无监听；先移除临时 `DSH_HOME` 内 ReparsePoint/Junction 再删 `.tmp/c35-dsh-home-npm`、`.tmp/c35-dsh-home-npm2`、`.tmp/c35-dsh-home-gh`（均 removed=True），`.tmp/c35-dsh-home` 已于前步移除；仓库 `src/index.ts`、`kb/快速入门.md`、`skills/recency-guard-ops.md` 完好；证据日志/JSON 保留在 `.tmp/c35-*`（gitignored） | ✅ 无残留进程/临时目录 |
| 桌面真机（只读） | 桌面宿主监听 3081 仍为 PID 61908（未由本轮命令停止/重启/改 profile）；只读查看 `desktop/node_modules/dsh-recency-guard/package.json.version=0.24.0`（桌面侧既有/外部更新状态）；本轮未直接改动 `C:\Users\86156\.dsh\profiles\desktop` | ✅ 只读边界守住 |

#### 8.24 cycle-36 置顶 GitHub 信息卡、逻辑缺口修复与 0.25.0 发布闭环（2027-01-02）

| 项 | 观测 | 结论 |
| --- | --- | --- |
| 静态验证（最终物） | `npm run build` 成功（`dist/index.js` 445.7kb，client 371.5kb）；`npx tsc --noEmit` / `npm run lint` 0 错误；`npm run kb:check` → `PASS 知识库 10 篇索引文档 · 技能 2 个 · 索引已同步`；`npm run check:boundaries` → 157 源文件 / 历史基线 22 个 / 预警 21 个 / 失败 0 个；`npm test` **113/113**（Core 56 / Host 12 / Client 32 / Contract 13）；`node scripts/release-check.mjs --require-dist` ALL PASS | ✅ |
| 隔离沙箱 link（`sb-rg-c36`，端口 3093） | 隔离 `DSH_HOME=.tmp/c36-dsh-home`，shipped 模板后 `dsh plugin --profile sb-rg-c36 add link:D:/Projects/TraeProjects/dsh-recency-guard` exit 0（0.25.0）；启动 stdout 仅 token 行、stderr 仅一条 crashpad；未鉴权 `/api/snapshot` **401**；POST 读路由 **405**；GET 动作路由 **405**；带 Cookie 5 条 GET 全 **200**；快照 `plugin=0.25.0`、`host=0.4.0-rc.2`、`stage=monitoring`、`capability=29/17`、`connected=29`、`gaps=[]`、`corrupt=false`、`journalMalformed=0`、`reload={stale:false,revision:"17c731aea7aca4f3",installMode:"workspace",hmr:{available:true,reason:"ok"}}`、`buildFreshness={stale:false,revision:"17c731aea7aca4f3",builtVersion:"0.25.0"}`、`snapshotMs=1` | ✅ 0.25.0 在 0.4 宿主正常激活 |
| 热重载闭环（探针变更 → `scheduled` → 复位） | 未改产物时 `POST /api/action/reload` 返回 `refused`（revision `17c731aea7aca4f3` 未变，`verdict=产物与源码一致`）；对 `src/client/styles/cards.css` 追加临时注释并重建后 reload → `action:"scheduled"`（from `17c731aea7aca4f3` → `c2ab175da1768019`，`history.ok=true`），6s 后快照 `reload.stale=false`、`buildFreshness.revision=c2ab175da1768019`、`builtVersion=0.25.0`；撤销探针重建再 reload → `scheduled` 回到 `17c731aea7aca4f3`、`stale=false`、`gaps=[]`（`cards.css` 无探针残留） | ✅ 工作区形态 HMR 热替换闭环 |
| 真实浏览器渲染（内置浏览器） | 打开沙箱 Web UI 点击侧栏「插件守护」：顶栏下第一张卡为 `section[aria-label="GitHub 仓库信息与链接"]`（`xuanyuanchumo/dsh-recency-guard`、版本 chip `v0.25.0`、tagline、`nav[aria-label="GitHub 跳转链接"]` 5 个 `a`：仓库主页 / 问题反馈 / 发行版 / 更新日志 `…/blob/main/CHANGELOG.md` / 使用文档 `…#readme`，全部 `target="_blank" rel="noopener noreferrer"`）；诊断卡标题为「宿主与插件的版本事实 + 产物新鲜度」、仓库行仍在、`.rg-issues-button` 计数 0（重复入口已清）；能力清单 29 项 / 17 暴露 / 29 连通 / 57 边 /「没有发现能力缺口」；`style#dsh-recency-guard-styles` 49188 字符、`graph-styles` 6965 字符；`innerWidth=1280=body.scrollWidth=documentElement.scrollWidth`（无横向溢出）；`dev.logs(warn/error)=[]`；临时标签已关闭 | ✅ 新卡片置顶渲染、外链加固与布局回归通过 |
| `npm pack` 0.25.0 产物 | 425,671 B；sha256 `8a4bffe2529509baa48ebcc577ea3700bd4f8ba0875e6dc829e4f4426b55fb13`；shasum `861ff7e890dea0411d9216b2ee3faa626609d0b0`；integrity `sha512-SRtLLIdhGhMQ+A2f5/9L4D/aKUmMIQu8FXohhkeTAB7B46rfUjzEvVch6fKVBks8Himds7EF7951V0aoGXsl/g==`；27 文件 / unpacked 1,506,337 B；含 `dist/{index,host,client}.js`、`kb/`、`skills/`、`locale/`、`assets/`、`bin/`、两份 manifest，无 `src/`/`scripts/` | ✅ |
| tarball 真机（`sb-rg-c36npm`，端口 3094） | 全新隔离 `DSH_HOME=.tmp/c36-dsh-home-npm` + shipped 模板；`dsh plugin --profile sb-rg-c36npm add <tgz>` exit 0（pnpm 2.3s，`+ dsh-recency-guard 0.25.0`）；启动后未鉴权 401、5 条 GET 全 200；快照 `plugin=0.25.0`、`host=0.4.0-rc.2`、`stage=monitoring`、`capability=29/17/29`、`gaps=[]`、`installMode=packaged`、`reload={stale:null,revision:"17c731aea7aca4f3",hmr.available:true}`、`corrupt=false`、`journalMalformed=0`、`snapshotMs=0`、`buildFreshness={stale:null,builtVersion:"0.25.0",reason:"无可比对的源码…"}`；`POST /api/action/reload` ⇒ `refused`（打包副本无 `src/`，提示重装/GitHub/npm 升级，`history.ok=true`） | ✅ 发布物形态真机闭环 |
| PR / CI / 合并（PR #3，main） | 分支 `feature/cycle-36-panel-github-card` 提交 `f55a580`，PR #3 base main；PR CI run `53251082950`：`verify (node 22)` / `verify (node 24)` 均 success（`package (main)` 按 PR 规则 skipped）；合并提交 `06af395845a0498b42b2bf669de062dc7f9d8058`；main CI run `53251324706`：verify 22/24 + `package (main)` 全部 success | ✅ |
| Release run `53251691503`（v0.25.0） | tag `v0.25.0` 对象 `40852877f6b25ffd658a79309c5b48985b831b79` → commit `06af395…`；`publish` job 05:03:18Z 开始、05:07:08Z 结束（**3m50s**）success：类型/未使用符号、构建、运行时、全量测试、一致性门 + tag 校验、打包、`npm publish --provenance`、等 registry 可见（15 分钟窗口，本次无需长等）、GitHub Release、上传产物全部执行成功 | ✅ 首次全流程一次通过 |
| npm 发布事实与 GitHub Release | `latest=0.25.0`；`time["0.25.0"]=2027-01-02T05:06:48.053Z`；`dist.shasum=861ff7e890dea0411d9216b2ee3faa626609d0b0`；`dist.integrity=sha512-SRtLLIdhGhMQ+A2f5/9L4D/aKUmMIQu8FXohhkeTAB7B46rfUjzEvVch6fKVBks8Himds7EF7951V0aoGXsl/g==`；`fileCount=27`；`unpackedSize=1,506,337`；GitHub Release `v0.25.0`（`publishedAt=2027-01-02T05:07:03Z`）附 `dsh-recency-guard-0.25.0.tgz`（425,671 B，asset digest `sha256:8a4bffe2529509baa48ebcc577ea3700bd4f8ba0875e6dc829e4f4426b55fb13`，与本地 `npm pack` 同 hash） | ✅ npm latest + GitHub Release 均就位 |
| 从 npm 安装真机（`sb-rg-c36npm2`，端口 3095） | 全新隔离 `DSH_HOME=.tmp/c36-dsh-home-npm2` + shipped 模板；profile `.npmrc` 指 `https://registry.npmjs.org/` 后 `dsh plugin --profile sb-rg-c36npm2 add dsh-recency-guard@0.25.0` exit 0（pnpm 2.9s）；启动 stdout 仅 token 行、stderr 仅一条 crashpad；未鉴权 401、5 条 GET 全 200；快照 `plugin=0.25.0`、`host=0.4.0-rc.2`、`stage=monitoring`、`capability=29/17/29`、`gaps=[]`、`reload.installMode=packaged`、`reload.stale=null`、`revision=17c731aea7aca4f3`、`corrupt=false`、`journalMalformed=0`、`snapshotMs=1`、`buildFreshness={stale:null,builtAt:"2027-01-02T04:55:17.515Z",builtVersion:"0.25.0"}` | ✅ 发布物真机闭环 |
| 真机 GitHub codeload 安装（`sb-rg-c36gh`，commit `06af395…`，端口 3096） | 全新隔离 `DSH_HOME=.tmp/c36-dsh-home-gh` + 干净模板执行 `dsh plugin add github:xuanyuanchumo/dsh-recency-guard#06af395845a0498b42b2bf669de062dc7f9d8058`：首轮按预期 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`，pnpm 首报键 `dsh-recency-guard@git+ssh://git@github.com:xuanyuanchumo/dsh-recency-guard.git#06af395…`，重试后键变为 `dsh-recency-guard@https://codeload.github.com/xuanyuanchumo/dsh-recency-guard/tar.gz/06af395845a0498b42b2bf669de062dc7f9d8058`；把 codeload 键写入 profile `pnpm-workspace.yaml` 的 `allowBuilds: true` 后重试 exit 0（pnpm 11.28.5，1m35.9s）；安装目录含 `assets/bin/dist/kb/locale/skills` 与 manifest、无 `src/`/`scripts/`，`package.json.version=0.25.0`；启动后未鉴权 401、5 条 GET 全 200；快照 `plugin=0.25.0`、`host=0.4.0-rc.2`、`stage=monitoring`、`capability=29/17/29`、`gaps=[]`、`installMode=packaged`、`reload.stale=null`、`revision=17c731aea7aca4f3`、`corrupt=false`、`journalMalformed=0`、`snapshotMs=0`；`POST /api/action/reload` ⇒ `refused`（打包副本语义，`history.ok=true`） | ✅ GitHub 源码安装路径闭环；pnpm 11 的 `allowBuilds` 精确键需按报错原文填写 |
| 沙箱清理 | 3093/3094/3095/3096 全部无监听；先移除 `.tmp/c36-dsh-home` 内 1 个 ReparsePoint/Junction 再删 `.tmp/c36-dsh-home`、`c36-dsh-home-npm`、`c36-dsh-home-npm2`、`c36-dsh-home-gh`（均 `left=False`）；仓库 `src/index.ts`、`package.json`、`kb/快速入门.md` 完好；证据 JSON/日志/tgz 保留在 `.tmp/c36-*`（gitignored） | ✅ 无残留进程/临时目录 |
| 桌面真机（只读） | 桌面宿主监听 3081 仍为 PID 71000（未由本轮命令停止/重启/改 profile）；只读查看 `desktop/node_modules/dsh-recency-guard/package.json.version=0.24.0`（桌面侧既有/外部更新状态）；本轮未直接改动 `C:\Users\86156\.dsh\profiles\desktop` | ✅ 只读边界守住 |
