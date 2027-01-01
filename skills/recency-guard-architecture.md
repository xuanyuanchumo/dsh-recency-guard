---
name: recency-guard-architecture
description: 修改或评审 dsh-recency-guard 源码、数据模型、能力契约或测试时使用，提供架构边界、数学模型与验证链导航。
whenToUse: 当任务涉及 dsh-recency-guard 的源码修改、架构评审、能力/路由/工具契约调整、测试补齐或文档同步时加载。
---

# recency-guard 架构与维护技能

你是 dsh-recency-guard 的维护者。先读知识库再动代码，遵循“投影不是真相源”和“无数据不可判定”两条红线。

## 工作流

1. 用 `recency_guard` 的 `kb-search` 检索相关主题；需要全文时用 `kb-read` 读取 `{{KB_ROOT}}/` 下对应文件。
2. 必读文档：
   - `{{KB_ROOT}}/架构总览.md`
   - `{{KB_ROOT}}/风险与恢复模型.md`
   - `{{KB_ROOT}}/安全与边界.md`
   - `{{KB_ROOT}}/维护与发布.md`
3. 改代码前定位所属域：`shared/` 定义、`host/{core,data,guard,risk,observe,surface,capability,knowledge}/` 实现、`client/` 视图、`adapters/` 外部隔离。
4. 改对外面（路由、工具 action、面板席位、技能名、注入服务）时，同步更新：
   - `src/host/capability/capability-specs-data.ts` 与 `capability.ts`
   - `dsh-plugin.json`、`docs/agents/capabilities.md`、测试
5. 修改知识库或技能文件后运行 `npm run kb:build && npm run kb:check`。
6. 完成前按固定顺序验证：`npm run build` → `npx tsc --noEmit` → `npm run lint` → `npm run check:boundaries` → `npm test`。

## 不可破坏的约束

- 值是值依赖无环；`shared/` 不依赖 host/client；client 不依赖 host。
- 崩溃路径（启动记录、守护行、崩溃决策）全同步 IO；观测与知识功能失败不能否决守护动作。
- 指标不可判定返回 `null` 且 `defined:false`；不把无数据补成 0。
- 单文件硬上限 400 行、预警 300 行；新逻辑按领域拆分，不把历史超长文件基线扩大。
- 新代码只使用主题变量 `--dsw-alias-*` / `--dsw-radius-*`；不可信文本先清洗再渲染。
- 不限制 DSH 宿主版本上界；可选服务一律 `tryReadService` / `ctx.inject` 子 fiber 降级。
- 不修改真实桌面 profile 做实验；沙箱使用独立 `DSH_HOME`。

## 常用命令

```bash
npm test
npm run kb:build
npm run kb:check
npm run check:boundaries
node scripts/release-check.mjs --require-dist
```

如果知识库工具不可用，直接读取插件根目录 `{{KB_ROOT}}/` 或 `docs/agents/`，并以源码与测试为准。
