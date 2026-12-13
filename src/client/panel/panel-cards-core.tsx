/**
 * 结构卡 —— Card 容器/KPI 条/稳定性圆环/生命周期/指标（面板的结构骨架）。
 *
 * cycle-22 从 PanelCards.tsx 按卡组拆出（组件逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（GuardPanel 等消费方零改动）。
 */
import { useState, type ReactElement, type ReactNode } from 'react'
import { t } from '../i18n/i18n.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'
import { formatClock, metricRows, stabilityView, stageLabelOf, stageRail, stepRows } from './panel-model.ts'

export function Card({
  id,
  title,
  collapsed,
  onToggle,
  children,
  hint,
}: {
  id: string
  title: string
  collapsed: boolean
  onToggle: () => void
  children: ReactNode
  hint?: string
}): ReactElement {
  // 「扩大」是卡片自身的第二状态（v0.9.1）：默认内容区限高、内部滚动；
  // 扩大后解除限高，让卡片按内容自然伸展。与折叠态独立 ——
  // 折叠是「收起来」，扩大是「摊开来」。
  const [enlarged, setEnlarged] = useState(false)
  return (
    <article
      className={`rg-card${collapsed ? ' rg-card-collapsed' : ''}${enlarged ? ' rg-card-enlarged' : ''}`}
      data-card-id={id}
    >
      <button
        type="button"
        className="rg-card-head"
        onClick={onToggle}
        aria-expanded={!collapsed}
        aria-controls={`rg-card-body-${id}`}
      >
        <span className="rg-card-title" title={title}>
          {title}
        </span>
        {hint !== undefined && <span className="rg-card-head-hint">{hint}</span>}
        {/* 扩大按钮必须 stopPropagation：它是头部内的第二个动作，
            点它不该触发折叠。 */}
        <span
          className="rg-card-expand"
          role="button"
          tabIndex={0}
          aria-pressed={enlarged}
          aria-label={enlarged ? t('card.shrink') : t('card.enlarge')}
          title={enlarged ? t('card.shrink') : t('card.enlarge')}
          onClick={(event) => {
            event.stopPropagation()
            setEnlarged((current) => !current)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              event.stopPropagation()
              setEnlarged((current) => !current)
            }
          }}
        >
          {enlarged ? '⤡' : '⤢'}
        </span>
        <span className="rg-card-chevron" aria-hidden>
          {collapsed ? '▸' : '▾'}
        </span>
      </button>
      {!collapsed && (
        <div className="rg-card-body" id={`rg-card-body-${id}`}>
          {children}
        </div>
      )}
    </article>
  )
}

/* ---------- KPI 摘要条 ---------- */

export function KpiStrip({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const metrics = snapshot.metrics
  // 稳定性评分可空（无样本 / 跨分区视图）：null 必须显示「不可判定」，
  // 绝不经过 Math 变成 0 分圆环（那会被读成「稳定性 0%」的假绿）。
  const stability = stabilityView(snapshot.stabilityScore)
  const crashRate = metrics !== null && metrics.crashRate.defined ? metrics.crashRate.value : null
  const pressure = metrics !== null && metrics.crashPressure.defined ? metrics.crashPressure.value : null
  return (
    <div className="rg-kpis" role="group" aria-label={t('kpi.title')}>
      <div className="rg-kpi">
        <StabilityRing score={snapshot.stabilityScore} />
        <div className="rg-kpi-meta">
          <span className="rg-kpi-label">{t('state.stability')}</span>
          <span className={`rg-kpi-value${stability.defined ? '' : ' rg-metric-undefined'}`}>{stability.text}</span>
        </div>
      </div>
      <div className="rg-kpi">
        <span className={`rg-badge rg-badge-${snapshot.stage}`}>{stageLabelOf(snapshot.stage, snapshot.stageLabel)}</span>
        <span className="rg-kpi-label">{t('state.stage')}</span>
      </div>
      {metrics === null ? (
        // 一行「不可判定 + 原因」代替 4 个假读数（跨分区视图不提供运行时指标）。
        <div className="rg-kpi">
          <span className="rg-kpi-value rg-metric-undefined">{t('metrics.undefined')}</span>
          <span className="rg-kpi-label">{t('metrics.title')}</span>
          <span className="rg-kpi-detail">{t('metrics.unavailableReason')}</span>
        </div>
      ) : (
        <>
          <div className="rg-kpi">
            <span className="rg-kpi-value rg-kpi-big">
              {crashRate !== null ? `${(crashRate * 100).toFixed(1)}%` : t('metrics.undefined')}
            </span>
            <span className="rg-kpi-label">{t('metrics.crashRate')}</span>
            {metrics.crashRate.defined && <span className="rg-kpi-detail">{metrics.crashRate.label}</span>}
          </div>
          <div className="rg-kpi">
            <span className="rg-kpi-value rg-kpi-big">{pressure !== null ? pressure.toFixed(2) : t('metrics.undefined')}</span>
            <span className="rg-kpi-label">{t('metrics.crashPressure')}</span>
            {metrics.crashPressure.defined && <span className="rg-kpi-detail">{metrics.crashPressure.label}</span>}
          </div>
          <div className="rg-kpi">
            <span className={`rg-badge rg-badge-${metrics.trend.verdict}`}>{t(`trend.${metrics.trend.verdict}`)}</span>
            <span className="rg-kpi-label">{t('metrics.trend')}</span>
            {metrics.trend.samples > 0 && (
              <span className="rg-kpi-detail">
                {t('metrics.trendSamples', { count: metrics.trend.samples, slope: metrics.trend.rawSlope })}
              </span>
            )}
          </div>
          <div className="rg-kpi">
            <span className="rg-kpi-value">{metrics.changePoint.defined ? t('kpi.changePointYes') : t('kpi.changePointNo')}</span>
            <span className="rg-kpi-label">{t('metrics.changePoint')}</span>
            {metrics.changePoint.defined && metrics.changePoint.value !== null && (
              <span className="rg-kpi-detail">{metrics.changePoint.label}</span>
            )}
          </div>
        </>
      )}
    </div>
  )
}

/**
 * 稳定性圆环 —— SVG 弧长 = 评分 × 周长（颜色之外还有数字通道）。
 *
 * 评分 null（无样本 / 跨分区视图）时画**空轨道 + 「?」**而不是 0 分圆环：
 * 「不可判定」必须与「0 分」在视觉上可区分，否则用户会把「还没样本」
 * 读成「稳定性崩了」。
 */
function StabilityRing({ score }: { score: number | null }): ReactElement {
  const stability = stabilityView(score)
  const radius = 18
  const circumference = 2 * Math.PI * radius
  const dash = (circumference * stability.percent) / 100
  return (
    <svg
      className={`rg-ring${stability.defined ? '' : ' rg-ring-undefined'}`}
      width="46"
      height="46"
      viewBox="0 0 46 46"
      role="img"
      aria-label={`${t('state.stability')} ${stability.text}`}
    >
      <circle cx="23" cy="23" r={radius} fill="none" stroke="var(--dsw-alias-bg-layer-2)" strokeWidth="5" />
      {stability.defined ? (
        <circle
          cx="23"
          cy="23"
          r={radius}
          fill="none"
          stroke="var(--dsw-alias-brand-primary)"
          strokeWidth="5"
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circumference - dash}`}
          transform="rotate(-90 23 23)"
        />
      ) : null}
      <text x="23" y="27" textAnchor="middle" className="rg-ring-text">
        {stability.defined ? Math.round(stability.percent) : '?'}
      </text>
    </svg>
  )
}

/* ---------- 生命周期 ---------- */

/**
 * 迁移列表的渲染层初始条数（与事件流/风险卡同一纪律：截断只发生在渲染层，
 * 且必须显式给出「省略 N 条 + 展开按钮」）。
 */
const TRANSITIONS_INITIAL = 8

export function LifecycleBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const rail = stageRail(snapshot.stage, snapshot.transitions)
  const stability = stabilityView(snapshot.stabilityScore)
  const verdict = snapshot.lastRecoveryVerdict
  // 迁移列表的渲染层上限 + 显式「还有 N 次」按钮。
  // 此前是静默 `slice(-8)`：崩溃 20 次的 profile 只露出最后 8 条，且没有任何
  // 提示说「还有更早的」—— 与 risks 卡当年同款缺陷（CLAUDE.md 已记录过一次）。
  // useState 在任何提前 return 之前调用（Rules of Hooks；本函数没有早退，
  // 但把它写在顶部让「加早退」不会悄悄破坏 hook 顺序）。
  const [showAllTransitions, setShowAllTransitions] = useState(false)
  // 保留**原始下标**而不是切片后的下标：切片后取 key 会让「展开」这一步
  // 把已渲染的行整体重新挂载（key 变了），列表闪一下且滚动位置丢。
  const transitionsIndexed = snapshot.transitions.map((transition, index) => ({ transition, index }))
  const visibleTransitions = showAllTransitions
    ? transitionsIndexed
    : transitionsIndexed.slice(-TRANSITIONS_INITIAL)
  const omittedTransitions = transitionsIndexed.length - visibleTransitions.length
  return (
    <>
      {/* 恢复判定条（v0.9.1）：有判定才渲染 —— undefined（从未崩溃过）
          不造一条假判定；act=false（观察轮）用中性色而非红，
          「观察中」不是错误。 */}
      {verdict !== undefined && (
        <p
          className={`rg-verdict${verdict.act ? ' rg-verdict-act' : ' rg-verdict-watch'}`}
          role="status"
        >
          <span className="rg-verdict-tag">{verdict.act ? t('verdict.act') : t('verdict.watch')}</span>
          {verdict.label}
          <span className="rg-verdict-meta">
            {t('verdict.rounds', { rounds: verdict.rounds, required: verdict.required })}
          </span>
        </p>
      )}
      {/* 恢复残余（v0.18 T16-04）：上次隔离后仍有 error 级 finding 的残余。
          此前宿主一直发送该字段而客户端从未渲染 —— 孤岛（cycle-15 判据
          「有人消费才算闭环」的同款缺口）。有值才渲染：空数组/旧宿主缺席
          都不造一条假「无残余」。 */}
      {(snapshot.unresolved?.length ?? 0) > 0 && (
        <div className="rg-unresolved" role="alert">
          <p className="rg-unresolved-title">{t('unresolved.title', { count: snapshot.unresolved?.length ?? 0 })}</p>
          <ul>
            {snapshot.unresolved?.map((finding, index) => (
              <li key={`${finding.kind}-${index}`}>
                <span className="rg-badge rg-badge-warn">{finding.kind}</span>
                <span className="rg-unresolved-bundle">{finding.plugins.join(' ↔ ')}</span>
                <span className="rg-unresolved-detail">{finding.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ol className="rg-stage-rail" aria-label={t('state.stages')}>
        {rail.map((cell) => (
          <li key={cell.stage} className={`rg-stage-cell rg-stage-${cell.state}`} aria-current={cell.state === 'current' ? 'step' : undefined}>
            <span className="rg-stage-dot" aria-hidden />
            <span className="rg-stage-name">{cell.label}</span>
          </li>
        ))}
      </ol>
      <dl className="rg-dl">
        <dt>{t('state.stability')}</dt>
        <dd>
          <span className={stability.defined ? undefined : 'rg-metric-undefined'}>{stability.text}</span>
          {stability.defined && (
            <span className="rg-bar" aria-hidden>
              <span className="rg-bar-fill" style={{ width: `${Math.round(stability.percent)}%` }} />
            </span>
          )}
        </dd>
        <dt>{t('state.transitions')}</dt>
        <dd>{snapshot.transitions.length}</dd>
        <dt>{t('state.autoDisabled')}</dt>
        <dd>{snapshot.autoDisabled.length}</dd>
        <dt>{t('state.restored')}</dt>
        <dd>{snapshot.restored.length}</dd>
      </dl>
      {/* 执行操作记录（v0.18 T16-14）：用户要求「插件的执行一定要有操作
          记录（可视化）」。与上面的阶段迁移互补：迁移回答「状态到哪了」，
          这里回答「每次执行做了什么、耗时、成败」。空快照（旧宿主/跨分区）
          显示诚实空态，不构造假记录。 */}
      {(snapshot.steps?.length ?? 0) > 0 && (
        <div className="rg-steps" aria-label={t('steps.title')}>
          <p className="rg-steps-title" title={t('steps.hint')}>{t('steps.title')}</p>
          <ol className="rg-steps-list">
            {stepRows(snapshot).map((row) => (
              <li key={`${row.startedAt}-${row.name}`} className={`rg-step-row rg-step-${row.statusText ?? 'running'}`}>
                <span className="rg-step-name">{row.name}</span>
                <span className={`rg-badge rg-badge-${row.statusText === 'failed' ? 'error' : row.statusText === 'ok' ? 'success' : 'warn'}`}>
                  {row.statusText === 'ok'
                    ? t('steps.ok')
                    : row.statusText === 'skipped'
                      ? t('steps.skipped')
                      : row.statusText === 'failed'
                        ? t('steps.failed')
                        : t('steps.running')}
                </span>
                {row.durationText !== null && <span className="rg-step-duration">{row.durationText}</span>}
                <span className="rg-step-summary" title={row.summary}>{row.summary}</span>
                <time className="rg-step-time">{formatClock(row.startedAt)}</time>
              </li>
            ))}
          </ol>
        </div>
      )}
      {snapshot.transitions.length === 0 ? (
        <p className="rg-empty">{t('state.noTransitions')}</p>
      ) : (
        <>
          <ol className="rg-transitions">
            {visibleTransitions.map(({ transition, index }) => (
              <li key={`${transition.at}-${index}`} className="rg-transition">
                <span className={`rg-badge rg-badge-${transition.to}`}>{stageLabelOf(transition.to)}</span>
                <span className="rg-transition-reason" title={transition.reason}>
                  {transition.reason}
                </span>
                <time className="rg-transition-time">{formatClock(transition.at)}</time>
              </li>
            ))}
          </ol>
          {omittedTransitions > 0 && (
            <button type="button" className="rg-link rg-risks-expand" onClick={() => setShowAllTransitions(true)}>
              {t('state.moreTransitions', { count: omittedTransitions })}
            </button>
          )}
          {/* 展开后给一条收起路径 + 总数：收起按钮不该是唯一线索。 */}
          {showAllTransitions && snapshot.transitions.length > TRANSITIONS_INITIAL && (
            <button type="button" className="rg-link" onClick={() => setShowAllTransitions(false)}>
              {t('state.fewerTransitions')} · {snapshot.transitions.length}
            </button>
          )}
        </>
      )}
    </>
  )
}

/* ---------- 指标 ---------- */

export function MetricsBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const rows = metricRows(snapshot)
  return (
    <ul className="rg-metrics">
      {rows.map((row) => (
        <li key={row.key} className="rg-metric">
          <span className="rg-metric-label">{row.label}</span>
          <span className={`rg-metric-value${row.defined ? '' : ' rg-metric-undefined'}`}>{row.value}</span>
          {row.bar !== null && (
            <span className="rg-bar rg-bar-wide" aria-hidden>
              <span className="rg-bar-fill" style={{ width: `${Math.round(Math.min(1, Math.max(0, row.bar)) * 100)}%` }} />
            </span>
          )}
          {/* 不可判定 = 说清原因，不是留白（「无数据」与「零」是两件事）。 */}
          {row.reason !== null && <span className="rg-metric-reason">{row.reason}</span>}
        </li>
      ))}
    </ul>
  )
}

/* ---------- 嫌疑排名 ---------- */

