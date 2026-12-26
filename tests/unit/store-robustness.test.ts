/**
 * 存储健壮性（cycle-32）：
 * 1. journal 半行（崩溃写一半无换行）后继续追加时，新事件必须另起一行、不能被粘坏；
 * 2. 本地包运行指纹递归扫描 dist/lib 子目录，嵌套 chunk 同版本改动可检出。
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/host/data/store.ts'
import { bundleRuntimeStampsSync } from '../../src/host/data/bundle-identity.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const root = mkdtempSync(join(tmpdir(), 'rg-store-robust-'))
try {
  console.log('\n[同步追加：半行损坏后新事件另起一行]')
  {
    const store = new Store(root, 'torn-sync')
    mkdirSync(store.partitionPath, { recursive: true })
    const journal = join(store.partitionPath, 'journal.jsonl')
    const valid = JSON.stringify({ kind: 'note', detail: 'before', t: '2026-01-01T00:00:00.000Z' })
    writeFileSync(journal, `${valid}\n{"kind":"note","detail":"torn`, 'utf8')

    store.appendSync({ kind: 'note', detail: 'after-torn' })
    const raw = readFileSync(journal, 'utf8')
    check('损坏前缀保留（不删除证据）', raw.includes('{"kind":"note","detail":"torn'))
    check('新事件前有换行分隔', raw.includes('\n{"kind":"note","detail":"after-torn"'))
    const rows = store.readJournalSync(20)
    check('新事件可被解析读出', rows.some((r) => r.detail === 'after-torn'), rows)
    check('原合法行仍可读', rows.some((r) => r.detail === 'before'), rows)
    check('坏行计数 = 1（只剩半行本身）', store.journalMalformed === 1, store.journalMalformed)
  }

  console.log('\n[异步追加：同样自愈半行尾部]')
  {
    const store = new Store(root, 'torn-async')
    mkdirSync(store.partitionPath, { recursive: true })
    const journal = join(store.partitionPath, 'journal.jsonl')
    writeFileSync(journal, '{"kind":"note","detail":"half', 'utf8')
    await store.append({ kind: 'note', detail: 'after-async-torn' })
    const raw = readFileSync(journal, 'utf8')
    check('异步追加前补了换行', raw.startsWith('{"kind":"note","detail":"half\n{"kind":"note"'), raw.slice(0, 80))
    const rows = await store.readJournal(20)
    check('异步新事件可解析', rows.some((r) => r.detail === 'after-async-torn'), rows)
    check('坏行计数 = 1', store.journalMalformed === 1, store.journalMalformed)
  }

  console.log('\n[正常结尾不额外插入空行（避免制造坏行/噪声）]')
  {
    const store = new Store(root, 'clean-tail')
    store.appendSync({ kind: 'note', detail: 'one' })
    store.appendSync({ kind: 'note', detail: 'two' })
    store.readJournalSync(20)
    const raw = readFileSync(join(store.partitionPath, 'journal.jsonl'), 'utf8')
    check('两条记录恰好两行、无空行', raw.trimEnd().split('\n').length === 2 && !raw.includes('\n\n'), raw)
    check('无坏行', store.journalMalformed === 0, store.journalMalformed)
  }

  console.log('\n[运行指纹：dist 嵌套 chunk 改动可检出，非 JS 产物忽略]')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-stamp-nested-'))
    try {
      const pkgDir = join(profile, 'node_modules', 'local-plugin')
      mkdirSync(join(pkgDir, 'dist', 'chunks'), { recursive: true })
      writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'local-plugin': 'link:../local' } }), 'utf8')
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'local-plugin', version: '1.0.0' }), 'utf8')
      writeFileSync(join(pkgDir, 'dist', 'index.js'), 'export const entry = 1\n', 'utf8')
      const chunk = join(pkgDir, 'dist', 'chunks', 'lazy.js')
      writeFileSync(chunk, 'export const lazy = 1\n', 'utf8')

      const versions = { 'local-plugin': '1.0.0' }
      const first = bundleRuntimeStampsSync(profile, versions)['local-plugin']
      check('首轮指纹已包含嵌套 chunk 文件计数（entry+chunk+manifest=3）', first?.endsWith(':3') === true, first)

      writeFileSync(join(pkgDir, 'dist', 'chunks', 'lazy.js.map'), '{"version":3}', 'utf8')
      const afterMap = bundleRuntimeStampsSync(profile, versions)['local-plugin']
      check('.js.map 不改变指纹（非运行产物）', afterMap === first, { first, afterMap })

      writeFileSync(chunk, 'export const lazy = "changed-and-longer"\n', 'utf8')
      const changed = bundleRuntimeStampsSync(profile, versions)['local-plugin']
      check('只改嵌套 chunk（entry 未动）⇒ 指纹变化', changed !== afterMap, { afterMap, changed })
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)