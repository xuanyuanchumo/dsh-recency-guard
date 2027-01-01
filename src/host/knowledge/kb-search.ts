import type {
  KbCatalogEntry,
  KbDoc,
  KbField,
  KbFieldTokens,
  KbIndex,
  KbSearchHit,
  KbSearchResult,
} from './kb-types.ts'
import { KbError } from './kb-types.ts'

/**
 * 中文友好的 BM25 检索（零依赖、纯函数）。
 *
 * 分词：中文连续串切成二元组（单字查询保留单字），英文/数字按词小写归一。
 * 评分：title / summary / tags / headings / body 五字段各自 BM25 后按权重相加。
 * 所有输出确定性排序（分数降序 → 路径 → 行号），测试可逐字比对。
 */

export const BM25_K1 = 1.2
export const BM25_B = 0.75
export const FIELD_WEIGHTS: Record<KbField, number> = {
  title: 3,
  summary: 2.2,
  tags: 2,
  headings: 1.6,
  body: 1,
}
export const MAX_QUERY_CHARS = 200
export const MAX_TOP_K = 10
export const DEFAULT_TOP_K = 5
export const SNIPPET_MAX_CHARS = 160

export const KB_FIELDS: readonly KbField[] = ['title', 'summary', 'tags', 'headings', 'body']

/** 提取查询/文本词项；中文二元组、ASCII 小写词。 */
export function tokenizeText(text: string): string[] {
  const out: string[] = []
  const runs = text.toLowerCase().match(/[\u3400-\u4dbf\u4e00-\u9fff]+|[a-z0-9_]+/g) ?? []
  for (const run of runs) {
    if (/^[a-z0-9_]+$/.test(run)) {
      if (run.length > 0) out.push(run)
      continue
    }
    const chars = [...run]
    if (chars.length === 1) out.push(chars[0]!)
    else {
      for (let i = 0; i + 1 < chars.length; i += 1) out.push(`${chars[i]}${chars[i + 1]}`)
    }
  }
  return out
}

export function tokenizeQuery(query: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of tokenizeText(query)) {
    if (seen.has(token)) continue
    seen.add(token)
    out.push(token)
    if (out.length >= 32) break
  }
  return out
}

function countTokens(text: string): { counts: Record<string, number>; length: number } {
  const counts: Record<string, number> = {}
  let length = 0
  for (const token of tokenizeText(text)) {
    counts[token] = (counts[token] ?? 0) + 1
    length += 1
  }
  return { counts, length }
}

export function buildFieldTokens(doc: KbDoc): KbFieldTokens {
  const title = countTokens(doc.title)
  const summary = countTokens(doc.summary)
  const tags = countTokens(doc.tags.join(' '))
  const headings = countTokens(doc.headings.map((h) => h.text).join(' '))
  const body = countTokens(doc.content)
  return {
    title: title.counts,
    summary: summary.counts,
    tags: tags.counts,
    headings: headings.counts,
    body: body.counts,
    lengths: {
      title: title.length,
      summary: summary.length,
      tags: tags.length,
      headings: headings.length,
      body: body.length,
    },
  }
}

export function catalogOf(index: KbIndex): KbCatalogEntry[] {
  return index.docs.map((doc) => ({ path: doc.path, title: doc.title, summary: doc.summary, tags: [...doc.tags] }))
}

function normalizeLimit(limit: number | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_TOP_K
  return Math.max(1, Math.min(MAX_TOP_K, Math.floor(limit)))
}

function idfOf(n: number, df: number): number {
  if (n <= 0) return 0
  return Math.log(1 + (n - df + 0.5) / (df + 0.5))
}

function bm25Field(tf: number, fieldLen: number, avgLen: number): number {
  if (tf <= 0) return 0
  const normalizedAvg = avgLen > 0 ? avgLen : 1
  return (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (fieldLen / normalizedAvg)))
}

function scoreDoc(index: KbIndex, doc: KbDoc, tokens: readonly string[]): number {
  const freqs = index.termFreqs.get(doc.path)
  if (freqs === undefined) return 0
  let total = 0
  for (const token of tokens) {
    const tfMap = index.df
    const df = tfMap.get(token) ?? 0
    if (df === 0) continue
    const idf = idfOf(index.docs.length, df)
    let fieldScore = 0
    for (const field of KB_FIELDS) {
      const tf = freqs[field][token] ?? 0
      if (tf <= 0) continue
      fieldScore += FIELD_WEIGHTS[field] * bm25Field(tf, freqs.lengths[field], index.avgFieldLen[field])
    }
    total += idf * fieldScore
  }
  return total
}

/** 找包含命中词最多的一行，并围绕命中位置裁剪为有界片段。 */
export function pickSnippet(doc: KbDoc, tokens: readonly string[]): { line: number; text: string } {
  let bestLine = 1
  let bestScore = -1
  let bestText = ''
  for (let i = 0; i < doc.lines.length; i += 1) {
    const rawLine = (doc.lines[i] ?? '').trim()
    if (rawLine === '') continue
    const lower = rawLine.toLowerCase()
    let score = 0
    let firstPos = -1
    for (const token of tokens) {
      const pos = lower.indexOf(token)
      if (pos >= 0) {
        score += 1
        if (firstPos < 0 || pos < firstPos) firstPos = pos
      }
    }
    if (score > bestScore) {
      bestScore = score
      bestLine = i + 1
      bestText = rawLine
      if (firstPos < 0) firstPos = 0
      if (rawLine.length > SNIPPET_MAX_CHARS) {
        const half = Math.floor(SNIPPET_MAX_CHARS / 2)
        const start = Math.max(0, Math.min(rawLine.length - SNIPPET_MAX_CHARS, firstPos - half))
        bestText = `${start > 0 ? '…' : ''}${rawLine.slice(start, start + SNIPPET_MAX_CHARS)}${start + SNIPPET_MAX_CHARS < rawLine.length ? '…' : ''}`
      }
    }
  }
  if (bestScore <= 0) {
    // 没有词面命中（例如仅标题/标签命中）时给第一行非空正文作为定位锚点。
    const fallbackIndex = doc.lines.findIndex((line) => line.trim() !== '')
    const index = fallbackIndex < 0 ? 0 : fallbackIndex
    const rawLine = (doc.lines[index] ?? '').trim()
    bestLine = index + 1
    bestText = rawLine.length > SNIPPET_MAX_CHARS ? `${rawLine.slice(0, SNIPPET_MAX_CHARS)}…` : rawLine
  }
  return { line: bestLine, text: bestText }
}

/** 检索知识库。空查询（或纯空白）返回目录，不报错。 */
export function searchKb(index: KbIndex, rawQuery: string, rawLimit?: number): KbSearchResult {
  const query = String(rawQuery ?? '').trim()
  if (query.length > MAX_QUERY_CHARS) {
    throw new KbError('RG_KB_BAD_REQUEST', `检索词过长（${query.length} 字符，上限 ${MAX_QUERY_CHARS}）`)
  }
  const limit = normalizeLimit(rawLimit)
  const docs = catalogOf(index)
  if (query === '') {
    return { query: '', hits: [], total: 0, totalDocs: docs.length, docs, truncated: false }
  }
  const tokens = tokenizeQuery(query)
  if (tokens.length === 0) {
    return { query, hits: [], total: 0, totalDocs: docs.length, docs, truncated: false }
  }
  const scored: Array<{ doc: KbDoc; score: number }> = []
  for (const doc of index.docs) {
    const score = scoreDoc(index, doc, tokens)
    if (score > 0) scored.push({ doc, score })
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.doc.path < b.doc.path ? -1 : a.doc.path > b.doc.path ? 1 : 0
  })
  const hits: KbSearchHit[] = scored.slice(0, limit).map(({ doc, score }) => {
    const snippet = pickSnippet(doc, tokens)
    return {
      path: doc.path,
      title: doc.title,
      summary: doc.summary,
      tags: [...doc.tags],
      score: Math.round(score * 1000) / 1000,
      line: snippet.line,
      text: snippet.text,
    }
  })
  return {
    query,
    hits,
    total: scored.length,
    totalDocs: docs.length,
    docs,
    truncated: scored.length > hits.length,
  }
}
