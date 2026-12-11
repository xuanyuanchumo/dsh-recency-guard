/**
 * 面板格式化辅助 —— 时刻/日期/路径/相对时间的纯格式化（无快照依赖）。
 *
 * cycle-22 从 panel-model.ts 按功能域拆出（方法体逐字搬迁，零行为变更）；
 * 原文件保留为纯 re-export 桶（消费方零改动）。
 */
import { t } from '../i18n/i18n.ts'

/** 时刻（HH:MM:SS）；无法解析时返回空串，由调用方决定显示什么。 */
export function formatClock(iso: string): string {
  return typeof iso === 'string' && iso.length >= 19 ? iso.slice(11, 19) : ''
}

/** 日期 + 时刻（YYYY-MM-DD HH:MM）。 */
export function formatDateTime(iso: string): string {
  if (typeof iso !== 'string' || iso.length < 16) return iso ?? ''
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

/**
 * 长路径的紧凑显示 —— 保留盘符/根与末两段，中间省略。
 *
 * 为什么不简单截断尾部：路径的**可归因部分在末尾**（项目目录名），
 * 截尾会把最重要的信息切掉，只剩一串相同的 `D:\Projects\TraeProj…`。
 */
export function shortenPath(path: string, max = 44): string {
  if (typeof path !== 'string' || path.length <= max) return path ?? ''
  // 分隔符沿用原路径的形态：Windows 用反斜杠、POSIX 用斜杠 —— 混用会让
  // 用户复制出来的路径无法直接粘贴使用（显示层不该发明新的分隔符）。
  const separator = path.includes('\\') ? '\\' : '/'
  const parts = path.split(/[\\/]/).filter((segment) => segment !== '')
  const tail = parts.slice(-2).join(separator)
  const head = parts[0] ?? ''
  const prefix = /^[a-zA-Z]:$/.test(head) ? head : path.startsWith('/') ? '' : head
  return `${prefix}${separator}…${separator}${tail}`
}

/**
 * 相对时间 —— 事件流里「3 分钟前」比「12:04:31」更快被理解。
 * 未来时间（时钟漂移）不显示负数，退回「刚刚」。
 */
export function agoLabel(iso: string, now = Date.now()): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return t('time.justNow')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('time.minutesAgo', { count: minutes })
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('time.hoursAgo', { count: hours })
  return t('time.daysAgo', { count: Math.round(hours / 24) })
}

/* ---------- v0.18 T16-14：执行操作记录投影 ---------- */

