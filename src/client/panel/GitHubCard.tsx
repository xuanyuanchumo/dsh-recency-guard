/**
 * 置顶的 GitHub 仓库信息与链接跳转卡片（cycle-36 前端重设计）。
 *
 * 为什么置顶：这是面板里唯一**不依赖任何观测数据**的块 —— 用户第一次打开
 * 面板、数据面全空时，最常要做的两件事是「看文档」与「反馈问题」。把它放在
 * 内容区最上方（KPI 之前），任何状态下都能一眼找到入口。
 *
 * 设计纪律
 * --------
 * - **纯展示**：URL 解析/白名单全在 `github-card-model.ts`，本组件只渲染
 *   模型给出的 `href`（恒为 `https://github.com/...`，见该文件的单测）。
 * - **安全外链**：一律 `target="_blank"` + `rel="noopener noreferrer"`，
 *   不让新页面通过 `window.opener` 反向操控宿主窗口。
 * - **诚实降级**：清单没声明合法仓库地址时返回 null（整卡不渲染），
 *   宁可不显示也不给一条 404 死链；版本缺失显示「版本未知」。
 * - **无障碍**：`<section aria-label>` + `<nav aria-label>`，图标 `aria-hidden`，
 *   链接文字自描述（不靠图标表意）；键盘焦点有可见 outline（见 CSS）。
 */

import type { ReactElement } from 'react'
import { t } from '../i18n/i18n.ts'
import { githubCardOf, type GitHubCardLink } from './github-card-model.ts'
import type { PanelSnapshotView } from './snapshot-view.ts'

const GITHUB_MARK_PATH =
  'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z'

function GitHubMark(): ReactElement {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden="true" focusable="false">
      <path fill="currentColor" d={GITHUB_MARK_PATH} />
    </svg>
  )
}

/** 外链指示箭头（右上 →）。 */
function ExternalArrow(): ReactElement {
  return (
    <svg className="rg-gh-arrow" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
      <path d="M5.5 3.5h7v7M12.5 3.5 3.5 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function renderLink(link: GitHubCardLink): ReactElement {
  return (
    <a
      key={link.key}
      className="rg-gh-link"
      href={link.href}
      target="_blank"
      rel="noopener noreferrer"
      title={`${t(`github.${link.key}`)} · ${t('github.externalHint')}`}
    >
      <span className="rg-gh-link-label">{t(`github.${link.key}`)}</span>
      <ExternalArrow />
    </a>
  )
}

export function GitHubCard({ snapshot }: { snapshot: Pick<PanelSnapshotView, 'diagnostics'> }): ReactElement | null {
  const card = githubCardOf({
    repositoryUrl: snapshot.diagnostics.repositoryUrl,
    issuesUrl: snapshot.diagnostics.issuesUrl,
    pluginVersion: snapshot.diagnostics.pluginVersion,
  })
  if (card === null) return null
  const version = card.version === null ? t('github.unknownVersion') : t('github.version', { version: card.version })
  return (
    <section className="rg-gh" aria-label={t('github.ariaLabel')}>
      <div className="rg-gh-head">
        <span className="rg-gh-mark" aria-hidden="true">
          <GitHubMark />
        </span>
        <div className="rg-gh-id">
          <span className="rg-gh-repo" title={card.slug}>
            {card.slug}
          </span>
          <span className="rg-gh-tagline">{t('github.tagline')}</span>
        </div>
        <span className="rg-gh-version" title={t('github.versionTitle')}>
          {version}
        </span>
      </div>
      <nav className="rg-gh-links" aria-label={t('github.linksLabel')}>
        {card.links.map(renderLink)}
      </nav>
    </section>
  )
}
