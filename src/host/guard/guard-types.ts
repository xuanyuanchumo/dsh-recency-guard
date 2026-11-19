/**
 * Guard 继承链共享的宿主服务接口类型（cycle-21）。
 *
 * 为什么独立成文件：单链继承的每层都要 import 这几个类型；放在 index.ts
 * 会让 host 层反向依赖包根（虽然 import type 擦除，但类型环会让工具链混乱）。
 * 这里只放类型，零运行时代码。
 *
 * 这些接口从 index.ts 原样搬迁（逐字），语义不变。
 */
import type { BundleLike } from '../risk/recency.ts'
export type { BundleLike }

/** The subset of `ctx.pluginManager` this plugin uses. */
export interface PluginManagerLike {
  listBundles(): Promise<BundleLike[]>
  listPlugins(): Promise<PluginRow[]>
  setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
  setPluginEnabled(entryId: string, enabled: boolean): Promise<unknown>
}

/** One row of `ctx.pluginManager.listPlugins()`. */
export interface PluginRow {
  entryId: string
  moduleName: string
  enabled: boolean
  /** Present when the row can be addressed through the profile patch. */
  patchId?: string
  /** Present when the row cannot be changed (management / unaddressable). */
  readOnlyReason?: string
}

/** The subset of `ctx.configEditor` this plugin uses. */
export interface ConfigEditorLike {
  configuration(): Array<{
    entry: { id?: string; name?: string }
    inherited: Record<string, unknown>
    override: Record<string, unknown>
  }>
}
