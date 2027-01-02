import { useState, type ReactElement } from 'react'
import { t } from '../i18n/i18n.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'
import type { GraphData } from '../../shared/graph-contract.ts'
import { analyzeStructure, structureInsights, type NodeDegree } from '../graph/graph-analysis.ts'
import { dataFlowStages, diagnosticsRows, markovView, stageLabelOf } from './panel-model.ts'
import { parseGitHubRepo } from './github-card-model.ts'

/**
 * v0.10 新增的三张洞察卡：马尔可夫矩阵、数据流、系统诊断。
 *
 * 为什么独立成文件而不是继续塞进 PanelCards：PanelCards 已经 700+ 行，
 * 「每个卡片家族一个文件」的分界比「所有卡片一个文件」更好定位；
 * 这三张卡都是**纯展示**（无动作回调），放在一起正好是一组。
 *
 * 诚实边界：markov.samples === 0 时显示「不可判定」空态（不画空矩阵）；
 * 诊断行的链接字段为 null 时渲染纯文本（绝不放死链）。
 */

/* ---------- 图谱结构洞察条（v0.13） ---------- */

/**
 * 图谱结构条 —— 把「图能画」升级为「结构能读」。
 *
 * 三个可点击的结构事实（点击即定位到该节点）：
 * - 枢纽：总度数最高且进出都非零 —— 动它波及最多；
 * - 只生产不消费：可能是过度生产（白盒可见的浪费）；
 * - 只消费不生产：可能是消费断链（功能不连通）。
 *
 * 诚实边界：空图不画这一条（不伪造「0 个枢纽是健康」的结论）。
 */
export function GraphStructureBar({ graph, onLocate }: { graph: GraphData; onLocate: (id: string) => void }): ReactElement | null {
  // Hooks 必须在任何提前 return 之前调用（Rules of Hooks）：
  // 空图早退若发生在 useState 之前，换数据后 hook 槽位会整体错位。
  const [expanded, setExpanded] = useState(false)
  const structure = analyzeStructure(graph.nodes, graph.edges)
  if (structure.empty) return null
  const insights = structureInsights(structure)
  const chip = (key: string, list: NodeDegree[], tone: string): ReactElement | null => {
    if (list.length === 0) return null
    // 渲染层截断：只显示前 2 个，但省略数必须说出来，且可展开（数据层是全量）。
    const shown = expanded ? list : list.slice(0, 2)
    return (
      <span className={`rg-struct-chip rg-tone-bg-${tone}`} key={key}>
        <span className="rg-struct-label">{t(key)}</span>
        <span className="rg-struct-count">{list.length}</span>
        {shown.map((node) => (
          <button
            type="button"
            key={node.id}
            className="rg-link rg-struct-node"
            onClick={() => onLocate(node.id)}
            title={t('graphStruct.nodeTitle', { label: node.label, in: node.inDegree, out: node.outDegree })}
          >
            {node.label}
          </button>
        ))}
        {list.length > shown.length && (
          <button type="button" className="rg-link rg-struct-more" onClick={() => setExpanded(true)}>
            {t('graphStruct.more', { count: list.length - shown.length })}
          </button>
        )}
        {expanded && list.length > 2 && (
          <button type="button" className="rg-link rg-struct-more" onClick={() => setExpanded(false)}>
            {t('graphStruct.less')}
          </button>
        )}
      </span>
    )
  }
  return (
    <div className="rg-graph-structure" role="group" aria-label={t('graphStruct.title')}>
      <span className="rg-struct-heading">{t('graphStruct.title')}</span>
      {chip('graphStruct.hubs', structure.hubs, 'info')}
      {chip('graphStruct.sources', structure.sources, 'warn')}
      {chip('graphStruct.sinks', structure.sinks, 'error')}
      {chip('graphStruct.isolated', structure.isolated, 'neutral')}
      <span className="rg-struct-summary">{t('graphStruct.edges', { count: structure.edgeCount })}</span>
      {/* 洞察文本作为可访问性第二通道：色块之外还有一个可读句子。 */}
      <span className="rg-struct-detail">{insights.join(' · ')}</span>
    </div>
  )
}

/* ---------- 转移矩阵 ---------- */

/** 平稳分布的显示条数上限：**只截渲染层**（见 CLAUDE.md「数据层不做显示截断」）。
 *  view.stationary 是完整事实，这里只是「先给最占优的几档」，并且必须把
 *  省略了多少说出来 —— 静默 slice(0,4) 会让用户以为长期占比只有这 4 个阶段。 */
const STATIONARY_VISIBLE = 4

export function MarkovBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  // useState 必须在**任何**提前 return 之前调用：Rules of Hooks 不是风格问题 ——
  // 早退时少调一个 hook，下一次渲染的 hook 槽位会整体错位，症状是
  // 「切换数据后状态串到别的卡上」，比报错更难查。
  const [showAllStationary, setShowAllStationary] = useState(false)
  const view = markovView(snapshot)
  const stationaryVisible = showAllStationary ? view.stationary : view.stationary.slice(0, STATIONARY_VISIBLE)
  const stationaryOmitted = view.stationary.length - stationaryVisible.length
  if (!view.available) {
    return <p className="rg-empty">{t('markov.empty')}</p>
  }
  return (
    <>
      <p className="rg-card-note" title={view.summary}>
        {t('markov.samples', { count: view.samples })} · {t(view.converged ? 'markov.converged' : 'markov.notConverged')} · {view.summary}
      </p>
      <ul className="rg-markov" aria-label={t('markov.title')}>
        {view.rows.map((row) => (
          <li key={row.stage} className="rg-markov-row" title={row.label}>
            <span className="rg-markov-stage">{stageLabelOf(row.stage as never, row.stage)}</span>
            {row.barPercent !== null ? (
              <span className="rg-bar" aria-hidden>
                <span className="rg-bar-fill" style={{ width: `${row.barPercent}%` }} />
              </span>
            ) : (
              <span className="rg-markov-nodata">{t('metrics.undefined')}</span>
            )}
            <span className="rg-markov-value">{row.selfLoop !== null ? `${Math.round(row.selfLoop * 100)}%` : '—'}</span>
            {/* 跨阶段去向徽标（v0.11）：`→ 崩溃 40%` 直接可读，高危迁移无法被忽略。 */}
            {row.exits !== null && (
              <span className="rg-markov-exits">
                {row.exits.map((exit) => (
                  <span key={exit.stage} className="rg-chip rg-chip-exit" title={row.label}>
                    → {stageLabelOf(exit.stage as never, exit.stage)} {exit.percent}%
                  </span>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
      {view.stationary.length > 0 && (
        <div className="rg-markov-stationary">
          <h4 className="rg-subhead">{t('markov.stationary')}</h4>
          {/* 为什么不静默 slice(0,4)：长期占比的第 5、6 档可能正是「崩溃后
              未恢复」那一档 —— 被藏起来的恰恰是最该看的。省略必须计数、
              必须给展开按钮（CLAUDE.md「数据层不做显示截断」的渲染层半边）。 */}
          <div className="rg-chip-row" role="list">
            {stationaryVisible.map((entry) => (
              <span key={entry.stage} className="rg-chip" role="listitem" title={`${entry.stage} ${entry.percent}%`}>
                {stageLabelOf(entry.stage as never, entry.stage)} {entry.percent}%
              </span>
            ))}
            {stationaryOmitted > 0 && (
              <button
                type="button"
                className="rg-chip rg-chip-more"
                onClick={() => setShowAllStationary(true)}
                aria-label={t('markov.stationaryMore', { count: stationaryOmitted })}
              >
                {t('markov.stationaryMore', { count: stationaryOmitted })}
              </button>
            )}
          </div>
          {/* 展开后仍给出总数：收起按钮本身不携带「一共几个」的信息。 */}
          {showAllStationary && view.stationary.length > STATIONARY_VISIBLE && (
            <button type="button" className="rg-link" onClick={() => setShowAllStationary(false)}>
              {t('markov.stationaryAll', { count: view.stationary.length })}
            </button>
          )}
        </div>
      )}
    </>
  )
}

/* ---------- 数据流 ---------- */

export function DataFlowBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const stages = dataFlowStages(snapshot)
  return (
    <ol className="rg-dataflow" aria-label={t('dataflow.title')}>
      {stages.map((stage, index) => (
        <li key={stage.key} className="rg-dataflow-step">
          <span className="rg-dataflow-index" aria-hidden>
            {index + 1}
          </span>
          <div className="rg-dataflow-main">
            <span className="rg-dataflow-label">{stage.label}</span>
            <span className="rg-dataflow-detail" title={stage.detail}>
              {stage.detail}
            </span>
          </div>
          <span className="rg-dataflow-count">{stage.count === null ? '∞' : stage.count}</span>
        </li>
      ))}
    </ol>
  )
}

/* ---------- 系统诊断 ---------- */

export function DiagnosticsBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const rows = diagnosticsRows(snapshot)
  return (
    <dl className="rg-dl rg-dl-compact">
      {rows.map((row) => {
        // 外链白名单（cycle-36 安全加固）：只把可解析的 GitHub 仓库地址渲染成可点链接
        // （防清单注入 javascript:/任意域名）；反馈入口统一由置顶 GitHub 卡片承担，
        // 这里不再重复放一个 issues 按钮。
        const href = row.href === null ? null : (parseGitHubRepo(row.href)?.baseUrl ?? null)
        return (
          <div key={row.key} className="rg-dl-pair">
            <dt>{row.label}</dt>
            <dd>
              {href !== null ? (
                <a className="rg-link" href={href} target="_blank" rel="noopener noreferrer" title={href}>
                  {row.value}
                </a>
              ) : (
                row.value
              )}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}
