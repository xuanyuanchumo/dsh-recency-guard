import type { KbQuerySurface } from '../knowledge/kb-types.ts'
import { KbError } from '../knowledge/kb-types.ts'
import { formatKbFailure, formatKbRead, formatKbSearch } from './tool-render-kb.ts'
import type { ToolOutcome } from './tool-render-core.ts'

/**
 * 知识库工具 action 的适配层：把 KbError 转成 ok:false，把调用参数缺失转成
 * 带错误码的异常（与 tool-dispatch 的 usage error 语义一致）。
 */

export interface KbActionArgs {
  query?: string
  file?: string
  line?: number
  limit?: number
}

function missingParam(code: string, detail: string, remedy: string): Error {
  return new Error(`[${code}] ${detail} 补救：${remedy}`)
}

function failureFor(action: string, error: unknown): ToolOutcome {
  if (error instanceof KbError) return formatKbFailure(action, error.code, error.message)
  return formatKbFailure(action, 'RG_KB_INTERNAL', error instanceof Error ? error.message : String(error))
}

export async function runKbSearch(kb: KbQuerySurface | undefined, args: KbActionArgs): Promise<ToolOutcome> {
  if (args.query === undefined) {
    throw missingParam('RG_KB_MISSING_QUERY', 'kb-search 需要 query 参数（可以是空字符串以列出目录）。', '传入 query 后重试。')
  }
  if (kb === undefined) {
    return formatKbFailure('kb-search', 'RG_KB_UNAVAILABLE', '知识库服务未初始化。补救：检查插件 kb/ 目录与版本')
  }
  try {
    return formatKbSearch(kb.search(args.query, args.limit))
  } catch (error) {
    return failureFor('kb-search', error)
  }
}

export async function runKbRead(kb: KbQuerySurface | undefined, args: KbActionArgs): Promise<ToolOutcome> {
  if (args.file === undefined || args.file.trim() === '') {
    throw missingParam('RG_KB_MISSING_FILE', 'kb-read 需要 file 参数（知识库相对文件名）。', '先用 kb-search 获取目录，再传其中的路径。')
  }
  if (kb === undefined) {
    return formatKbFailure('kb-read', 'RG_KB_UNAVAILABLE', '知识库服务未初始化。补救：检查插件 kb/ 目录与版本')
  }
  try {
    return formatKbRead(kb.read(args.file, args.line, args.limit))
  } catch (error) {
    return failureFor('kb-read', error)
  }
}
