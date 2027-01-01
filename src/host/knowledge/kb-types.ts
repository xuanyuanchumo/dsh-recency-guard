/**
 * 知识库子系统的公开类型与错误码。
 *
 * 知识能力是宿主工具面的可选增强：所有失败都转成带错误码的异常或结构化
 * 降级结果，不能拖垮守护核心路径。
 */

export type KbErrorCode = 'RG_KB_UNAVAILABLE' | 'RG_KB_FILE_NOT_FOUND' | 'RG_KB_BAD_REQUEST'

export class KbError extends Error {
  readonly code: KbErrorCode
  constructor(code: KbErrorCode, message: string) {
    super(message)
    this.name = 'KbError'
    this.code = code
  }
}

export interface KbDocMeta {
  path: string
  title: string
  summary: string
  tags: string[]
  updated: string
}

export interface KbDoc extends KbDocMeta {
  content: string
  lines: string[]
  headings: Array<{ line: number; text: string }>
  chars: number
}

export type KbField = 'title' | 'summary' | 'tags' | 'headings' | 'body'

export interface KbFieldTokens {
  title: Record<string, number>
  summary: Record<string, number>
  tags: Record<string, number>
  headings: Record<string, number>
  body: Record<string, number>
  lengths: Record<KbField, number>
}

export interface KbIndex {
  root: string
  fingerprint: string
  docs: KbDoc[]
  docsByPath: Map<string, KbDoc>
  termFreqs: Map<string, KbFieldTokens>
  df: Map<string, number>
  avgFieldLen: Record<KbField, number>
}

export interface KbCatalogEntry {
  path: string
  title: string
  summary: string
  tags: string[]
}

export interface KbSearchHit {
  path: string
  title: string
  summary: string
  tags: string[]
  score: number
  line: number
  text: string
}

export interface KbSearchResult {
  query: string
  hits: KbSearchHit[]
  total: number
  totalDocs: number
  docs: KbCatalogEntry[]
  truncated: boolean
}

export interface KbReadResult {
  path: string
  title: string
  summary: string
  startLine: number
  endLine: number
  totalLines: number
  lines: Array<{ line: number; text: string }>
  truncated: boolean
}

export interface KbStatus {
  available: boolean
  root: string | null
  docCount: number
  docs: KbCatalogEntry[]
  error: string | null
}

/** 工具分派层只依赖的窄接口（便于测试桩与降级）。 */
export interface KbQuerySurface {
  search(query: string, limit?: number): KbSearchResult
  read(file: string, line?: number, limit?: number): KbReadResult
}
