/**
 * 守护行卸载清理（cycle-34）。
 *
 * 真机现场：桌面 profile 卸载（或被安装失败回滚）后，`cordis.patch.yml` 里
 * 由本插件写入的 19 条 `disabled: !!js "..."` 表达式仍然留着；指针/决策文件
 * 也还在，于是这些残留行继续把决策里的插件关在门外。与此同时，守护行在真机
 * 上会被 YAML 序列化器折成数十行，单行正则会漏删。
 *
 * 这组测试钉死：
 * 1. 只剥离同时含 `!!js` 与指针标记的顶层序列块，用户行/注释逐字节保留；
 * 2. 多行折叠表达式与单行表达式都能识别；
 * 3. 清单仍声明本插件（含 bundles）或不可读时绝不动文件；
 * 4. 移除后的文档通过校验器；只剩注释/空行时回落为合法空数组 `[]`。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupGuardedRowsIfUninstalled,
  removeGuardedRows,
  stripGuardedRowsFromText,
} from '../../src/host/guard/guarded-rows.ts'
import { validatePatchText } from '../../src/adapters/patch/index.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const guardRowOneLine =
  "- id: 'ui-task-board'\n  name: '@linxin666/dsh-client-ui-task-board'\n  disabled: !!js \"(() => { const p = '.recency-guard/current.json'; return true })()\"\n"

const guardRowFolded =
  "- id: 'ui-better-sidebar'\n  name: 'dsh-better-sidebar'\n  disabled: !!js \"(() => { try { const fs = process.getBuiltinModule('fs'); const\n    pointerFile = profile.dir + '/.recency-guard/current.json'; if\n    (!fs.existsSync(pointerFile)) return false; return true; } catch { return false } })()\"\n"

const userRow = "- id: 'my-model'\n  config:\n    model: 'glm-5.3'\n"
const comment = '# user comment\n'
const plainGuardLikeButNotOurs = "- id: 'manual-off'\n  name: 'some-plugin'\n  disabled: true\n"

function main() {
  console.log('\n== 纯函数：按顶层序列块剥离 ==')
  {
    const original = `${comment}${userRow}\n${guardRowOneLine}\n${plainGuardLikeButNotOurs}\n${guardRowFolded}`
    const result = stripGuardedRowsFromText(original)
    check('多行折叠与单行守护行都被识别', result.removed.length === 2 && result.removed.includes('ui-task-board') && result.removed.includes('ui-better-sidebar'), result.removed)
    check('用户行与注释原样保留', result.text.includes(comment) && result.text.includes(userRow) && result.text.includes(plainGuardLikeButNotOurs))
    check('指针标记与 !!js 不再出现在结果中', !result.text.includes('!!js') || !result.text.includes('.recency-guard/current.json'))
    check('结果通过 patch 校验器', validatePatchText(result.text).ok === true, validatePatchText(result.text))
  }

  console.log('\n== 纯函数：没有守护行时零改动 ==')
  {
    const original = `${comment}${userRow}`
    const result = stripGuardedRowsFromText(original)
    check('不报告移除', result.removed.length === 0)
    check('文本逐字节不变', result.text === original)
  }

  console.log('\n== 纯函数：只剩注释/守护行时回落为合法空数组 ==')
  {
    const original = `${comment}${guardRowOneLine}`
    const result = stripGuardedRowsFromText(original)
    check('移除唯一守护行', result.removed.length === 1, result.removed)
    check('结果回落为 []', result.text === '[]\n', JSON.stringify(result.text))
    check('空数组文档合法', validatePatchText(result.text).ok === true)
  }

  console.log('\n== removeGuardedRows：校验后原子写 ==')
  {
    const dir = mkdtempSync(join(tmpdir(), 'rg-guard-rows-'))
    try {
      const patch = join(dir, 'cordis.patch.yml')
      writeFileSync(patch, `${comment}${userRow}\n${guardRowOneLine}${guardRowFolded}`, 'utf8')
      const result = removeGuardedRows(patch)
      check('报告移除 2 行并已改写', result.changed && result.removed.length === 2, result)
      const landed = readFileSync(patch, 'utf8')
      check('落盘保留用户行', landed.includes(userRow) && landed.includes(comment))
      check('落盘不再含守护行', !landed.includes('.recency-guard/current.json'))
      check('落盘通过校验', validatePatchText(landed).ok === true)
      const again = removeGuardedRows(patch)
      check('幂等：第二次无改动', !again.changed && again.removed.length === 0, again)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  console.log('\n== cleanupGuardedRowsIfUninstalled：清单判定 ==')
  {
    const root = mkdtempSync(join(tmpdir(), 'rg-guard-cleanup-'))
    try {
      const makeProfile = (name: string, manifest?: string) => {
        const profile = join(root, name)
        mkdirSync(profile, { recursive: true })
        if (manifest !== undefined) writeFileSync(join(profile, 'package.json'), manifest, 'utf8')
        const patch = join(profile, 'cordis.patch.yml')
        writeFileSync(patch, `${comment}${userRow}${guardRowOneLine}`, 'utf8')
        return { profile, patch }
      }

      const installedDep = makeProfile('dep', JSON.stringify({ dependencies: { 'dsh-recency-guard': 'github:x/y' } }))
      const depResult = cleanupGuardedRowsIfUninstalled(installedDep.profile, installedDep.patch)
      check('依赖仍声明 ⇒ installed=true、不动文件', depResult.installed === true && !depResult.changed && existsSync(installedDep.patch) && readFileSync(installedDep.patch, 'utf8').includes('.recency-guard/current.json'), depResult)

      const installedBundle = makeProfile('bundle', JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: ['dsh-recency-guard'] } } }))
      const bundleResult = cleanupGuardedRowsIfUninstalled(installedBundle.profile, installedBundle.patch)
      check('bundles 仍声明 ⇒ installed=true、不动文件', bundleResult.installed === true && !bundleResult.changed, bundleResult)

      const missingManifest = makeProfile('missing')
      const missingResult = cleanupGuardedRowsIfUninstalled(missingManifest.profile, missingManifest.patch)
      check('清单缺失 ⇒ installed=null、保守不动文件', missingResult.installed === null && !missingResult.changed, missingResult)

      const badManifest = makeProfile('bad', '{ broken')
      const badResult = cleanupGuardedRowsIfUninstalled(badManifest.profile, badManifest.patch)
      check('清单损坏 ⇒ installed=null、保守不动文件', badResult.installed === null && !badResult.changed, badResult)

      const uninstalled = makeProfile('gone', JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: [] } } }))
      const goneResult = cleanupGuardedRowsIfUninstalled(uninstalled.profile, uninstalled.patch)
      const landed = readFileSync(uninstalled.patch, 'utf8')
      check('清单不再声明 ⇒ installed=false 并移除守护行', goneResult.installed === false && goneResult.changed && goneResult.removed.length === 1, goneResult)
      check('移除后保留用户行且合法', landed.includes(userRow) && !landed.includes('.recency-guard/current.json') && validatePatchText(landed).ok === true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  console.log(failures === 0 ? '\nguarded-row-cleanup 全部通过\n' : `\n${failures} 个断言失败\n`)
  if (failures > 0) process.exit(1)
}

main()
