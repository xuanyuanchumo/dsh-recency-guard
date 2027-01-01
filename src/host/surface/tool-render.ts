/**
 * 工具输出投影兼容入口（cycle-34 拆分）。
 *
 * - 同源构造器 / 文本渲染 / 公共类型：`tool-render-core.ts`
 * - 各 action 的纯格式化器：`tool-render-formatters.ts`
 *
 * 对外导出面与拆分前完全一致，调用方与测试无需改 import。
 */

export {
  nextRecoveryLine,
  renderOutcome,
  type DisplayFact,
  type DisplayModel,
  type DisplaySection,
  type JsonSafe,
  type ToolOutcome,
} from './tool-render-core.ts'

export {
  formatArchive,
  formatArchives,
  formatBackups,
  formatHistory,
  formatRecover,
  formatReenable,
  formatReload,
  formatRestore,
} from './tool-render-formatters.ts'

export { formatStatus } from './tool-status-format.ts'
