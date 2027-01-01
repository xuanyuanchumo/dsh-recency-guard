/** 生成 kb/索引.json（确定性 JSON）；只依赖 Node 内置模块。 */
import { writeFileSync } from 'node:fs'
import { buildIndexObject, indexPath, serializeIndex, validateAll } from './kb-lib.mjs'

const index = buildIndexObject()
writeFileSync(indexPath, serializeIndex(index), 'utf8')
console.log(`kb:build ok — ${index.docs.length} 篇索引文档 → kb/索引.json`)

if (process.argv.includes('--check')) {
  const result = validateAll()
  if (result.errors.length > 0) {
    for (const err of result.errors) console.error(`  FAIL  ${err}`)
    process.exit(1)
  }
  console.log('kb:build --check ok')
}
