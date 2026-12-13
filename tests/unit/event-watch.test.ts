/**
 * `watchPluginChanges` 的直接测试（v0.20.3 补，design §18.3 登记的空白）。
 *
 * 覆盖四件事：
 * 1. 事件面缺席 = 静默 no-op（不 throw、不调 onWatched）；
 * 2. 500ms 尾缘防抖：连发两次只跑一次 detect；
 * 3. dispose 清定时器，dispose 后事件不再触发 detect；
 * 4. dispose 幂等 + detect 失败走 onError（不产生未处理 rejection）。
 */
import { watchPluginChanges } from '../../src/host/guard/event-watch.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

console.log('\n== 事件面缺席：静默降级 ==')
{
  let watched = 0
  const dispose = watchPluginChanges({}, async () => {}, () => (watched += 1))
  check('没有 ctx.on ⇒ 返回 no-op disposer', typeof dispose === 'function')
  check('没有 ctx.on ⇒ 不报告已订阅', watched === 0, watched)
  dispose()
  dispose()
}

console.log('\n== ctx.on 抛错：仍返回 no-op，不拖垮调用方 ==')
{
  let watched = 0
  const dispose = watchPluginChanges(
    { on: () => { throw new Error('event surface unavailable') } },
    async () => {},
    () => (watched += 1),
  )
  check('订阅抛错 ⇒ 降级为 no-op', typeof dispose === 'function')
  check('订阅抛错 ⇒ 不报告已订阅', watched === 0, watched)
  dispose()
}

console.log('\n== 尾缘防抖：连发只跑一次 ==')
{
  let listener: (() => void) | undefined
  let watched = 0
  let detects = 0
  let disposerCalls = 0
  const ctx = {
    on(name: string, fn: () => void) {
      check('订阅名是 plugin-manager/changed', name === 'plugin-manager/changed', name)
      listener = fn
      return () => (disposerCalls += 1)
    },
  }
  const dispose = watchPluginChanges(ctx, async () => (detects += 1), () => (watched += 1))
  check('订阅成功 ⇒ 报告 onWatched', watched === 1, watched)
  listener?.()
  listener?.()
  await wait(650)
  check('两次事件在 500ms 窗口内 ⇒ detect 只跑一次', detects === 1, detects)
  check('timer 触发后 pending 复位（第三次事件立即起新窗口）', detects === 1)

  listener?.()
  await wait(650)
  check('窗口后的新事件 ⇒ 再跑一次', detects === 2, detects)

  dispose()
  check('dispose 调用底层 disposer 一次', disposerCalls === 1, disposerCalls)
  dispose()
  check('dispose 幂等：二次调用不再触达底层', disposerCalls === 1, disposerCalls)
  listener?.()
  await wait(650)
  check('dispose 后事件不再触发 detect', detects === 2, detects)
}

console.log('\n== dispose 清掉待执行定时器 ==')
{
  let listener: (() => void) | undefined
  let detects = 0
  const ctx = { on: (_name: string, fn: () => void) => { listener = fn; return () => {} } }
  const dispose = watchPluginChanges(ctx, async () => (detects += 1))
  listener?.()
  dispose()
  await wait(650)
  check('dispose 在 500ms 内 ⇒ 定时器已清除', detects === 0, detects)
}

console.log('\n== detect 失败：onError 收到可读原因，不产生未处理 rejection ==')
{
  let listener: (() => void) | undefined
  const errors: string[] = []
  const ctx = { on: (_name: string, fn: () => void) => { listener = fn; return () => {} } }
  const dispose = watchPluginChanges(
    ctx,
    async () => { throw new Error('scan failed') },
    undefined,
    (message) => errors.push(message),
  )
  listener?.()
  await wait(650)
  check('detect 抛错 ⇒ onError 恰好一次', errors.length === 1, errors)
  check('onError 文案包含原因', errors[0]?.includes('scan failed') === true, errors[0])
  dispose()
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`)
if (failures > 0) process.exit(1)
