/**
 * 诊断卡：持久化文件损坏事实上屏（cycle-32 闭环）。
 *
 * 宿主存储层早已产出 corruptionReport（state/decision/snapshot/files），
 * 但旧面板快照只投影 state/decision，诊断卡也从未渲染 corrupt ⇒ snapshot.json
 * 损坏对用户不可见。此测试钉住：损坏事实被诊断行消费、旧宿主缺字段不假绿。
 */
import { diagnosticsRows } from '../../src/client/panel/panel-decisions.ts'
import type { PanelSnapshotView } from '../../src/client/panel/snapshot-view.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

function view(corrupt?: PanelSnapshotView['corrupt']): PanelSnapshotView {
  return {
    projectKey: 'partition-key-12345678',
    diagnostics: {
      pluginVersion: '0.21.0',
      hostVersion: '0.3.0',
      platform: 'linux',
      nodeVersion: '22.0.0',
      snapshotMs: 3,
      repositoryUrl: null,
      issuesUrl: null,
    },
    corrupt,
  } as unknown as PanelSnapshotView
}

console.log('\n[snapshot 损坏：诊断卡出现完整性行]')
{
  const rows = diagnosticsRows(
    view({ state: false, decision: false, snapshot: true, files: ['snapshot.json'] }),
  )
  const integrity = rows.find((row) => row.key === 'integrity')
  check('存在 integrity 行', integrity !== undefined, rows)
  check('文案包含具体损坏文件 snapshot.json', integrity?.value.includes('snapshot.json') === true, integrity?.value)
  check('无外链（本地诊断）', integrity?.href === null)
}

console.log('\n[多文件损坏：逐项列出]')
{
  const rows = diagnosticsRows(
    view({ state: true, decision: true, snapshot: true, files: ['state.json', 'decision.json', 'snapshot.json'] }),
  )
  const integrity = rows.find((row) => row.key === 'integrity')
  check(
    'state/decision/snapshot 都上屏',
    integrity?.value.includes('state.json') === true &&
      integrity?.value.includes('decision.json') === true &&
      integrity?.value.includes('snapshot.json') === true,
    integrity?.value,
  )
}

console.log('\n[无损坏 / 旧宿主：不显示假红也不显示假绿]')
{
  const clean = diagnosticsRows(view({ state: false, decision: false, snapshot: false, files: [] }))
  check('全部健康 ⇒ 不出现 integrity 行（不制造噪声）', !clean.some((row) => row.key === 'integrity'), clean)
  const legacy = diagnosticsRows(view({ state: false, decision: false } as PanelSnapshotView['corrupt']))
  check('旧宿主缺 snapshot 字段 ⇒ 不把未知当损坏', !legacy.some((row) => row.key === 'integrity' && row.value.includes('snapshot.json')), legacy)
  const legacyDamaged = diagnosticsRows(view({ state: true, decision: false } as PanelSnapshotView['corrupt']))
  check('旧宿主 state 损坏仍可见', legacyDamaged.some((row) => row.key === 'integrity' && row.value.includes('state.json')), legacyDamaged)
  const noCorrupt = diagnosticsRows(view(undefined))
  check('缺 corrupt 字段 ⇒ 不抛异常也不造假行', !noCorrupt.some((row) => row.key === 'integrity'), noCorrupt)
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)