/**
 * 决策与事件卡 —— 决策历史/决策证据/共现/预警/分区/事件流/归档。
 *
 * cycle-22 从 PanelCards.tsx 按卡组拆出（组件逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（GuardPanel 等消费方零改动）。
 */
import { useState, type ReactElement } from 'react'
import { t } from '../i18n/i18n.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'
import { preventiveSummary } from './preventive-model.ts'
import { agoLabel, decisionEvidenceRows, decisionHistory, formatClock, formatDateTime, partitionView, type DecisionEntry, type PartitionOption } from './panel-model.ts'
import { numText, barPercent } from './panel-cards-format.tsx'

export function DecisionsBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const entries: DecisionEntry[] = decisionHistory(snapshot)
  if (entries.length === 0) return <p className="rg-empty">{t('decisions.empty')}</p>
  return (
    <ol className="rg-decisions">
      {entries.map((entry, index) => (
        <li key={`${entry.kind}-${entry.at}-${index}`} className="rg-decision">
          <span className={`rg-badge rg-badge-${decisionTone(entry.kind)}`}>{t(`decisions.kind.${entry.kind}`)}</span>
          <span className="rg-decision-detail" title={entry.detail}>
            {entry.bundle !== null && <strong className="rg-decision-bundle">{entry.bundle}</strong>}
            {entry.bundle !== null && ' · '}
            {entry.detail}
          </span>
          <time className="rg-decision-time">{entry.at === '' ? t('decisions.unknownTime') : formatDateTime(entry.at)}</time>
        </li>
      ))}
    </ol>
  )
}

function decisionTone(kind: DecisionEntry['kind']): string {
  switch (kind) {
    case 'crash':
      return 'error'
    case 'disabled':
      return 'warn'
    case 'restored':
      return 'success'
    default:
      return 'neutral'
  }
}

/* ---------- 决策因子证据（v0.13 方向③） ---------- */

/**
 * 决策因子卡片 —— 把「为什么是它被选中」摊开成可读的三因子分解。
 *
 * 诚实边界：旧版决策文件没有 `evidence`，此时**不画假条形图**，
 * 直接说明「该决策未记录因子」。把 0 画成条形会让人误读为「零风险」。
 */
export function DecisionEvidenceBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const { rows, hasEvidence } = decisionEvidenceRows(snapshot)
  if (rows.length === 0) return <p className="rg-empty">{t('decisionEvidence.empty')}</p>
  if (!hasEvidence) return <p className="rg-empty">{t('decisionEvidence.legacy')}</p>
  return (
    <>
      <p className="rg-hint">{t('decisionEvidence.hint')}</p>
      <ol className="rg-evidence-list">
        {rows.map((row) => (
          <li key={row.bundle} className={`rg-evidence${row.head ? ' rg-evidence-head' : ''}`}>
            <div className="rg-evidence-head-row">
              <span className={`rg-badge rg-badge-${row.head ? 'warn' : 'neutral'}`}>#{row.rank}</span>
              <strong className="rg-evidence-bundle">{row.bundle}</strong>
              {row.head && <span className="rg-badge rg-badge-error">{t('decisionEvidence.head')}</span>}
              <span className="rg-evidence-risk" title={t('decisionEvidence.riskHint')}>
                {t('decisionEvidence.risk')} {numText(row.risk, 3)}
              </span>
            </div>
            <div className="rg-evidence-bars">
              {(
                [
                  ['recency', t('decisionEvidence.recency'), row.factors.recency, 'info'],
                  ['experimental', t('decisionEvidence.experimental'), row.factors.experimental, 'warn'],
                  ['crashFrequency', t('decisionEvidence.crashFrequency'), row.factors.crashFrequency, 'error'],
                ] as const
              ).map(([key, label, value, tone]) => (
                <div key={key} className="rg-evidence-bar-row">
                  <span className="rg-evidence-bar-label">{label}</span>
                  <span className="rg-evidence-bar-track">
                    <span
                      className={`rg-evidence-bar rg-tone-${tone}`}
                      style={{ width: `${barPercent(value)}%` }}
                    />
                  </span>
                  <span className="rg-evidence-bar-value">{numText(value, 3)}</span>
                </div>
              ))}
            </div>
            <div className="rg-evidence-meta">
              <span title={t('decisionEvidence.streakHint')}>
                {t('decisionEvidence.streak')} {row.streak}
              </span>
              <span title={t('decisionEvidence.changeCountHint')}>
                {t('decisionEvidence.changeCount')} {row.changeCount}
              </span>
              {row.source !== null && (
                <span className={`rg-badge rg-badge-${row.source === 'journal' ? 'success' : 'neutral'}`} title={t('decisionEvidence.sourceHint')}>
                  {t(`decisionEvidence.source.${row.source}`)}
                </span>
              )}
            </div>
          </li>
        ))}
      </ol>
    </>
  )
}

/* ---------- 共现验证（v0.13 方向④） ---------- */

/**
 * 共现验证卡片 —— 回答「官方实验插件的活跃是否预示非官方插件出问题」。
 *
 * 这张卡的存在本身就是一种纪律：项目**先验证假设再行动**。所以它显示
 * 「样本数 / 两侧命中率 / 差值 / 能否加权」，而不是显示一个加权值 ——
 * 加权需要额外的严格化论证，当前还没有。
 *
 * 诚实边界：任一侧样本不足 ⇒ 命中率显示「不可判定」而不是 0%
 * （0% 会被读成「这类崩溃从不关插件」，那是伪造的证据）。
 */
export function CooccurrenceBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const c = snapshot.cooccurrence
  // 共现验证需要两套样本同时在场；跨分区视图不承诺它。
  if (c === null || c === undefined) return <p className="rg-empty">{t('cooccurrence.unavailable')}</p>
  const rate = (value: unknown): string =>
    typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : t('cooccurrence.undefined')
  const delta =
    typeof c.hitRateDelta === 'number' && Number.isFinite(c.hitRateDelta)
      ? `${(c.hitRateDelta * 100).toFixed(1)} ${t('cooccurrence.points')}`
      : t('cooccurrence.undefined')
  return (
    <>
      <p className="rg-hint">{t('cooccurrence.hint')}</p>
      <dl className="rg-diagnostics">
        <dt>{t('cooccurrence.samples')}</dt>
        <dd>
          {c.samples}（{t('cooccurrence.active')} {c.activeSamples} / {t('cooccurrence.inactive')} {c.inactiveSamples}）
        </dd>
        <dt>{t('cooccurrence.activeRate')}</dt>
        <dd>{rate(c.activeHitRate)}</dd>
        <dt>{t('cooccurrence.inactiveRate')}</dt>
        <dd>{rate(c.inactiveHitRate)}</dd>
        <dt>{t('cooccurrence.delta')}</dt>
        <dd>{delta}</dd>
      </dl>
      <p className="rg-note">{c.label}</p>
      <p className={`rg-note rg-note-${c.mayWeight.allowed ? 'ok' : 'muted'}`}>
        {c.mayWeight.allowed ? t('cooccurrence.mayWeightYes') : t('cooccurrence.mayWeightNo')}
        {c.mayWeight.reason !== '' && ` · ${c.mayWeight.reason}`}
      </p>
    </>
  )
}

/* ---------- RQ3 预防性预警（只预警，不关闭任何插件） ---------- */

/**
 * 预警卡 —— 展示加载频率代理与配置变更 CUSUM。
 *
 * 硬纪律（07 §4.3）：这张卡**没有任何动作按钮**，文案也明确写「只预警，
 * 不关闭任何插件」。预警是观测事实，关闭仍走 RQ1/RQ2 取证。
 *
 * 不可判定：只显示宿主给的原因，不渲染数值行（把无数据画成 0 是本项目
 * 最忌讳的假绿）；整段字段缺失（旧宿主/跨分区）则整卡显示不可得。
 */
export function PreventiveBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const summary = preventiveSummary(snapshot)
  if (!summary.available) return <p className="rg-empty">{t('preventive.unavailable')}</p>
  return (
    <>
      <p className="rg-notice rg-preventive-alertonly">{summary.note}</p>
      {summary.reads.map((read) => (
        <section key={read.key} className="rg-preventive-read">
          <h4 className="rg-card-subtitle">
            {read.title}
            {read.defined && (
              <span className={`rg-badge ${read.alert ? 'rg-badge-warn' : 'rg-badge-neutral'}`}>
                {read.alert ? t('preventive.alertYes') : t('preventive.alertNo')}
              </span>
            )}
          </h4>
          {read.defined ? (
            <>
              <p className="rg-card-note" title={read.label}>
                {read.label}
              </p>
              <dl className="rg-dl rg-dl-compact">
                {read.rows.map((row) => (
                  <div key={row.key} className="rg-dl-pair">
                    <dt>{row.label}</dt>
                    <dd>{row.value}</dd>
                  </div>
                ))}
              </dl>
            </>
          ) : (
            // 不可判定 ⇒ 只说原因；绝不渲染 0 值（也绝不显示「一切正常」）。
            <p className="rg-empty">{read.reason ?? t('metrics.undefined')}</p>
          )}
        </section>
      ))}
      {summary.source !== null && (
        <p className="rg-card-note" title={summary.source.note}>
          {t('preventive.source', {
            boots: summary.source.bootSamples,
            changes: summary.source.changeSamples,
            units: summary.source.units,
          })}
        </p>
      )}
    </>
  )
}

/* ---------- 项目隔离 ---------- */

export function PartitionsBody({
  snapshot,
  selectedKey,
  onSelect,
}: {
  snapshot: PanelSnapshotView
  selectedKey: string
  onSelect: (key: string) => void
}): ReactElement {
  const view = partitionView(snapshot, selectedKey)
  return (
    <>
      <p className="rg-card-note">{t('partitions.hint')}</p>
      {view.options.length === 0 ? (
        <p className="rg-empty">{t('partitions.empty')}</p>
      ) : (
        <>
          <label className="rg-field">
            <span className="rg-field-label">{t('partitions.select')}</span>
            <select className="rg-select" value={view.selectedKey} onChange={(event) => onSelect(event.target.value)}>
              {view.options.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.current ? `${option.label} · ${t('partitions.current')}` : option.label}
                </option>
              ))}
            </select>
          </label>
          <ul className="rg-partitions">
            {view.options.map((option) => (
              <PartitionRow key={option.key} option={option} selected={option.key === view.selectedKey} onSelect={onSelect} />
            ))}
          </ul>
        </>
      )}
      <p className="rg-card-note rg-muted">{t('partitions.writeNote')}</p>
    </>
  )
}

function PartitionRow({
  option,
  selected,
  onSelect,
}: {
  option: PartitionOption
  selected: boolean
  onSelect: (key: string) => void
}): ReactElement {
  return (
    <li className={`rg-partition${selected ? ' rg-partition-selected' : ''}`}>
      <span className="rg-partition-label" title={option.label}>
        {option.label}
      </span>
      {option.current && <span className="rg-chip">{t('partitions.current')}</span>}
      {selected && !option.current && <span className="rg-chip rg-chip-warn">{t('partitions.inspecting')}</span>}
      <span className="rg-partition-workspace" title={option.workspace}>
        {option.workspace}
      </span>
      <time className="rg-partition-time">{formatDateTime(option.lastSeenAt)}</time>
      {!option.current && (
        <button type="button" className="rg-button rg-button-small" onClick={() => onSelect(option.key)}>
          {t('partitions.inspect')}
        </button>
      )}
    </li>
  )
}

/* ---------- 事件流 ---------- */

/** 事件流默认展示条数（超出给「还有 N 条」展开按钮 —— 与 risks 卡同款纪律）。 */
const EVENTS_INITIAL = 12

export function EventsBody({ events }: { events: PanelSnapshotView['recentEvents'] }): ReactElement {
  const [showAll, setShowAll] = useState(false)
  if (events.length === 0) return <p className="rg-empty">{t('panel.emptyHint')}</p>
  // 快照给的是升序尾部；显示按时间倒序（最新在最上）。
  const ordered = [...events].reverse()
  // 快照已按 EVENT_FLOW_LIMIT 截断过一次；这里再补「显示层」截断，且必须显式计数。
  const visible = showAll ? ordered : ordered.slice(0, EVENTS_INITIAL)
  const omitted = ordered.length - visible.length
  return (
    <>
      <ol className="rg-events">
        {visible.map((event, index) => (
          <li key={`${event.t}-${index}`} className="rg-event">
            <time className="rg-event-time" title={event.t}>
              {formatClock(event.t)}
            </time>
            <span className={`rg-badge rg-badge-${eventTone(event.kind, event.detail)}`}>{event.kind}</span>
            <span className="rg-event-detail" title={event.detail ?? event.bundle ?? ''}>
              {event.bundle !== undefined && <strong>{event.bundle}</strong>}
              {event.bundle !== undefined && event.detail !== undefined && ' · '}
              {event.detail ?? ''}
            </span>
            <span className="rg-event-ago">{agoLabel(event.t)}</span>
          </li>
        ))}
      </ol>
      {omitted > 0 && (
        <button type="button" className="rg-link rg-risks-expand" onClick={() => setShowAll(true)}>
          {t('events.more', { count: omitted })}
        </button>
      )}
    </>
  )
}

function eventTone(kind: string, detail?: string): string {  if (kind === 'crash-detected') return 'error'
  if (kind === 'restore') return 'success'
  if (kind === 'install' || kind === 'update') return 'info'
  // 两阶段/判定事件（v0.9.1）：观察轮 warn（黄），confirmed 成功（绿）。
  // detail 是 journal 原文，识别前缀而不是另设 kind —— 存储词汇不变，
  // 呈现语义由显示层派生（同 lines 派生 display 的纪律）。
  if (kind === 'note') {
    if (typeof detail === 'string') {
      if (detail.startsWith('两阶段对账')) return detail.includes('confirmed') ? 'success' : 'warn'
      if (detail.startsWith('恢复判定')) return detail.includes('（已行动）') || detail.includes('关闭') ? 'success' : 'warn'
    }
  }
  return 'neutral'
}

/* ---------- 归档 ---------- */

export interface ArchiveEntry {
  dir?: string
  reason?: string
  at?: string
  count?: number
  summary?: { crashSeq?: number; autoDisabled?: string[]; journalEvents?: number }
}

export function ArchivesCard({
  archives,
  reason,
  onArchive,
  busy,
}: {
  archives: ArchiveEntry[]
  /** 输入框的初始值（面板给一个可编辑的建议原因）。 */
  reason: string
  /** 交回用户填写的原文；空串由调用方替换成默认原因（默认文案要走字典）。 */
  onArchive: (reason: string) => void
  busy: boolean
}): ReactElement {
  const [draft, setDraft] = useState(reason)
  return (
    <article className="rg-card" data-card-id="archives">
      <h2 className="rg-card-title">{t('sections.archives')}</h2>
      <p className="rg-card-note">{t('archives.explain')}</p>
      <div className="rg-archive-run">
        <label className="rg-field rg-field-grow">
          <span className="rg-field-label">{t('archives.reasonLabel')}</span>
          <input
            className="rg-input"
            type="text"
            value={draft}
            placeholder={t('archives.reasonPlaceholder')}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <button type="button" className="rg-button rg-button-danger" onClick={() => onArchive(draft)} disabled={busy}>
          {t('archives.run')}
        </button>
      </div>
      {archives.length === 0 ? (
        <p className="rg-empty">{t('archives.empty')}</p>
      ) : (
        <ul className="rg-archives">
          {archives.map((entry, index) => {
            const summaryParts: string[] = []
            if (typeof entry.summary?.crashSeq === 'number') summaryParts.push(t('archives.summaryCrashes', { count: entry.summary.crashSeq }))
            if (typeof entry.summary?.journalEvents === 'number') summaryParts.push(t('archives.summaryEvents', { count: entry.summary.journalEvents }))
            if (entry.summary?.autoDisabled && entry.summary.autoDisabled.length > 0) {
              summaryParts.push(`${t('archives.summaryDisabled')}: ${entry.summary.autoDisabled.join(', ')}`)
            }
            return (
              <li key={entry.dir ?? index} className="rg-archive">
                <span className="rg-archive-dir" title={entry.dir ?? ''}>
                  {entry.dir ?? `#${index + 1}`}
                </span>
                <span className="rg-archive-meta">
                  {entry.reason !== undefined && entry.reason !== '' ? `${entry.reason} · ` : ''}
                  {t('archives.entries', { count: entry.count ?? 0 })}
                  {entry.at !== undefined && entry.at !== '' ? ` · ${formatDateTime(entry.at)}` : ''}
                </span>
                {/* 旧归档没有 manifest 摘要 ⇒ 诚实省略，不显示一堆 0。 */}
                {summaryParts.length > 0 && <span className="rg-archive-summary">{summaryParts.join(' · ')}</span>}
              </li>
            )
          })}
        </ul>
      )}
    </article>
  )
}

/** 归档清单读取的宽容形状校验（宿主返回 unknown，这里只认数组）。 */
export function archiveEntriesOf(payload: unknown): ArchiveEntry[] {
  const archives = (payload as { archives?: unknown } | null)?.archives
  if (!Array.isArray(archives)) return []
  return archives.map((entry) => (typeof entry === 'object' && entry !== null ? (entry as ArchiveEntry) : {}))
}

/**
 * 误伤校准卡片（v0.14 / M1 / RQ2）。
 *
 * 诚实边界：`rate === null` 有两种含义 ——「还没有自动关闭记录」与
 * 「有记录但样本 < 5」。用 `autoDisables` 区分二者，绝不把任一情形
 * 画成「误伤率 0%」（那是把「没数据」谎报成「没问题」）。
 */
