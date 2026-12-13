/**
 * `deriveObservations` 归因单测（v0.20.1）。
 *
 * 真机缺陷：启动时先写 `dsh 启动 pid=N`，再补写「上次运行以退出码 N 结束」。
 * 旧实现按「当前最近一次启动」归因，把**新启动**标成崩溃，且同一次崩溃的
 * 两条记录被算成两次（间隔趋近 0），Weibull 形状与 confirmRounds 全被扭曲。
 * 这组测试锁死 pid / `at` / 「启动于 …」/ 事件前最近启动四级归因与去重。
 */

import { deriveObservations, deriveRiskInputs } from '../../src/host/observe/observations.ts'
import type { JournalRecord } from '../../src/host/data/store.ts'
import type { RecencyEntry } from '../../src/host/risk/recency.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const at = (seconds: number): string => new Date(Date.UTC(2026, 11, 1, 0, 0, seconds)).toISOString()
const note = (t: string, pid: number): JournalRecord => ({ kind: 'note', t, detail: `dsh 启动 pid=${pid}` })

console.log('\n== pid 精确归因：崩溃属于上一轮，不属于新启动 ==')
{
  const events: JournalRecord[] = [
    note(at(0), 100),
    // 退出处理器当场写：pid 指向被崩的那次启动。
    { kind: 'crash-detected', t: at(10), detail: '第 1 次崩溃（退出码 1）', exitCode: 1, pid: 100 },
    // 下一次启动：先写 note，再补写检测记录（旧实现就是在这里归错）。
    note(at(30), 200),
    {
      kind: 'crash-detected',
      t: at(31),
      detail: `上次运行以退出码 1 结束（启动于 ${at(0)}，约 10s 前）`,
      exitCode: 1,
      at: at(10),
      pid: 100,
    },
  ]
  const observations = deriveObservations(events)
  check('两次启动 = 两条观测', observations.length === 2, observations)
  check('第一条被标崩溃', observations[0]?.crashed === true, observations[0])
  check('第二条启动保持健康', observations[1]?.crashed === false, observations[1])
  check('崩溃时刻取可靠哨兵时间', observations[0]?.crashedAt === at(10) && observations[0]?.crashTimeReliable === true, observations[0])
  check('同一次崩溃的两条记录只记一次', observations.filter((o) => o.crashed).length === 1, observations)
  check('恢复耗时 = 下次启动 − 崩溃时刻', observations[0]?.recoveryMs === 20_000, observations[0]?.recoveryMs)
}

console.log('\n== PID 复用：崩溃归因到最近一次同 pid 启动 ==')
{
  const events: JournalRecord[] = [
    note(at(0), 42),
    note(at(100), 42),
    { kind: 'crash-detected', t: at(110), detail: '退出码 1', exitCode: 1, pid: 42 },
  ]
  const observations = deriveObservations(events)
  check('两条启动都在场', observations.length === 2, observations)
  check('旧 pid 启动不被误标', observations[0]?.crashed === false, observations[0])
  check('最近一次同 pid 启动被标崩溃', observations[1]?.crashed === true, observations[1])
}

console.log('\n== 异常终止（无退出码）：检测时刻不可信，不给恢复样本 ==')
{
  const events: JournalRecord[] = [
    note(at(0), 300),
    note(at(40), 400),
    {
      kind: 'crash-detected',
      t: at(41),
      detail: `上次运行未留下退出码（哨兵缺席；启动于 ${at(0)}，约 40s 前）`,
      exitCode: null,
      pid: 300,
      startedAt: at(0),
    },
  ]
  const observations = deriveObservations(events)
  check('归因到被崩的旧启动', observations[0]?.crashed === true && observations[1]?.crashed === false, observations)
  check('检测时刻标记为不可信', observations[0]?.crashTimeReliable === false, observations[0])
  check('不可信崩溃不给 recoveryMs', observations[0]?.recoveryMs === undefined, observations[0])
}

console.log('\n== 老 journal（无 pid）：按「启动于 …」而不是当前指针归因 ==')
{
  const events: JournalRecord[] = [
    note(at(0), 500),
    note(at(50), 600),
    {
      kind: 'crash-detected',
      t: at(51),
      detail: `上次运行未留下退出码（哨兵缺席；启动于 ${at(0)}，约 50s 前）`,
      exitCode: null,
    },
  ]
  const observations = deriveObservations(events)
  check('旧启动被标崩溃', observations[0]?.crashed === true, observations)
  check('新启动没有被误标', observations[1]?.crashed === false, observations[1])
}

console.log('\n== 下一轮又崩：本次不算「恢复到稳定态」 ==')
{
  const events: JournalRecord[] = [
    note(at(0), 700),
    { kind: 'crash-detected', t: at(5), detail: 'crash-1', exitCode: 1, pid: 700 },
    note(at(20), 800),
    { kind: 'crash-detected', t: at(25), detail: 'crash-2', exitCode: 1, pid: 800 },
  ]
  const observations = deriveObservations(events)
  check('两条观测都崩溃', observations.every((o) => o.crashed), observations)
  check('第一轮不给 recoveryMs', observations[0]?.recoveryMs === undefined, observations[0])
}

console.log('\n== 无对应启动的崩溃记录不凭空造观测 ==')
{
  const observations = deriveObservations([
    { kind: 'crash-detected', t: at(0), detail: 'orphan', exitCode: 1, pid: 999 },
  ])
  check('孤立崩溃记录被忽略', observations.length === 0, observations)
}

console.log('\n== 风险频率的分母是启动观测数，不是常数 1 ==')
{
  const events: JournalRecord[] = [
    note(at(0), 900),
    note(at(10), 901),
    note(at(20), 902),
    { kind: 'disable', bundle: 'dsh-x', t: at(21) },
  ]
  const ranked: RecencyEntry[] = [{ bundle: 'dsh-x', lastChangeAt: at(0), lastKind: 'install' }]
  const [input] = deriveRiskInputs(ranked, events)
  check('观测次数 = 3 条启动 note', input?.observations === 3, input)
  check('嫌疑次数 = 1 条 disable', input?.suspectHits === 1, input)
  check('无任何启动 note 时分母至少为 1（不除零）', deriveRiskInputs(ranked, [])[0]?.observations === 1)
}

if (failures > 0) {
  console.error(`\n${failures} FAILURE(S)`)
  process.exit(1)
}
console.log('\nALL PASS')
