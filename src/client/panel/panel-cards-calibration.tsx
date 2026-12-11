/**
 * 校准与贝叶斯卡 —— 误伤校准读数/贝叶斯并行读数（置信分级展示）。
 *
 * cycle-22 从 PanelCards.tsx 按卡组拆出（组件逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（GuardPanel 等消费方零改动）。
 */
import { type ReactElement } from 'react'
import { t } from '../i18n/i18n.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'
import { numText, pctTextOf } from './panel-cards-format.tsx'

export function CalibrationBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const calibration = snapshot.calibration
  // 旧宿主/跨分区视图可能整段省略校准段：不可得 ≠ 阈值 0。
  if (calibration === null || calibration === undefined) {
    return <p className="rg-empty">{t('calibration.unavailable')}</p>
  }
  const { rate, decision, explanation } = calibration
  const sampleShort = rate.value === null
  return (
    <>
      <p className="rg-hint">{explanation}</p>
      <div className="rg-kv">
        <span className="rg-kv-key">{t('calibration.threshold')}</span>
        <span className="rg-kv-value">
          {decision.base} → <strong>{decision.required}</strong>
          {decision.delta > 0 && <span className="rg-badge rg-badge-warn">+{decision.delta}</span>}
        </span>
      </div>
      <div className="rg-kv">
        <span className="rg-kv-key">{t('calibration.rate')}</span>
        <span className="rg-kv-value">
          {sampleShort ? (
            <span className="rg-empty-inline">{t('calibration.insufficient')}</span>
          ) : (
            <>
              {pctTextOf(rate.value!.rate)}
              <span className="rg-evidence-meta">
                {' '}
                （{numText(rate.value!.falsePositives, 0)}/{numText(rate.value!.autoDisables, 0)}，95% 区间{' '}
                {pctTextOf(rate.value!.lower)}–{pctTextOf(rate.value!.upper)}）
              </span>
            </>
          )}
        </span>
      </div>
      {/* 证据链缺口（v0.15 TD-1）：**只在 >0 时显示**。
          它是「记录可能损坏」的信号，常态应为 0；恒显示一个 0 会让用户
          对它脱敏，真出问题时反而看不见。缺口 >0 时上面的误伤率不可信 ——
          两者并排出现，用户才能读出「这个 0% 是记录缺失造成的」。 */}
      {calibration.unattributedRestores > 0 && (
        <div className="rg-kv">
          <span className="rg-kv-key">{t('calibration.evidenceGap')}</span>
          <span className="rg-kv-value">
            <span className="rg-badge rg-badge-warn">{calibration.unattributedRestores}</span>
            <span className="rg-evidence-meta"> {t('calibration.evidenceGapHint')}</span>
          </span>
        </div>
      )}
    </>
  )
}
/**
 * 贝叶斯并行读数卡片（v0.14 / M2 / RQ1）。
 *
 * **并行读数纪律**：这里展示的是第二套口径，与「嫌疑排名」卡里的默认
 * `riskScore` 并列。刻意同时显示两者，让用户看见分歧 ——
 * 只显示一套会把「模型有分歧」这个重要事实藏起来。
 */
export function BayesBody({ snapshot }: { snapshot: PanelSnapshotView }): ReactElement {
  const rows = snapshot.bayes
  // 省略/为 null 是「这一段不可得」，与「有样本但零嫌疑」是两件事。
  if (rows === null || rows === undefined) return <p className="rg-empty">{t('bayes.unavailable')}</p>
  if (rows.length === 0) return <p className="rg-empty">{t('bayes.empty')}</p>
  return (
    <>
      <p className="rg-hint">{t('bayes.hint')}</p>
      <ul className="rg-bayes-list">
        {rows.map((row) => (
          <li key={row.bundle} className="rg-bayes-row">
            <strong className="rg-evidence-bundle">{row.bundle}</strong>
            {/* 样本稀疏 ⇒ 显示「不可判定」，绝不画一个 0 冒充分数。 */}
            {row.defined && row.value !== null ? (
              <>
                <span className="rg-evidence-risk">
                  {t('bayes.posterior')} {numText(row.value.mean, 3)}
                </span>
                <span className="rg-evidence-meta">
                  [{numText(row.value.lower95, 3)}, {numText(row.value.upper95, 3)}]
                </span>
                <span className="rg-evidence-meta">
                  n={numText(row.value.samples, 0)}（命中 {numText(row.value.hits, 0)} / 未命中 {numText(row.value.misses, 0)}）
                </span>
              </>
            ) : (
              <span className="rg-empty-inline">{row.reason !== '' ? row.reason : t('bayes.insufficient')}</span>
            )}
            {row.value !== null && (
              <span className="rg-evidence-meta">
                {t('bayes.score')} {numText(row.value.score, 3)}
              </span>
            )}
          </li>
        ))}
      </ul>
    </>
  )
}
