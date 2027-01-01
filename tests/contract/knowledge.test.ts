/**
 * 知识库/技能/能力契约门（Contract 层）：
 * - 知识文档 frontmatter、中文文件名、链接、技能文件与索引同步；
 * - SKILL_SURFACE ↔ 技能文件 ↔ 能力清单三方一致；
 * - 包白名单包含 kb/ 与 skills/；
 * - 代码规模边界门可执行（无新增超长文件）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CAPABILITY_SPECS, buildCapabilityGraph, currentRegistrationSurface, verifySurfaceAlignment } from '../../src/host/capability/capability-specs.ts'
import { SKILL_SURFACE, TOOL_SURFACE } from '../../src/host/capability/capability.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

console.log('== 知识库与技能文件门禁 ==')
{
  const result = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'kb-check.mjs')], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
  check('scripts/kb-check.mjs 通过', result.status === 0, (result.stderr || result.stdout || '').slice(-1200))
  const result2 = spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'check-boundaries.mjs')], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
  check('scripts/check-boundaries.mjs 通过', result2.status === 0, (result2.stderr || result2.stdout || '').slice(-1200))
}

console.log('== 知识库/技能能力与注册面 ==')
{
  const graph = buildCapabilityGraph()
  const surface = currentRegistrationSurface()
  check('surface 包含 skills 注册面', Array.isArray(surface.skills) && surface.skills.length === 2)
  check('技能面等于 SKILL_SURFACE', JSON.stringify([...(surface.skills ?? [])].sort()) === JSON.stringify([...SKILL_SURFACE.names].sort()))
  const aligned = verifySurfaceAlignment(graph, surface, ['tools', 'pluginManager', 'profileContext', 'webServer', 'configEditor', 'skills'])
  check('能力图与注册面/服务面一致', aligned.ok === true, aligned.gaps)
  const analysis = graph.analyze()
  check('知识库能力没有断链/过度生产', analysis.broken.length === 0 && analysis.overproduced.length === 0 && analysis.isolated.length === 0, {
    broken: analysis.broken,
    overproduced: analysis.overproduced,
    isolated: analysis.isolated,
  })
  for (const id of ['guard.observe.knowledge', 'guard.tool.kb-search', 'guard.tool.kb-read', 'guard.present.skills']) {
    check('能力清单包含 ' + id, CAPABILITY_SPECS.some((spec) => spec.id === id))
  }
  check('工具表面包含 kb-search/kb-read', TOOL_SURFACE.actions.includes('kb-search') && TOOL_SURFACE.actions.includes('kb-read'))
  const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
  check('package.json.files 包含 kb 与 skills', Array.isArray(pkg.files) && pkg.files.includes('kb') && pkg.files.includes('skills'), pkg.files)
  check('kb/索引.json 存在', existsSync(join(process.cwd(), 'kb', '索引.json')))
  for (const name of SKILL_SURFACE.names) {
    check('技能文件存在：' + name, existsSync(join(process.cwd(), 'skills', `${name}.md`)))
  }
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)
