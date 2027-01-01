/**
 * 工具输出 —— 规范值、人读文本与 UI 卡片的**同源三分投影**。
 *
 * 为什么要三分投影（dsh-plugin-dev-kb cookbook「adding-a-tool」L74/L93）
 * ----------------------------------------------------------------
 * `execute` 返回**规范 JSON 值**（模型消费、可快照回放）；`output.render`
 * 把同一个值渲染成**人读文本**（命令窗口/会话显示）；`output.presentationMeta`
 * 投影成**UI 卡片模型**（可折叠分组、键值事实）。此前本插件把裸
 * `JSON.stringify` 直接丢给模型 —— 会话里的命令窗口因此满屏转义与引号。
 * v0.7 又修了一层：文本虽是人读的，但**没有分层、没有上限、没有宽度约束**，
 * 于是长路径/多插件时命令窗口出现超宽裸行与看不到头的明细（见
 * `.tmp/repro-display.ts` 的实测：单行最宽 378 显示列、13 行里 12 行 >200 列）。
 *
 * 三条不变量（由 `buildOutcome` 强制，formatter 无法绕过）
 * ------------------------------------------------------
 * 1. **单行**：`lines` 的每一项都是完整的一行（无 `\n`），下游按行解析
 *    （缩进/表格/计数）才不会错位。
 * 2. **有界**：每行不超过 `MAX_LINE_WIDTH` 显示列；列表超限只展示前若干项，
 *    并通过 `display.omitted` 与文案**显式回报被省略的数量**。
 *    静默截断是缺陷，告知边界是诚实 —— 全量事实始终在 `data` 里。
 * 3. **可信降级**：不可信文本先经 `sanitizeText`（剥控制字符/双向符、
 *    转义 Markdown 活动字符），正常包名逐字节不变。
 *
 * 分层结构：摘要行 → 事实行 → 分区（`▼` 标题 + 明细）→ 省略提示。
 * 纯文本通道无法真正折叠，因此「可折叠」由 `presentationMeta` 的
 * `sections[].collapsed` 表达给有折叠能力的 UI；文本层退化为
 * 「上限 + 显式省略计数」，这是能同时满足两种消费端的唯一诚实形态。
 */

import {
  DEFAULT_LIST_LIMIT,
  bounded,
  omittedNote,
  sanitizeText,
  toBoundedLines,
  toBoundedLinesWithNote,
  toLines,
} from './tool-text.ts'
import { truncationMetric, type TruncationMetric } from './tool-presentation.ts'

/**
 * JSON 可序列化值 —— 与宿主 dsh-tools 的 `JsonValue` 定义逐字一致。
 *
 * 为什么自己再声明一份：宿主的类型不从此包导出，而 defineTool 的
 * `execute` 契约要求返回 `Record<string, JsonValue>`。结构化复制
 * （结构相同即可赋值）让两份定义保持兼容；契约测试钉住这个一致性。
 */
export type JsonSafe = null | boolean | number | string | JsonSafe[] | { [key: string]: JsonSafe }

/**
 * 一个可折叠明细分区。
 *
 * 用 `type` 而非 `interface`：TypeScript 只给对象字面量类型隐式索引签名，
 * interface 没有 —— 用 interface 会让 `display` 无法赋给 `JsonSafe`
 * （ToolOutcome 的索引签名要求所有成员都是 JsonSafe）。
 */
export type DisplaySection = {
  /** 分区标题（已中和）。 */
  title: string
  /** 明细行（每项单行、已中和、已按列宽折行）。 */
  lines: string[]
  /** 明细是否可默认折叠（交给有折叠能力的 UI）。 */
  collapsed: boolean
  /** 本分区被省略的条目数（0 = 全部展示）。 */
  omitted: number
  /**
   * 机器可读的**截断原因码**（dsh-ops 模式，T19-02）。
   *
   * 为什么需要原因码而不是只给 `omitted` 计数：调用方（模型）拿到
   * 「省略了 N 项」后，下一句自然会问「为什么省略、怎么拿全量」。原因码把
   * 这个答案做成可枚举的枚举值，而不是让模型去猜近义词 —— 正是 CLAUDE.md
   * 「断言锚点必须与实现同源」踩过的坑。三类：
   * - `list-limit`：条目数超过展示上限（用更大的 `limit` 可扩大）；
   * - `width`：单条明细折行后仍超行数上限被按行封顶；
   * - `none`：本分区全部展示，无省略。
   */
  truncatedBy?: 'list-limit' | 'width' | 'none'
}

/** 键值事实（对齐 UI 卡片的 `fields`/`<dl>` 槽：标签与值分列，长值可换行）。 */
export type DisplayFact = { key: string; value: string }

/** UI 卡片模型（`presentationMeta` 的投影结果；只含小体积、可重放的字段）。 */
export type DisplayModel = {
  title: string
  ok: boolean
  summary: string
  facts: DisplayFact[]
  sections: DisplaySection[]
  /** 全模型被省略的条目总数（0 = 命令窗口里看到的就是全部）。 */
  omitted: number
  /**
   * 显示完整性的量化读数（obs-math 的 `Metric` 形状）。
   *
   * 为什么把它放进卡片模型而不是另起一个观测通道：面板要能回答
   * 「我刚才看到的输出是全部吗」—— 这是**展示层自己的**指标，
   * 与崩溃率同属 KPI 语义，用同一种 `{value, defined, label}` 形状
   * 才能进同一个 KPI 条而不需要面板写特例。
   */
  truncation: TruncationMetric
}

/** 工具执行结果（规范形态：JSON 可序列化）。 */
export interface ToolOutcome {
  /** 触发的 action（回显，便于多步会话中对账）。 */
  action: string
  /** 业务是否成功（业务失败不是异常 —— 异常留给真正的调用错误）。 */
  ok: boolean
  /** 一行摘要（命令窗口第一眼）。 */
  summary: string
  /**
   * 人读明细行（不含摘要）。
   *
   * v0.7 起它是 `display.sections` 的**派生物**而不是手写数组 ——
   * 手写两份必然漂移（「文本说 A、卡片说 B」）；派生让同源成为结构事实。
   */
  lines: string[]
  /** 结构化数据（与文本同源；模型按此取数）。 */
  data: Record<string, JsonSafe>
  /** 分层显示模型（UI 卡片消费；文本通道由 `renderOutcome` 平铺它）。 */
  display: DisplayModel
  /**
   * 索引签名：让 ToolOutcome 满足宿主的 `Record<string, JsonValue>`
   * execute 返回契约（没有它，defineTool 的类型检查会拒绝本接口）。
   */
  [key: string]: JsonSafe
}

/** formatter 的输入形态：标题 + 事实 + 分区（由 buildOutcome 施加不变量）。 */
export interface SectionInput {
  title: string
  items: string[]
  /** 展示上限（超出部分计入 omitted）。默认 DEFAULT_LIST_LIMIT。 */
  limit?: number
  /** 无条目时展示的说明（空态不能是「什么都没有」）。 */
  empty?: string
  collapsed?: boolean
  /**
   * 调用方**已经自行截断**的条目数。
   *
   * 为什么需要这个口子：归档清单的「条目」是一份归档、而一个条目会展开成
   * 多行，按行截断会让「共 6 份」下只显示 5 份 —— 计数单位与用户认知
   * （份）不一致。由调用方按份截断、把省略数交回这里，指标才与语义一致。
   */
  extraOmitted?: number
}

/** formatter 组装用的草稿。 */
export interface OutcomeDraft {
  action: string
  ok: boolean
  summary: string
  facts?: Array<[string, string]>
  sections?: SectionInput[]
}

/** 分区标题的视觉标记：`── 标题 ──`（纯文本可辨识，不依赖 Markdown 强调）。 */
const SECTION_MARK = '──'
/** 分区的明细缩进（4 空格 = 表格里一层列表的视觉层级）。 */
const ITEM_INDENT = '    '
/** 分区标题的缩进。 */
const TITLE_INDENT = '  '
/** 事实/摘要行的缩进。 */
const LINE_INDENT = '  '
/**
 * 单条明细的折行上限。
 *
 * 为什么是 4：真实明细（包名 + 状态 + 时刻）折行后是 1~2 行；4 行足够容纳
 * 一条完整的错误信息而不丢内容，又能在病态输入（几十万字的错误栈）下
 * 把单条明细限制在屏幕内。超出部分由 `toBoundedLinesWithNote` 显式报数。
 */
const MAX_ITEM_LINES = 4
/** 单个事实值的折行上限。 */
const MAX_FACT_LINES = 3

/**
 * 组装规范 outcome 并强制三条不变量。
 *
 * 为什么把不变量放在**唯一出口**而不是各 formatter 里：新增 action 时
 * 只要走这个出口就自动安全；把「记得消毒/记得限宽」交给每个 formatter 的
 * 记性，就是下一个显示缺陷的温床。
 */
export function buildOutcome(draft: OutcomeDraft, data: Record<string, JsonSafe>): ToolOutcome {
  let omittedTotal = 0
  const facts: DisplayFact[] = (draft.facts ?? []).map(([key, value]) => ({
    // 事实值**不做字符截断**：卡片可以对长值自然换行（`_1h1PMq_field dd`
    // 带 `overflow-wrap:anywhere`），提前截断只会让 UI 能力被白白浪费。
    key: sanitizeText(key).text,
    value: sanitizeText(value).text,
  }))

  const sections: DisplaySection[] = (draft.sections ?? []).map((section) => {
    const title = sanitizeText(section.title).text
    const limit = section.limit ?? DEFAULT_LIST_LIMIT
    if (section.items.length === 0) {
      // 空态：必须解释「为什么是空的」，否则用户无法区分「没问题」与「没读到」。
      const empty = sanitizeText(section.empty ?? '（无条目）').text
      return { title, lines: toLines(empty, ITEM_INDENT), collapsed: section.collapsed ?? false, omitted: 0, truncatedBy: 'none' }
    }
    const { shown, omitted } = bounded(section.items, limit)
    const extra = section.extraOmitted ?? 0
    omittedTotal += omitted + extra
    const lines: string[] = []
    // 逐条展开时同时盯住**行宽封顶**（`width` 原因码）：某条明细折行后仍超
    // 行数上限被按行封顶，与「列表条目超限」是两种不同的截断原因，机器可读
    // 原因码必须区分（T19-02）。`toBoundedLines` 返回 `droppedLines` 才拿得到
    // 这个信号 —— 旧的 `toBoundedLinesWithNote` 把说明拼进文本就丢了结构信息。
    let widthClamped = false
    for (const item of shown) {
      const boundedItem = toBoundedLines(sanitizeText(item).text, ITEM_INDENT, MAX_ITEM_LINES)
      if (boundedItem.droppedLines > 0) widthClamped = true
      lines.push(...boundedItem.lines)
      if (boundedItem.droppedLines > 0) {
        // 与 `toBoundedLinesWithNote` 的说明文案逐字同源，保持文本通道不变。
        lines.push(...toLines(`… 该条还有 ${boundedItem.droppedLines} 行未显示（完整内容见 data）`, ITEM_INDENT))
      }
    }
    if (omitted > 0) {
      lines.push(...toLines(omittedNote(omitted, `完整数据见 data；可用 limit 参数扩大`), ITEM_INDENT))
    }
    if (extra > 0) {
      lines.push(...toLines(omittedNote(extra, `完整数据见 data`), ITEM_INDENT))
    }
    // 原因码优先级：列表条目超限 > 单条行宽封顶 > 无省略。三者互斥地反映
    // 「为什么会少」，调用方据此知道该用更大的 `limit` 还是直接读 `data`。
    const truncatedBy: DisplaySection['truncatedBy'] = omitted + extra > 0 ? 'list-limit' : widthClamped ? 'width' : 'none'
    return { title, lines, collapsed: section.collapsed ?? false, omitted: omitted + extra, truncatedBy }
  })

  const summary = sanitizeText(draft.summary).text
  const display: DisplayModel = {
    title: `${draft.ok ? '✔' : '✘'} ${summary}`,
    ok: draft.ok,
    summary,
    facts,
    sections,
    omitted: omittedTotal,
    truncation: truncationMetric(omittedTotal),
  }
  // lines 是 sections 的派生视图：单行不变量由 toLines/toBoundedLinesWithNote
  // 保证，这里只负责摊平，从而「文本说 A、卡片说 B」在结构上不可能发生。
  const lines = sections.flatMap((section) => [
    `${TITLE_INDENT}${SECTION_MARK} ${section.title} ${SECTION_MARK}`,
    ...section.lines,
  ])
  // data 必须**摊平到顶层**（`ok()` 的契约就是这样写的，v0.4.0 起
  // `execute` 返回的规范值里 `status.profile` / `status.suspectRanking`
  // 一直是顶层字段）。v0.7 重构 display 模型时漏掉了这一步，宿主层测试
  // 直接以 `status.profile === undefined` 报出来 —— 注释与实现漂移的典型。
  // 摊平在前、规范字段在后：data 里即便出现同名键，也不会顶掉 action/ok/
  // summary/lines/data/display 这些**结构字段**。
  return {
    ...data,
    action: draft.action,
    ok: draft.ok,
    summary,
    lines,
    data,
    display,
  }
}

/** 构造一个成功结果（data 摊平到顶层供模型直取，同时保留在 data 下便于遍历）。 */
export function ok(action: string, summary: string, draft: Omit<OutcomeDraft, 'action' | 'ok' | 'summary'>, data: Record<string, JsonSafe>): ToolOutcome {
  return buildOutcome({ action, ok: true, summary, ...draft }, data)
}

/**
 * 由 `display` 模型推导尾部的 `Next:` 恢复句（T19-02，dsh-ops 模式）。
 *
 * 返回 `null` 表示无省略，不输出该行 —— 无省略时多一行指令是噪音。
 * 原因码优先级 `list-limit` > `width`：列表条目超限是调用方**能自己修**的
 * （调大 `limit` 重读），行宽封顶是它**修不了**的（只能读 `data`），
 * 前者更有行动价值所以优先指路。两者都无则无 Next 句。
 *
 * 为什么扫描 sections 而不是只看 `display.omitted`：`omitted` 只回答「少了几项」，
 * 不回答「为什么少」；原因码 `truncatedBy` 才携带方向。模型按原因码分流恢复策略。
 */
export function nextRecoveryLine(model: DisplayModel | undefined | null): string | null {
  const sections = model?.sections ?? []
  const reasons = new Set<string>()
  for (const section of sections) {
    if (section.truncatedBy && section.truncatedBy !== 'none') reasons.add(section.truncatedBy)
  }
  if (reasons.has('list-limit')) return 'Next: 列表按展示上限省略了条目 —— 用更大的 limit 参数重读，或直接读 data 字段取全量。'
  if (reasons.has('width')) return 'Next: 部分超长明细按行宽封顶 —— 完整内容见 data 字段。'
  return null
}

/** 事实行 + 分区标题行 + 明细行 → 命令窗口文本。 */
export function renderOutcome(outcome: ToolOutcome): string {
  const model = outcome.display
  const head = `${outcome.ok ? '✔' : '✘'} ${model?.summary ?? outcome.summary}`
  const body: string[] = []
  for (const fact of model?.facts ?? []) {
    // 键值合成一行（文本通道没有 <dl> 分列能力，用全角冒号做弱分隔），
    // 再按列宽折行：长值折行而不是被砍掉。
    body.push(...toBoundedLinesWithNote(`${fact.key}：${fact.value}`, LINE_INDENT, MAX_FACT_LINES))
  }
  for (const section of model?.sections ?? []) {
    body.push(`${TITLE_INDENT}${SECTION_MARK} ${section.title} ${SECTION_MARK}`)
    body.push(...section.lines)
  }
  // 没有 display（旧规范值回放 / 外部构造的 outcome）时退化为原始 lines，
  // 保证 render 是**全函数**：任何输入都渲染出东西，不抛异常。
  if (body.length === 0 && outcome.lines.length > 0) {
    for (const line of outcome.lines) {
      body.push(...toBoundedLinesWithNote(sanitizeText(line).text, LINE_INDENT, MAX_FACT_LINES))
    }
  }
  // Next 恢复句（T19-02，dsh-ops 模式）：有省略时给调用方一条**可执行**的指令，
  // 而不是只报「少了 N 项」就闭嘴。`data` 字段永远含全量事实，文本层只需指路。
  // 原因码决定指路方向：list-limit ⇒ 用更大的 limit 重读；width ⇒ 直接读 data。
  // 为什么放在文本尾部而不是各分区里：调用方扫描的是整条输出，尾部一行
  // `Next:` 是它最先找的「下一步怎么办」锚点；分区内的省略说明负责「少了多少」，
  // 两层分工不重复。
  const nextLine = nextRecoveryLine(model)
  if (nextLine) body.push(...toLines(nextLine, LINE_INDENT))
  return [head, ...body].join('\n')
}
