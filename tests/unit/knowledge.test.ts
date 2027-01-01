/**
 * 知识库解析、中文 BM25 检索、安全读取、指纹缓存与运行时技能加载的 Core 层测试。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildKbIndex, KbService } from '../../src/host/knowledge/kb-service.ts'
import { parseFrontmatter } from '../../src/host/knowledge/kb-parse.ts'
import { tokenizeQuery, tokenizeText } from '../../src/host/knowledge/kb-search.ts'
import { KbError } from '../../src/host/knowledge/kb-types.ts'
import { loadRuntimeSkills, registerRuntimeSkills } from '../../src/host/knowledge/kb-skills.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

function expectKbError(fn: () => unknown, code: string): KbError | null {
  try {
    fn()
    return null
  } catch (error) {
    return error instanceof KbError && error.code === code ? error : null
  }
}

const repoRoot = process.cwd()
const kbRoot = join(repoRoot, 'kb')

console.log('== frontmatter 与分词 ==')
{
  const parsed = parseFrontmatter('---\ntitle: 标题\nsummary: 摘要\ntags: [a, b]\nupdated: 2027-01-01\nindex: false\n---\n\n# 正文\n')
  check('解析标量与行内数组', parsed.meta.title === '标题' && Array.isArray(parsed.meta.tags) && parsed.meta.tags.length === 2)
  check('解析布尔值', parsed.meta.index === false)
  check('解析无错误', parsed.errors.length === 0, parsed.errors)
  check('缺少 frontmatter 被报错', parseFrontmatter('# no fm').errors.length === 1)
  check('中文切成二元组', JSON.stringify(tokenizeText('崩溃恢复')) === JSON.stringify(['崩溃', '溃恢', '恢复']))
  check('单字中文保留', JSON.stringify(tokenizeQuery('崩')) === JSON.stringify(['崩']))
  check('英文小写归一', JSON.stringify(tokenizeQuery('AllowBuilds allowBuilds')) === JSON.stringify(['allowbuilds']))
}

console.log('== 仓库知识库索引与中文检索 ==')
{
  const index = buildKbIndex(kbRoot)
  check('索引至少 10 篇文档', index.docs.length >= 10, index.docs.length)
  check('索引文档都带标题与摘要', index.docs.every((d) => d.title.length > 0 && d.summary.length > 0))
  check('docsByPath 与 docs 数量一致', index.docsByPath.size === index.docs.length)
  const service = new KbService(kbRoot)
  const catalog = service.search('', 5)
  check('空查询返回目录', catalog.query === '' && catalog.docs.length === index.docs.length && catalog.hits.length === 0)
  const hit = service.search('allowBuilds 安装被拦下', 3)
  check('中文检索命中排障指南', hit.hits.length > 0 && hit.hits[0]?.path === '排障指南.md', hit.hits.map((h) => h.path))
  check('命中带行号与限长片段', hit.hits.every((h) => h.line >= 1 && h.text.length <= 170))
  const searchAgain = service.search('allowBuilds 安装被拦下', 3)
  check('相同查询结果确定', JSON.stringify(hit) === JSON.stringify(searchAgain))
  const limited = service.search('知识库', 1)
  check('limit 生效并标记截断', limited.hits.length <= 1 && limited.total >= limited.hits.length && typeof limited.truncated === 'boolean')
  const clamped = service.search('插件', 999)
  check('limit 上限封顶 10', clamped.hits.length <= 10)
  const tooLong = expectKbError(() => service.search('长'.repeat(201), 1), 'RG_KB_BAD_REQUEST')
  check('超长查询被拒绝', tooLong !== null)
  const read = service.read('排障指南.md', 1, 10)
  check('读取行窗口正确', read.startLine === 1 && read.endLine === 10 && read.lines.length === 10 && read.lines[0]?.line === 1)
  check('读取带总数与截断标记', read.totalLines > 10 && read.truncated === true)
  const tail = service.read('排障指南.md', read.totalLines, 5)
  check('尾部窗口不越界', tail.endLine === read.totalLines && tail.lines.length === 1)
  check('路径穿越被拒绝', expectKbError(() => service.read('../package.json'), 'RG_KB_FILE_NOT_FOUND') !== null)
  check('绝对路径被拒绝', expectKbError(() => service.read('/etc/passwd'), 'RG_KB_FILE_NOT_FOUND') !== null)
  check('反斜杠被拒绝', expectKbError(() => service.read('..\\package.json'), 'RG_KB_FILE_NOT_FOUND') !== null)
  check('未知文件被拒绝', expectKbError(() => service.read('不存在.md'), 'RG_KB_FILE_NOT_FOUND') !== null)
  check('status 报告可用', service.status().available === true && service.status().docCount === index.docs.length)
  check('null 根目录诚实降级', new KbService(null).status().available === false)
}

console.log('== 临时知识库：指纹缓存、index:false、非法文档跳过 ==')
{
  const dir = mkdtempSync(join(tmpdir(), 'rg-kb-unit-'))
  try {
    writeFileSync(join(dir, '说明.md'), '---\ntitle: 说明\nsummary: 缓存测试\ntags: [测试]\nupdated: 2027-01-01\n---\n\n# 说明\n\n初始内容 apple。\n', 'utf8')
    writeFileSync(join(dir, '规范.md'), '---\ntitle: 规范\nsummary: 不索引\ntags: [规范]\nupdated: 2027-01-01\nindex: false\n---\n\n# 规范\n\n不出现在索引。\n', 'utf8')
    writeFileSync(join(dir, '损坏.md'), '没有 frontmatter 的文件\n', 'utf8')
    const service = new KbService(dir)
    const first = service.search('apple', 5)
    check('初始索引命中说明', first.hits[0]?.path === '说明.md' && first.totalDocs === 1, first)
    check('index:false 文档不进入索引', service.status().docs.every((d) => d.path !== '规范.md'))
    writeFileSync(join(dir, '说明.md'), '---\ntitle: 说明\nsummary: 缓存测试\ntags: [测试]\nupdated: 2027-01-02\n---\n\n# 说明\n\n更新内容 banana。\n', 'utf8')
    const future = new Date(Date.now() + 5000)
    utimesSync(join(dir, '说明.md'), future, future)
    const second = service.search('banana', 5)
    check('文档变更后指纹缓存自愈', second.hits[0]?.path === '说明.md' && second.hits[0]?.text.includes('banana'), second)
    const old = service.search('apple', 5)
    check('旧词不再命中', old.hits.length === 0)
    check('空目录报不可用', expectKbError(() => buildKbIndex(join(dir, '缺失')), 'RG_KB_UNAVAILABLE') !== null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('== 运行时技能加载与注册 ==')
{
  const loaded = loadRuntimeSkills({ skillsDir: join(repoRoot, 'skills'), kbRoot, version: '0.24.0-test' })
  check('加载两个技能无错误', loaded.skills.length === 2 && loaded.errors.length === 0, loaded.errors)
  check('技能名与 SKILL_SURFACE 一致', loaded.skills.map((s) => s.name).sort().join(',') === 'recency-guard-architecture,recency-guard-ops')
  check('KB_ROOT 占位符已替换', loaded.skills.every((s) => s.content.includes('{{KB_ROOT}}') === false && s.content.includes('kb')))
  check('resourceBase 指向知识库目录', loaded.skills.every((s) => s.resourceBase.kind === 'directory' && s.resourceBase.path.length > 0))
  const registered: string[] = []
  let effects = 0
  const fakeCtx = {
    effect(fn: () => unknown) {
      effects += 1
      fn()
    },
    skills: {
      register(skill: { name: string }) {
        registered.push(skill.name)
        return () => {}
      },
    },
  }
  const result = registerRuntimeSkills(fakeCtx, { pluginRoot: repoRoot, version: '0.24.0-test' })
  check('注册两个技能', result.registered === 2 && result.errors.length === 0 && registered.length === 2, result)
  check('返回实际注册名供契约自检登记', result.registeredNames.length === 2 && result.registeredNames.includes('recency-guard-ops'), result)
  check('注册经 ctx.effect 绑定生命周期', effects === 2)
  const degraded = registerRuntimeSkills({}, { pluginRoot: repoRoot })
  check('宿主无 skills 服务时诚实降级', degraded.registered === 0 && degraded.registeredNames.length === 0 && degraded.errors.some((e) => e.includes('skills')))
  const badDir = mkdtempSync(join(tmpdir(), 'rg-skill-unit-'))
  try {
    mkdirSync(join(badDir, 'skills'))
    writeFileSync(join(badDir, 'skills', 'bad.md'), '---\nname: Bad_Name\ndescription: x\nwhenToUse: y\n---\n\nbody\n', 'utf8')
    const bad = loadRuntimeSkills({ skillsDir: join(badDir, 'skills'), kbRoot: null })
    check('非法技能名被跳过并记录错误', bad.skills.length === 0 && bad.errors.length > 0)
  } finally {
    rmSync(badDir, { recursive: true, force: true })
  }
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)
