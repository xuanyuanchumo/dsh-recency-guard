/**
 * 代码规模边界门（cycle-35）。
 *
 * 团队规范：单文件 300 行预警、400 行硬上限。历史超长文件是已有技术债
 * （TD-68），列在精确基线中按路径放行，但**禁止新增文件进入基线**，且基线
 * 只允许缩小。只扫描运行时源码 `src/`；文档、测试与脚本不计入代码边界。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcRoot = join(repoRoot, 'src')
const HARD_LIMIT = 400
const WARN_LIMIT = 300

/**
 * 历史超长文件基线（TD-68，只减不增）。
 *
 * 2027-01-01（v0.24.0）以全仓精确扫描重建：旧基线只登记了 16 个 >500 行文件，
 * 遗漏了 10 个 400–500 行历史文件；这里全部纳入精确行数基线，任何增长都失败。
 * 新文件不得加入本表；后续轮次拆分后应同步下调或移除对应条目。
 */
const GRANDFATHERED = new Map([
  ['src/client/graph/GraphParts.tsx', 704],
  ['src/client/graph/GuardGraph.tsx', 1316],
  ['src/client/graph/graph-interaction.ts', 433],
  ['src/client/graph/graph-model.ts', 575],
  ['src/client/graph/viewport.ts', 594],
  ['src/client/panel/GuardPanel.tsx', 870],
  ['src/client/panel/panel-cards-decisions.tsx', 433],
  ['src/client/styles/details.css', 454],
  ['src/client/styles/graph.css', 411],
  ['src/host/capability/capability-specs-data.ts', 470],
  ['src/host/core/isolation.ts', 553],
  ['src/host/core/lifecycle.ts', 551],
  ['src/host/data/store.ts', 719],
  ['src/host/guard/conflict-declarations.ts', 413],
  ['src/host/guard/guarded-rows.ts', 477],
  ['src/host/guard/lifecycle-actions.ts', 675],
  ['src/host/guard/recency-facts.ts', 404],
  ['src/host/guard/recovery-policy.ts', 522],
  ['src/host/observe/observability.ts', 842],
  ['src/host/observe/observations.ts', 451],
  ['src/host/observe/preventive.ts', 431],
  ['src/host/risk/risk-calibration.ts', 687],
  ['src/host/surface/routes.ts', 527],
  ['src/host/surface/snapshot.ts', 702],
  ['src/host/surface/tool-text.ts', 502],
  ['src/index.ts', 538],
])

function collect(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collect(full, acc)
    else if (/\.(ts|tsx|css)$/.test(entry.name)) acc.push(full)
  }
  return acc
}

const files = collect(srcRoot).sort()
let failures = 0
let warnings = 0
let grandfathered = 0
let baselineGrowth = 0

for (const full of files) {
  const rel = relative(repoRoot, full).replace(/\\/g, '/')
  const lines = readFileSync(full, 'utf8').split('\n').length
  const baseline = GRANDFATHERED.get(rel)
  if (baseline !== undefined) {
    grandfathered += 1
    if (lines > baseline) {
      failures += 1
      baselineGrowth += 1
      console.error(`  FAIL  ${rel}: ${lines} 行，超过历史基线 ${baseline}（基线只减不增）`)
    }
    continue
  }
  if (lines > HARD_LIMIT) {
    failures += 1
    console.error(`  FAIL  ${rel}: ${lines} 行，超过硬上限 ${HARD_LIMIT}；按领域拆分，禁止加入历史基线`)
  } else if (lines > WARN_LIMIT) {
    warnings += 1
    console.warn(`  WARN  ${rel}: ${lines} 行，超过预警线 ${WARN_LIMIT}`)
  }
}

for (const rel of GRANDFATHERED.keys()) {
  const full = join(repoRoot, rel)
  try {
    readFileSync(full)
  } catch {
    console.warn(`  WARN  基线中的 ${rel} 已不存在，可从 GRANDFATHERED 移除`)
  }
}

console.log(
  `boundaries: ${files.length} 个源文件 · 历史基线 ${grandfathered} 个 · 预警 ${warnings} 个 · 失败 ${failures} 个` +
    (baselineGrowth > 0 ? ` · 基线增长 ${baselineGrowth} 个` : ''),
)
process.exit(failures === 0 ? 0 : 1)
