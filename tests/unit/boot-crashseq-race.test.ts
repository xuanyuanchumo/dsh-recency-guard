/**
 * 启动期的 crashSeq 竞争（T14-08 真机缺陷修复的回归）。
 *
 * ## 症状（真实故障注入观测到的那一半）
 *
 * `missing-dep-required` 偶发失败，另一条症状是 `state.crashSeq=0`，
 * 而退出处理器明明已经写过 `crashSeq=1`。根因是 boot 末尾的「干净启动归零」
 * 无条件写 0：boot 是异步的，它的 `updateState` 可能在崩溃之后才拿到执行权
 * （进程退出时挂起的锁等待仍可能落地），于是把刚写下的崩溃计数抹掉。
 *
 * 后果不是「少记一次」，而是**崩溃循环失去升级依据**：每轮都被当成干净启动，
 * 永远停在「关 0 个」——正是本插件要防的那个场景。
 *
 * 修法：归零改成 CAS（只在与本轮启动时读到的一致时归零）。本文件钉住：
 * 1. 崩溃在 boot 期间落地 ⇒ 计数不被归零；
 * 2. 真正的干净启动（无新崩溃）⇒ 计数仍照常归零（不要为了修竞态把功能关掉）；
 * 3. cycle-28：级联刹车回滚后计数不被启动重写复活；
 * 4. cycle-28：已有隔离时异常终止仍必须升级（TD-40），不能永远 hold。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../../src/host/data/store.ts'
import { runBootOrchestration, type BootOrchestrationDeps } from '../../src/host/guard/boot-orchestration.ts'

/** 写一个哨兵文件（store 没有暴露这个写入口，测试直接按文件协议造现场）。 */
function writeStateSyncFixture(path: string, content: string): void {
  writeFileSync(path, content, 'utf8')
}

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

/** 造最小 orchestration 依赖（其余回调全是 no-op）。 */
function deps(store: Store, profileDir: string, overrides: Partial<BootOrchestrationDeps> = {}): BootOrchestrationDeps {
  return {
    store,
    profileDir,
    workspace: 'D:/ws',
    machine: { transition: () => true },
    warn: () => undefined,
    reconcilePrepared: () => undefined,
    recordChanges: async () => undefined,
    observeOfficialExperimental: async () => undefined,
    scheduleAutoRestore: () => undefined,
    applyAbnormalRecovery: async () => undefined,
    executeRollback: async () => undefined,
    ...overrides,
  }
}

async function main(): Promise<void> {
  console.log('\n== 崩溃在 boot 期间落地 ⇒ 计数不被归零 ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-boot-race-'))
    try {
      const store = new Store(profile, 'part-a')
      await store.init()
      // 干净起点：crashSeq=0、无哨兵、无残留 bootMarker。
      await store.writeState({ bootMarker: null, crashSeq: 0, autoDisabled: [], stabilized: false, restored: [] })
      const base = deps(store, profile)
      await runBootOrchestration({
        ...base,
        // 模拟「recordChanges 期间插件把宿主撞死」：退出处理器此刻写下了 crashSeq=1。
        recordChanges: async () => {
          await store.updateState((s) => ({ ...s, crashSeq: 1 }))
        },
      })
      const state = await store.readState()
      check('crashSeq written during boot survives the clean-boot reset', state.crashSeq === 1, state.crashSeq)
      check('boot marker is still cleared on this boot', state.bootMarker !== null, state.bootMarker)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log('\n== 真正的干净启动 ⇒ 计数照常归零 ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-boot-clean-'))
    try {
      const store = new Store(profile, 'part-a')
      await store.init()
      await store.writeState({ bootMarker: null, crashSeq: 2, autoDisabled: [], stabilized: false, restored: [] })
      const base = deps(store, profile)
      await runBootOrchestration({ ...base })
      const state = await store.readState()
      check('clean boot resets the counter to zero', state.crashSeq === 0, state.crashSeq)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log('\n== 有哨兵的恢复轮：计数保持（不清零） ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-boot-sentinel-'))
    try {
      const store = new Store(profile, 'part-a')
      await store.init()
      await store.writeState({ bootMarker: { startedAt: 't', pid: 999999 }, crashSeq: 1, autoDisabled: [{ name: 'suspect-x', disabledAt: 't', reason: 'auto-recency', crashSeq: 1 }], stabilized: false, restored: [] })
      mkdirSync(store.partitionPath, { recursive: true })
      writeStateSyncFixture(join(store.partitionPath, 'crashed'), JSON.stringify({ at: '2026-11-11T00:00:00.000Z', exitCode: 1, pid: 999999 }))
      const base = deps(store)
      await runBootOrchestration({ ...base, profileDir: profile })
      const state = await store.readState()
      check('recovery boot keeps crashSeq at 1', state.crashSeq === 1, state.crashSeq)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log('\n== 级联刹车回滚后：abnormalExitSeq 不被启动重写复活 ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-boot-rollback-seq-'))
    try {
      const store = new Store(profile, 'part-a')
      await store.init()
      // 现场：上一轮异常终止累计到刹车上限，回滚标记已置；
      // bootMarker 是那个已死进程的，当前启动必须判 abnormal。
      await store.writeState({
        bootMarker: { startedAt: '2026-12-01T00:00:00.000Z', pid: 999999 },
        crashSeq: 4,
        abnormalExitSeq: 4,
        rollbackArmed: true,
        rollbackPrime: 'c',
        autoDisabled: [
          { name: 'a', disabledAt: 't', reason: 'auto-recency', crashSeq: 3 },
          { name: 'b', disabledAt: 't', reason: 'auto-recency', crashSeq: 3 },
          { name: 'c', disabledAt: 't', reason: 'auto-recency', crashSeq: 4 },
        ],
        stabilized: false,
        restored: [],
      })
      let abnormalRecoveryCalls = 0
      const base = deps(store, profile, {
        executeRollback: async () => {
          // 模拟真实 rollbackToPreCrash：只保留头号，并把两条计数都清零。
          await store.updateState((s) => ({
            ...s,
            autoDisabled: s.autoDisabled.filter((d) => d.name === 'c'),
            rollbackArmed: undefined,
            rollbackPrime: undefined,
            crashSeq: 0,
            abnormalExitSeq: 0,
          }))
        },
        applyAbnormalRecovery: async () => {
          abnormalRecoveryCalls += 1
        },
      })
      await runBootOrchestration({ ...base })
      const state = await store.readState()
      check('回滚后的 abnormalExitSeq 保持清零（不被 abnormalSeqNext=5 写回）', state.abnormalExitSeq === 0, state.abnormalExitSeq)
      check('回滚后的 crashSeq 保持清零', state.crashSeq === 0, state.crashSeq)
      check('回滚那一轮不再调用 applyAbnormalRecovery（否则会重新关插件）', abnormalRecoveryCalls === 0, abnormalRecoveryCalls)
      check('回滚后只保留头号嫌疑关闭', state.autoDisabled.length === 1 && state.autoDisabled[0].name === 'c', state.autoDisabled)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log('\n== 已有隔离的异常终止：仍要升级，不能永远 hold ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-boot-abnormal-escalate-'))
    try {
      const store = new Store(profile, 'part-a')
      await store.init()
      // 现场：上一轮已自动关了 a，随后仍异常终止；本轮 abnormalSeq 从 2→3。
      // 旧分支先命中 recovering，会把 applyAbnormalRecovery 永久跳过：
      // abnormalExitSeq 只涨不升级，到刹车阈值也不置 rollbackArmed。
      await store.writeState({
        bootMarker: { startedAt: '2026-12-01T00:00:00.000Z', pid: 999999 },
        crashSeq: 0,
        abnormalExitSeq: 2,
        autoDisabled: [{ name: 'a', disabledAt: 't', reason: 'auto-recency', crashSeq: 2 }],
        stabilized: false,
        restored: [],
      })
      let abnormalSeqArg = -1
      let autoRestoreCalls = 0
      await runBootOrchestration(
        deps(store, profile, {
          applyAbnormalRecovery: async (next) => {
            abnormalSeqArg = next
          },
          scheduleAutoRestore: () => {
            autoRestoreCalls += 1
          },
        }),
      )
      check('已有隔离时异常终止仍调用升级（nextSeq=3）', abnormalSeqArg === 3, abnormalSeqArg)
      check('异常终止不触发自动恢复（隔离必须保留）', autoRestoreCalls === 0, autoRestoreCalls)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log('\n== 形状坏的哨兵：仍算崩溃现场，且对账后必须被消费 ==')
  {
    const profile = mkdtempSync(join(tmpdir(), 'rg-boot-malformed-sentinel-'))
    try {
      const store = new Store(profile, 'part-a')
      await store.init()
      await store.writeState({ bootMarker: null, crashSeq: 0, autoDisabled: [], stabilized: false, restored: [] })
      mkdirSync(store.partitionPath, { recursive: true })
      const sentinelFile = join(store.partitionPath, 'crashed')
      // 半截写：合法前缀 + 截断，readSentinel 解析失败返回 null。
      writeFileSync(sentinelFile, '{"exitCode":1,"at":"2026-12-13T00:00:00.000Z"', 'utf8')
      let transitioned = ''
      const base = deps(store, profile, {
        machine: {
          transition: (stage) => {
            transitioned = stage
            return true
          },
        },
      })
      await runBootOrchestration({ ...base })
      check('malformed sentinel is consumed after reconciliation', !existsSync(sentinelFile), existsSync(sentinelFile))
      check('malformed sentinel still routes the boot through crashed', transitioned === 'crashed', transitioned)
    } finally {
      rmSync(profile, { recursive: true, force: true })
    }
  }

  console.log(failures === 0 ? '\nALL PASS\n' : `\n${failures} FAILURES\n`)
}

main()
  .then(() => process.exit(failures === 0 ? 0 : 1))
  .catch((error) => {
    console.log('  FAIL  harness crashed', String(error))
    process.exit(1)
  })