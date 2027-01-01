/**
 * 知识库工具 action（kb-search / kb-read）的 Host 层测试：不依赖真实 Cordis 运行时，
 * 直接验证分派、渲染、错误码与降级语义。
 */
import { join } from 'node:path'
import { dispatchToolAction, renderToolOutcome, type ToolDispatchDeps } from '../../src/host/surface/tool-dispatch.ts'
import { KbService } from '../../src/host/knowledge/kb-service.ts'
import { TOOL_SURFACE } from '../../src/host/capability/capability.ts'
import { titleForAction, describeCallArgs } from '../../src/host/surface/tool-presentation.ts'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

function baseDeps(kb?: KbService): ToolDispatchDeps {
  return {
    status: async () => ({}),
    recoverNow: async () => ({}),
    restore: async () => ({}),
    reenable: async () => ({}),
    archiveReset: async () => ({}),
    archives: async () => ({}),
    reloadSelf: () => ({}),
    store: {
      readJournal: async () => [],
      listBackupEntries: async () => [],
      listVersionedBackupBundles: async () => [],
      append: async () => {},
    } as unknown as ToolDispatchDeps['store'],
    kb,
  }
}

async function main() {
  check('工具表面声明两个 kb action', TOOL_SURFACE.actions.includes('kb-search') && TOOL_SURFACE.actions.includes('kb-read'))
  check('展示标题覆盖 kb action', titleForAction('kb-search').includes('知识库') && titleForAction('kb-read').includes('知识库'))
  check('展示参数摘要包含检索词', describeCallArgs({ action: 'kb-search', query: '热重载' }).includes('热重载'))
  const kb = new KbService(join(process.cwd(), 'kb'))
  const deps = baseDeps(kb)

  const empty = await dispatchToolAction(deps, 'kb-search', { query: '' })
  check('空 query 成功返回目录', empty.ok === true && Array.isArray((empty as any).docs) && (empty as any).docs.length >= 10)
  check('规范结果顶层有 totalDocs', (empty as any).totalDocs >= 10 && (empty as any).action === 'kb-search')
  check('渲染文本包含知识库标题', renderToolOutcome(empty).includes('知识库'))

  const hit = await dispatchToolAction(deps, 'kb-search', { query: 'allowBuilds', limit: 2 })
  check('检索成功且 limit 生效', hit.ok === true && (hit as any).hits.length <= 2 && (hit as any).total >= 1)
  check('命中路径是相对文件名', (hit as any).hits.every((h: any) => !h.path.includes('..') && !h.path.includes(':')))

  const read = await dispatchToolAction(deps, 'kb-read', { file: '排障指南.md', line: 1, limit: 5 })
  check('读取成功且行数正确', read.ok === true && (read as any).contentLines.length === 5 && (read as any).startLine === 1)
  check('顶层不与结构字段冲突', typeof (read as any).docSummary === 'string' && typeof (read as any).summary === 'string')
  check('渲染文本包含行号', renderToolOutcome(read).includes('|'))

  const missing = await dispatchToolAction(deps, 'kb-read', { file: '../package.json' })
  check('非法路径返回 ok:false 且不抛异常', missing.ok === false && (missing as any).error.code === 'RG_KB_FILE_NOT_FOUND')

  const degraded = await dispatchToolAction(baseDeps(undefined), 'kb-search', { query: 'x' })
  check('kb 缺席返回诚实降级', degraded.ok === false && (degraded as any).error.code === 'RG_KB_UNAVAILABLE')

  let missingQueryError = ''
  try {
    await dispatchToolAction(deps, 'kb-search', {})
  } catch (error) {
    missingQueryError = error instanceof Error ? error.message : String(error)
  }
  check('缺 query 抛带错误码与补救的调用错误', missingQueryError.includes('RG_KB_MISSING_QUERY') && missingQueryError.includes('补救'))

  let missingFileError = ''
  try {
    await dispatchToolAction(deps, 'kb-read', {})
  } catch (error) {
    missingFileError = error instanceof Error ? error.message : String(error)
  }
  check('缺 file 抛带错误码与补救的调用错误', missingFileError.includes('RG_KB_MISSING_FILE') && missingFileError.includes('补救'))

  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
  process.exit(failures === 0 ? 0 : 1)
}

void main()
