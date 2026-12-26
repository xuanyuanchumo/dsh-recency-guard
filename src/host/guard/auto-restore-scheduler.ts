/**
 * 延后自动恢复调度器（cycle-32 从 LifecycleActions 抽出）。
 *
 * 崩溃恢复要求「成功启动后再恢复配置」，但恢复本身是异步 HMR 事务，不能嵌套在
 * boot 里，所以必须延后 1.5s 执行。旧实现直接 `setTimeout(...).unref()` 丢弃句柄：
 * 面板「重载插件」/宿主卸载发生在 1.5s 窗口内时，定时器仍会触发，对已 dispose 的
 * 实例调用 restore()，产生拆卸后的状态写入与决策发布（生命周期泄漏）。
 *
 * 本类把「只挂一个定时器、失败只记日志、dispose 后永不触发」做成可单测的单元。
 */
export class AutoRestoreScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(
    private readonly options: {
      delayMs: number
      run: () => Promise<void>
      onError: (error: unknown) => void
    },
  ) {}

  /** 是否已挂起一个待触发的恢复。 */
  get pending(): boolean {
    return this.timer !== null
  }

  /**
   * 安排一次恢复。已安排或已拆卸时返回 false（幂等，不叠加定时器）；
   * 成功挂上返回 true。回调触发时先清句柄，再执行；异常走 onError 且不逃逸。
   */
  schedule(): boolean {
    if (this.disposed || this.timer !== null) return false
    const timer = setTimeout(() => {
      this.timer = null
      if (this.disposed) return
      void Promise.resolve()
        .then(() => this.options.run())
        .catch((error: unknown) => {
          try {
            this.options.onError(error)
          } catch {
            /* 日志通道失败也不能从定时器回调抛出（会变成 uncaughtException） */
          }
        })
    }, this.options.delayMs)
    ;(timer as { unref?: () => void }).unref?.()
    this.timer = timer
    return true
  }

  /** 取消待触发的定时器但保留可再次 schedule（用于显式取消）。 */
  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** 终止生命周期：取消定时器，此后 schedule 永远返回 false。 */
  dispose(): void {
    this.disposed = true
    this.cancel()
  }
}