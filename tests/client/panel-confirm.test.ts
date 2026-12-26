/**
 * 危险动作确认条（v0.20.2 · 原生 confirm 的 WebView 冻结回归）。
 *
 * ## 钉住的行为
 *
 * `window.confirm` 在 DSH 内置 WebView 里会挂起页面脚本：按钮点击的
 * Promise 永不返回，自动化探针也会 `DEADLINE_EXCEEDED`。危险动作
 * （reload / archive）必须使用面板内联确认条：
 *
 * 1. 源码不再出现 `window.confirm` / 裸 `confirm(`；
 * 2. 确认条有 `role="alertdialog"` 与明确的确认/取消出口；
 * 3. 取消只清状态，不触发动作。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const here = fileURLToPath(new URL('.', import.meta.url))
const panelSource = readFileSync(join(here, '..', '..', 'src/client/panel/GuardPanel.tsx'), 'utf8')
const zhLocale = JSON.parse(readFileSync(join(here, '..', '..', 'locale/zh.json'), 'utf8')) as {
  panel?: Record<string, string>
}
const enLocale = JSON.parse(readFileSync(join(here, '..', '..', 'locale/en.json'), 'utf8')) as {
  panel?: Record<string, string>
}

console.log('\n== 原生 confirm 不再出现 ==')
{
  check('没有 window.confirm', !panelSource.includes('window.confirm'), panelSource.includes('window.confirm'))
  check('没有裸 confirm(', !/(?<![\w.])confirm\s*\(/.test(panelSource), 'bare confirm(')
}

console.log('\n== 内联确认条 ==')
{
  check('确认条使用 alertdialog 语义', panelSource.includes('role="alertdialog"'))
  check('确认条有独立状态（pendingAction）', panelSource.includes('pendingAction'))
  check('确认按钮调用 runAction', /runAction\(pending\.action/.test(panelSource))
  check('取消只清状态', /setPendingAction\(null\)/.test(panelSource))
  check('reload 与 archive 都走确认条', panelSource.includes("action: 'reload'") && panelSource.includes("action: 'archive'"))
  check(
    'reload 确认条只在 packaged 安装形态显示热更新提示',
    panelSource.includes("pendingAction.action === 'reload' && snapshot?.reload?.installMode === 'packaged'") &&
      panelSource.includes("t('panel.reloadPackagedHint')"),
  )
  check(
    '热更新提示中英文文案齐备且区分重载 / 重新安装 / HMR',
    typeof zhLocale.panel?.reloadPackagedHint === 'string' &&
      zhLocale.panel.reloadPackagedHint.includes('重新安装') &&
      zhLocale.panel.reloadPackagedHint.includes('HMR') &&
      typeof enLocale.panel?.reloadPackagedHint === 'string' &&
      enLocale.panel.reloadPackagedHint.includes('reinstall') &&
      enLocale.panel.reloadPackagedHint.includes('HMR'),
  )
}

console.log(failures === 0 ? '\nALL PASS\n' : `\n${failures} FAILURES\n`)
process.exit(failures === 0 ? 0 : 1)
