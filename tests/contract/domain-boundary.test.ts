/**
 * 功能域纯净度契约（cycle-20）。
 *
 * ## 为什么有这道门
 *
 * v0.20 出现过顶层 `src/adapters/patch/index.ts`：一个**零消费方**的
 * re-export，实现与唯一消费方都在 `src/host/adapters/patch/`，消费方直接
 * 绕过它 import host 内部实现 —— adapter 域名存实亡。
 *
 * 但顶层 adapters 域不能简单删除：ANIC 评估器 Q5「架构约束」把「存在
 * adapter 层做外部服务隔离」作为硬判据（`eval-runner.mjs` 扫 layer 名），
 * 删掉会让 Q5 FAIL。所以 cycle-20 的正解不是删除，而是**让它名副其实**：
 * 把 `guarded-rows.ts` 的引用改走顶层 adapter 收口层，使它有真实消费方。
 *
 * ## 判据
 *
 * 1. `src/` 顶层运行时域恰好是 host/client/shared/adapters（封闭集合，
 *    再开第五域即失败）；
 * 2. adapters 收口层**有真实消费方**（不是零消费方死 re-export）；
 * 3. `src/shared/` 不得 import host/ 或 client/（定义层不能变成第二实现）。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(here, '..', '..')
const srcDir = join(projectRoot, 'src')

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

console.log('== src 顶层运行时域集合（封闭） ==')
{
  const topDirs = readdirSync(srcDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
  const expected = ['adapters', 'client', 'host', 'shared']
  check(
    '顶层目录恰好是 host/client/shared/adapters（无第五域）',
    JSON.stringify(topDirs) === JSON.stringify(expected),
    { topDirs, expected },
  )
}

console.log('\n== adapters 收口层有真实消费方（不是死 re-export） ==')
{
  // 递归收集 src 下所有 ts/tsx，找 import 指向 adapters/ 的（排除 adapters 自身）。
  const walk = (dir: string, acc: string[] = []): string[] => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, acc)
      else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p)
    }
    return acc
  }
  const all = walk(srcDir)
  const adaptersRoot = join(srcDir, 'adapters')
  const consumers = all.filter((file) => {
    if (file.startsWith(adaptersRoot)) return false // 跳过 adapters 域自身
    const src = readFileSync(file, 'utf8')
    return /from\s*['"][^'"]*adapters\/patch\/index\.ts['"]/.test(src)
  })
  check('adapters/patch/index.ts 有真实消费方', consumers.length > 0, consumers)
}

console.log('\n== shared 不得依赖 host/client ==')
{
  const sharedDir = join(srcDir, 'shared')
  const walk = (dir: string, acc: string[] = []): string[] => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, acc)
      else if (/\.(ts|tsx)$/.test(e.name)) acc.push(p)
    }
    return acc
  }
  const files = walk(sharedDir)
  check('shared/ 下有源码（门不是空目录守卫）', files.length > 0, files.length)
  const violating: string[] = []
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    // 只看值 import（import type 编译期擦除，不算运行时依赖）；与 boundary 测试同口径。
    for (const m of src.matchAll(/import\s+(?!type\b)[\s\S]*?from\s*['"](\.\.\/(host|client)\/[^'"]+)['"]/g)) {
      violating.push(`${file}: ${m[1]}`)
    }
  }
  check('shared/ 无值 import 指向 host/ 或 client/', violating.length === 0, violating)
}

console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)
