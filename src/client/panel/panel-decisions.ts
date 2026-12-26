/**
 * 能力/决策/诊断投影 —— 能力行/决策历史/决策证据/诊断行/降级路由（纯函数，无 React）。
 *
 * cycle-22 从 panel-model.ts 按功能域拆出（方法体逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（消费方零改动）。
 */
import type { GraphData } from '../../shared/graph-contract.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'
import { t } from '../i18n/i18n.ts'


export interface CapabilityRow {
  id: string
  label: string
  detail: string
  /** 所属阶段标签（来自图谱列）。 */
  stage: string
  /** 是否对外暴露（图谱节点的 weight 即「暴露」标记，见 graph-data.buildGraphData）。 */
  exposed: boolean
  /** 我消费谁（入边来源）。 */
  consumes: string[]
  /** 谁消费我（出边去向）。 */
  consumedBy: string[]
}

/**
 * 能力行 —— 从**图谱数据**推导生产/消费关系。
 *
 * 为什么不用快照的 capability.byStage：它只投影了「阶段 → 能力 id」，
 * 没有生产/消费链路；而链路恰好已经在图谱边里（同一次成型投影）。
 * 再让宿主投影一份就是第二真相源。
 */
export function capabilityRows(graph: GraphData | null, limit = 60): CapabilityRow[] {
  if (graph === null) return []
  const labelOf = new Map<string, string>()
  for (const node of graph.nodes) labelOf.set(node.id, node.label)
  const stageOfColumn = new Map<number, string>()
  for (const column of graph.columns) stageOfColumn.set(column.index, column.label)

  const rows = graph.nodes
    .filter((node) => node.kind === 'capability')
    .map((node) => {
      const consumes: string[] = []
      const consumedBy: string[] = []
      for (const edge of graph.edges) {
        // 边方向 = 生产方 → 消费方：入边来源生产给我（我消费它）。
        if (edge.to === node.id && edge.from !== node.id) consumes.push(edge.from)
        if (edge.from === node.id && edge.to !== node.id) consumedBy.push(edge.to)
      }
      const byLabel = (a: string, b: string): number =>
        (labelOf.get(a) ?? a).localeCompare(labelOf.get(b) ?? b) || a.localeCompare(b)
      return {
        id: node.id,
        label: node.label,
        detail: node.detail ?? '',
        stage: stageOfColumn.get(node.column) ?? '',
        exposed: (node.weight ?? 0) > 0,
        consumes: [...new Set(consumes)].sort(byLabel),
        consumedBy: [...new Set(consumedBy)].sort(byLabel),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  return rows.slice(0, limit)
}

/** 能力行的可读名称（把 id 映射成标签，找不到就用 id 本身）。 */
export function namesOf(ids: readonly string[], graph: GraphData | null): string[] {
  const labelOf = new Map<string, string>()
  for (const node of graph?.nodes ?? []) labelOf.set(node.id, node.label)
  return ids.map((id) => labelOf.get(id) ?? id)
}

/* ---------- 崩溃决策历史 ---------- */

export interface DecisionEntry {
  at: string
  kind: 'crash' | 'disabled' | 'restored' | 'note'
  bundle: string | null
  detail: string
}

/**
 * 决策历史 —— 把三类事实合成一条时间线：
 * ① journal 里的崩溃事件（crash-detected）；② 自动关闭名单（含崩溃序号）；
 * ③ 恢复事件（restore）。缺一都会让用户看不懂「为什么这个插件现在是关的」。
 *
 * 时间缺失的条目**不伪造时间**：排在末尾并留空时刻（诚实优先于整齐）。
 */
export function decisionHistory(snapshot: PanelSnapshotView, limit = 12): DecisionEntry[] {
  const entries: DecisionEntry[] = []
  for (const event of snapshot.recentEvents) {
    if (event.kind === 'crash-detected') {
      entries.push({ at: event.t, kind: 'crash', bundle: event.bundle ?? null, detail: event.detail ?? '' })
    } else if (event.kind === 'restore') {
      entries.push({ at: event.t, kind: 'restored', bundle: null, detail: event.detail ?? '' })
    }
  }
  for (const disabled of snapshot.autoDisabled) {
    entries.push({
      at: disabled.disabledAt,
      kind: 'disabled',
      bundle: disabled.name,
      detail: `${disabled.reason}（崩溃序列 #${disabled.crashSeq}）`,
    })
  }
  const seen = new Set<string>()
  return entries
    .filter((entry) => {
      const key = `${entry.kind}|${entry.bundle ?? ''}|${entry.at}|${entry.detail}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => (b.at || '').localeCompare(a.at || ''))
    .slice(0, limit)
}

/* ---------- 决策因子证据（v0.13 方向③） ---------- */

/**
 * 一条决策因子证据行 —— 面板「决策因子」卡片的一行。
 *
 * 为什么要单列 `factors` 而不是只给总分：`risks` 卡片给的 `risk` 是三项之和，
 * 0.72 可能是「1 小时前更新」也可能是「实验性插件」拉高的。用户问
 * 「为什么关它不关那个」时，只有分解能回答。
 */
export interface DecisionEvidenceRow {
  /** 排名（1 基，与决策文件一致）。 */
  rank: number
  bundle: string
  /** 风险总分 ∈ [0,1]。 */
  risk: number
  /** 三因子加权贡献（已取整到 4 位）。 */
  factors: { recency: number; experimental: number; crashFrequency: number }
  /** 连续头号嫌疑轮数。 */
  streak: number
  /** journal 里的安装/更新次数。 */
  changeCount: number
  /** 证据来源（journal = 安装事实；mtime = 引导值）。 */
  source: string | null
  /** 是否为当前头号嫌疑。 */
  head: boolean
}

/**
 * 决策因子证据行（纯函数）。
 *
 * 诚实边界：没有 `evidence` 的老决策文件（v0.12.x 及更早）**不伪造因子**——
 * 该行 `risk`/`factors` 保持 0 并由 `hasEvidence` 标记，面板显示
 * 「该决策未记录因子（旧版本）」而不是把 0 当成「零风险」。
 */
export function decisionEvidenceRows(snapshot: PanelSnapshotView): { rows: DecisionEvidenceRow[]; hasEvidence: boolean } {
  const list = snapshot.decisionSuspects ?? []
  let hasEvidence = false
  const rows = list.map((suspect, index) => {
    const ev = suspect.evidence
    if (ev) hasEvidence = true
    return {
      rank: ev?.rank ?? index + 1,
      bundle: suspect.bundle,
      risk: ev?.risk ?? 0,
      factors: ev?.factors ?? { recency: 0, experimental: 0, crashFrequency: 0 },
      streak: ev?.streak ?? 0,
      changeCount: ev?.changeCount ?? 0,
      source: ev?.source ?? null,
      head: (ev?.rank ?? index + 1) === 1,
    }
  })
  return { rows, hasEvidence }
}
/** 诊断卡的一行事实。 */
export interface DiagnosticsRow {
  key: string
  label: string
  value: string
  /** null = 该行没有链接；有链接时值渲染成 <a>。 */
  href: string | null
}

/** 系统诊断投影：版本事实 + 分区键 + 反馈入口。 */
export function diagnosticsRows(snapshot: PanelSnapshotView): DiagnosticsRow[] {
  const d = snapshot.diagnostics
  const rows: DiagnosticsRow[] = [
    { key: 'pluginVersion', label: t('diagnostics.pluginVersion'), value: d.pluginVersion ?? t('diagnostics.unknown'), href: null },
    { key: 'hostVersion', label: t('diagnostics.hostVersion'), value: d.hostVersion ?? t('diagnostics.unknown'), href: null },
    { key: 'platform', label: t('diagnostics.platform'), value: `${d.platform} · node ${d.nodeVersion}`, href: null },
    { key: 'partition', label: t('diagnostics.partition'), value: snapshot.projectKey, href: null },
    { key: 'dataPlane', label: t('diagnostics.dataPlane'), value: t('diagnostics.dataPlaneOk'), href: null },
    {
      key: 'snapshotMs',
      label: t('diagnostics.snapshotMs'),
      // 跨分区视图不测耗时（宿主发 null）：不可判定，不是「0 ms」（那会读成「极快」）。
      value: typeof d.snapshotMs === 'number' && Number.isFinite(d.snapshotMs) ? `${d.snapshotMs} ms` : t('metrics.undefined'),
      href: null,
    },
  ]
  if (d.repositoryUrl !== null) {
    rows.push({ key: 'repository', label: t('diagnostics.repository'), value: shortRepoUrl(d.repositoryUrl), href: d.repositoryUrl })
  }
  // 产物新鲜度（v0.19）：三态严格区分 ——
  // 确认过期 / 确认不旧 / **无法判定**。把「无法判定」显示成「正常」是假绿。
  const freshness = d.buildFreshness
  if (freshness !== undefined) {
    if (freshness.stale === true) {
      const driftMin =
        typeof freshness.driftMs === 'number' && Number.isFinite(freshness.driftMs)
          ? Math.round(freshness.driftMs / 60000)
          : null
      rows.push({
        key: 'buildFreshness',
        label: t('diagnostics.buildFreshness'),
        value: driftMin === null ? t('diagnostics.buildStale') : t('diagnostics.buildStaleMinutes', { n: driftMin }),
        href: null,
      })
    } else if (freshness.stale === false) {
      rows.push({
        key: 'buildFreshness',
        label: t('diagnostics.buildFreshness'),
        value: t('diagnostics.buildFresh'),
        href: null,
      })
    } else {
      rows.push({
        key: 'buildFreshness',
        label: t('diagnostics.buildFreshness'),
        value: freshness.reason !== null ? freshness.reason : t('diagnostics.buildUnknown'),
        href: null,
      })
    }
    if (freshness.revision !== null) {
      rows.push({
        key: 'buildRevision',
        label: t('diagnostics.buildRevision'),
        value: freshness.revision,
        href: null,
      })
    }
  }
  // journal 坏行计数（v0.20.0，degraded 白盒）：三态与产物新鲜度同构 ——
  // `null`（旧宿主没报）= 未知，绝不显示成「完整」；`0` = 本次读取确认完整；
  // `>0` = 有行读不出（行保留在盘上，轮转时自然愈合）。
  const malformed = d.journalMalformed
  if (typeof malformed === 'number' && Number.isFinite(malformed) && malformed >= 0) {
    rows.push({
      key: 'journalMalformed',
      label: t('diagnostics.journalMalformed'),
      value: malformed === 0 ? t('diagnostics.journalClean') : t('diagnostics.journalTorn', { n: malformed }),
      href: null,
    })
  }
  // 持久化文件完整性（v0.21 / cycle-32）：宿主早已在快照里发送 corrupt，
  // 面板此前只消费 journalMalformed，snapshot 损坏事实被投影层丢掉 ⇒ 用户看不到。
  // 旧宿主缺 snapshot 字段时只检查已知两项，不把「未知」显示成完整。
  const corrupt = snapshot.corrupt
  const damaged = [
    corrupt?.state === true ? 'state.json' : null,
    corrupt?.decision === true ? 'decision.json' : null,
    corrupt?.snapshot === true ? 'snapshot.json' : null,
  ].filter((name): name is string => name !== null)
  if (damaged.length > 0) {
    rows.push({
      key: 'integrity',
      label: t('diagnostics.integrity'),
      value: t('diagnostics.integrityDamaged', { files: damaged.join(' / ') }),
      href: null,
    })
  }
  return rows
}

/** 仓库链接的短显示（协议与域名去掉，路径留着）。 */
function shortRepoUrl(url: string): string {
  return url.replace(/^https:\/\/[^/]+\//, '')
}

/* ---------- 降级与错误摘要（诚实边界的可断言形态） ---------- */

/** 一条可选数据路由的结果（面板只关心「有没有」与「为什么没有」）。 */
export interface RouteStatus {
  ok: boolean
  reason?: string
}

export interface DegradedRoute {
  key: 'graph' | 'archives'
  reason: string
}

/**
 * 哪些数据面**不可得**，以及原因。
 *
 * 为什么不能只是「没数据就少画一张卡」：面板是观测设施，缺数据的界面
 * 必须能区分「确实是零」与「根本没读到」。静默隐藏会让用户把「图谱没画」
 * 读成「没有关系」—— 那正是本仓库最忌讳的假绿。
 *
 * `archivesInjected === false`（宿主没有该路由）不算降级：面板本来就不承诺
 * 归档能力，如实隐藏即可；只有**注入了却读取失败**才是「不可得」。
 */
export function degradedRoutes(input: {
  graph: RouteStatus
  archives: RouteStatus
  archivesInjected: boolean
}): DegradedRoute[] {
  const out: DegradedRoute[] = []
  if (!input.graph.ok) out.push({ key: 'graph', reason: input.graph.reason ?? 'unknown' })
  if (input.archivesInjected && !input.archives.ok) {
    out.push({ key: 'archives', reason: input.archives.reason ?? 'unknown' })
  }
  return out
}

/**
 * 渲染错误的可复制摘要。
 *
 * 为什么不用 `String(error)`：`[object Object]` 对排查零信息量；而
 * `JSON.stringify` 在循环引用时会抛 —— 摘要函数自己再抛就形成了
 * 「错误处理路径里的错误」。三级回退：Error → 字符串 → 安全 JSON → 兜底。
 */
export function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    const stack = error.stack === undefined ? '' : `\n${error.stack}`
    return `${error.name}: ${error.message}${stack}`.trim()
  }
  if (typeof error === 'string') return error
  try {
    const json = JSON.stringify(error)
    if (json !== undefined) return json
  } catch {
    /* 循环引用或不可序列化：继续回退 */
  }
  return String(error)
}

/* ---------- 项目隔离 ---------- */

