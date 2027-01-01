/** 知识库与技能质量门禁：frontmatter、中文文件名、链接、未完成标记、技能契约、索引同步。 */
import { validateAll } from './kb-lib.mjs'

const { errors, kbCount, skillCount } = validateAll()
if (errors.length === 0) {
  console.log(`PASS  知识库 ${kbCount} 篇索引文档 · 技能 ${skillCount} 个 · 索引已同步`)
  process.exit(0)
}
console.error(`kb:check 失败（${errors.length} 项）`)
for (const err of errors) console.error(`  FAIL  ${err}`)
process.exit(1)
