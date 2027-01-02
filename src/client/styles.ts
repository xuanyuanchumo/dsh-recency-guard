/**
 * 样式注册 —— 把面板样式注入宿主文档。
 *
 * 纪律（承 `references/ui-plugin.md`）：
 * - **不在模块体注入**：模块体的副作用会在工厂被 require 时就执行，
 *   而工厂必须无副作用。样式注入放在 `apply` 里。
 * - **不写 `document.body`**：宿主管理自己的 DOM 树；插件只在自己的
 *   组件里渲染。样式表是唯一例外（它不是 DOM 结构，是全局资源）。
 * - **幂等**：同一插件可能被多次物化（热更新），重复注入同一份样式
 *   会让样式表无限增长。用 `id` 去重。
 *
 * ## 样式的唯一真相源（cycle-34 按领域拆分）
 *
 * 原 2060 行单文件 `styles.css` 已按领域拆为 `styles/` 下的多份 CSS：
 * - `base.css`          面板容器、局部令牌、窄形态
 * - `controls.css`      头部、控件、提示条
 * - `github-card.css`   置顶 GitHub 仓库信息与链接跳转卡片（cycle-36）
 * - `cards.css`         卡片网格、徽标、进度条、KPI
 * - `details.css`       描述列表、时间线、嫌疑排名、能力表、分区、归档、页脚
 * - `graph.css`         图谱主视图
 * - `graph-overlay.css` 小地图、搜索省略行、滤空提示与图谱增量样式
 * - `recovery.css`      恢复判定、执行步骤
 * - `insights.css`      决策因子、结构洞察、共现验证
 *
 * 构建时由 esbuild 的 `text` loader 内联进产物，运行时零 IO、没有路径假设；
 * 导入顺序即层叠顺序（与原 `styles.css` + `GRAPH_CSS` 一致）。
 */

import baseCss from './styles/base.css'
import controlsCss from './styles/controls.css'
import githubCardCss from './styles/github-card.css'
import cardsCss from './styles/cards.css'
import detailsCss from './styles/details.css'
import graphCss from './styles/graph.css'
import recoveryCss from './styles/recovery.css'
import insightsCss from './styles/insights.css'
import graphOverlayCss from './styles/graph-overlay.css'

/** 样式元素的 id（用于幂等去重）。 */
export const STYLE_ELEMENT_ID = 'dsh-recency-guard-styles'

/** 面板样式表（构建期内联，按层叠顺序拼接）。 */
export const PANEL_CSS = [
  baseCss,
  controlsCss,
  githubCardCss,
  cardsCss,
  detailsCss,
  graphCss,
  recoveryCss,
  insightsCss,
].join('\n')

/** 图谱增量样式（小地图/搜索省略行/滤空提示等，独立 id 幂等注入）。 */
export const GRAPH_CSS = graphOverlayCss

/** 增量样式的元素 id（与主表同样幂等）。 */
export const GRAPH_STYLE_ELEMENT_ID = 'dsh-recency-guard-graph-styles'

/**
 * 安装样式。
 *
 * @param ctx 客户端上下文（提供 effect 以便卸载时移除样式）。
 */
export function installStyles(ctx: unknown): void {
  const effect = (ctx as { effect?: (fn: () => unknown, label?: string) => unknown }).effect
  if (typeof effect !== 'function') {
    applyStyle(STYLE_ELEMENT_ID, PANEL_CSS)
    applyStyle(GRAPH_STYLE_ELEMENT_ID, GRAPH_CSS)
    return
  }
  effect(
    () => {
      const elements = [
        applyStyle(STYLE_ELEMENT_ID, PANEL_CSS),
        applyStyle(GRAPH_STYLE_ELEMENT_ID, GRAPH_CSS),
      ]
      return () => {
        for (const element of elements) element?.remove()
      }
    },
    'recency-guard: styles',
  )
}

/** 注入一张样式表（按 id 幂等）。返回注入的元素（已存在时返回 null）。 */
function applyStyle(id: string, text: string): HTMLStyleElement | null {
  const doc = (globalThis as { document?: Document }).document
  if (!doc || typeof doc.createElement !== 'function') return null
  const existing = doc.getElementById(id)
  if (existing) return null
  const style = doc.createElement('style')
  style.id = id
  style.textContent = text
  const parent = doc.head ?? doc.body
  if (!parent) return null
  parent.appendChild(style)
  return style
}
