import type { KbIndex, KbReadResult } from './kb-types.ts'
import { KbError } from './kb-types.ts'

/**
 * 知识库安全读取：只按索引白名单查找相对路径，绝不拿用户输入拼接文件系统路径。
 *
 * 这样即使传入 `../../etc/passwd`、绝对路径或符号链接名，也只会在
 * `docsByPath` 中查不到而返回错误，天然杜绝目录穿越与任意文件读取。
 */

export const MAX_READ_LINES = 200
export const DEFAULT_READ_LINES = 60

function positiveInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const n = Math.floor(value)
  return n >= 1 ? n : undefined
}

export function readKbDoc(index: KbIndex, rawFile: string, rawLine?: number, rawLimit?: number): KbReadResult {
  const file = String(rawFile ?? '').trim()
  if (file === '') {
    throw new KbError('RG_KB_BAD_REQUEST', '缺少要阅读的知识库文件参数 file')
  }
  if (file.length > 200 || file.includes('\0') || file.includes('/') || file.includes('\\') || file.includes('..')) {
    throw new KbError('RG_KB_FILE_NOT_FOUND', `知识库文件路径非法：${file}。补救：只传 kb-search 返回的相对文件名`)
  }
  const doc = index.docsByPath.get(file)
  if (doc === undefined) {
    const sample = index.docs
      .slice(0, 8)
      .map((d) => d.path)
      .join('、')
    throw new KbError(
      'RG_KB_FILE_NOT_FOUND',
      `知识库中没有文件「${file}」。补救：用 kb-search（空 query）列出目录，例如：${sample || '（无文档）'}`,
    )
  }
  const totalLines = doc.lines.length
  const start = Math.min(positiveInteger(rawLine) ?? 1, Math.max(1, totalLines))
  const limit = Math.max(1, Math.min(MAX_READ_LINES, positiveInteger(rawLimit) ?? DEFAULT_READ_LINES))
  const end = Math.min(totalLines, start + limit - 1)
  const lines: Array<{ line: number; text: string }> = []
  for (let lineNumber = start; lineNumber <= end; lineNumber += 1) {
    lines.push({ line: lineNumber, text: doc.lines[lineNumber - 1] ?? '' })
  }
  return {
    path: doc.path,
    title: doc.title,
    summary: doc.summary,
    startLine: start,
    endLine: end,
    totalLines,
    lines,
    truncated: end < totalLines || start > 1,
  }
}
