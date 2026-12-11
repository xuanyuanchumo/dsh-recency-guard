/**
 * 风险与能力卡 —— 嫌疑排名/备份策略/能力清单（风险面展示）。
 *
 * cycle-22 从 PanelCards.tsx 按卡组拆出（组件逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（GuardPanel 等消费方零改动）。
 */
import { useState, type ReactElement } from 'react'
import { t } from '../i18n/i18n.ts'
import type { GraphData } from '../../shared/graph-contract.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'
import { capabilityRows, namesOf, stageLabelOf } from './panel-model.ts'
import { numText, barPercent } from './panel-cards-format.tsx'

export function RisksBody({
  snapshot,
  onReenable,
}: {
  snapshot: PanelSnapshotView
  onReenable: (bundle: string) => void
}): ReactElement {
  // Hooks 必须在提前 return 之前（Rules of Hooks）：此前 `risks.length === 0`
  // 的早退在 useState 之前，空列表与非空列表切换时 hook 槽位会错位。
  const [showAllRisks, setShowAllRisks] = useState(false)
  // 旧宿主/跨分区视图可能整段省略 risks：省略 = 无排名可读，不是「零个嫌疑」。
  const risks = snapshot.risks ?? []
  if (risks.length === 0) return <p className="rg-empty">{t('risks.empty')}</p>
  // v0.8.1：默认展开 15 行 + 显式「还有 N 个」展开按钮。
  // 此前静默 slice(0, 8)：装了 20 个插件的 profile 在面板上只看得见 8 个，
  // 且没有任何提示 —— 「排名显示不全」的实测根源就在这里。
  // 用局部 useState 而不是卡片折叠：展开的是列表，不是整张卡。
  const INITIAL_VISIBLE = 15
  const visibleRisks = showAllRisks ? risks : risks.slice(0, INITIAL_VISIBLE)
  const hiddenCount = risks.length - visibleRisks.length
  return (
    <>
      <ul className="rg-risks">
        {visibleRisks.map((risk) => (
          <li key={risk.bundle} className="rg-risk">
            <div className="rg-risk-main">
              <span className="rg-risk-name" title={risk.bundle}>
                {risk.bundle}
              </span>
              {risk.experimental && <span className="rg-chip">{t('risks.experimental')}</span>}
              <span className="rg-risk-score">{numText(risk.risk, 2)}</span>
            </div>
            <span className="rg-bar rg-bar-wide" aria-hidden>
              <span className="rg-bar-fill" style={{ width: `${barPercent(risk.risk)}%` }} />
            </span>
            <span className="rg-risk-detail">{risk.label}</span>
            <div className="rg-risk-actions">
              <button type="button" className="rg-button rg-button-small" onClick={() => onReenable(risk.bundle)}>
                {t('panel.reenable')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {hiddenCount > 0 && (
        <button type="button" className="rg-link rg-risks-expand" onClick={() => setShowAllRisks(true)}>
          {t('risks.showMore', { count: hiddenCount })}
        </button>
      )}
    </>
  )
}

/* ---------- 备份策略（v0.9：只读投影 + 指引；改配置走宿主设置页） ---------- */

export function BackupPolicyBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const p = snapshot.backupPolicy
  return (
    <>
      <dl className="rg-dl">
        <dt>{t('backupPolicy.versioned')}</dt>
        <dd>{p.versionedBackups ? t('backupPolicy.on') : t('backupPolicy.off')}</dd>
        <dt>{t('backupPolicy.retain')}</dt>
        <dd>{p.retain}</dd>
        <dt>{t('backupPolicy.editor')}</dt>
        <dd>{p.configEditorAvailable ? t('backupPolicy.on') : t('backupPolicy.off')}</dd>
        <dt>{t('backupPolicy.root')}</dt>
        <dd className="rg-mono" title={p.root}>{p.root}</dd>
      </dl>
      <p className="rg-empty">{t('backupPolicy.hint')}</p>
    </>
  )
}

/* ---------- 能力清单（注册 / 生产 / 消费） ---------- */

/**
 * 能力表初始行数（渲染层截断，与 risks / events 卡同款纪律）。
 * 真相在 `capabilityRows` 的全量返回里 —— 这里只决定先画几行。
 */
const CAPABILITY_INITIAL = 8

export function CapabilityBody({
  snapshot,
  graph,
  selectedId,
  onSelect,
}: {
  snapshot: PanelSnapshotView
  graph: GraphData | null
  selectedId: string | null
  onSelect: (id: string | null) => void
}): ReactElement {
  const capability = snapshot.capability
  const [expanded, setExpanded] = useState(false)
  // 跨分区只读视图不还原能力矩阵（宿主发 null）：如实说不可得，不渲染假 0。
  // 提前 return 放在 useState **之后**（Rules of Hooks：hook 槽位必须稳定）。
  if (capability === null) return <p className="rg-empty">{t('capabilities.unavailable')}</p>
  // 全量表只算**一次**：此前判断条件与展开态各调一次 `capabilityRows(graph, 200)`，
  // 一次渲染算两遍全表（每行都要扫一遍边表 ⇒ O(N·E)），而 200 本身是
  // **数据层**截断 —— 能力超过 200 项就会静默消失（CLAUDE.md 明令禁止的那条：
  // 数据给全量，截断只发生在渲染层）。这里默认取全量，显示层再切。
  const allRows = capabilityRows(graph, Number.POSITIVE_INFINITY)
  const rows = expanded ? allRows : allRows.slice(0, CAPABILITY_INITIAL)
  const omittedRows = allRows.length - rows.length
  const exposedCount = graph ? graph.nodes.filter((node) => node.kind === 'capability' && (node.weight ?? 0) > 0).length : capability.exposed

  return (
    <>
      <dl className="rg-dl">
        <dt>{t('capabilities.total')}</dt>
        <dd>{capability.total}</dd>
        <dt>{t('capabilities.exposed')}</dt>
        <dd>
          {capability.exposed}
          {graph !== null && exposedCount !== capability.exposed && (
            <span className="rg-chip rg-chip-warn" title={t('capabilities.exposedMismatch')}>
              {t('capabilities.graphSays', { count: exposedCount })}
            </span>
          )}
        </dd>
        <dt>{t('capabilities.connected')}</dt>
        <dd>{capability.connected}</dd>
        <dt>{t('capabilities.connectivity')}</dt>
        <dd>{Number.isFinite(capability.connectivity) ? `${(capability.connectivity * 100).toFixed(0)}%` : t('metrics.undefined')}</dd>
        <dt>{t('capabilities.components')}</dt>
        <dd>
          {snapshot.graphConnectivity === null
            ? t('metrics.undefined')
            : `${snapshot.graphConnectivity.components} · ${t('capabilities.isolatedCount', { count: snapshot.graphConnectivity.isolated })}`}
        </dd>
      </dl>

      <h3 className="rg-card-subtitle">{t('capabilities.list')}</h3>
      {graph === null ? (
        // 生产/消费链路只在图谱数据里；拿不到就**说清楚**，不假装「没有依赖」。
        <p className="rg-empty">{t('capabilities.graphMissing')}</p>
      ) : rows.length === 0 ? (
        <p className="rg-empty">{t('capabilities.none')}</p>
      ) : (
        <>
          <table className="rg-table">
            <thead>
              <tr>
                <th scope="col">{t('capabilities.colName')}</th>
                <th scope="col">{t('capabilities.colStage')}</th>
                <th scope="col">{t('capabilities.colExposed')}</th>
                <th scope="col">{t('capabilities.colConsumes')}</th>
                <th scope="col">{t('capabilities.colConsumedBy')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={row.id}
                  className={row.id === selectedId ? 'rg-row-selected' : undefined}
                  onClick={() => onSelect(row.id === selectedId ? null : row.id)}
                  aria-selected={row.id === selectedId}
                >
                  <th scope="row">
                    <span className="rg-strong">{row.label}</span>
                    <code className="rg-mono rg-block">{row.id}</code>
                  </th>
                  <td>{row.stage === '' ? '—' : stageLabelOf(row.stage as never, row.stage)}</td>
                  <td>{row.exposed ? t('capabilities.yes') : '—'}</td>
                  <td>
                    <NameList ids={row.consumes} graph={graph} />
                  </td>
                  <td>
                    <NameList ids={row.consumedBy} graph={graph} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {omittedRows > 0 && (
            <button type="button" className="rg-button rg-button-small" onClick={() => setExpanded(true)} aria-expanded={expanded}>
              {t('capabilities.expand', { count: allRows.length })}
            </button>
          )}
          {/* 展开后仍要说清总数：只写「收起」会让人不知道刚才漏了几行。 */}
          {expanded && allRows.length > CAPABILITY_INITIAL && (
            <button type="button" className="rg-button rg-button-small" onClick={() => setExpanded(false)} aria-expanded={expanded}>
              {t('capabilities.collapse')} · {allRows.length}
            </button>
          )}
        </>
      )}

      <h3 className="rg-card-subtitle">{t('capabilities.gaps')}</h3>
      {capability.gaps.length === 0 ? (
        <p className="rg-empty">{t('capabilities.noGaps')}</p>
      ) : (
        <ul className="rg-gaps">
          {capability.gaps.map((gap, index) => (
            <li key={`${gap.kind}-${gap.capability}-${index}`} className="rg-gap">
              <span className="rg-badge rg-badge-error">{gapLabel(gap.kind)}</span>
              <span className="rg-gap-detail" title={`${gap.capability} · ${gap.detail}`}>
                {gap.capability} · {gap.detail}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** 依赖名字列表 —— 最多两个 chip + 溢出计数（完整清单在 title 里）。 */
function NameList({ ids, graph }: { ids: readonly string[]; graph: GraphData | null }): ReactElement {
  if (ids.length === 0) return <span className="rg-muted">—</span>
  const names = namesOf(ids, graph)
  return (
    <span className="rg-names" title={names.join('、')}>
      {names.slice(0, 2).map((name) => (
        <span key={name} className="rg-chip">
          {name}
        </span>
      ))}
      {names.length > 2 && <span className="rg-chip rg-chip-more">+{names.length - 2}</span>}
    </span>
  )
}

/** 缺口行 —— 把缺口节点画进图里只是一半，另一半是让它在这里可读。 */
function gapLabel(kind: string): string {
  switch (kind) {
    case 'broken-consumption':
      return t('capabilities.gapBroken')
    case 'over-production':
      return t('capabilities.gapOver')
    case 'isolated':
      return t('capabilities.gapIsolated')
    case 'undeclared-registration':
      return t('capabilities.gapUndeclared')
    case 'unregistered-declaration':
      return t('capabilities.gapMissing')
    default:
      return kind
  }
}

/* ---------- 崩溃决策历史 ---------- */

