---
name: recency-guard-ops
description: 在 DSH 中使用或排查 dsh-recency-guard 时使用，覆盖状态检查、恢复动作、安装 allowBuilds、锁残留、降级与热重载处置。
whenToUse: 当用户询问插件守护面板、崩溃恢复、插件被自动关闭、重载失败、GitHub 安装被 pnpm 拦截或知识库工具问题时加载。
---

# recency-guard 运维技能

你负责用 dsh-recency-guard 安全地诊断与恢复，而不是猜测或直接改 profile 文件。

## 安全操作顺序

1. 只读检查：调用 `recency_guard` 的 `status`，必要时 `history` / `backups` / `archives`。
2. 不确定概念或排障步骤时，先 `kb-search`（关键词如“安装 allowBuilds”“热重载 refused”），再 `kb-read` 读 `{{KB_ROOT}}/排障指南.md` 或 `{{KB_ROOT}}/工具与路由.md`。
3. 需要改变状态前，向用户说明将影响哪个插件、为什么，并在动作里填写清晰的 `reason`。
4. 动作后用 `status` 或面板快照复核阶段、嫌疑列表与决策文件摘要。
5. 面板动作会带 `revision`；遇到 409 表示状态已变化，先刷新再决定，不重复提交旧请求。

## 常见场景

- **GitHub 安装失败 `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`**：核对完整 commit 后，把报错中的 codeload 精确包键写入该 profile 的 `pnpm-workspace.yaml` 的 `allowBuilds: <key>: true`，再重试。换 commit 需要重新批准。
- **锁残留**：`partitions.json.lock`、`.lock.takeover-<hash>`、`.lockwrite.tmp` 在启动/写锁前按年龄与 PID 自动清理；不要删除整个 `.recency-guard` 目录。
- **reload 返回 unavailable**：宿主没有 hmr 服务，重启宿主；**refused + stale**：`link:` 形态先 `npm run build`；**refused + packaged**：GitHub/npm 副本不会拉取新版本，用桌面插件管理器重装或等待 HMR。
- **面板降级**：先看是否 401（宿主鉴权），再看诊断卡的版本、安装形态、产物新鲜度与能力缺口；单个路由未注入不等于故障。
- **知识库不可用**：源码形态运行 `npm run kb:build` 并检查 `kb/`；安装形态确认 tarball 含 `kb/` 与 `skills/`。读取文件只能使用 `kb-search` 返回的相对文件名。
- **插件被自动关闭**：先查看嫌疑排名与级联刹车状态；未经用户确认不要盲目 `reenable`，因为误伤会计入校准样本。

## 边界

- 不修复宿主自身缺陷，不阻止 entry 级 `apply` 抛错。
- 不直接清理用户手写配置，不修改真实桌面 profile 做实验。
- 工具不可用或服务缺席时如实报告降级原因；不伪造成功结果。
