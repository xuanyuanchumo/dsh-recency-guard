/**
 * 安装形态与桌面端热更新提示（cycle-33）。
 *
 * GitHub 源码安装经过 prepare 构建后，pnpm 只把 `files` 白名单（含 dist、不含 src）
 * 打包进安装目录；npm tarball 同形态。面板/status 必须能区分：
 * - workspace（有 src）：本地 link/file 开发副本，可 build 后 reload；
 * - packaged（只有 dist）：安装副本，reload 不能拉新版本，升级要重新安装并由 HMR 热替换；
 * - unknown（缺产物）：不可判定，不伪造。
 */
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeBuildFreshness } from '../../src/host/core/build-freshness.ts'
import {
  installModeOf,
  reloadSelf,
  reloadSummary,
  resetRunningRevisionForTest,
} from '../../src/host/core/reload-self.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const hmrCtx = { get: (key: string) => (key === 'hmr' ? { runExclusive: () => {}, reconcileProfile: () => {} } : undefined) }

function makeRoot(base: string, mode: 'workspace' | 'packaged' | 'missing-dist'): string {
  const root = join(base, `root-${mode}`)
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-recency-guard', version: '0.21.0' }), 'utf8')
  writeFileSync(join(root, 'dist', 'index.js'), 'export const host = 1', 'utf8')
  writeFileSync(join(root, 'dist', 'client.js'), 'window.__ModuleLoader__ = { load() {} }', 'utf8')
  const past = new Date(Date.now() - 120_000)
  const now = new Date(Date.now() - 60_000)
  utimesSync(join(root, 'dist', 'index.js'), now, now)
  utimesSync(join(root, 'dist', 'client.js'), now, now)
  if (mode === 'workspace') {
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'index.ts'), 'export const host = 1', 'utf8')
    utimesSync(join(root, 'src', 'index.ts'), past, past)
  }
  if (mode === 'missing-dist') rmSync(join(root, 'dist', 'client.js'))
  return root
}

async function main() {
  const base = mkdtempSync(join(tmpdir(), 'rg-install-mode-'))
  resetRunningRevisionForTest()
  try {
    console.log('\n== 安装形态判定 ==')
    const workspace = makeRoot(base, 'workspace')
    const packaged = makeRoot(base, 'packaged')
    const missing = makeRoot(base, 'missing-dist')
    const wsFresh = computeBuildFreshness(workspace)
    const pkgFresh = computeBuildFreshness(packaged)
    const badFresh = computeBuildFreshness(missing)
    check('workspace：源码可比、stale=false', wsFresh.stale === false && wsFresh.newestSourceAt !== null, wsFresh)
    check('packaged：无源码 ⇒ stale=null 而非假绿', pkgFresh.stale === null && pkgFresh.newestSourceAt === null && pkgFresh.revision !== null, pkgFresh)
    check('missing-dist：缺产物 ⇒ revision=null', badFresh.revision === null, badFresh)
    check('installModeOf(workspace)=workspace', installModeOf(wsFresh) === 'workspace', installModeOf(wsFresh))
    check('installModeOf(packaged)=packaged', installModeOf(pkgFresh) === 'packaged', installModeOf(pkgFresh))
    check('installModeOf(missing)=unknown', installModeOf(badFresh) === 'unknown', installModeOf(badFresh))

    console.log('\n== reloadSummary 投影安装形态 ==')
    const dir = join(base, 'state')
    mkdirSync(dir, { recursive: true })
    const pkgSummary = reloadSummary(dir, packaged)
    const wsSummary = reloadSummary(dir, workspace)
    check('packaged 摘要 installMode=packaged', pkgSummary.installMode === 'packaged', pkgSummary.installMode)
    check('workspace 摘要 installMode=workspace', wsSummary.installMode === 'workspace', wsSummary.installMode)

    console.log('\n== packaged 副本的 reload 拒绝文案给出热更新路径 ==')
    const refused = reloadSelf(hmrCtx, {
      dir,
      pluginRoot: packaged,
      reason: '已最新',
      actor: 'test',
      observedRevision: pkgSummary.revision,
    })
    check('已最新 ⇒ refused', refused.action === 'refused', refused.action)
    check('保留「无需重载」原判据文案', refused.reason.includes('无需重载'), refused.reason)
    check('packaged 提示重新安装 / HMR 热替换', refused.reason.includes('打包安装副本') && refused.reason.includes('重新安装') && refused.reason.includes('HMR'), refused.reason)

    const wsRefused = reloadSelf(hmrCtx, {
      dir,
      pluginRoot: workspace,
      reason: '已最新',
      actor: 'test',
      observedRevision: wsSummary.revision,
    })
    check('workspace 已最新仍是原拒绝文案（不误报 packaged）', wsRefused.action === 'refused' && !wsRefused.reason.includes('打包安装副本'), wsRefused.reason)
  } finally {
    resetRunningRevisionForTest()
    rmSync(base, { recursive: true, force: true })
  }
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`)
  if (failures > 0) process.exit(1)
}

void main()