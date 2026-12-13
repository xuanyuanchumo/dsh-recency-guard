/**
 * 版本快照的读坏与原子写（v0.20.1）。
 *
 * 旧行为：`snapshot.json` 读坏 ⇒ 静默返回 `{}` ⇒ 下一次 diff 把所有已装
 * bundle 当成「新安装」写进 journal，污染 recency 排名（安装事件是排名的
 * 权威数据源）。新行为：保留 `.corrupt` 现场 + 写 degraded note + 跳过
 * 本轮 diff，只重建基线。
 *
 * 同步写从 `writeFileSync` 改为 `writeFileAtomicSync`：崩溃中断不会留下
 * 半份 JSON（这是上面那条读坏路径的上游来源）。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, bundleVersionsSync } from '../../src/host/data/store.ts'
import { RecencyFacts } from '../../src/host/guard/recency-facts.ts'

/** 暴露 protected 的 recordChanges，只用于这条单测。 */
class ProbeFacts extends RecencyFacts {
  runChanges(): Promise<void> {
    return this.recordChanges()
  }
}

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const root = mkdtempSync(join(tmpdir(), 'rg-snapshot-corrupt-'))
try {
  console.log('\n== 读坏快照：保留现场 + 留痕 + 安全空基线 ==')
  {
    const store = new Store(root, 'part-a')
    const snapshotPath = join(store.partitionPath, 'snapshot.json')
    mkdirSync(store.partitionPath, { recursive: true })
    writeFileSync(snapshotPath, '{ "dsh-ops": "1.0.0", ', 'utf8')
    const before = readFileSync(snapshotPath, 'utf8')

    const snapshot = store.readSnapshotSync()
    check('corrupt snapshot degrades to empty baseline', Object.keys(snapshot).length === 0, snapshot)
    check('the original file is untouched', readFileSync(snapshotPath, 'utf8') === before)
    check('a .corrupt copy preserves the scene', readFileSync(`${snapshotPath}.corrupt`, 'utf8') === before)
    check('corruptionReport exposes the snapshot', store.corruptionReport().snapshot === true, store.corruptionReport())

    const notes = store.readJournalSync(20).filter((e) => e.degraded === true)
    check('exactly one degraded note is written', notes.length === 1, notes)
    check(
      'the note names snapshot.json and invalid-json',
      typeof notes[0]?.detail === 'string' && notes[0].detail.includes('snapshot.json') && notes[0].detail.includes('invalid-json'),
      notes[0]?.detail,
    )

    // 重复读不刷屏（面板每 5 秒读一次）。
    store.readSnapshotSync()
    store.readSnapshotSync()
    check('repeated reads do not duplicate the note', store.readJournalSync(20).filter((e) => e.degraded === true).length === 1)
  }

  console.log('\n== 合法 JSON 但形状不对（数组/标量）同样按损坏处理 ==')
  {
    const store = new Store(root, 'part-a2')
    const snapshotPath = join(store.partitionPath, 'snapshot.json')
    mkdirSync(store.partitionPath, { recursive: true })
    writeFileSync(snapshotPath, '[]', 'utf8')
    const snapshot = store.readSnapshotSync()
    check('array snapshot is not accepted as a version map', Object.keys(snapshot).length === 0, snapshot)
    check('shape corruption is reported', store.corruptionReport().snapshot === true)
    const notes = store.readJournalSync(20).filter((e) => e.degraded === true)
    check('shape corruption note names invalid-shape', notes.some((e) => typeof e.detail === 'string' && e.detail.includes('invalid-shape')), notes)
  }

  console.log('\n== 重建基线：原子写后读回一致 ==')
  {
    const store = new Store(root, 'part-b')
    const snapshotPath = join(store.partitionPath, 'snapshot.json')
    mkdirSync(store.partitionPath, { recursive: true })
    writeFileSync(snapshotPath, 'not-json', 'utf8')
    check('corrupt snapshot reads as empty', Object.keys(store.readSnapshotSync()).length === 0)
    check('corrupt before rebuild', store.corruptionReport().snapshot === true)

    const rebuilt = { 'dsh-ops': '2.0.0', 'sage-mem': '1.2.3' }
    store.writeSnapshotSync(rebuilt)
    const parsed = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, string>
    check('atomic write lands complete JSON', JSON.stringify(parsed) === JSON.stringify(rebuilt), parsed)
    check('readSnapshotSync reads it back', JSON.stringify(store.readSnapshotSync()) === JSON.stringify(rebuilt))
  }
  console.log('\n== 变更检测：服务失败不制造空世界，两个检测不并发 ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-record-changes-'))
    try {
      const store = new Store(profile, 'part-c')
      store.writeSnapshotSync({ a: '1.0.0' })
      const config = {
        enabled: true,
        includeExperimental: true,
        maxAutoDisable: 2,
        autoRestore: true,
        confirmRounds: 2,
        versionedBackups: false,
        backupRetain: 5,
      }
      const make = (listBundles: () => Promise<unknown[]>) =>
        new ProbeFacts(
          { logger: { warn: () => {} } } as never,
          store,
          {
            listBundles,
            listPlugins: async () => [],
            setBundleEnabled: async () => ({}),
            setPluginEnabled: async () => ({}),
          } as never,
          undefined,
          config,
          profile,
          join(profile, 'cordis.patch.yml'),
          'sandbox',
          'part-c',
          profile,
        )

      const failed = make(async () => {
        throw new Error('plugin manager unavailable')
      })
      await failed.runChanges()
      check('listBundles 失败不覆盖已有快照基线', JSON.stringify(store.readSnapshotSync()) === JSON.stringify({ a: '1.0.0' }), store.readSnapshotSync())
      check('失败只记 degraded note，不伪造 remove', store.readJournalSync(20).filter((e) => e.kind === 'remove').length === 0)

      const empty = make(async () => [])
      await empty.runChanges()
      check('非空基线遇到空 bundle 集不把它当全量卸载', JSON.stringify(store.readSnapshotSync()) === JSON.stringify({ a: '1.0.0' }), store.readSnapshotSync())

      let active = 0
      let maxActive = 0
      let calls = 0
      const serialized = make(async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 30))
        active -= 1
        return [{ name: 'a', version: '1.0.0', installed: true }]
      })
      await Promise.all([serialized.runChanges(), serialized.runChanges()])
      check('两次并发 recordChanges 被串行化（最大并发 1）', maxActive === 1, { maxActive })
      check('两次调用都完整执行（不是丢一次）', calls === 2, { calls })

      // 读坏 → 重建基线后，**下一轮必须恢复 diff**。旧实现 corruptionReport
      // 永久为 true，长驻会话此后所有安装/更新都被跳过。
      writeFileSync(join(store.partitionPath, 'snapshot.json'), 'not-json', 'utf8')
      const recovered = make(async () => [{ name: 'a', version: '1.0.0', installed: true }])
      await recovered.runChanges()
      check('corrupt snapshot is rebuilt and marked recovered', store.corruptionReport().snapshot === false, store.corruptionReport())
      const nextWorld = make(async () => [
        { name: 'a', version: '1.0.0', installed: true },
        { name: 'b', version: '2.0.0', installed: true },
      ])
      await nextWorld.runChanges()
      check(
        'the next pass detects new installs again (diff not permanently disabled)',
        store.readJournalSync(30).some((e) => e.kind === 'install' && e.bundle === 'b'),
        store.readJournalSync(30).map((e) => `${e.kind}:${e.bundle ?? ''}`),
      )
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }
  console.log('\n== 同版本本地 link 包：运行指纹变化记一条 update ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-runtime-stamp-'))
    try {
      const pkgDir = join(profile, 'node_modules', 'local-plugin')
      mkdirSync(join(pkgDir, 'dist'), { recursive: true })
      writeFileSync(
        join(profile, 'package.json'),
        JSON.stringify({ name: 'profile', dependencies: { 'local-plugin': 'link:../local-plugin' } }),
        'utf8',
      )
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'local-plugin', version: '1.0.0' }), 'utf8')
      const entry = join(pkgDir, 'dist', 'index.js')
      writeFileSync(entry, 'export const version = 1\n', 'utf8')

      const store = new Store(profile, 'part-d')
      store.writeSnapshotSync({ 'local-plugin': '1.0.0' })
      const config = {
        enabled: true,
        includeExperimental: true,
        maxAutoDisable: 2,
        autoRestore: true,
        confirmRounds: 2,
        versionedBackups: false,
        backupRetain: 5,
      }
      const probe = new ProbeFacts(
        { logger: { warn: () => {} } } as never,
        store,
        {
          listBundles: async () => [{ name: 'local-plugin', version: '1.0.0', installed: true }],
          listPlugins: async () => [],
          setBundleEnabled: async () => ({}),
          setPluginEnabled: async () => ({}),
        } as never,
        undefined,
        config,
        profile,
        join(profile, 'cordis.patch.yml'),
        'sandbox',
        'part-d',
        profile,
      )

      await probe.runChanges()
      check('first observation seeds the stamp without an event', store.readJournalSync(20).filter((e) => e.kind === 'update').length === 0)

      writeFileSync(entry, 'export const version = 2\n', 'utf8')
      await probe.runChanges()
      const updates = store.readJournalSync(20).filter((e) => e.kind === 'update')
      check('same version + changed dist writes one update', updates.length === 1, updates)
      check('the update is labelled runtime-stamp', updates[0]?.evidence === 'runtime-stamp', updates[0])

      await probe.runChanges()
      check('no duplicate stamp event on the next pass', store.readJournalSync(20).filter((e) => e.kind === 'update').length === 1)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log('\n== 依赖名越界：不读 node_modules 之外 ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-dep-escape-'))
    try {
      mkdirSync(join(profile, 'node_modules'), { recursive: true })
      writeFileSync(
        join(profile, 'package.json'),
        JSON.stringify({ name: 'profile', dependencies: { '../escape': '1.0.0' } }),
        'utf8',
      )
      mkdirSync(join(profile, 'escape'), { recursive: true })
      writeFileSync(join(profile, 'escape', 'package.json'), JSON.stringify({ version: '9.9.9' }), 'utf8')
      const versions = bundleVersionsSync(profile)
      check('traversal dependency name is not resolved outside node_modules', Object.keys(versions).length === 0, versions)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`\n${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\nALL PASS')
