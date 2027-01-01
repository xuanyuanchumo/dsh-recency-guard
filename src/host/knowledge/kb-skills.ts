import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SKILL_SURFACE } from '../capability/capability.ts'
import { parseFrontmatter, metaString } from './kb-parse.ts'

/**
 * 运行时专业知识技能：读取 skills/*.md，校验 frontmatter，注入知识库绝对路径占位符，
 * 注册到宿主可选 `skills` 服务。
 *
 * 与守护核心完全解耦：目录缺失、单文件非法、宿主无 skills 服务或注册失败都只会
 * 返回错误列表并继续，不往外抛异常。
 */

export const MAX_SKILL_FILES = 16
export const MAX_SKILL_BYTES = 64 * 1024
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export interface RuntimeSkill {
  name: string
  description: string
  whenToUse: string
  source: 'runtime'
  content: string
  resourceBase: { kind: 'directory'; path: string }
}

interface SkillServiceLike {
  register(skill: RuntimeSkill): unknown
}

interface EffectContextLike {
  skills?: Partial<SkillServiceLike>
  effect?: (fn: () => unknown, label?: string) => unknown
}

function fillPlaceholders(text: string, kbRoot: string, version: string): string {
  return text.replaceAll('{{KB_ROOT}}', kbRoot).replaceAll('{{PLUGIN_VERSION}}', version)
}

/** 只加载 SKILL_SURFACE 声明的技能名；未声明的文件会被跳过并记录错误。 */
export function loadRuntimeSkills(options: {
  skillsDir: string
  kbRoot: string | null
  version?: string
}): { skills: RuntimeSkill[]; errors: string[] } {
  const errors: string[] = []
  const skills: RuntimeSkill[] = []
  const { skillsDir } = options
  if (!existsSync(skillsDir)) {
    return { skills, errors: [`技能目录不存在：${skillsDir}`] }
  }
  let names: string[]
  try {
    names = readdirSync(skillsDir)
      .filter((name) => name.endsWith('.md'))
      .sort()
  } catch (error) {
    return { skills, errors: [`技能目录不可读：${error instanceof Error ? error.message : String(error)}`] }
  }
  if (names.length > MAX_SKILL_FILES) {
    errors.push(`技能文件数 ${names.length} 超过上限 ${MAX_SKILL_FILES}，只加载前 ${MAX_SKILL_FILES} 个`)
  }
  const kbRoot = (options.kbRoot ?? '').replace(/\\/g, '/')
  const version = options.version ?? ''
  for (const name of names.slice(0, MAX_SKILL_FILES)) {
    const full = join(skillsDir, name)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(full)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SKILL_BYTES) {
      errors.push(`skills/${name}: 不是普通文件或超过 ${MAX_SKILL_BYTES} 字节`)
      continue
    }
    let raw: string
    try {
      raw = readFileSync(full, 'utf8')
    } catch (error) {
      errors.push(`skills/${name}: 读取失败（${error instanceof Error ? error.message : String(error)}）`)
      continue
    }
    const parsed = parseFrontmatter(raw)
    if (parsed.errors.length > 0) {
      errors.push(`skills/${name}: ${parsed.errors.join('；')}`)
      continue
    }
    const skillName = metaString(parsed.meta, 'name')
    const description = metaString(parsed.meta, 'description')
    const whenToUse = metaString(parsed.meta, 'whenToUse')
    if (!SKILL_NAME_RE.test(skillName) || `${skillName}.md` !== name) {
      errors.push(`skills/${name}: name 必须是 kebab-case 且与文件名一致`)
      continue
    }
    if (!SKILL_SURFACE.names.includes(skillName as (typeof SKILL_SURFACE.names)[number])) {
      errors.push(`skills/${name}: 技能名 "${skillName}" 未在 SKILL_SURFACE 声明`)
      continue
    }
    if (description === '' || description.length > 500) {
      errors.push(`skills/${name}: description 必须非空且不超过 500 字符`)
      continue
    }
    if (whenToUse === '') {
      errors.push(`skills/${name}: 缺少 whenToUse`)
      continue
    }
    if (parsed.body.trim().length < 20) {
      errors.push(`skills/${name}: 正文过短`)
      continue
    }
    const content = fillPlaceholders(parsed.body, kbRoot, version)
    skills.push({
      name: skillName,
      description: fillPlaceholders(description, kbRoot, version),
      whenToUse: fillPlaceholders(whenToUse, kbRoot, version),
      source: 'runtime',
      content,
      // 宿主 skills 服务用 resourceBase 渲染相对资源；统一用正斜杠避免 Windows 反斜杠破坏 Markdown。
      resourceBase: { kind: 'directory', path: kbRoot },
    })
  }
  return { skills, errors }
}

/**
 * 把运行时技能挂到可选 `skills` 服务。调用方只在子 fiber 回调里传 child ctx。
 * 注册动作包在 ctx.effect 中，子 fiber 销毁时宿主自动注销技能。
 */
export function registerRuntimeSkills(
  source: unknown,
  options: { pluginRoot: string | null; version?: string },
): { registered: number; registeredNames: string[]; errors: string[] } {
  if (options.pluginRoot === null) return { registered: 0, registeredNames: [], errors: ['未找到插件根目录'] }
  const kbRoot = join(options.pluginRoot, 'kb')
  const loaded = loadRuntimeSkills({
    skillsDir: join(options.pluginRoot, 'skills'),
    kbRoot: existsSync(kbRoot) ? kbRoot : null,
    version: options.version,
  })
  const errors = [...loaded.errors]
  const ctx = source as EffectContextLike | null | undefined
  const service = ctx?.skills
  if (service === undefined || typeof service.register !== 'function') {
    errors.push('宿主 skills 服务不可用')
    return { registered: 0, registeredNames: [], errors }
  }
  let registered = 0
  const registeredNames: string[] = []
  for (const skill of loaded.skills) {
    try {
      const doRegister = (): unknown => service.register!(skill)
      if (typeof ctx?.effect === 'function') ctx.effect(doRegister, `recency-guard: register skill ${skill.name}`)
      else doRegister()
      registered += 1
      registeredNames.push(skill.name)
    } catch (error) {
      errors.push(`注册技能 ${skill.name} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { registered, registeredNames, errors }
}
