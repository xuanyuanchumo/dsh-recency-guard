import type { CapabilityRecord } from './capability.ts'
import { SKILL_SURFACE } from './capability.ts'

/**
 * 知识库与运行时技能能力规格（cycle-35，抽取成独立模块避免数据文件膨胀）。
 *
 * 关系：observe.knowledge 生产知识事实 → 两个工具 action 与技能注册消费。
 * 技能通过宿主可选 `skills` 服务对外暴露，名称来自 SKILL_SURFACE 单一声明。
 */
export const KNOWLEDGE_CAPABILITY_SPECS: readonly CapabilityRecord[] = [
  {
    id: 'guard.observe.knowledge',
    title: '知识库索引',
    summary: '按需扫描 kb/*.md，建立带中文分词的 BM25 索引并按指纹缓存',
    produces: 'knowledge',
    carrier: 'file',
    consumes: [],
    consumedBy: ['guard.tool.kb-search', 'guard.tool.kb-read', 'guard.present.skills'],
    stage: 'monitoring',
    exposed: false,
  },
  {
    id: 'guard.tool.kb-search',
    title: '知识库检索',
    summary: '按中文/英文关键词检索内置知识库并返回带行号的片段',
    produces: 'knowledge',
    carrier: 'tool',
    consumes: ['guard.observe.knowledge'],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedActions: ['kb-search'],
    hostServices: ['tools'],
  },
  {
    id: 'guard.tool.kb-read',
    title: '知识库阅读',
    summary: '按索引白名单读取知识库文件的有界行窗口，拒绝越界路径',
    produces: 'knowledge',
    carrier: 'tool',
    consumes: ['guard.observe.knowledge'],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    exposedAs: 'recency_guard',
    exposedActions: ['kb-read'],
    hostServices: ['tools'],
  },
  {
    id: 'guard.present.skills',
    title: '运行时专业技能',
    summary: '把 skills/*.md 注册到宿主可选 skills 服务，缺席时降级',
    produces: 'knowledge',
    carrier: 'event',
    consumes: ['guard.observe.knowledge'],
    consumedBy: [],
    stage: 'monitoring',
    exposed: true,
    exposedAs: SKILL_SURFACE.names[0],
    exposedAlsoAs: SKILL_SURFACE.names.slice(1),
    hostServices: ['skills'],
  },
]
