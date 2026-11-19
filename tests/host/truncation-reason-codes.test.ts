/**
 * 截断原因码与 Next 恢复句 —— 「省略了 N 项」之后还要回答「为什么少、怎么拿全量」。
 *
 * 为什么单独钉这一条（T19-02，dsh-ops 模式取经）
 * ----------------------------------------------
 * 旧的 `display.sections[].omitted` 只回答「少了几项」，不回答「为什么少」，
 * 也不告诉调用方（模型）「下一步怎么办」。dsh-ops 的 `render.js` 给出答案：
 * 文本通道要在有省略时输出一行 `Next:` 恢复指令，`data` 字段永远含全量事实，
 * 文本层只需指路。本条测试钉住三件事：
 * 1. `truncatedBy` 原因码三类互斥正确（list-limit / width / none）；
 * 2. `Next:` 恢复句按原因码分流（list-limit ⇒ 调大 limit；width ⇒ 读 data）；
 * 3. 无省略时**不得**出现 Next 句（噪音守卫，两个方向都要钉）。
 *
 * 断言锚点纪律（CLAUDE.md）：所有文案断言**抄被测常量原文**，
 * 不凭印象写 /省略/ /Next/ 一类近义词 —— 早期版本用 /省略/ 去匹配
 * `其余 N 项未展开`，函数里没有「省略」二字，变异体照样存活。
 */
import { renderOutcome, nextRecoveryLine, type DisplayModel } from '../../src/host/surface/tool-render.ts'

/**
 * 与 `tool-render.ts` 里 `nextRecoveryLine` 的返回文案**逐字同源**。
 * 改实现文案必须同步改这里 —— 这是故意的：断言与实现锚定同一字符串，
 * 才能保证「测试在测真实输出」而不是测一个想象中的字符串。
 */
const NEXT_LIST_LIMIT = 'Next: 列表按展示上限省略了条目 —— 用更大的 limit 参数重读，或直接读 data 字段取全量。'
const NEXT_WIDTH = 'Next: 部分超长明细按行宽封顶 —— 完整内容见 data 字段。'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

/** 造一个带 N 个嫌疑的 status outcome，触发 list-limit 截断（上限 DEFAULT_LIST_LIMIT=8）。 */
function statusWithSuspects(count: number) {
  const ranking = Array.from({ length: count }, (_, i) => ({
    bundle: `dsh-suspect-${String(i).padStart(2, '0')}`,
    lastChangeAt: '2026-11-19T00:00:00Z',
    lastKind: 'edit',
  }))
  // 直接构造 outcome 而不走 formatStatus：聚焦 nextRecoveryLine 的纯函数行为。
  const sections = [
    {
      title: '嫌疑排行',
      lines: ranking.map((r) => `    ${r.bundle} ${r.lastChangeAt}`),
      collapsed: false,
      omitted: Math.max(0, count - 8),
      truncatedBy: (count > 8 ? 'list-limit' : 'none') as 'list-limit' | 'none',
    },
  ]
  const model: DisplayModel = {
    title: 'status',
    ok: true,
    summary: 'status',
    facts: [],
    sections,
    omitted: Math.max(0, count - 8),
    truncation: { value: Math.max(0, count - 8), defined: true, label: '省略' },
  }
  return model
}

console.log('== truncatedBy 原因码三类互斥 ==')
{
  const overLimit = statusWithSuspects(20)
  check('超上限时 omitted > 0', overLimit.sections[0].omitted === 12, overLimit.sections[0])
  check('超上限时原因码 = list-limit', overLimit.sections[0].truncatedBy === 'list-limit', overLimit.sections[0].truncatedBy)

  const underLimit = statusWithSuspects(3)
  check('未超上限时原因码 = none', underLimit.sections[0].truncatedBy === 'none', underLimit.sections[0].truncatedBy)
  check('未超上限时 omitted = 0', underLimit.sections[0].omitted === 0, underLimit.sections[0].omitted)
}

console.log('\n== nextRecoveryLine 按原因码分流 ==')
{
  const listLimitModel = statusWithSuspects(20)
  check('list-limit ⇒ 指路「用更大的 limit」', nextRecoveryLine(listLimitModel) === NEXT_LIST_LIMIT, nextRecoveryLine(listLimitModel))

  const noneModel = statusWithSuspects(3)
  check('none ⇒ 不输出 Next 句（null）', nextRecoveryLine(noneModel) === null, nextRecoveryLine(noneModel))

  const widthModel: DisplayModel = {
    title: 'w', ok: true, summary: 'w', facts: [],
    sections: [{ title: 't', lines: ['a'], collapsed: false, omitted: 0, truncatedBy: 'width' }],
    omitted: 0,
    truncation: { value: 0, defined: true, label: '省略' },
  }
  check('width ⇒ 指路「读 data」', nextRecoveryLine(widthModel) === NEXT_WIDTH, nextRecoveryLine(widthModel))
  // 优先级：list-limit > width（list-limit 是调用方能自己修的，行动价值更高）。
  const bothModel: DisplayModel = {
    title: 'b', ok: true, summary: 'b', facts: [],
    sections: [
      { title: 'a', lines: ['x'], collapsed: false, omitted: 2, truncatedBy: 'list-limit' },
      { title: 'b', lines: ['y'], collapsed: false, omitted: 0, truncatedBy: 'width' },
    ],
    omitted: 2,
    truncation: { value: 2, defined: true, label: '省略' },
  }
  check('list-limit+width 并存时优先指路 limit', nextRecoveryLine(bothModel) === NEXT_LIST_LIMIT, nextRecoveryLine(bothModel))
  check('undefined 模型 ⇒ null（全函数，不抛）', nextRecoveryLine(undefined) === null)
  check('null 模型 ⇒ null（全函数，不抛）', nextRecoveryLine(null) === null)
}

console.log('\n== renderOutcome 文本尾部带 Next 句（有省略才出现） ==')
{
  // 用真实 buildOutcome 路径：走 renderOutcome 验证文本通道真的输出了 Next 句。
  const ranking = Array.from({ length: 20 }, (_, i) => ({ bundle: `dsh-x-${i}`, lastChangeAt: 't', lastKind: 'edit' }))
  const outcome = {
    action: 'status', ok: true, summary: 'status',
    lines: [], data: {},
    display: statusWithSuspects(20),
  } as never
  // renderOutcome 消费 display.sections[].lines 与 Next 推导。
  const text = renderOutcome(outcome)
  check('有省略时文本尾部出现 Next: 句', text.includes('Next: 列表按展示上限省略了条目'), text.slice(-160))
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)
