/**
 * 置顶 GitHub 卡片的模型单测 + 前端静态契约（cycle-36）。
 *
 * 覆盖纪律：
 * - URL 解析是**安全边界**：非 https、非 github.com、userinfo 混淆、
 *   javascript:/data: 等一一钉死为 null；
 * - 派生链接全部落在 `https://github.com/<owner>/<repo>` 之下；
 * - 组件源码必须带 target="_blank" + rel="noopener noreferrer" 与 aria 语义；
 * - 卡片在面板里的位置是「置顶」：GitHubCard 出现在 KpiStrip 之前。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { githubCardOf, isSafeHref, parseGitHubRepo, safeGitHubUrl } from '../../src/client/panel/github-card-model.ts'
import { readAllStyles } from './css-source.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const component = readFileSync(join(root, 'src/client/panel/GitHubCard.tsx'), 'utf8')
const panel = readFileSync(join(root, 'src/client/panel/GuardPanel.tsx'), 'utf8')
const insight = readFileSync(join(root, 'src/client/panel/InsightCards.tsx'), 'utf8')
const stylesTs = readFileSync(join(root, 'src/client/styles.ts'), 'utf8')
const styles = readAllStyles()
const zh = JSON.parse(readFileSync(join(root, 'locale/zh.json'), 'utf8')) as Record<string, Record<string, string>>
const en = JSON.parse(readFileSync(join(root, 'locale/en.json'), 'utf8')) as Record<string, Record<string, string>>

console.log('\n[parseGitHubRepo：接受清单里的常见写法]')
{
  const plain = parseGitHubRepo('https://github.com/xuanyuanchumo/dsh-recency-guard')
  check('https 标准形态', plain?.slug === 'xuanyuanchumo/dsh-recency-guard' && plain.baseUrl === 'https://github.com/xuanyuanchumo/dsh-recency-guard')
  const gitPlus = parseGitHubRepo('git+https://github.com/xuanyuanchumo/dsh-recency-guard.git')
  check('git+https + .git 后缀', gitPlus?.slug === 'xuanyuanchumo/dsh-recency-guard')
  const trailing = parseGitHubRepo('https://github.com/xuanyuanchumo/dsh-recency-guard/')
  check('允许一个尾斜杠', trailing?.slug === 'xuanyuanchumo/dsh-recency-guard')
  check('名字带点/下划线/连字符', parseGitHubRepo('https://github.com/a-b/c.d_e-f')?.name === 'c.d_e-f')
  check('前后空白被裁掉', parseGitHubRepo('  https://github.com/a/b  ')?.slug === 'a/b')
}

console.log('\n[parseGitHubRepo：拒绝一切非白名单形态]')
{
  const bad: Array<[string, unknown]> = [
    ['http 明文', 'http://github.com/a/b'],
    ['ssh 协议', 'git@github.com:a/b.git'],
    ['git 协议', 'git://github.com/a/b.git'],
    ['非 github 主机', 'https://gitlab.com/a/b'],
    ['子域仿冒', 'https://github.com.evil.example/a/b'],
    ['userinfo 混淆', 'https://github.com@evil.example/a/b'],
    ['端口', 'https://github.com:443/a/b'],
    ['查询串', 'https://github.com/a/b?x=1'],
    ['子页面路径', 'https://github.com/a/b/tree/main'],
    ['路径穿越', 'https://github.com/a/..'],
    ['javascript 协议', 'javascript:alert(1)'],
    ['data 协议', 'data:text/html,<script>alert(1)</script>'],
    ['控制字符', 'https://github.com/a/b\u0000'],
    ['bidi 控制符', 'https://github.com/a/b\u202e'],
    ['空串', ''],
    ['非字符串', { url: 'https://github.com/a/b' }],
    ['null', null],
    ['undefined', undefined],
    ['超长', 'https://github.com/a/' + 'b'.repeat(400)],
  ]
  for (const [name, input] of bad) {
    check(`拒绝：${name}`, parseGitHubRepo(input) === null, input)
  }
}

console.log('\n[safeGitHubUrl：子路径与锚点]')
{
  check('允许 issues 子路径', safeGitHubUrl('https://github.com/a/b/issues') === 'https://github.com/a/b/issues')
  check('允许 #readme 锚点', isSafeHref('https://github.com/a/b#readme'))
  check('拒绝 javascript:', safeGitHubUrl('javascript:alert(1)') === null)
  check('拒绝查询串', safeGitHubUrl('https://github.com/a/b?tab=1') === null)
  check('拒绝空路径段', safeGitHubUrl('https://github.com/a//issues') === null)
  check('拒绝 ../ 路径段', safeGitHubUrl('https://github.com/a/../b') === null)
}

console.log('\n[githubCardOf：仓库信息与五个跳转入口]')
{
  const card = githubCardOf({
    repositoryUrl: 'git+https://github.com/xuanyuanchumo/dsh-recency-guard.git',
    issuesUrl: 'https://github.com/xuanyuanchumo/dsh-recency-guard/issues',
    pluginVersion: '0.25.0',
  })
  check('解析成功', card !== null)
  check('slug 正确', card?.slug === 'xuanyuanchumo/dsh-recency-guard')
  check('版本原样透传', card?.version === '0.25.0')
  check('五个入口齐备且有序', JSON.stringify(card?.links.map((l) => l.key)) === '["repo","issues","releases","changelog","docs"]')
  check('全部 href 通过白名单', (card?.links ?? []).every((l) => l.href.startsWith('https://github.com/xuanyuanchumo/dsh-recency-guard') && isSafeHref(l.href)))
  const href = (key: string): string | undefined => card?.links.find((l) => l.key === key)?.href
  check('repo 链接', href('repo') === 'https://github.com/xuanyuanchumo/dsh-recency-guard')
  check('issues 使用清单声明的地址', href('issues') === 'https://github.com/xuanyuanchumo/dsh-recency-guard/issues')
  check('releases 链接', href('releases') === 'https://github.com/xuanyuanchumo/dsh-recency-guard/releases')
  check('changelog 指向 main 分支', href('changelog') === 'https://github.com/xuanyuanchumo/dsh-recency-guard/blob/main/CHANGELOG.md')
  check('docs 指向 README', href('docs') === 'https://github.com/xuanyuanchumo/dsh-recency-guard#readme')
}

console.log('\n[githubCardOf：诚实降级与安全过滤]')
{
  check('无仓库地址 ⇒ null（不显示假链接）', githubCardOf({}) === null)
  check('非法仓库地址 ⇒ null', githubCardOf({ repositoryUrl: 'javascript:alert(1)' }) === null)
  const noIssues = githubCardOf({ repositoryUrl: 'https://github.com/a/b', issuesUrl: 'javascript:alert(1)' })
  check('非法 issuesUrl 被忽略并回退到仓库 issues', noIssues?.links.find((l) => l.key === 'issues')?.href === 'https://github.com/a/b/issues')
  const noVersion = githubCardOf({ repositoryUrl: 'https://github.com/a/b', pluginVersion: '  ' })
  check('空白版本 ⇒ null（不编造版本号）', noVersion?.version === null)
  const otherIssues = githubCardOf({ repositoryUrl: 'https://github.com/a/b', issuesUrl: 'https://github.com/a/b/issues/new/choose' })
  check('子路径 issuesUrl 被保留', otherIssues?.links.find((l) => l.key === 'issues')?.href === 'https://github.com/a/b/issues/new/choose')
}

console.log('\n[组件源码：外链安全与无障碍]')
{
  check('外链带 target=_blank', component.includes('target="_blank"'))
  check('外链带 rel="noopener noreferrer"', component.includes('rel="noopener noreferrer"'))
  check('href 只来自模型（不直接拼快照字段）', component.includes('href={link.href}') && !component.includes('href={snapshot'))
  check('section 有 aria-label', component.includes('aria-label={t(\'github.ariaLabel\')}'))
  check('nav 有 aria-label', component.includes('aria-label={t(\'github.linksLabel\')}'))
  check('装饰图标 aria-hidden', /aria-hidden="true"/.test(component) && /GitHubMark/.test(component))
  check('卡片根节点使用 rg-gh 类', component.includes('className="rg-gh"'))
  check('无仓库地址时整卡不渲染（返回 null）', component.includes('if (card === null) return null'))
}

console.log('\n[置顶位置：GitHubCard 在 KpiStrip 之前]')
{
  const ghAt = panel.indexOf('<GitHubCard snapshot={snapshot} />')
  const kpiAt = panel.indexOf('<KpiStrip snapshot={snapshot} />')
  check('GuardPanel 渲染 GitHubCard', ghAt >= 0)
  check('GitHubCard 紧邻并位于 KpiStrip 之前（置顶）', ghAt >= 0 && kpiAt > ghAt)
}

console.log('\n[样式：注册、响应式、焦点与减动效]')
{
  check('styles.ts 导入 github-card.css', stylesTs.includes("import githubCardCss from './styles/github-card.css'"))
  check('PANEL_CSS 包含 github-card.css', /PANEL_CSS = \[[\s\S]*?githubCardCss[\s\S]*?\]/.test(stylesTs))
  check('主题变量着色（不写死颜色）', /var\(--dsw-alias-brand-primary\)/.test(styles) && /\.rg-gh \{/.test(styles))
  check('链接有可见焦点环', /\.rg-gh-link:focus-visible \{[^}]*outline:/.test(styles))
  check('窄形态响应式（data-form=narrow）', /\.rg-panel\[data-form='narrow'\] \.rg-gh \{/.test(styles))
  check('遵守 prefers-reduced-motion', /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.rg-gh-link/.test(styles))
}

console.log('\n[诊断卡清理：不再重复 issues 按钮，外链统一 noopener]')
{
  check('DiagnosticsBody 不再渲染 rg-issues-button', !insight.includes('rg-issues-button'))
  check('DiagnosticsBody 外链使用 rel="noopener noreferrer"', insight.includes('rel="noopener noreferrer"'))
}

console.log('\n[文案：中英齐备且键集一致]')
{
  const zhKeys = Object.keys(zh.github ?? {}).sort()
  const enKeys = Object.keys(en.github ?? {}).sort()
  check('zh 有 github 段', zhKeys.length > 0)
  check('en 有 github 段', enKeys.length > 0)
  check('两语键集一致', JSON.stringify(zhKeys) === JSON.stringify(enKeys), { zhKeys, enKeys })
  for (const key of ['repo', 'issues', 'releases', 'changelog', 'docs', 'version', 'tagline']) {
    check(`github.${key} 两语非空`, Boolean(zh.github?.[key]) && Boolean(en.github?.[key]))
  }
}

console.log(failures === 0 ? '\nALL PASS\n' : `\n${failures} FAILURES\n`)
process.exit(failures === 0 ? 0 : 1)
