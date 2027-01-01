/**
 * 各 action 的工具输出格式化器 —— 从 tool-render.ts 按职责拆出（cycle-34）。
 *
 * 所有函数都是纯函数（同一输入必得同一文本），只依赖 tool-render-core.ts 的
 * 同源构造器/类型与 tool-text.ts 的文本边界工具；原 tool-render.ts 作为
 * 兼容 barrel 继续导出全部公共符号与类型。
 */

import { bounded, displayPath, displayTime } from './tool-text.ts'
import {
  ok,
  type JsonSafe,
  type SectionInput,
  type ToolOutcome,
} from './tool-render-core.ts'

/* ---------- 各 action 的投影（纯函数：同一输入必得同一文本） ---------- */

export function formatHistory(events: JsonSafe[]): ToolOutcome {
  const items = events.map((event) => {
    const e = event as { t?: string; kind?: string; bundle?: string; detail?: string }
    const subject = e.bundle ?? e.detail ?? '（无主体）'
    // 用分隔符而不是 padEnd 对齐：kind 可能是中文（`更新` 占 4 列而
    // `.length` 是 2），按码元补齐必然错位；改用固定分隔符后长度无关。
    return `${displayTime(e.t)} · ${e.kind ?? '?'} · ${subject}`
  })
  return ok(
    'history',
    `共 ${events.length} 条事件`,
    {
      sections: [
        {
          title: `事件时间线（最近 ${Math.min(items.length, 20)} 条）`,
          items,
          limit: 20,
          empty: '还没有事件记录 —— 本插件在安装/更新/崩溃时才开始写 journal',
        },
      ],
    },
    { events },
  )
}

/**
 * recover：本次自动关闭了哪些嫌疑插件。
 *
 * 去重：note 由 guard 生成，内容常常与 disabled 列表是同一句话
 * （实测 `recover(none)` 输出「没有可关闭的嫌疑插件」两遍）。同一事实
 * 显示两次会让用户以为发生了两件事。
 */
export function formatRecover(r: { disabled: string[]; note: string; unresolved?: Array<{ kind: string; message: string }> }): ToolOutcome {
  const items = r.disabled.map((b) => `已关闭 ${b}`)
  const note = r.note.trim()
  const duplicate = note.length > 0 && (items.includes(note) || (r.disabled.length === 0 && items.length === 0))
  const sections: SectionInput[] = [
    {
      title: `本次关闭（共 ${r.disabled.length} 个）`,
      items,
      empty: '没有可关闭的嫌疑插件 —— 当前没有符合条件的第三方/实验性插件',
    },
  ]
  // 残余冲突（T14-03）：必须上屏。它是「守护尝试过但仍治不了」的唯一渠道，
  // 例如冲突只涉及受保护/官方组件 —— 静默会让用户以为隔离成功。
  if (r.unresolved !== undefined) {
    sections.push({
      title: `未解决的冲突（共 ${r.unresolved.length} 条）`,
      items: r.unresolved.map((c) => `${c.kind}：${c.message}`),
      limit: 10,
      empty: '没有未解决的确定性冲突',
    })
  }
  return ok(
    'recover',
    `已按最近更新关闭 ${r.disabled.length} 个嫌疑插件`,
    {
      facts: duplicate ? [] : [['说明', note]],
      sections,
    },
    { ...r },
  )
}

/** restore：恢复（重新启用）与保持关闭的名单。 */
export function formatRestore(r: { reenabled: string[]; keptDisabled: string[]; note: string }): ToolOutcome {
  return ok(
    'restore',
    `恢复 ${r.reenabled.length} 个，保持关闭 ${r.keptDisabled.length} 个`,
    {
      facts: r.note.trim().length > 0 ? [['说明', r.note]] : [],
      sections: [
        {
          title: `已恢复（共 ${r.reenabled.length} 个）`,
          items: r.reenabled,
          empty: '没有需要恢复的插件',
        },
        {
          title: `保持关闭（首要嫌疑，共 ${r.keptDisabled.length} 个）`,
          items: r.keptDisabled,
          empty: '没有保持关闭的插件',
        },
      ],
    },
    { ...r },
  )
}

/** reenable：单个插件的手动恢复。 */
export function formatReenable(r: { bundle: string; reenabled: boolean; hasConfigBackup: boolean }): ToolOutcome {
  return ok(
    'reenable',
    `${r.bundle} ${r.reenabled ? '已重新启用' : '未能启用'}`,
    {
      facts: [['配置备份', r.hasConfigBackup ? '存在（可在需要时对照）' : '无（该插件此前未被自动关闭过）']],
      sections: r.reenabled
        ? []
        : [
            {
              title: '下一步',
              items: ['确认插件未被守护行挡住：查看 profile 的 cordis.patch.yml', '确认该包仍在 node_modules 中'],
            },
          ],
    },
    { ...r },
  )
}

/** backups：配置备份清单（最近一份 + 每插件时间线）。 */
export function formatBackups(list: JsonSafe[], timelines?: JsonSafe[]): ToolOutcome {
  const items = list.map((b) => {
    const entry = b as { bundle?: string; writtenAt?: string }
    return `${entry.bundle ?? '?'} · ${displayTime(entry.writtenAt)}`
  })
  const sections: SectionInput[] = [
    {
      title: '备份清单（最近一份）',
      items,
      limit: 12,
      empty: '没有配置备份 —— 从未自动关闭过插件，或备份已被清理',
    },
  ]
  // 时间线备份（v0.8 备份增强）：按插件列出保留了几版、最新版本是什么。
  // 缺席（旧宿主/未启用）时不渲染这个区，而不是渲染一个假空态 ——
  // 「没启用」与「启用了但没备份」是两件事。
  if (Array.isArray(timelines)) {
    const timelineItems = timelines.map((t) => {
      const row = t as { bundle?: string; count?: number; latestVersion?: string; latestAt?: string }
      const latest = row.latestVersion ? `最新 ${row.latestVersion}` : '版本未知'
      const at = row.latestAt ? displayTime(row.latestAt) : ''
      return `${row.bundle ?? '?'} · ${row.count ?? 0} 份 · ${latest}${at ? ` · ${at}` : ''}`
    })
    sections.push({
      title: '更新时间线（每插件保留多版）',
      items: timelineItems,
      limit: 12,
      empty: '没有时间线备份 —— 尚未有插件更新，或 versionedBackups 未开启',
    })
  }
  // JsonSafe 的 number 收窄：JsonSafe 联合类型里 number 与 string 同在，
  // 直接当 number 用会被类型系统拦下（实测 TS2365/TS18047）。
  const total = (timelines ?? []).reduce((n: number, t) => n + (Number((t as { count?: number }).count) || 0), 0)
  return ok(
    'backups',
    timelines
      ? `共 ${list.length} 份最近备份 · ${timelines.length} 个插件的时间线（${total} 份）`
      : `共 ${list.length} 份配置备份`,
    { sections },
    { backups: list, ...(timelines ? { timelines } : {}) },
  )
}

/** archive：归档重置（归档不删证据，但不继承旧结论）。 */
export function formatArchive(r: { ok?: boolean; archiveDir?: string; count?: number; manifest?: JsonSafe }): ToolOutcome {
  const count = typeof r.count === 'number' ? r.count : 0
  const facts: Array<[string, string]> = []
  // 缺席即诚实：拿不到归档目录时不能显示裸 `?`（无法与「目录名就是 ?」区分），
  // 也不声称「manifest 已留档」—— 没搬到东西就没有 manifest 可留。
  if (typeof r.archiveDir === 'string' && r.archiveDir.length > 0) facts.push(['归档目录', displayPath(r.archiveDir)])
  else facts.push(['归档目录', '未返回（本次没有产生归档目录）'])
  facts.push(['搬走产物', `${count} 项`])
  facts.push(['留档', count > 0 ? 'manifest 已写入归档目录' : '没有产物可留档'])
  return ok(
    'archive',
    '归档重置完成，守护将以最新事实重新开始',
    {
      facts,
      sections: [
        {
          title: '重置效果',
          items: ['崩溃计数已归零', '下次启动按最新事实重新推导嫌疑', '归档不删证据：旧产物仍在归档目录内'],
        },
      ],
    },
    { ...r, count },
  )
}

/**
 * archives：历史归档清单。
 *
 * cycle-4 T02：每份归档带 **manifest 摘要**（崩溃次数/被关插件/事件数）——
 * 这是「举他对照基线」的消费面：对照另一工作区时不只看到「归过档」，
 * 还能看到那次归档时的关键事实。摘要缺失（旧归档）诚实降级为不显示。
 *
 * v0.7 修：此前每条归档是**一个含内嵌 `\n` 的数组元素**，导致
 * `lines` 的「一项 = 一行」契约被破坏（复现脚本实测 6 份归档 = 13 行而
 * `lines.length` 只有 7），缩进也由元素自带而非 renderOutcome 施加。
 * 现在每条归档贡献两行独立项，契约与缩进都由出口统一保证。
 */
export function formatArchives(r: {
  archives?: Array<{
    dir: string
    archivedAt: string
    reason: string
    count: number
    /** v0.20.4：清单已写但搬迁未完成（进程在归档中途死亡）。 */
    incomplete?: boolean
    summary?: { crashSeq: number; autoDisabled: string[]; journalEvents: number }
  }>
}): ToolOutcome {
  const archives = Array.isArray(r.archives) ? r.archives : []
  // 按「份」截断而不是按行：一个条目展开成 2 行，若交给通用的按行上限，
  // 「共 6 份」会出现只显示 5 份而省略数报 2 的错位（单位与认知不一致）。
  const { shown, omitted } = bounded(archives, 4)
  const items: string[] = []
  for (const a of shown) {
    // 未完成的归档必须自曝：它可能少搬了几项，读起来「和完整归档一样」才是骗人。
    const tail = a.incomplete === true ? ' · 未完成（搬迁中途中断，清单为计划态）' : ''
    items.push(`${displayPath(a.dir)} · ${a.reason} · ${displayTime(a.archivedAt)} · 搬走 ${a.count} 项${tail}`)
    if (a.summary) {
      const parts = [`崩溃 ${a.summary.crashSeq} 次`, `事件 ${a.summary.journalEvents} 条`]
      if (a.summary.autoDisabled.length > 0) {
        // 内嵌名单也要有界：一份归档曾关过几十个插件时，一个无界列表会
        // 把摘要行撑成上百列（复现脚本实测 345 列）。保留前 3 个 + 显式总数。
        const names = a.summary.autoDisabled
        const head = names.slice(0, 3).join('、')
        const more = names.length > 3 ? ` 等 ${names.length} 个` : ''
        parts.push(`曾关 ${head}${more}`)
      }
      items.push(`摘要：${parts.join(' · ')}`)
    } else {
      // 旧归档没有摘要字段：说明「没有」而不是留白（留白与渲染失败同形）。
      items.push('摘要：该归档未记录摘要（归档时尚未写入 manifest 摘要）')
    }
  }
  return ok(
    'archives',
    `共 ${archives.length} 份归档`,
    {
      sections: [
        {
          title: `归档清单（共 ${archives.length} 份）`,
          items,
          limit: items.length,
          extraOmitted: omitted,
          empty: '还没有归档 —— 归档在每次 archive 重置时产生',
        },
      ],
    },
    { ...r },
  )
}

/**
 * reload：热重载请求（v0.20.0）。
 *
 * 三态是这条投影的全部语义（诚实降级，不假装成功）：
 * - `scheduled` —— 请求已受理并调度（in-flight 已落盘），重载本身异步；
 * - `refused`   —— 判据拒绝（产物过期 / 实例已最新 / 史账不可写），reason 点名下一步；
 * - `unavailable` —— 宿主无 hmr 服务（headless/SDK），零写入零动作。
 *
 * 文案纪律：reason 直接转述编排层的话，不在此处编近义词 ——
 * 「断言的锚点必须与实现文案同源」。
 */
export function formatReload(
  r: { action?: string; reason?: string; fromRevision?: string | null; stale?: boolean; handshake?: boolean; scheduledAt?: string; verdict?: string; history?: { ok?: boolean; dropped?: number } },
): ToolOutcome {
  const action = typeof r.action === 'string' ? r.action : 'unknown'
  const reason = typeof r.reason === 'string' && r.reason.length > 0 ? r.reason : '编排层未返回原因'
  const facts: Array<[string, string]> = [['结果', reason]]
  if (typeof r.fromRevision === 'string' && r.fromRevision.length > 0) facts.push(['实例 revision', r.fromRevision])
  if (typeof r.verdict === 'string' && r.verdict.length > 0) facts.push(['产物新鲜度', r.verdict])
  if (r.handshake === true) facts.push(['跨实例握手', 'in-flight 已落盘，重载后由新实例补记完成'])
  if (r.history && typeof r.history.dropped === 'number' && r.history.dropped > 0) {
    facts.push(['史账', `已写入（FIFO 淘汰 ${r.history.dropped} 条旧记录）`])
  }
  const summary =
    action === 'scheduled'
      ? '热重载已受理，宿主正在重载本插件'
      : action === 'refused'
        ? '热重载被拒（见事实行，按原因处置后重试）'
        : '当前宿主没有热重载服务（hmr 缺席），请改用人工重启'
  return ok(
    'reload',
    summary,
    { facts },
    { ...r, action },
  )
}
