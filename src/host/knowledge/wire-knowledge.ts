import { join } from 'node:path'
import { selfPluginRoot } from '../core/reload-self.ts'
import { readSelfPackage } from '../core/self-describe.ts'
import { KbService } from './kb-service.ts'
import { registerRuntimeSkills } from './kb-skills.ts'

/** 组合根辅助：构造惰性知识库服务（只记录根目录，不读盘）。 */
export function createKnowledgeSurface(pluginRoot: string | null): KbService {
  return new KbService(pluginRoot === null ? null : join(pluginRoot, 'kb'))
}

type LoggerLike = { info?: (message: string) => void; warn?: (message: string) => void }

/**
 * 可选 `skills` 服务的挂载回调：加载并注册运行时技能，失败只写日志。
 * 挂在 index.ts 的 `attachOptionalService(ctx, 'skills', ...)` 子 fiber 中，
 * 宿主服务缺席时不会被调用（守护与工具照常工作）。
 */
export function attachRuntimeSkills(
  parent: unknown,
  source: unknown,
  onRegistered?: (name: string) => void,
): number {
  const result = registerRuntimeSkills(source, {
    pluginRoot: selfPluginRoot(),
    version: readSelfPackage().version ?? '',
  })
  if (onRegistered !== undefined) {
    for (const name of result.registeredNames) {
      try {
        onRegistered(name)
      } catch {
        /* 自检登记失败不影响技能注册 */
      }
    }
  }
  try {
    const logger = (parent as { logger?: LoggerLike } | null | undefined)?.logger
    if (result.registered > 0) logger?.info?.(`[recency-guard] 已注册运行时技能 ${result.registered} 个`)
    if (result.errors.length > 0) logger?.warn?.(`[recency-guard] 运行时技能降级：${result.errors.join('；')}`)
  } catch {
    /* 日志通道失败不影响守护 */
  }
  return result.registered
}
