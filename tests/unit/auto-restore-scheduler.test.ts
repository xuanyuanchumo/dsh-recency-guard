/**
 * 自动恢复调度器（cycle-32）—— 生命周期回归。
 *
 * 旧缺陷：`scheduleAutoRestore()` 直接 setTimeout(...).unref() 且丢弃句柄，
 * 面板重载/卸载发生在 1.5s 窗口内时，定时器仍会调用已 dispose 实例的 restore()。
 * 这里钉住：只挂一个、取消后不触发、dispose 后永不触发、异常走 onError 不逃逸。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AutoRestoreScheduler } from '../../src/host/guard/auto-restore-scheduler.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

console.log('\n[调度与幂等：一次只挂一个，触发后自动清句柄]')
{
  let runs = 0
  const scheduler = new AutoRestoreScheduler({
    delayMs: 12,
    run: async () => {
      runs += 1
    },
    onError: () => undefined,
  })
  check('首次 schedule 返回 true', scheduler.schedule() === true)
  check('pending 反映已挂起', scheduler.pending === true)
  check('重复 schedule 返回 false（不叠加定时器）', scheduler.schedule() === false)
  await sleep(45)
  check('定时器只触发一次 run', runs === 1, runs)
  check('触发后 pending 清零', scheduler.pending === false)
  check('一次性完成后可再次 schedule', scheduler.schedule() === true && scheduler.pending === true)
  scheduler.dispose()
}

console.log('\n[生命周期：dispose 取消待触发定时器且永久关闸]')
{
  let runs = 0
  const scheduler = new AutoRestoreScheduler({
    delayMs: 15,
    run: async () => {
      runs += 1
    },
    onError: () => undefined,
  })
  scheduler.schedule()
  scheduler.dispose()
  check('dispose 立即清 pending', scheduler.pending === false)
  check('dispose 后 schedule 被拒绝', scheduler.schedule() === false)
  await sleep(45)
  check('dispose 后定时器不触发 run（旧实现在此会写状态）', runs === 0, runs)
}

console.log('\n[cancel：只取消本次，保留可再用]')
{
  let runs = 0
  const scheduler = new AutoRestoreScheduler({
    delayMs: 15,
    run: async () => {
      runs += 1
    },
    onError: () => undefined,
  })
  scheduler.schedule()
  scheduler.cancel()
  await sleep(35)
  check('cancel 后不触发', runs === 0, runs)
  check('cancel 后可重新 schedule', scheduler.schedule() === true)
  await sleep(40)
  check('重新安排后只触发一次', runs === 1, runs)
  scheduler.dispose()
}

console.log('\n[异常隔离：run 拒绝走 onError，不产生未处理拒绝]')
{
  const errors: unknown[] = []
  let rejections = 0
  const onUnhandled = (): void => {
    rejections += 1
  }
  process.on('unhandledRejection', onUnhandled)
  const scheduler = new AutoRestoreScheduler({
    delayMs: 10,
    run: async () => {
      throw new Error('restore failed')
    },
    onError: (error) => {
      errors.push(error)
    },
  })
  scheduler.schedule()
  await sleep(40)
  process.off('unhandledRejection', onUnhandled)
  check('onError 收到一次失败', errors.length === 1 && String(errors[0]).includes('restore failed'), errors)
  check('没有 unhandledRejection', rejections === 0, rejections)
  scheduler.dispose()
}

console.log('\n[接线守卫：LifecycleActions 使用调度器，shutdown 同步 dispose]')
{
  const here = dirname(fileURLToPath(import.meta.url))
  const source = readFileSync(join(here, '..', '..', 'src/host/guard/lifecycle-actions.ts'), 'utf8')
  check('scheduleAutoRestore 不再裸调 setTimeout', !/scheduleAutoRestore\(\)[\s\S]{0,400}setTimeout\(/.test(source))
  check('shutdown 先置 disposed 并 dispose 调度器', /shutdown\(\)[\s\S]{0,600}this\.disposed = true[\s\S]{0,200}autoRestoreScheduler\?\.dispose\(\)/.test(source))
  check('disposed 后 scheduleAutoRestore 直接返回', /if \(!this\.config\.autoRestore \|\| this\.disposed\) return/.test(source))
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)