import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseKbDoc, sha256Hex } from './kb-parse.ts'
import { buildFieldTokens } from './kb-search.ts'
import type { KbCatalogEntry, KbDoc, KbField, KbFieldTokens, KbIndex, KbStatus } from './kb-types.ts'
import { KbError, type KbQuerySurface } from './kb-types.ts'
import { readKbDoc } from './kb-read.ts'
import { searchKb } from './kb-search.ts'

/**
 * 知识库索引器与惰性查询服务。
 *
 * - 扫描只读 kb/ 直接子文件（普通 .md，非符号链接），带文件数/体积/总量上限；
 * - 缓存按目录指纹（文件名 + mtime + size）失效，源文档改动后下一次查询自愈；
 * - 不启动定时器、不在插件 apply 时读盘；只有工具首次调用才构建索引。
 */

export const MAX_KB_FILES = 64
export const MAX_KB_FILE_BYTES = 128 * 1024
export const MAX_KB_TOTAL_CHARS = 512 * 1024

/** 目录指纹：只做 stat，不读文件内容；变更时让缓存重建。 */
export function kbFingerprint(root: string): string {
  if (!existsSync(root)) return 'missing'
  try {
    const parts: string[] = []
    for (const name of readdirSync(root).filter((entry) => entry.endsWith('.md')).sort()) {
      const full = join(root, name)
      try {
        const stat = lstatSync(full)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        parts.push(`${name}:${stat.size}:${Math.floor(stat.mtimeMs)}`)
      } catch {
        /* 并发删除：跳过即可 */
      }
    }
    return parts.join('|')
  } catch {
    return 'unreadable'
  }
}

export function buildKbIndex(rawRoot: string): KbIndex {
  const root = resolve(rawRoot)
  if (!existsSync(root)) {
    throw new KbError('RG_KB_UNAVAILABLE', `知识库目录不存在：${root}。补救：确认安装包包含 kb/ 目录`)
  }
  let names: string[]
  try {
    names = readdirSync(root)
      .filter((name) => name.endsWith('.md') && name !== 'README.md')
      .sort()
  } catch (error) {
    throw new KbError(
      'RG_KB_UNAVAILABLE',
      `知识库目录不可读：${error instanceof Error ? error.message : String(error)}。补救：检查 kb/ 目录权限`,
    )
  }
  if (names.length > MAX_KB_FILES) {
    throw new KbError('RG_KB_UNAVAILABLE', `知识库文档数 ${names.length} 超过上限 ${MAX_KB_FILES}`)
  }
  const docs: KbDoc[] = []
  let totalChars = 0
  for (const name of names) {
    const full = join(root, name)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(full)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_KB_FILE_BYTES) continue
    let raw: string
    try {
      raw = readFileSync(full, 'utf8')
    } catch {
      continue
    }
    // 只看 frontmatter 内的 index: false；正文里出现同名字符串不能把文档误排除。
    const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw)?.[1] ?? ''
    const explicitlyUnindexed = /(?:^|\n)index:\s*false(?:\s|$)/.test(fm)
    if (explicitlyUnindexed) continue
    const doc = parseKbDoc(name, raw)
    if (doc === null) continue
    if (totalChars + doc.chars > MAX_KB_TOTAL_CHARS) break
    totalChars += doc.chars
    docs.push(doc)
  }
  if (docs.length === 0) {
    throw new KbError('RG_KB_UNAVAILABLE', '知识库没有可检索的文档。补救：检查 kb/*.md 是否包含合法 frontmatter')
  }
  const docsByPath = new Map<string, KbDoc>()
  const termFreqs = new Map<string, KbFieldTokens>()
  const df = new Map<string, number>()
  const totalFieldLen: Record<KbField, number> = { title: 0, summary: 0, tags: 0, headings: 0, body: 0 }
  for (const doc of docs) {
    docsByPath.set(doc.path, doc)
    const freqs = buildFieldTokens(doc)
    termFreqs.set(doc.path, freqs)
    const unique = new Set<string>()
    for (const field of ['title', 'summary', 'tags', 'headings', 'body'] as const) {
      totalFieldLen[field] += freqs.lengths[field]
      for (const token of Object.keys(freqs[field])) unique.add(token)
    }
    for (const token of unique) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const n = docs.length
  const avgFieldLen: Record<KbField, number> = {
    title: totalFieldLen.title / n,
    summary: totalFieldLen.summary / n,
    tags: totalFieldLen.tags / n,
    headings: totalFieldLen.headings / n,
    body: totalFieldLen.body / n,
  }
  return { root, fingerprint: kbFingerprint(root), docs, docsByPath, termFreqs, df, avgFieldLen }
}

/** 带指纹缓存的惰性服务；自身不持有定时器或文件句柄。 */
export class KbService implements KbQuerySurface {
  private readonly root: string | null
  private cached: KbIndex | null = null

  constructor(root: string | null | undefined) {
    this.root = typeof root === 'string' && root.trim() !== '' ? resolve(root) : null
  }

  private index(): KbIndex {
    if (this.root === null) {
      throw new KbError('RG_KB_UNAVAILABLE', '未找到插件根目录，知识库不可用。补救：检查安装目录是否包含 kb/')
    }
    const fingerprint = kbFingerprint(this.root)
    if (this.cached !== null && this.cached.fingerprint === fingerprint) return this.cached
    try {
      const built = buildKbIndex(this.root)
      this.cached = built
      return built
    } catch (error) {
      throw error
    }
  }

  search(query: string, limit?: number): ReturnType<typeof searchKb> {
    return searchKb(this.index(), query, limit)
  }

  read(file: string, line?: number, limit?: number): ReturnType<typeof readKbDoc> {
    return readKbDoc(this.index(), file, line, limit)
  }

  /** 失效索引缓存；不释放任何句柄（本来就没有）。 */
  invalidate(): void {
    this.cached = null
  }

  /** 诊断状态：不抛异常，供状态面扩展使用。 */
  status(): KbStatus {
    if (this.root === null) {
      return { available: false, root: null, docCount: 0, docs: [], error: '未找到插件根目录' }
    }
    try {
      const index = this.index()
      const docs: KbCatalogEntry[] = index.docs.map((doc) => ({
        path: doc.path,
        title: doc.title,
        summary: doc.summary,
        tags: [...doc.tags],
      }))
      return { available: true, root: this.root, docCount: docs.length, docs, error: null }
    } catch (error) {
      return {
        available: false,
        root: this.root,
        docCount: 0,
        docs: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** 仅测试用：文档内容摘要，验证索引内容未被外部别名篡改。 */
  docDigest(path: string): string | null {
    const doc = this.index().docsByPath.get(path)
    return doc === undefined ? null : sha256Hex(doc.content)
  }
}
