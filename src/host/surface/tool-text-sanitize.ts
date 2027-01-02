/**
 * 不可信文本的中和原语（纯函数，零依赖）。
 *
 * 工具输出里来自第三方包生态的片段（插件名 / 原因 / 错误详情 / 备注）
 * 是不可信外部数据。它们会被直接拼进人读文本，而人读文本可能被终端
 * 解释为控制序列、被 Markdown 解释为结构 ⇒ 注入面。这里把危险字符
 * 在**生产侧**消灭，所有消费侧（Web 卡片 / CLI 日志 / 灰度打印）同时安全。
 *
 * 与 `tool-text.ts`（宽度 / 折行 / 有界列表）按职责分家：本文件只回答
 * 「这段文本能不能安全地当文本用」，不关心列宽或行数。
 */

/**
 * 不可信文本的中和结果。
 *
 * `removed` 计数是**诚实边界**的一部分：被剥掉的字符必须能被用户察觉
 * （否则「显示的名字」与「真实的包名」不同却无人知情）。
 */
export interface Sanitized {
  text: string
  removed: number
}

/**
 * ANSI 转义序列的**序列级**剥离。
 *
 * ## 为什么必须是序列级（而不是只剥 ESC 字符）
 *
 * 逐码点的控制字符剥离（`sanitizeText` 的第 1 步）会把 `ESC` 本身删掉，
 * 却把**参数负载**留在原地：`\u001b[31m` → `[31m`。实测：
 *
 * ```
 * input : "safe\u001b[31mRED\u001b[0m"
 * output: "safe\\[31mRED\\[0m"     ← 用户看到 "[31mRED[0m"
 * ```
 *
 * 那不是「安全了」，是「安全地留下了垃圾」：终端里本来靠 ESC 生效的颜色
 * 变成了**可见的字面量**，用户看到 `safe[31mRED[0m`，比原来的彩色更糟
 * （语义丢失 + 噪声可见）。
 *
 * 为什么这类输入会到我们手上：插件名 / 错误详情 / 备注来自**第三方包生态**，
 * 而第三方工具常在非 TTY 环境也写 ANSI（vitest、jest、部分 CLI），
 * 于是「本该是控制指令的字节」混进了日志文本。
 *
 * ## 覆盖的序列族
 *
 * | 族 | 形态 | 语义 |
 * |---|---|---|
 * | CSI | `ESC [ 参数 中间符 最终字节` | 颜色、光标移动、清屏（最常见） |
 * | OSC | `ESC ] … (BEL 或 ESC \)` | 窗口标题、超链接 |
 * | DCS | `ESC P … ESC \` | 设备控制字符串 |
 * | 单字符 | `ESC ( B` 等 | 字符集选择 |
 *
 * 顺序：**先剥序列**，再剥零散控制字符。前者必须是第一步 ——
 * 序列被逐码点拆开后，剩下的负载已经无法识别为序列了。
 */

/** ESC 的字符码（用码点构造，避免源码里出现裸控制字符）。 */
const ESC = String.fromCharCode(0x1b)
/** BEL 的字符码（OSC 的常见终止符）。 */
const BEL = String.fromCharCode(0x07)

/** CSI：`ESC [` + 参数 + 中间符 + 最终字节（@-~）。 */
const CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g')
/** OSC：`ESC ]` … 到 BEL 或 `ESC \` 结束。 */
const OSC_RE = new RegExp(`${ESC}\\].*?(?:${BEL}|${ESC}\\\\)`, 'gs')
/** DCS / PM / APC：`ESC P|X|_` … 到 `ESC \` 结束。 */
const DCS_RE = new RegExp(`${ESC}[PX|_].*?${ESC}\\\\`, 'gs')
/** 两字符转义：`ESC` + 一个字节（如 `ESC ( B`）。 */
const TWO_CHAR_RE = new RegExp(`${ESC}[ -/][0-~]`, 'g')
/** 孤立的 ESC（没有合法后续）。 */
const BARE_ESC_RE = new RegExp(ESC, 'g')

/**
 * 剥离 ANSI 转义序列（返回剥除计数）。
 *
 * **幂等**：剥过一次没有 ESC 了，第二次自然什么都不改。
 */
export function stripAnsiSequences(input: string): { text: string; removed: number } {
  let removed = 0
  let text = input
  const count = (pattern: RegExp): void => {
    const matches = text.match(pattern)
    if (matches && matches.length > 0) removed += matches.length
    text = text.replace(pattern, '')
  }
  count(OSC_RE)
  count(DCS_RE)
  count(CSI_RE)
  count(TWO_CHAR_RE)
  // 孤立的 ESC（没有合法后续）本身也是控制字符：一并去掉。
  const bare = text.match(BARE_ESC_RE)
  if (bare && bare.length > 0) {
    removed += bare.length
    text = text.replace(BARE_ESC_RE, '')
  }
  // CR 单独出现（无 LF）会覆盖行首（终端回车语义）⇒ 折成换行保留视觉分行。
  text = text.replace(/\r(?!\n)/g, '\n')
  return { text, removed }
}

/**
 * 中和来自包生态的不可信文本（插件名 / 原因 / 错误详情 / 备注）。
 *
 * 为什么这样做（而不是仅靠前端转义）：
 * - 渲染前端不止一种（Web 卡片、CLI 日志行、灰度打印），任何一处忘记转义
 *   就是一处注入；在**生产侧**把危险字符消灭，所有消费侧同时安全。
 * - 只在中和有意义时才改动文本：正常包名（`@scope/pkg`）、版本号
 *   （`0.0.0-dev`）、时间戳经此函数**逐字节不变**，因此不会出现
 *   「修显示问题反而把正常输出改脏」的回归。
 *
 * 处理顺序（顺序本身有语义）：
 * 1. **先剥 ANSI 转义序列**（序列级）—— 逐码点剥会把 `[31m` 这样的参数负载
 *    留成可见字面量（实测 `safe\u001b[31mRED` → `safe[31mRED`）。
 * 2. 再剥 C0/C1 控制字符与 DEL —— 终端里它们能改颜色/移动光标，是比
 *    Markdown 更直接的显示破坏（实测 bundle 名可携带 `\u001b[31m`）。
 * 3. 再剥 Unicode 双向控制符 —— 它们能重排显示顺序，让「看起来的名字」
 *    与真实名字不同（同形异义欺骗），属于安全而不只是显示问题。
 * 4. 把换行/制表折成空格：明细行契约是「一行一件事」，内嵌换行会让
 *    下游按行解析（缩进、表格、`lines` 计数）全部错位。
 * 5. 最后做**行内** Markdown 中和：`[`/`]` 先于 `(`/`)` 被转义 ⇒ 链接语法
 *    无法成立，因此括号**不需要**转义（转义它们会把 `(seq=1)` 这类正常
 *    输出改脏，属于过度中和）。
 *
 * **行首**结构符（`#`/`>`/`-`/`1.`）刻意不在这里处理：片段被安放的位置
 * （前面有没有 `dsh：` 前缀、缩进几个空格）只有组装行的人知道。对片段
 * 提前套用行首规则会把 `0.0.0-dev` 变成 `\0.0.0-dev` —— 实测踩到的假阳性。
 * 行首规则见 {@link escapeLineStart}，由 `tool-text.ts` 的 `toLines` 在**成行后**施加。
 *
 * 幂等：已转义的字符不再转义（见 {@link escapeMarkdown}），因此同一段文本
 * 经过两次中和不会变成 `\\\``。
 */
export function sanitizeText(input: unknown): Sanitized {
  const raw = typeof input === 'string' ? input : input === undefined || input === null ? '' : String(input)
  // 第一步：序列级剥离 ANSI。逐码点剥会把参数负载留成可见字面量
  // （实测 `safe\u001b[31mRED` → `safe[31mRED`）。
  const stripped = stripAnsiSequences(raw)
  let removed = stripped.removed
  let text = ''
  for (const ch of stripped.text) {
    const cp = ch.codePointAt(0) ?? 0
    const isControl = cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)
    const isBidi =
      (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x200e || cp === 0x200f
    if (isControl || isBidi) {
      // 制表符/换行保留为分隔语义（折成空格），其余控制字符直接丢弃。
      removed += 1
      if (ch === '\t' || ch === '\n' || ch === '\r') text += ' '
      continue
    }
    text += ch
  }
  // 连续空白折成一个空格：明细行里出现多列空白只代表「原文本里换过行」，
  // 保留它会让人误以为有表格结构。
  text = text.replace(/\s{2,}/g, ' ')
  return escapeMarkdown(text, removed)
}

/**
 * 行首结构符中和：Markdown 只在**行首**把 `#`/`>`/`-` 当成结构。
 *
 * 为什么必须在成行后调用：同一个片段 `0.0.0-dev` 出现在行首时要防有序列表，
 * 出现在 `dsh：` 之后则完全无害 —— 提前对片段套用会制造假阳性（实测
 * `0.0.0-dev` 被写成 `\0.0.0-dev`）。
 *
 * 为什么**不**中和 `1.`：有序列表对本插件是**期望语义**（嫌疑排名就是
 * 1/2/3… 且严格递增，Markdown 重编号不会改变含义），中和它只会在纯文本
 * 前端留下一堆多余的 `\1.`。安全收益为零、可读性代价明确 ⇒ 不做。
 */
const LINE_START_ACTIVE = /^(\s*)([#>+\-*|])/

/** 行首结构符中和（幂等：已转义的行首不再叠加反斜杠）。 */
export function escapeLineStart(line: string): Sanitized {
  const lead = LINE_START_ACTIVE.exec(line)
  if (!lead || line[lead[1].length] === '\\') return { text: line, removed: 0 }
  const at = lead[1].length
  return { text: `${line.slice(0, at)}\\${line.slice(at)}`, removed: 1 }
}

/** Markdown 行内中和：只转义真正会改变渲染结构的字符。 */
function escapeMarkdown(text: string, seedRemoved = 0): Sanitized {
  let removed = seedRemoved
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    // 已转义（前一个输出字符是反斜杠）⇒ 原样通过，保证幂等。
    const alreadyEscaped = out.endsWith('\\') && !out.endsWith('\\\\')
    if (!alreadyEscaped) {
      if (ch === '`' || ch === '*' || ch === '_' || ch === '[' || ch === ']' || ch === '|' || ch === '~') {
        out += `\\${ch}`
        removed += 1
        continue
      }
      // `<` 只在像标签时才中和：`→`/`<path>` 这类正常文本不该被改脏。
      if (ch === '<' && /[a-zA-Z/!]/.test(text[i + 1] ?? '')) {
        out += '\\<'
        removed += 1
        continue
      }
    }
    out += ch
  }
  return { text: out, removed }
}
