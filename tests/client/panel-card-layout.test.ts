import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAllStyles } from './css-source.ts'

/**
 * 卡片头部排版的结构断言（真机回归：标题被挤成单字竖排）。
 *
 * 为什么用静态断言而不是 RTL：本仓库没有 React 测试环境，而这条缺陷的
 * 根因恰恰在 CSS（flex 收缩 + CJK 可逐字断行），渲染级断言需要真实布局
 * 引擎。这里把「必须存在的规则」钉死：标题 nowrap + ellipsis、右侧操作
 * 不收缩、标题带全称 title、禁止 overflow-wrap: anywhere。
 *
 * 这些断言**不是**证明视觉正确；它们是防回归的绊线 —— 谁删掉 nowrap，
 * 这条测试立刻红，而不是等下一次真机截图。
 */

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
// cycle-34：styles.ts 现按领域拼接 src/client/styles/*.css，静态契约读取合并结果。
const styles = readAllStyles()
const cards = readFileSync(join(root, 'src/client/panel/PanelCards.tsx'), 'utf8')
// cycle-22 拆分后卡片实现分散在 panel-cards-*.tsx（PanelCards.tsx 只剩 re-export 桶）。
const cardSources = [
  cards,
  readFileSync(join(root, 'src/client/panel/panel-cards-core.tsx'), 'utf8'),
  readFileSync(join(root, 'src/client/panel/panel-cards-risk.tsx'), 'utf8'),
  readFileSync(join(root, 'src/client/panel/panel-cards-decisions.tsx'), 'utf8'),
  readFileSync(join(root, 'src/client/panel/panel-cards-calibration.tsx'), 'utf8'),
].join('\n')

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

/**
 * 取出某个选择器**最终生效**的规则体（同选择器多次出现时取最后一块）。
 *
 * cycle-34 拆分后卡片基础样式在 `styles/cards.css`，而 v0.16 的布局覆盖在
 * `styles/graph-overlay.css`（层叠顺序最后，与原 `GRAPH_CSS` 等价）；按 CSS
 * 层叠语义取最后一块，测试才对得上浏览器实际生效的声明。
 */
function ruleBody(source: string, selector: string): string {
  let at = source.indexOf(selector)
  let body = ''
  while (at >= 0) {
    const open = source.indexOf('{', at)
    const close = open < 0 ? -1 : source.indexOf('}', open)
    if (open < 0 || close < 0) return body
    body = source.slice(open + 1, close)
    at = source.indexOf(selector, close + 1)
  }
  return body
}

console.log('\n[标题：不竖排、可省略、保留全称]')
const titleRule = ruleBody(styles, '.rg-card-title {')
check('标题规则存在', titleRule.length > 0)
check('标题不换行（nowrap）', /white-space:\s*nowrap/.test(titleRule), titleRule)
check('空间不足用省略号而不是逐字断行', /text-overflow:\s*ellipsis/.test(titleRule) && /overflow:\s*hidden/.test(titleRule))
check('CJK 不在字间断行（keep-all）', /word-break:\s*keep-all/.test(titleRule))
// cycle-34：拆分后全部 CSS 合并读取，其他区域（描述列表等）合法使用 anywhere；
// 本条只约束卡片标题规则本身不得用 anywhere 造成单字竖排。
check('禁止标题使用 overflow-wrap: anywhere（会造成单字竖排）', !/overflow-wrap:\s*anywhere/.test(titleRule) && /overflow-wrap:\s*normal/.test(titleRule))
check('标题容器允许收缩但带 min-width:0', /min-width:\s*0/.test(titleRule) && /flex:\s*1 1 auto/.test(titleRule))
const headRule = ruleBody(styles, '.rg-card-head {')
check('卡片头部允许收缩（min-width:0）', /min-width:\s*0/.test(headRule))
const opsRule = ruleBody(styles, '.rg-card-expand,')
check('右侧操作按钮不参与收缩（flex:0 0 auto）', /flex:\s*0 0 auto/.test(opsRule), opsRule)

console.log('\n[标题元素携带可读全称]')
check(
  '标题 span 带 title 属性（省略时仍可读到全称）',
  /<span className="rg-card-title" title=\{title\}>/.test(cardSources),
)

console.log('\n[数据流四步可读]')
const flowRule = ruleBody(styles, '.rg-card-body:has(.rg-dataflow),')
check('数据流卡 body 规则存在', flowRule.length > 0)
check('按内容伸展（height:auto）而不是固定 240px 裁切', /height:\s*auto/.test(flowRule), flowRule)
check('仍保留 max-height 兜底（超出时可滚动）', /max-height:/.test(flowRule))
check(
  '数据流仍是 4 步（journal → events → flow → render），第 4 步必须有可读出口',
  ['journal', 'events', 'flow', 'render'].every((key) =>
    // cycle-22 拆分后实现在 panel-metrics.ts（panel-model.ts 只剩 re-export 桶）。
    readFileSync(join(root, 'src/client/panel/panel-metrics.ts'), 'utf8').includes(`key: '${key}'`),
  ),
)

console.log('\n[预警卡：内容不得被静默裁切]')
const preventiveRule = ruleBody(styles, ".rg-card[data-card-id='preventive'] .rg-card-body")
check('预警卡 body 规则存在（按卡片 id 命中，不依赖 :has）', preventiveRule.length > 0)
check('预警卡按内容伸展（height:auto）', /height:\s*auto/.test(preventiveRule), preventiveRule)
check('预警卡有 max-height 上限', /max-height:\s*\d+px/.test(preventiveRule), preventiveRule)
check('预警卡超出时显式滚动（overflow-y:auto）', /overflow-y:\s*auto/.test(preventiveRule), preventiveRule)
check('预警卡不得 overflow:hidden', !/overflow:\s*hidden/.test(preventiveRule) && !/overflow-y:\s*hidden/.test(preventiveRule))
check('预警卡不得固定 height（只允许 auto；max-height 不算）', !/(?<!max-)height:\s*\d+px/.test(preventiveRule), preventiveRule)

if (failures > 0) {
  console.log(`\n${failures} 个断言失败`)
  process.exit(1)
}
console.log('\nALL PASS')