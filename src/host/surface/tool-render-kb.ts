import type { KbReadResult, KbSearchResult } from '../knowledge/kb-types.ts'
import { buildOutcome, ok, type JsonSafe, type ToolOutcome } from './tool-render-core.ts'

/** 知识库两个 action 的文本/卡片投影；数据同时摊平到顶层供模型直取。 */

export function formatKbSearch(result: KbSearchResult): ToolOutcome {
  const facts: Array<[string, string]> = [
    ['知识库', `${result.totalDocs} 篇文档`],
    ['检索词', result.query === '' ? '（空：返回目录）' : result.query],
  ]
  const sections = []
  if (result.query === '') {
    facts.push(['命中', `目录 ${result.docs.length} 篇`])
    sections.push({
      title: '知识库目录',
      items: result.docs.map((doc) => `${doc.path} · ${doc.title} — ${doc.summary}`),
    })
  } else if (result.hits.length === 0) {
    facts.push(['命中', '0'])
  } else {
    facts.push(['命中', `${result.total} 篇（展示 ${result.hits.length}）`])
    sections.push({
      title: '检索结果',
      items: result.hits.map(
        (hit, index) => `[${index + 1}] ${hit.path}:${hit.line} · ${hit.title} · score ${hit.score} — ${hit.text}`,
      ),
    })
  }
  const summary =
    result.query === ''
      ? `知识库目录：共 ${result.totalDocs} 篇文档`
      : result.hits.length === 0
        ? `知识库未命中「${result.query}」`
        : `知识库命中 ${result.total} 篇（展示 ${result.hits.length}）`
  return ok('kb-search', summary, { facts, sections }, { ...result } as unknown as Record<string, JsonSafe>)
}

export function formatKbRead(result: KbReadResult): ToolOutcome {
  const facts: Array<[string, string]> = [
    ['文件', `${result.path} · ${result.title}`],
    ['行范围', `${result.startLine}–${result.endLine} / 共 ${result.totalLines} 行`],
  ]
  const section = {
    title: '正文',
    items: result.lines.map((line) => `${String(line.line).padStart(4, ' ')} | ${line.text}`),
  }
  const summary = `已读取 ${result.path} 第 ${result.startLine}–${result.endLine} 行（共 ${result.totalLines} 行）`
  // `lines` 与 `summary` 是 ToolOutcome 的结构保留字段，业务数据改用 contentLines/docSummary，
  // 否则摊平后会被结构字段覆盖（v0.24 开发期实测）。
  return ok(
    'kb-read',
    summary,
    { facts, sections: [section] },
    {
      path: result.path,
      title: result.title,
      docSummary: result.summary,
      startLine: result.startLine,
      endLine: result.endLine,
      totalLines: result.totalLines,
      contentLines: result.lines,
      truncated: result.truncated,
    },
  )
}

/** 知识库业务失败（不可用 / 文件不存在 / 参数非法）：规范化 ok:false，不抛给宿主框架。 */
export function formatKbFailure(action: string, code: string, message: string): ToolOutcome {
  return buildOutcome(
    {
      action,
      ok: false,
      summary: message,
      facts: [
        ['错误码', code],
        ['原因', message],
      ],
    },
    { ok: false, error: { code, message } },
  )
}
