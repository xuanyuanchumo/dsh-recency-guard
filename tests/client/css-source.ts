/**
 * 样式契约测试的公共读取器。
 *
 * cycle-34 将 2060 行的 `src/client/styles.css` 按领域拆为
 * `src/client/styles/*.css`，由 `src/client/styles.ts` 按固定顺序拼接。
 * 这里保持与 `styles.ts` 相同的层叠顺序，供静态样式契约测试复用，
 * 避免各测试各自写一份路径列表再次漂移。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const stylesDir = join(here, '..', '..', 'src', 'client', 'styles')

/** 与 `src/client/styles.ts` 的 `PANEL_CSS` + `GRAPH_CSS` 层叠顺序一致。 */
export const STYLE_FILES = [
  'base.css',
  'controls.css',
  'github-card.css',
  'cards.css',
  'details.css',
  'graph.css',
  'recovery.css',
  'insights.css',
  'graph-overlay.css',
] as const

/** 读取全部样式并拼接为单一文本，行为等价于拆分前的 styles.css + GRAPH_CSS。 */
export function readAllStyles(): string {
  return STYLE_FILES.map((file) => readFileSync(join(stylesDir, file), 'utf8')).join('\n')
}
