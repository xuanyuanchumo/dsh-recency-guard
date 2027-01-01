/**
 * 知识库与技能的质量门禁公共库（无第三方依赖，供 kb-build / kb-check 共用）。
 *
 * 只支持本仓库实际使用的 YAML frontmatter 子集：标量、引号字符串、行内数组与布尔。
 * 故意不引入 YAML 解析依赖 —— 门禁脚本要在 `npm ci` 之前也能在 CI 运行。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const kbDir = join(repoRoot, 'kb')
export const skillsDir = join(repoRoot, 'skills')
export const indexPath = join(kbDir, '索引.json')

export const MAX_KB_FILE_BYTES = 128 * 1024
export const MAX_KB_FILES = 64
export const MAX_SKILL_FILES = 16
export const MAX_SKILL_BYTES = 64 * 1024
export const REQUIRED_KB_FIELDS = ['title', 'summary', 'tags', 'updated']
export const REQUIRED_SKILL_FIELDS = ['name', 'description', 'whenToUse']
export const FORBIDDEN_PLACEHOLDERS = ['TODO', 'TBD', '待补', '占位符', '即将更新']

/** 解析 `---` 包围的简单 YAML frontmatter；返回字段、正文与解析错误。 */
export function parseFrontmatter(raw) {
  const text = raw.replace(/\r\n/g, '\n')
  const errors = []
  if (!text.startsWith('---\n')) {
    return { meta: {}, body: text, bodyStartLine: 1, errors: ['缺少 YAML frontmatter（首行必须是 ---）'] }
  }
  const end = text.indexOf('\n---\n', 4)
  if (end < 0) {
    return { meta: {}, body: text, bodyStartLine: 1, errors: ['YAML frontmatter 未闭合（缺少结束的 ---）'] }
  }
  const head = text.slice(4, end)
  const body = text.slice(end + 5)
  const meta = {}
  const lines = head.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(line)
    if (!match) {
      errors.push(`frontmatter 第 ${i + 2} 行不是受支持的 key: value 形式`)
      continue
    }
    const key = match[1]
    const rawValue = (match[2] ?? '').trim()
    if (Object.prototype.hasOwnProperty.call(meta, key)) errors.push(`frontmatter 字段重复：${key}`)
    if (rawValue === '') {
      meta[key] = ''
    } else if (rawValue === 'true' || rawValue === 'false') {
      meta[key] = rawValue === 'true'
    } else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      const inner = rawValue.slice(1, -1).trim()
      meta[key] = inner === '' ? [] : inner.split(',').map((item) => stripQuotes(item.trim())).filter((item) => item.length > 0)
    } else {
      meta[key] = stripQuotes(rawValue)
    }
  }
  return { meta, body, bodyStartLine: lines.length + 3, errors }
}

function stripQuotes(value) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isRegularFile(path) {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

/** 收集 `kb/*.md`。跳过 README；`index: false` 文档保留用于校验但不进入索引。 */
export function collectKbDocs() {
  const docs = []
  if (!existsSync(kbDir)) return docs
  const names = readdirSync(kbDir).filter((name) => name.endsWith('.md') && name !== 'README.md').sort()
  for (const name of names) {
    const full = join(kbDir, name)
    if (!isRegularFile(full)) continue
    const size = lstatSync(full).size
    const raw = size <= MAX_KB_FILE_BYTES ? readFileSync(full, 'utf8') : ''
    const parsed = parseFrontmatter(raw)
    const headings = []
    const bodyLines = parsed.body.split('\n')
    bodyLines.forEach((line, i) => {
      if (/^#{1,3}\s+/.test(line)) headings.push({ line: parsed.bodyStartLine + i, text: line.replace(/^#{1,3}\s+/, '').trim() })
    })
    docs.push({
      path: name,
      full,
      size,
      raw,
      meta: parsed.meta,
      errors: parsed.errors,
      body: parsed.body,
      bodyLines,
      headings,
    })
  }
  return docs
}

/** 收集 `skills/*.md`。 */
export function collectSkillDocs() {
  const docs = []
  if (!existsSync(skillsDir)) return docs
  const names = readdirSync(skillsDir).filter((name) => name.endsWith('.md')).sort()
  for (const name of names) {
    const full = join(skillsDir, name)
    if (!isRegularFile(full)) continue
    const size = lstatSync(full).size
    const raw = size <= MAX_SKILL_BYTES ? readFileSync(full, 'utf8') : ''
    const parsed = parseFrontmatter(raw)
    docs.push({ path: name, stem: name.slice(0, -3), full, size, raw, meta: parsed.meta, errors: parsed.errors, body: parsed.body })
  }
  return docs
}

/** 生成确定性索引对象。字段顺序固定，保证不同平台与 Node 版本产出相同 JSON。 */
export function buildIndexObject() {
  const docs = []
  for (const doc of collectKbDocs()) {
    if (doc.errors.length > 0 || doc.size === 0) continue
    if (doc.meta.index === false) continue
    const title = typeof doc.meta.title === 'string' ? doc.meta.title : ''
    const summary = typeof doc.meta.summary === 'string' ? doc.meta.summary : ''
    const tags = Array.isArray(doc.meta.tags) ? doc.meta.tags : []
    const updated = typeof doc.meta.updated === 'string' ? doc.meta.updated : ''
    docs.push({
      path: doc.path,
      title,
      summary,
      tags,
      updated,
      headings: doc.headings.map((h) => ({ line: h.line, text: h.text })),
      lines: doc.body.split('\n').length,
      chars: doc.body.length,
      sha256: sha256(doc.raw),
    })
  }
  return { schemaVersion: 1, generatedBy: 'scripts/kb-build.mjs', docs }
}

export function serializeIndex(indexObj) {
  return `${JSON.stringify(indexObj, null, 2)}\n`
}

/** 校验知识库文档、技能文件、链接与索引同步；返回可读错误数组。 */
export function validateAll() {
  const errors = []
  const kbDocs = collectKbDocs()
  if (kbDocs.length === 0) errors.push('kb/: 没有任何 .md 文档')
  if (kbDocs.length > MAX_KB_FILES) errors.push(`kb/: 文档数 ${kbDocs.length} 超过上限 ${MAX_KB_FILES}`)

  const titles = new Map()
  for (const doc of kbDocs) {
    const where = `kb/${doc.path}`
    if (!/[\u4e00-\u9fff]/.test(doc.path)) errors.push(`${where}: 文件名必须包含中文`)
    if (/\s/.test(doc.path)) errors.push(`${where}: 文件名不能包含空白`)
    if (doc.size === 0) errors.push(`${where}: 文件为空或超过 ${MAX_KB_FILE_BYTES} 字节上限`)
    for (const err of doc.errors) errors.push(`${where}: ${err}`)
    if (doc.errors.length > 0) continue
    for (const field of REQUIRED_KB_FIELDS) {
      const value = doc.meta[field]
      if (field === 'tags') {
        if (!Array.isArray(value) || value.length < 1 || value.length > 6) errors.push(`${where}: tags 必须是 1–6 个元素的行内数组`)
      } else if (typeof value !== 'string' || value.trim() === '') {
        errors.push(`${where}: 缺少非空字段 ${field}`)
      }
    }
    const title = doc.meta.title
    if (typeof title === 'string') {
      if (title.length > 25) errors.push(`${where}: title 超过 25 字（${title.length}）`)
      if (titles.has(title)) errors.push(`${where}: title 与 ${titles.get(title)} 重复`)
      else titles.set(title, doc.path)
    }
    if (typeof doc.meta.summary === 'string' && doc.meta.summary.length > 80) {
      errors.push(`${where}: summary 超过 80 字（${doc.meta.summary.length}）`)
    }
    if (typeof doc.meta.updated === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(doc.meta.updated)) {
      errors.push(`${where}: updated 必须是 YYYY-MM-DD`)
    }
    if (doc.meta.index !== undefined && typeof doc.meta.index !== 'boolean') {
      errors.push(`${where}: index 必须是布尔值`)
    }
    const bodyLineCount = doc.body.split('\n').length
    if (bodyLineCount < 20) errors.push(`${where}: 正文仅 ${bodyLineCount} 行（至少 20 行）`)
    for (const marker of FORBIDDEN_PLACEHOLDERS) {
      if (doc.raw.includes(marker)) errors.push(`${where}: 含未完成标记 "${marker}"`)
    }
    for (const link of extractRelativeMarkdownLinks(doc.body)) {
      let decoded = link
      try {
        decoded = decodeURIComponent(link)
      } catch {
        /* 保留原始链接用于报错 */
      }
      const target = resolve(kbDir, decoded)
      const kbPrefix = `${resolve(kbDir)}${process.platform === 'win32' ? '\\' : '/'}`
      if (!target.startsWith(kbPrefix) && target !== resolve(kbDir)) {
        errors.push(`${where}: 链接越出 kb/ 目录（${link}）`)
        continue
      }
      if (!existsSync(target)) errors.push(`${where}: 链接目标不存在（${link}）`)
    }
  }

  const skills = collectSkillDocs()
  if (skills.length === 0) errors.push('skills/: 没有任何技能文件')
  if (skills.length > MAX_SKILL_FILES) errors.push(`skills/: 文件数 ${skills.length} 超过上限 ${MAX_SKILL_FILES}`)
  const declared = readDeclaredSkillSurface()
  const actualNames = []
  for (const skill of skills) {
    const where = `skills/${skill.path}`
    if (skill.size === 0) errors.push(`${where}: 文件为空或超过 ${MAX_SKILL_BYTES} 字节上限`)
    for (const err of skill.errors) errors.push(`${where}: ${err}`)
    if (skill.errors.length > 0) continue
    for (const field of REQUIRED_SKILL_FIELDS) {
      if (typeof skill.meta[field] !== 'string' || skill.meta[field].trim() === '') errors.push(`${where}: 缺少非空字段 ${field}`)
    }
    const name = skill.meta.name
    if (typeof name === 'string') {
      actualNames.push(name)
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) errors.push(`${where}: name 必须是 kebab-case`)
      if (name !== skill.stem) errors.push(`${where}: name "${name}" 与文件名 "${skill.stem}" 不一致`)
    }
    if (typeof skill.meta.description === 'string' && skill.meta.description.length > 500) {
      errors.push(`${where}: description 超过 500 字符`)
    }
    if (skill.body.split('\n').length < 10) errors.push(`${where}: 技能正文少于 10 行`)
    for (const marker of FORBIDDEN_PLACEHOLDERS) {
      if (skill.raw.includes(marker)) errors.push(`${where}: 含未完成标记 "${marker}"`)
    }
  }
  if (declared !== null) {
    const a = [...declared].sort().join(',')
    const b = [...actualNames].sort().join(',')
    if (a !== b) errors.push(`SKILL_SURFACE 与 skills/*.md 漂移：声明 [${a}]，文件 [${b}]`)
  } else {
    errors.push('src/host/capability/capability.ts: 找不到 SKILL_SURFACE.names 声明')
  }

  const expected = serializeIndex(buildIndexObject())
  if (!existsSync(indexPath)) errors.push('kb/索引.json: 不存在（运行 npm run kb:build）')
  else if (readFileSync(indexPath, 'utf8') !== expected) errors.push('kb/索引.json: 与当前文档不一致（运行 npm run kb:build）')
  return { errors, kbCount: kbDocs.filter((d) => d.meta.index !== false).length, skillCount: skills.length }
}

function extractRelativeMarkdownLinks(body) {
  const out = []
  const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  for (const match of body.matchAll(re)) {
    const target = match[1]
    if (/^(https?:|mailto:|tel:|data:|#)/i.test(target)) continue
    if (target.startsWith('{{KB_ROOT}}')) continue
    out.push(target.split('#')[0])
  }
  return out.filter((target) => target.endsWith('.md'))
}

function readDeclaredSkillSurface() {
  const file = join(repoRoot, 'src', 'host', 'capability', 'capability.ts')
  if (!existsSync(file)) return null
  const source = readFileSync(file, 'utf8')
  const block = /SKILL_SURFACE\s*=\s*\{[\s\S]*?names:\s*\[([\s\S]*?)\]/.exec(source)
  if (!block) return null
  return [...block[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
}
