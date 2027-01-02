/**
 * 面板卡片网格 —— 面板主体的全部「事实卡片」（按信息架构分组）。
 *
 * cycle-36 自 GuardPanel.tsx 拆出（原文件 870 行；卡片清单属于纯布局，
 * 与「取数 / 轮询 / 动作」的职责边界清晰）。所有状态仍由 GuardPanel 持有，
 * 本组件只负责按分组渲染卡片并把回调原样接线。
 */

import type { ReactElement } from 'react'
import { t } from '../i18n/i18n.ts'
import type { PanelAction } from '../api/api.ts'
import {
  BackupPolicyBody,
  BayesBody,
  CalibrationBody,
  CapabilityBody,
  Card,
  CooccurrenceBody,
  DecisionsBody,
  DecisionEvidenceBody,
  EventsBody,
  LifecycleBody,
  MetricsBody,
  PartitionsBody,
  PreventiveBody,
  RisksBody,
} from './PanelCards.tsx'
import { DataFlowBody, DiagnosticsBody, MarkovBody } from './InsightCards.tsx'
import type { PanelSnapshotView } from './snapshot-view.ts'
import type { GraphData } from '../../shared/graph-contract.ts'

export interface PanelCardGridProps {
  snapshot: PanelSnapshotView
  graph: GraphData | null
  selectedNodeId: string | null
  locateInGraph: (id: string | null) => void
  collapsed: ReadonlySet<string>
  toggleCollapse: (card: string) => void
  runAction: (action: PanelAction, payload?: Record<string, unknown>) => Promise<void>
  requestedKey: string | null
  selectPartition: (key: string | null) => void
}

export function PanelCardGrid({
  snapshot,
  graph,
  selectedNodeId,
  locateInGraph,
  collapsed,
  toggleCollapse,
  runAction,
  requestedKey,
  selectPartition,
}: PanelCardGridProps): ReactElement {
  return (
    <div className="rg-grid">
      <h2 className="rg-group-title">{t('groups.overview')}</h2>
      <Card
        id="lifecycle"
        title={t('sections.state')}
        hint={snapshot.stageLabel}
        collapsed={collapsed.has('lifecycle')}
        onToggle={() => toggleCollapse('lifecycle')}
      >
        <LifecycleBody snapshot={snapshot} />
      </Card>
      <Card
        id="metrics"
        title={t('sections.metrics')}
        collapsed={collapsed.has('metrics')}
        onToggle={() => toggleCollapse('metrics')}
      >
        <MetricsBody snapshot={snapshot} />
      </Card>
      <Card
        id="backup-policy"
        title={t('sections.backupPolicy')}
        hint={snapshot.backupPolicy.versionedBackups ? t('backupPolicy.on') : t('backupPolicy.off')}
        collapsed={collapsed.has('backup-policy')}
        onToggle={() => toggleCollapse('backup-policy')}
      >
        <BackupPolicyBody snapshot={snapshot} />
      </Card>
      <h2 className="rg-group-title">{t('groups.decisions')}</h2>
      <Card
        id="decisions"
        title={t('sections.decisions')}
        hint={t('decisions.count', { count: snapshot.autoDisabled.length })}
        collapsed={collapsed.has('decisions')}
        onToggle={() => toggleCollapse('decisions')}
      >
        <DecisionsBody snapshot={snapshot} />
      </Card>
      <Card
        id="decision-evidence"
        title={t('sections.decisionEvidence')}
        hint={
          snapshot.decisionSuspects == null
            ? t('metrics.undefined')
            : t('decisionEvidence.count', { count: snapshot.decisionSuspects.length })
        }
        collapsed={collapsed.has('decision-evidence')}
        onToggle={() => toggleCollapse('decision-evidence')}
      >
        <DecisionEvidenceBody snapshot={snapshot} />
      </Card>
      {/* v0.14 M1：误伤校准（07 §3.3 要求面板显示「本轮为何提高阈值」）。 */}
      <Card
        id="calibration"
        title={t('sections.calibration')}
        hint={
          snapshot.calibration == null
            ? t('metrics.undefined')
            : t('calibration.threshold') + ` ${snapshot.calibration.decision.required}`
        }
        collapsed={collapsed.has('calibration')}
        onToggle={() => toggleCollapse('calibration')}
      >
        <CalibrationBody snapshot={snapshot} />
      </Card>
      {/* v0.14 M2：贝叶斯并行读数（07 §2.3 要求两套并列，不替换默认）。 */}
      <Card
        id="bayes"
        title={t('sections.bayes')}
        hint={snapshot.bayes == null ? t('metrics.undefined') : t('bayes.score') + ` ${snapshot.bayes.length}`}
        collapsed={collapsed.has('bayes')}
        onToggle={() => toggleCollapse('bayes')}
      >
        <BayesBody snapshot={snapshot} />
      </Card>
      <Card
        id="cooccurrence"
        title={t('sections.cooccurrence')}
        hint={
          snapshot.cooccurrence == null
            ? t('metrics.undefined')
            : t('cooccurrence.count', { count: snapshot.cooccurrence.samples })
        }
        collapsed={collapsed.has('cooccurrence')}
        onToggle={() => toggleCollapse('cooccurrence')}
      >
        <CooccurrenceBody snapshot={snapshot} />
      </Card>
      <h2 className="rg-group-title">{t('groups.capabilities')}</h2>
      <Card
        id="capabilities"
        title={t('sections.capabilities')}
        hint={
          snapshot.capability == null
            ? t('metrics.undefined')
            : t('capabilities.hintCount', { count: snapshot.capability.total })
        }
        collapsed={collapsed.has('capabilities')}
        onToggle={() => toggleCollapse('capabilities')}
      >
        <CapabilityBody snapshot={snapshot} graph={graph} selectedId={selectedNodeId} onSelect={locateInGraph} />
      </Card>
      <h2 className="rg-group-title">{t('groups.observation')}</h2>
      <Card
        id="preventive"
        title={t('sections.preventive')}
        hint={t('preventive.hint')}
        collapsed={collapsed.has('preventive')}
        onToggle={() => toggleCollapse('preventive')}
      >
        <PreventiveBody snapshot={snapshot} />
      </Card>
      <Card
        id="risks"
        title={t('sections.risks')}
        hint={t('risks.count', { count: snapshot.risks.length })}
        collapsed={collapsed.has('risks')}
        onToggle={() => toggleCollapse('risks')}
      >
        <RisksBody snapshot={snapshot} onReenable={(bundle) => void runAction('reenable', { bundle })} />
      </Card>
      <Card
        id="partitions"
        title={t('sections.partitions')}
        hint={t('partitions.count', { count: snapshot.partitions.length })}
        collapsed={collapsed.has('partitions')}
        onToggle={() => toggleCollapse('partitions')}
      >
        <PartitionsBody
          snapshot={snapshot}
          selectedKey={requestedKey ?? snapshot.projectKey}
          onSelect={(key) => selectPartition(key === snapshot.projectKey ? null : key)}
        />
      </Card>
      <Card
        id="events"
        title={t('events.title')}
        hint={t('events.count', { count: snapshot.recentEvents.length })}
        collapsed={collapsed.has('events')}
        onToggle={() => toggleCollapse('events')}
      >
        <EventsBody events={snapshot.recentEvents} />
      </Card>
      <Card
        id="markov"
        title={t('sections.markov')}
        hint={t('markov.hint')}
        collapsed={collapsed.has('markov')}
        onToggle={() => toggleCollapse('markov')}
      >
        <MarkovBody snapshot={snapshot} />
      </Card>
      <Card
        id="dataflow"
        title={t('sections.dataflow')}
        hint={t('dataflow.hint')}
        collapsed={collapsed.has('dataflow')}
        onToggle={() => toggleCollapse('dataflow')}
      >
        <DataFlowBody snapshot={snapshot} />
      </Card>
      <h2 className="rg-group-title">{t('groups.diagnostics')}</h2>
      <Card
        id="diagnostics"
        title={t('sections.diagnostics')}
        hint={t('diagnostics.hint')}
        collapsed={collapsed.has('diagnostics')}
        onToggle={() => toggleCollapse('diagnostics')}
      >
        <DiagnosticsBody snapshot={snapshot} />
      </Card>
    </div>
  )
}
