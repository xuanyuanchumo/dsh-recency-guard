# 技术债：输出截断原因码与 Next 恢复句（dsh-ops 模式）

- 登记时间：2026-11-08（cycle-6）
- 来源：参考插件研究（dsh-ops `lib/projections/native/render.js:43-60`）
- 现状：工具文本输出的省略部分已有显式计数（`omitted` 字段 +
  truncation 指标进 KPI 条），但缺少机器可读的**原因码**
  （worker-limit / output-budget / none）与可执行的 **Next 恢复句**
  （「用更小的 limit 重读原始区间」）。
- 建议：DisplaySection 增加 `truncatedBy?: 'list-limit' | 'width' | 'none'`；
  renderOutcome 尾部在有省略时输出一行 `Next:` 指令（告知调用方如何拿全量 ——
  data 字段永远有全量事实，文本层只需指路）。
- 影响面：tool-render.ts + 契约测试快照；不涉及存储词汇。

## 收口记录（cycle-19，状态：**关闭**）

- `DisplaySection.truncatedBy` 原因码三类落地：`list-limit`（条目超展示上限）/
  `width`（单条折行后仍超行数上限被按行封顶）/ `none`（全部展示）。
  改用 `toBoundedLines` 拿 `droppedLines` 信号（旧的 `toBoundedLinesWithNote`
  把说明拼进文本就丢了结构信息）。
- `renderOutcome` 尾部新增 `Next:` 恢复句，按原因码分流：`list-limit` ⇒
  「用更大的 limit 重读或读 data」；`width` ⇒ 「读 data」。优先级
  `list-limit` > `width`（前者调用方能自己修，行动价值更高）。无省略不输出。
- 新增 `nextRecoveryLine(model)` 纯函数（导出、可测、undefined/null 不抛）。
- 测试：`tests/host/truncation-reason-codes.test.ts`（11 断言，三类原因码 +
  Next 分流 + 优先级 + 全函数边界 + renderOutcome 文本通道）。
- 验证：tsc / lint / build / 全量 97/97 全绿；原因码已 grep 确认进 dist/index.js。
- 优先级：P2（当前「数据全量 + 显示省略计数」已满足诚实边界，原因码是增强）。
