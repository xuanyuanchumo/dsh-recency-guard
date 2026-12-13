import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../core/atomic-sync.ts'

/**
 * Process-level crash sentinel.
 *
 * WHY A SENTINEL FILE
 * -------------------
 * The harness disposes its plugin fibers on BOTH a clean exit and a crash, so
 * a plugin disposer cannot tell the two apart. The exit code can: a clean
 * shutdown ends with code 0, a crash with code 1.
 *
 * But a `process.on('exit')` listener registered by a plugin is removed when
 * that plugin's fiber is disposed — and disposers run in reverse order, so the
 * listener is gone before the process actually exits. The signal must therefore
 * live at the PROCESS level, not at the fiber level.
 *
 * The sentinel is a separate file from `state.json` on purpose: it is written
 * synchronously at exit time, with no chance to interleave with the async
 * state writes the plugin performs during a normal shutdown.
 */

/** Name of the sentinel file inside the guard's state directory. */
export const SENTINEL_NAME = 'crashed'

export interface CrashSentinel {
  /** Exit code of the crashed run. */
  exitCode: number
  /** ISO time the crash was observed. */
  at: string
  /** PID of the crashed run. */
  pid: number
}

/** The sentinel path inside a profile directory. */
/** 哨兵文件的绝对路径（参数是**分区目录**）。 */
export function sentinelPath(partitionDir: string): string {
  return join(partitionDir, SENTINEL_NAME)
}

/** Read the sentinel, or null when the previous run ended cleanly. */
export function readSentinel(partitionDir: string): CrashSentinel | null {
  try {
    const path = sentinelPath(partitionDir)
    if (!existsSync(path)) return null
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    // 哨兵同样是磁盘输入（可能被手改成 `{}` 或 `null`）。旧实现直接 cast，
    // 下游会把 `exitCode: undefined` 写进 journal、把 `pid: undefined` 当
    // 归因锚点。形状不完整按「没有可解释的崩溃记录」处理，宁缺勿假。
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { exitCode?: unknown }).exitCode !== 'number' ||
      typeof (parsed as { at?: unknown }).at !== 'string' ||
      typeof (parsed as { pid?: unknown }).pid !== 'number'
    ) {
      return null
    }
    const sentinel = parsed as CrashSentinel
    // 时间戳只要求「存在且非空」：不可解析的 at 仍携带 exitCode/pid 两条
    // 崩溃证据；观测层会把它标成 crashTimeReliable:false，丢弃反而少一条事实。
    if (sentinel.at.length === 0 || !Number.isInteger(sentinel.pid)) return null
    return sentinel
  } catch {
    return null
  }
}

/** Remove the sentinel after it has been consumed. */
export function clearSentinel(partitionDir: string): void {
  try {
    const path = sentinelPath(partitionDir)
    if (!existsSync(path)) return
    try {
      renameSync(path, `${path}.consumed`)
    } catch {
      // `.consumed` 可能是上一次崩溃留下的目录/只读文件，或 Windows 上
      // rename 目标已存在。留着哨兵会让下一次启动再次把它记成一次崩溃
      // （重复计数）；这里退回 unlink，宁可少一份事后样本也不制造假崩溃。
      unlinkSync(path)
    }
  } catch {
    /* best effort */
  }
}

/**
 * 某个 pid 现在是否还活着（v0.12.1，异常终止通道的复核）。
 *
 * 用 `process.kill(pid, 0)`：信号 0 不发送任何信号，只做存在性与权限检查，
 * 是 POSIX 的标准探活手法（比读 /proc 或调 tasklist 便宜且跨平台）。
 *
 * 三种返回值的语义必须分清，否则判据会反过来：
 * - 不抛 ⇒ 进程存在 ⇒ `true`；
 * - `ESRCH` ⇒ 进程不存在 ⇒ `false`（这是我们要的「上一轮没走到 disposer」）；
 * - `EPERM` ⇒ 进程存在但没权限操作 ⇒ **必须算活着**。把它当「不存在」
 *   会在有权限边界的环境（容器、别的用户拥有的进程）里误判成崩溃，
 *   进而误关插件 —— 假阳性比漏判更糟，因为代价是关掉无辜插件。
 *
 * 其它异常（平台不支持等）保守返回 `true`：探活失败时**不动手**，
 * 观测设施永远不该因为自己看不清就改变宿主行为。
 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ESRCH') return false
    return true
  }
}

/**
 * Write the sentinel synchronously. Called from the `process.on('exit')`
 * handler, where only synchronous work completes.
 */
export function writeSentinel(partitionDir: string, exitCode: number): void {
  try {
    if (!existsSync(partitionDir)) mkdirSync(partitionDir, { recursive: true })
    const path = join(partitionDir, SENTINEL_NAME)
    // v0.20.2：与 state/decision 共用同一个同步原子写（唯一临时名 + fsync）。
    // 旧实现的固定 `crashed.tmp` 在同一 profile 上有第二个实例退出时会互踩；
    // 且没有 fsync，断电后 rename 过去的目标可能是空文件。
    writeFileAtomicSync(path, JSON.stringify({ exitCode, at: new Date().toISOString(), pid: process.pid }))
  } catch {
    /* best effort: without the sentinel the next boot simply starts fresh */
  }
}

const installed = new Map<string, { handler: (code: number) => void; onCrash?: (exitCode: number) => void }>()

/**
 * Install the process-level exit listener for one profile.
 *
 * The listener stays installed for the lifetime of the process: it is NOT
 * removed when the plugin's fiber is disposed, because the signal it carries
 * must survive that disposal.
 *
 * `onCrash` runs synchronously inside the exit handler, so it may only use
 * synchronous APIs. It is where the recovery decision is published — the
 * decision must be on disk before the NEXT boot imports the suspect module.
 *
 * Calling this twice for one profile replaces the crash callback rather than
 * installing a second listener, so the newest callback always wins.
 */
export function installExitSentinel(partitionDir: string, onCrash?: (exitCode: number) => void): void {
  const existing = installed.get(partitionDir)
  if (existing) {
    existing.onCrash = onCrash
    return
  }
  const entry: { handler: (code: number) => void; onCrash?: (exitCode: number) => void } = {
    handler: () => {},
    onCrash,
  }
  entry.handler = (code: number) => {
    if (code === 0) return
    writeSentinel(partitionDir, code)
    try {
      entry.onCrash?.(code)
    } catch (error) {
      // The sentinel is already written, so the crash is recorded even if the
      // decision could not be published. Report the failure so it is visible
      // in the crash log next to the original error.
      try {
        process.stderr.write(`dsh-recency-guard: publishing the recovery decision failed: ${String(error)}\n`)
      } catch {
        /* stderr is gone; nothing more to do */
      }
    }
  }
  installed.set(partitionDir, entry)
  process.on('exit', entry.handler)
}

/** Remove the process-level listener (tests only). */
export function uninstallExitSentinel(partitionDir: string): void {
  const entry = installed.get(partitionDir)
  if (!entry) return
  process.off('exit', entry.handler)
  installed.delete(partitionDir)
}
