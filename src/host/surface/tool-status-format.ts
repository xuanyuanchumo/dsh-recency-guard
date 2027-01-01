/**
 * status action 的输出格式化器 —— 从 tool-render-formatters.ts 拆出（cycle-34）。
 * 仅做输入对象到 ToolOutcome 的纯文本投影；构造器与类型复用 tool-render-core.ts。
 */

import { displayPath, displayTime } from './tool-text.ts'
import { ok, type JsonSafe, type SectionInput, type ToolOutcome } from './tool-render-core.ts'

interface StatusLike {
  profile: string
  dshVersion: string
  enabled: boolean
  crashedLastRun: boolean
  crashSeq: number
  stabilized: boolean
  autoDisabled: Array<{ name: string; reason: string; crashSeq: number; disabledAt: string }>
  suspectRanking: Array<{ bundle: string; lastChangeAt: string; lastKind: string }>
  experimentalSuspects: string[]
  /** 最近恢复判定（v0.9.1；undefined = 本分区没有崩溃决策发生过）。 */
  lastRecoveryVerdict?: {
    at: string
    crashSeq: number
    evidence: 'deterministic' | 'probabilistic'
    rounds: number
    required: number
    act: boolean
    label: string
    headSuspect: string | null
  }
  /** 当前工作区（规范化路径；缺失时省略该行 —— 旧数据诚实降级）。 */
  workspace?: string
  /**
   * 声明式冲突（T14-03）：`status` 数据面已带 `conflicts`/`unresolved`，
   * 这里只做**命令窗口上屏** —— 排障现场常在命令窗口，看不到就等于没有。
   * 两者分开渲染：前者是「现在仍成立的冲突」，后者是「上次隔离后治不了的」。
   */
  conflicts?: Array<{ kind: string; message: string; plugins: string[]; source: { file: string; line: number } }>
  unresolved?: Array<{ kind: string; message: string; plugins: string[] }>
  /**
   * RQ3 预防性读数（T15-01；缺失 = 旧调用方 ⇒ 整段省略，诚实降级）。
   *
   * 命令窗口必须看得到预警：排障现场常在这里。两条读数都**只预警不行动**，
   * 所以文案里不允许出现「已关闭/已隔离」一类动词。
   */
  preventive?: {
    loadTime?: { defined: boolean; label: string; reason: string | null; samples: number; value: { alert: boolean } | null }
    configChanges?: { defined: boolean; label: string; reason: string | null; samples: number; value: { alert: boolean } | null }
  }
  /** 分区键（与 workspace 成对出现）。 */
  projectKey?: string
  /** 插件自身版本（v0.10 R18；缺失时省略该行）。 */
  pluginVersion?: string | null
  /** 问题反馈链接（v0.10 R18；缺失时省略该行 —— 不放死链）。 */
  issuesUrl?: string | null
  /**
   * 决策因子证据（v0.13 方向③；缺失时整段省略 —— 旧调用方诚实降级）。
   *
   * `hasEvidence=false` 表示决策文件来自旧版本、未记录因子分解。
   * 此时**不渲染一排 0**：0 会被读成「零风险」，而真相是「没有记录」。
   */
  decisionEvidence?: {
    hasEvidence: boolean
    items: Array<{
      rank: number
      bundle: string
      risk: number
      factors: { recency: number; experimental: number; crashFrequency: number }
      streak: number
      changeCount: number
      source: string | null
    }>
  }
}

/** status：崩溃状态 + 嫌疑排名的摘要。 */
export function formatStatus(s: StatusLike): ToolOutcome {
  const facts: Array<[string, string]> = [
    ['profile', s.profile],
    ['dsh', s.dshVersion],
    ['守护', s.enabled ? '开启（崩溃后自动关闭嫌疑插件）' : '仅记录（不关闭任何插件）'],
  ]
  // cycle-4 T03：命令窗口里必须能确认「这次守护是哪个项目的事实」——
  // 隔离归因是分区机制可观测性的最低要求（否则多项目并存时无法对账）。
  if (typeof s.workspace === 'string' && s.workspace.length > 0) {
    // projectKey 与 workspace 一样是可选输入：工作区在档但分区键缺算时
    // 显示占位符而不是崩溃（cycle-4 举他评估：tsc --noUnusedLocals
    // 严格空值 TS18048 抓到 s.projectKey 未判空）。
    const partition = typeof s.projectKey === 'string' ? s.projectKey.slice(0, 8) : '未知'
    facts.push(['工作区', displayPath(s.workspace)])
    facts.push(['分区', partition])
  }
  // 恢复判定（v0.9.1）：命令窗口里直接回答「这次崩溃为什么关/没关插件」。
  if (s.lastRecoveryVerdict !== undefined) {
    const v = s.lastRecoveryVerdict
    facts.push([v.act ? '恢复判定（已行动）' : '恢复判定（观察中）', v.label])
    facts.push(['判定轮次', v.rounds + '/' + v.required])
  }
  // RQ3 预防性读数（T15-01）：只预警不行动，文案直接抄投影层的 label
  // （可判定）与 reason（不可判定）—— 命令窗口不得自己编近义词。
  if (s.preventive !== undefined) {
    const rows: Array<[string, { defined: boolean; label: string; reason: string | null } | undefined]> = [
      ['启动频率（代理）', s.preventive.loadTime],
      ['配置变更频率', s.preventive.configChanges],
    ]
    for (const [key, metric] of rows) {
      if (metric === undefined) continue
      facts.push([key, metric.defined ? metric.label : `不可判定（${metric.reason ?? '原因缺失'}）`])
    }
  }
  // 反馈入口（v0.10 R18）：工具面也带一条 Issues 指引 —— 命令窗口往往是
  // 排障现场，那时用户不会想到去面板找反馈按钮。
  if (s.pluginVersion !== undefined && s.pluginVersion !== null) {
    facts.push(['插件版本', s.pluginVersion])
  }
  if (s.issuesUrl !== undefined && s.issuesUrl !== null && s.issuesUrl !== '') {
    facts.push(['问题反馈', s.issuesUrl])
  }

  const runState = s.crashedLastRun
    ? `上次运行崩溃（第 ${s.crashSeq} 次），已自动关闭嫌疑插件`
    : s.stabilized
      ? '上次崩溃已恢复，当前稳定'
      : '未检测到上次崩溃'

  const sections: SectionInput[] = []
  if (s.autoDisabled.length > 0) {
    sections.push({
      title: `保持关闭（共 ${s.autoDisabled.length} 个）`,
      items: s.autoDisabled.map((d) => `${d.name}（第 ${d.crashSeq} 次崩溃后关闭）`),
      empty: '没有保持关闭的插件',
    })
  } else {
    sections.push({
      title: '保持关闭',
      items: [],
      // 空态说明「没有」而不是留白：留白与「渲染失败」无法区分。
      empty: '没有保持关闭的插件（当前无需关闭任何插件）',
    })
  }
  sections.push({
    // v0.8.1：显示层截断改为显式声明 —— 标题报全量，尾行报省略数，
    // limit 折叠到 15（命令窗口可承受，不再是「报 10 只列 5」的静默缺失）。
    // 完整数据在 data.suspectRanking，模型与面板不再被文本通道限制。
    title: `嫌疑排名（最近更新优先，共 ${s.suspectRanking.length} 个）`,
    items: s.suspectRanking.map((r, index) => `${index + 1}. ${r.bundle} · ${r.lastKind} @ ${displayTime(r.lastChangeAt)}`),
    limit: 15,
    empty: '当前没有第三方/实验性嫌疑插件',
  })
  sections.push({
    title: `实验性命名（共 ${s.experimentalSuspects.length} 个）`,
    items: s.experimentalSuspects,
    limit: 12,
    empty: '没有 experimental/beta 命名的插件',
  })

  // 声明式冲突（T14-03）：旧调用方不传 ⇒ 整段省略（诚实降级：
  // 「没传」与「没有冲突」不是一回事，所以这里用 undefined 判定而不是空数组）。
  if (s.conflicts !== undefined) {
    sections.push({
      title: `声明式冲突（共 ${s.conflicts.length} 条，带出处可复核）`,
      items: s.conflicts.map((c) => `${c.kind}：${c.message}（${c.source.file}:${c.source.line}）`),
      limit: 10,
      empty: '当前没有命中任何声明式冲突（没有声明 ⇒ 不猜）',
    })
  }
  if (s.unresolved !== undefined) {
    // 残余必须上屏：它是「守护治不了这条」的唯一渠道，静默吞掉会让用户
    // 以为隔离成功了，而下一轮崩溃还会重演。
    sections.push({
      title: `未解决的冲突（共 ${s.unresolved.length} 条）`,
      items: s.unresolved.map((c) => `${c.kind}：${c.message}`),
      limit: 10,
      empty: '上次隔离后没有残余冲突',
    })
  }

  // 决策因子（v0.13 方向③）：回答「为什么是它被选中」。
  // 旧版决策文件没有 evidence ⇒ 用 empty 文案说明「未记录」，绝不列 0。
  const evidence = s.decisionEvidence
  if (evidence !== undefined) {
    if (!evidence.hasEvidence) {
      sections.push({
        title: '决策因子',
        items: [],
        empty: '该决策来自旧版本，未记录因子分解（不显示零值以免误读为零风险）',
      })
    } else if (evidence.items.length > 0) {
      // 数值兜底：`render` 是**全函数**（任何输入都渲染出东西、不抛）。
      // 畸形条目（缺 factors / 非数字 risk）会让 `.toFixed` 抛异常，
      // 而渲染异常会吞掉整张卡片 —— 观测设施不能因为一条坏数据而不显示。
      const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
      sections.push({
        title: `决策因子（共 ${evidence.items.length} 个，三因子加权和 = 风险）`,
        items: evidence.items.map((item) => {
          const f = (item.factors ?? {}) as Record<string, unknown>
          return (
            `#${num(item.rank)} ${String(item.bundle ?? '（未知）')} · 风险 ${num(item.risk).toFixed(3)} = ` +
            `新近 ${num(f.recency).toFixed(2)} + 实验 ${num(f.experimental).toFixed(2)} + ` +
            `历史 ${num(f.crashFrequency).toFixed(2)} · 连续 ${num(item.streak)} 轮 · 变更 ${num(item.changeCount)} 次` +
            (item.source == null ? '' : ` · 来源 ${String(item.source)}`)
          )
        }),
        limit: 12,
        empty: '当前决策未记录任何嫌疑',
      })
    }
  }

  return ok('status', s.crashedLastRun ? `上次运行崩溃，已进入第 ${s.crashSeq} 轮恢复` : '守护正常，无待处理崩溃', { facts, sections }, {
    ...s,
    // 运行状态也要进结构化数据：面板/模型此前只能从 crashSeq 反推这句话，
    // 反推逻辑重复三处就是三处漂移点。
    runState,
  } as unknown as Record<string, JsonSafe>)
}

/**
 * history：事件日志的时间线。
 *
 * 为什么默认展示 20 条而不是全部：`limit` 默认 40，全量渲染实测 3936 字符、
 * 41 行（复现脚本数据），命令窗口一次滚动看不到头。展示 20 条 + 显式
 * 省略计数，既不淹没有效信息，也不隐藏「还有更多」。
 */
