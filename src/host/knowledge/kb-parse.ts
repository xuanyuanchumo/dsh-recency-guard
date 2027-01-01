import { createHash } from 'node:crypto'
import type { KbDoc } from './kb-types.ts'

/**
 * 知识库 Markdown 的极简 frontmatter 解析器。
 *
 * 只支持仓库文档实际采用的 YAML 子集（标量、引号字符串、行内数组、布尔），
 * 与 `scripts/kb-lib.mjs` 保持同口径 —— 不引入第三方 YAML 依赖，避免
 * 可选依赖缺失时知识库加载崩溃。
 */

export interface ParsedFrontmatter {
  meta: Record<string, string | string[] | boolean>
  body: string
  bodyStartLine: number
  errors: string[]
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1)
  }
  return value
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const text = raw.replace(/\r\n/g, '\n')
  const errors: string[] = []
  if (!text.startsWith('---\n')) {
    return { meta: {}, body: text, bodyStartLine: 1, errors: ['缺少 YAML frontmatter'] }
  }
  const end = text.indexOf('\n---\n', 4)
  if (end < 0) {
    return { meta: {}, body: text, bodyStartLine: 1, errors: ['frontmatter 未闭合'] }
  }
  const head = text.slice(4, end)
  const body = text.slice(end + 5)
  const meta: Record<string, string | string[] | boolean> = {}
  const lines = head.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(line)
    if (!match) {
      errors.push(`frontmatter 第 ${i + 2} 行格式非法`)
      continue
    }
    const key = match[1] ?? ''
    const rawValue = (match[2] ?? '').trim()
    if (Object.prototype.hasOwnProperty.call(meta, key)) {
      errors.push(`frontmatter 字段重复：${key}`)
    }
    if (rawValue === '') meta[key] = ''
    else if (rawValue === 'true' || rawValue === 'false') meta[key] = rawValue === 'true'
    else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      const inner = rawValue.slice(1, -1).trim()
      meta[key] =
        inner === ''
          ? []
          : inner
              .split(',')
              .map((item) => stripQuotes(item.trim()))
              .filter((item) => item.length > 0)
    } else meta[key] = stripQuotes(rawValue)
  }
  return { meta, body, bodyStartLine: lines.length + 3, errors }
}

export function metaString(meta: Record<string, unknown>, key: string): string {
  const value = meta[key]
  return typeof value === 'string' ? value.trim() : ''
}

export function metaStringArray(meta: Record<string, unknown>, key: string): string[] {
  const value = meta[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
}

/** 从 Markdown 文本构造规范化文档；frontmatter 非法或缺少标题时返回 null。 */
export function parseKbDoc(path: string, raw: string): KbDoc | null {
  const parsed = parseFrontmatter(raw)
  if (parsed.errors.length > 0) return null
  const title = metaString(parsed.meta, 'title')
  if (title === '') return null
  const lines = parsed.body.split('\n')
  const headings: Array<{ line: number; text: string }> = []
  lines.forEach((line, index) => {
    if (/^#{1,3}\s+/.test(line)) {
      headings.push({ line: parsed.bodyStartLine + index, text: line.replace(/^#{1,3}\s+/, '').trim() })
    }
  })
  return {
    path,
    title,
    summary: metaString(parsed.meta, 'summary'),
    tags: metaStringArray(parsed.meta, 'tags'),
    updated: metaString(parsed.meta, 'updated'),
    content: parsed.body,
    lines,
    headings,
    chars: parsed.body.length,
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
