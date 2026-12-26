/**
 * 稳定性评分的时间衰减窗口（cycle-32）。
 *
 * 旧缺陷：衰减只数历史数组末尾 6 条，迁移计数永不过期 ⇒ 恢复后累计 6 次迁移，
 * 评分永久停在 0.225（低于 alarm 0.3），「已稳定运行」无法从分数里读出来。
 * 新模型：只统计最近 10 分钟内的迁移，窗口内无迁移时衰减项回到 1（阶段权重）。
 */
import {
  STABILITY_RECENCY_WINDOW_MS,
  StageMachine,
} from '../../src/host/core/lifecycle.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

console.log('\n[迁移衰减：窗口内累计迁移仍会压低评分]')
{
  const machine = new StageMachine('idle')
  machine.transition('monitoring', 'boot')
  const t0 = Date.now()
  const one = machine.stabilityScore(t0)
  check('一次迁移后低于阶段权重', one < 1 && one > 0.5, one)
  check('round4(exp(-ln2/3)) = 0.7937', one === 0.7937, one)

  // 走完 6 次合法迁移并停在 monitoring：idle→monitoring→crashed→deciding→monitoring→idle→monitoring
  machine.transition('crashed', 'exit')
  machine.transition('deciding', 'plan')
  machine.transition('monitoring', 'retry')
  machine.transition('idle', 'reset')
  machine.transition('monitoring', 'boot-2')
  const six = machine.stabilityScore(Date.now())
  check('窗口内 6 次迁移 ⇒ 0.25（仍被判定为震荡）', six === 0.25, six)
}

console.log('\n[时间愈合：超过 10 分钟无新迁移，评分回到阶段权重]')
{
  const machine = new StageMachine('idle')
  machine.transition('monitoring', 'boot')
  const t0 = Date.now()
  const fresh = machine.stabilityScore(t0)
  const healed = machine.stabilityScore(t0 + STABILITY_RECENCY_WINDOW_MS + 1_000)
  check('刚迁移时被衰减', fresh < 1, fresh)
  check('窗口过后回到 monitoring 满权重 1', healed === 1, healed)
  check('同时刻重算结果稳定（不依赖真实时钟）', machine.stabilityScore(t0) === fresh)
}

console.log('\n[恢复阶段：累计迁移从长期告警回到正常]')
{
  const machine = new StageMachine('idle')
  machine.transition('monitoring', 'boot')
  machine.transition('crashed', 'exit')
  machine.transition('deciding', 'plan')
  machine.transition('stabilizing', 'restore')
  machine.transition('recovered', 'done')
  const t0 = Date.now()
  const fresh = machine.stabilityScore(t0)
  check('刚恢复阶段权重 0.9 被衰减到 0.3 以下（告警带，如实反映震荡）', fresh < 0.3, fresh)
  const healed = machine.stabilityScore(t0 + STABILITY_RECENCY_WINDOW_MS + 1_000)
  check('10 分钟无新迁移后回到 recovered 权重 0.9', healed === 0.9, healed)
  check(' healed 不再落 alarm 带（>= 0.6）', healed >= 0.6, healed)
}

console.log('\n[坏时间戳不污染评分]')
{
  const machine = new StageMachine('monitoring')
  // 直接改内部历史，模拟迁移记录 at 被写坏（正常路径不会产生，防御性验证）。
  ;(machine as unknown as { history: Array<{ from: string; to: string; reason: string; at: string }> }).history.push({
    from: 'idle',
    to: 'monitoring',
    reason: 'corrupt',
    at: 'not-a-date',
  })
  const score = machine.stabilityScore(Date.now())
  check('非法 at 不产生 NaN，评分有限', Number.isFinite(score), score)
  check('非法 at 不参与衰减 ⇒ 权重 1', score === 1, score)
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)