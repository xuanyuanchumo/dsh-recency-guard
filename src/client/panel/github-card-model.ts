/**
 * GitHub 置顶卡片的纯模型 —— 从快照诊断里的仓库地址派生「仓库信息 + 跳转链接」。
 *
 * 为什么单独成模块（不写在组件里）
 * ------------------------------
 * 1. **安全边界必须可单测**：`repositoryUrl` / `issuesUrl` 来自插件清单
 *    （`package.json` 的 `repository.url` / `bugs.url`），属于**外部输入**。
 *    一个被篡改的清单若能把 `javascript:` 或任意域名塞进 `<a href>`，面板
 *    就是一个开放重定向 / 脚本注入面。这里只放行 `https://github.com/...`。
 * 2. **组件保持纯渲染**：`GitHubCard.tsx` 不解析 URL、不拼字符串，只渲染
 *    本模型给出的 `href`。
 *
 * 设计取舍
 * --------
 * - 不访问 GitHub API（不取 star 数 / 最新 release）：那需要网络权限与
 *   缓存/限流/离线降级一整套机制，而卡片要回答的是「这是哪个仓库、去哪看
 *   文档/提 issue/看更新」，静态链接 + 版本号已足够闭环。
 * - 清单没声明仓库地址（或地址不是 GitHub）⇒ 返回 `null`，**整张卡片不渲染**：
 *   宁可不显示，也不显示一个点了 404 的假链接。
 */

/** 卡片上的跳转入口（顺序即渲染顺序）。 */
export type GitHubLinkKey = 'repo' | 'issues' | 'releases' | 'changelog' | 'docs'

export interface GitHubCardLink {
  key: GitHubLinkKey
  /** 恒为 `https://github.com/...`（由本模块的白名单校验保证）。 */
  href: string
}

export interface GitHubCardModel {
  owner: string
  name: string
  /** `owner/name` 显示名。 */
  slug: string
  /** 仓库根 URL（无尾斜杠）。 */
  baseUrl: string
  /** 插件版本（来自快照 diagnostics；缺失为 null，绝不编造）。 */
  version: string | null
  links: GitHubCardLink[]
}

export interface GitHubCardInput {
  repositoryUrl?: string | null
  issuesUrl?: string | null
  pluginVersion?: string | null
}

interface ParsedRepo {
  owner: string
  name: string
  slug: string
  baseUrl: string
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/

/** 控制字符 / 空白：出现在 URL 里一律视为非法（不尝试「修好」它）。 */
const UNSAFE_URL_CHARS = /[\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069]/

/**
 * 解析 `owner/repo` 形态的 GitHub 仓库地址；不合规返回 null。
 *
 * 接受的形态（来自 npm 清单的常见写法）：
 * - `https://github.com/owner/repo`
 * - `git+https://github.com/owner/repo.git`
 * - `https://github.com/owner/repo/`（允许一个尾斜杠）
 *
 * 拒绝：非 https（含 http / git / ssh）、非 github.com 主机、带 userinfo/端口
 * （`https://github.com@evil.example/...` 这类经典混淆）、`..` 路径段、
 * 超过两段的路径（例如 `/tree/main` 这种子页面不当作仓库根）。
 *
 * 为什么不用 `new URL()`：它会把 `https://github.com\\@evil.example/x`、
 * `https://github.com:443/...`、大小写差异等边界「规范化」成看似合法的结果；
 * 这里的口径是**白名单**——只认逐字符匹配 `https://github.com/<owner>/<repo>[.git]`。
 */
export function parseGitHubRepo(raw: unknown): ParsedRepo | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text.length === 0 || text.length > 300) return null
  if (UNSAFE_URL_CHARS.test(text)) return null

  let rest = text
  // npm 习惯：`git+https://...` / `git://...`（后者不是 https，直接落到下面的匹配失败）
  if (rest.startsWith('git+')) rest = rest.slice(4)
  const prefix = 'https://github.com/'
  if (!rest.toLowerCase().startsWith(prefix)) return null
  let path = rest.slice(prefix.length)
  if (path.endsWith('/')) path = path.slice(0, -1)
  const segments = path.split('/')
  if (segments.length !== 2) return null
  let [owner, name] = segments
  if (name.endsWith('.git')) name = name.slice(0, -4)
  if (!OWNER_RE.test(owner) || !NAME_RE.test(name)) return null
  if (name === '.' || name === '..' || name.includes('..')) return null
  const baseUrl = `${prefix}${owner}/${name}`
  return { owner, name, slug: `${owner}/${name}`, baseUrl }
}

/**
 * 校验任意外部链接是否可安全放进 `<a href>`：只放行 `https://github.com/...`。
 *
 * 与 `parseGitHubRepo` 的区别：这里允许子路径（`/issues`、`/releases` 等），
 * 用于 `issuesUrl`。同样拒绝非 https、非 github.com、userinfo/端口、`..` 段。
 */
export function safeGitHubUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text.length === 0 || text.length > 400) return null
  if (UNSAFE_URL_CHARS.test(text)) return null
  const prefix = 'https://github.com/'
  if (!text.toLowerCase().startsWith(prefix)) return null
  const rest = text.slice(prefix.length)
  if (rest.length === 0) return null
  // 允许一个简单锚点（`#readme`），不允许查询串/额外 `#`（避免拼接歧义）。
  const hashAt = rest.indexOf('#')
  const pathPart = hashAt >= 0 ? rest.slice(0, hashAt) : rest
  if (hashAt >= 0 && !/^[A-Za-z0-9_-]+$/.test(rest.slice(hashAt + 1))) return null
  if (!/^[A-Za-z0-9._~\-/]+$/.test(pathPart)) return null
  const segments = pathPart.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  if (!OWNER_RE.test(segments[0])) return null
  if (segments.length >= 2 && !NAME_RE.test(segments[1])) return null
  return `${prefix}${rest}`
}

/**
 * 由快照诊断字段派生 GitHub 卡片模型；没有合法仓库地址时返回 null。
 *
 * 链接集合（全部派生自仓库根，白名单保证 https://github.com）：
 * - repo：仓库主页
 * - issues：清单声明了合法 `issuesUrl` 时用它，否则 `<repo>/issues`
 * - releases：发行版列表
 * - changelog：`CHANGELOG.md`（默认分支 main）
 * - docs：仓库 README（`#readme` 锚点）
 */
export function githubCardOf(input: GitHubCardInput): GitHubCardModel | null {
  const repo = parseGitHubRepo(input.repositoryUrl)
  if (repo === null) return null
  const issues = safeGitHubUrl(input.issuesUrl) ?? `${repo.baseUrl}/issues`
  const version = typeof input.pluginVersion === 'string' && input.pluginVersion.trim().length > 0 ? input.pluginVersion.trim() : null
  const links: GitHubCardLink[] = [
    { key: 'repo', href: repo.baseUrl },
    { key: 'issues', href: issues },
    { key: 'releases', href: `${repo.baseUrl}/releases` },
    { key: 'changelog', href: `${repo.baseUrl}/blob/main/CHANGELOG.md` },
    { key: 'docs', href: `${repo.baseUrl}#readme` },
  ]
  return { owner: repo.owner, name: repo.name, slug: repo.slug, baseUrl: repo.baseUrl, version, links }
}

/** 供组件/静态测试核对：`href` 必须是白名单内（不允许 javascript:/data: 等）。 */
export function isSafeHref(href: string): boolean {
  return safeGitHubUrl(href) !== null
}
