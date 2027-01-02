/**
 * 图几何与交互原语 —— 命中测试、边裁剪、曲线路径、平行边、搜索。
 *
 * cycle-36 自 viewport.ts 拆出（594 行 → 视口变换 250 行 + 几何交互 330 行）。
 * 边界：本文件只做「图上两个元素之间怎么画/怎么点中/怎么搜」的纯计算，
 * 不持有视口状态；视口变换原语（zoom/pan/fit/clamp）留在 viewport.ts。
 *
 * 依赖方向：本文件 `import type { Point } from './viewport.ts'`（仅类型），
 * viewport.ts 再 re-export 本文件全部公开符号 —— 既有 `from './viewport.ts'`
 * 的调用方与测试零改动，且**没有值依赖环**。
 */
import type { Point } from './viewport.ts'

/**
 * 命中测试 —— 找出被点击的节点。
 *
 * 数据结构：把节点索引成**网格**（cell size = 节点最大尺寸），
 * 查询时只检查点击位置所在格与相邻格，而不是扫描全部节点。
 * 复杂度从 O(N) 降到 O(1)（节点均匀分布时）。
 *
 * @param nodes 节点（含 x/y 与尺寸）
 * @param point 世界坐标
 */
export interface HitNode {
  id: string
  x: number
  y: number
  w: number
  h: number
}

/** 命中测试的容差（世界坐标像素）。 */
export const HIT_TOLERANCE = 6

/**
 * 网格索引 —— 节点按所在格分组。
 *
 * 数据结构选择：哈希网格（Map<cellKey, node[]>）而非四叉树。
 * 理由：节点规模在几十~几百，网格的构建是 O(N)、查询是 O(1)，
 * 且**实现只有二十行**；四叉树在这个规模上收益微乎其微，
 * 却是数百行难以验证的代码。
 */
export class SpatialGrid {
  private readonly cells = new Map<string, HitNode[]>()
  private readonly cellSize: number

  constructor(nodes: readonly HitNode[], cellSize = 120) {
    this.cellSize = cellSize
    for (const node of nodes) {
      const key = this.keyOf(node.x + node.w / 2, node.y + node.h / 2)
      const list = this.cells.get(key) ?? []
      list.push(node)
      this.cells.set(key, list)
    }
  }

  private keyOf(x: number, y: number): string {
    return `${Math.floor(x / this.cellSize)}:${Math.floor(y / this.cellSize)}`
  }

  /** 命中测试：返回点击位置上的节点（没有则 null）。 */
  hit(point: Point, tolerance = HIT_TOLERANCE): HitNode | null {
    const cx = Math.floor(point.x / this.cellSize)
    const cy = Math.floor(point.y / this.cellSize)
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const list = this.cells.get(`${cx + dx}:${cy + dy}`)
        if (!list) continue
        for (const node of list) {
          if (
            point.x >= node.x - tolerance &&
            point.x <= node.x + node.w + tolerance &&
            point.y >= node.y - tolerance &&
            point.y <= node.y + node.h + tolerance
          ) {
            return node
          }
        }
      }
    }
    return null
  }
}

/**
 * 把线段端点裁剪到矩形边界 —— 边的箭头贴在节点卡片边缘而不是扎进卡片中心。
 *
 * 数学：把线段参数化为 P(t) = A + t·(B−A)，对节点的四条边界各解一次
 * 线性方程，取**靠近 B 端**的合法 t（0≤t≤1），没有交点就退回原端点。
 *
 * 为什么不用「按中心角旋转」的近似：矩形不是圆，角度法在长边中点处
 * 会留出肉眼可见的缝隙或穿模；解析求交是 O(1) 且逐像素精确。
 */
export function clipToRect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  rect: { x: number; y: number; w: number; h: number },
): { x: number; y: number } {
  const dx = bx - ax
  const dy = by - ay
  // 四条边界：x = rect.x、x = rect.x+w、y = rect.y、y = rect.y+h。
  const candidates: Array<{ t: number }> = []
  if (dx !== 0) {
    candidates.push({ t: (rect.x - ax) / dx })
    candidates.push({ t: (rect.x + rect.w - ax) / dx })
  }
  if (dy !== 0) {
    candidates.push({ t: (rect.y - ay) / dy })
    candidates.push({ t: (rect.y + rect.h - ay) / dy })
  }
  // 合法交点：参数在 [0,1] 且交点确实落在矩形上（浮点容差 1e-6）。
  // 取**最小** t —— 线段第一次触碰矩形边界的地方（进入点）。
  // 取最大 t 会得到「离开点」：B 在矩形内部时它就是 B 自己，等于没裁。
  let best = Infinity
  for (const { t } of candidates) {
    if (t < 0 || t > 1) continue
    const x = ax + t * dx
    const y = ay + t * dy
    const inside =
      x >= rect.x - 1e-6 && x <= rect.x + rect.w + 1e-6 && y >= rect.y - 1e-6 && y <= rect.y + rect.h + 1e-6
    if (inside && t < best) best = t
  }
  if (!Number.isFinite(best)) return { x: bx, y: by }
  return { x: ax + best * dx, y: ay + best * dy }
}

/**
 * 邻接追溯 —— 从某个节点出发，沿边找到可达的其它节点。
 *
 * 算法：**BFS**（广度优先）而非 DFS —— BFS 给出的是「最少跳数可达」，
 * 正好对应用户心里的「直接相关」；DFS 会先走到很远的节点，用户会以为
 * 「这个和那个没关系」。
 *
 * 复杂度 O(V + E)。
 */
export function traceFrom(
  startId: string,
  edges: ReadonlyArray<{ from: string; to: string }>,
  direction: 'outgoing' | 'incoming' | 'both' = 'outgoing',
): Set<string> {
  const adjacency = new Map<string, string[]>()
  const push = (from: string, to: string): void => {
    const list = adjacency.get(from) ?? []
    list.push(to)
    adjacency.set(from, list)
  }
  for (const edge of edges) {
    if (direction === 'outgoing' || direction === 'both') push(edge.from, edge.to)
    if (direction === 'incoming' || direction === 'both') push(edge.to, edge.from)
  }
  const visited = new Set<string>([startId])
  const queue: string[] = [startId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const next of adjacency.get(current) ?? []) {
      if (visited.has(next)) continue
      visited.add(next)
      queue.push(next)
    }
  }
  return visited
}

/**
 * 曲线边的 SVG 路径 —— 二次贝塞尔（Q 指令）。
 *
 * 为什么用二次而不是三次贝塞尔：一条边的形状只需要一个控制点来表达
 * 「往哪边弯、弯多少」，二次贝塞尔的中间点公式（t=0.5 时 0.25A+0.5C+0.25B）
 * 也是闭式的，标签定位无需数值积分。三次贝塞尔多出的一个控制点在这里
 * 只会增加「两个端各调一个参数」的对齐负担。
 *
 * curvature 为 0（或两端重合）时退化为直线 —— 与旧行为逐字节一致，
 * 老测试不用改。
 */
export function curveControl(ax: number, ay: number, bx: number, by: number, curvature: number): Point {
  const dx = bx - ax
  const dy = by - ay
  const length = Math.hypot(dx, dy)
  if (curvature === 0 || length < 1e-6) return { x: (ax + bx) / 2, y: (ay + by) / 2 }
  // 单位法向量（垂直于连线方向）：把控制点从线段中点沿法线推开。
  const nx = -dy / length
  const ny = dx / length
  return { x: (ax + bx) / 2 + nx * curvature, y: (ay + by) / 2 + ny * curvature }
}

export function curveEdgePath(ax: number, ay: number, bx: number, by: number, curvature = 0): string {
  const c = curveControl(ax, ay, bx, by, curvature)
  if (curvature === 0) return `M ${ax} ${ay} L ${bx} ${by}`
  return `M ${ax} ${ay} Q ${c.x} ${c.y} ${bx} ${by}`
}

/**
 * 平行边索引 —— 同一对端点（不分方向）之间已有多少条同伙边。
 *
 * 纯函数：输入边的顺序即遍历顺序，输出与输入同长；第 i 条边的值 =
 * 在它之前与它共享同一端点对（from-to 或 to-from 视为同一对）的边数。
 * 供 parallelCurvature 把同一对端点的多条边错开成不同弯曲方向。
 */
export function parallelIndexes(edges: ReadonlyArray<{ from: string; to: string }>): number[] {
  const seen = new Map<string, number>()
  const out: number[] = []
  for (const edge of edges) {
    const key = edge.from < edge.to ? `${edge.from}\u0000${edge.to}` : `${edge.to}\u0000${edge.from}`
    const index = seen.get(key) ?? 0
    out.push(index)
    seen.set(key, index + 1)
  }
  return out
}

/** 二次贝塞尔在 t=0.5 处的点（闭式：0.25·A + 0.5·C + 0.25·B）。 */
export function midpointOfQuadratic(
  ax: number,
  ay: number,
  cx: number,
  cy: number,
  bx: number,
  by: number,
): Point {
  return {
    x: 0.25 * ax + 0.5 * cx + 0.25 * bx,
    y: 0.25 * ay + 0.5 * cy + 0.25 * by,
  }
}

/**
 * 平行边的曲率分配 —— 同一对端点之间的第 i 条边弯向交替、幅度递增。
 *
 * 序列：i=0 → 0（直线），i=1 → +18，i=2 → −18，i=3 → +36 ……
 * 奇偶交替保证两条平行边一左一右分开，而不是挤在同一次弯曲里。
 * 返回 0 表示用直线（与唯一边一致），因此常见情形（无平行边）零成本。
 */
export function parallelCurvature(parallelIndex: number, unit = 18): number {
  if (parallelIndex <= 0) return 0
  const magnitude = Math.ceil(parallelIndex / 2) * unit
  return parallelIndex % 2 === 1 ? magnitude : -magnitude
}

/**
 * 搜索匹配 —— 按 id / 标签 / 引用对象做大小写不敏感的子串匹配。
 *
 * 返回按「id 精确 → 前缀 → 子串」优先级排序的节点列表：输入 `panel`
 * 时精确 id 优先于标签里碰巧含 panel 的节点，避免「定位」跳到错误的节点。
 *
 * `limit` 缺省是 `Infinity` 而不是 8：此前的 8 是**数据层**截断 ——
 * 匹配 20 个时界面说「第 1/8 个」、回车只在前 8 个里循环，
 * 剩下 12 个既看不见也跳不到（CLAUDE.md 记过的「报 N 只列 5」同款缺陷）。
 * 显示上限交给 `searchSummary`（渲染层），这里只负责「全部命中」。
 */
export function matchNodes<T extends { id: string; label: string; ref?: string }>(
  nodes: readonly T[],
  query: string,
  limit = Number.POSITIVE_INFINITY,
): T[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  const scored: Array<{ node: T; rank: number }> = []
  for (const node of nodes) {
    const id = node.id.toLowerCase()
    const label = node.label.toLowerCase()
    const ref = (node.ref ?? '').toLowerCase()
    let rank: number | null = null
    if (id === q || ref === q) rank = 0
    else if (id.startsWith(q) || ref.startsWith(q)) rank = 1
    else if (label.startsWith(q)) rank = 2
    else if (id.includes(q) || ref.includes(q) || label.includes(q)) rank = 3
    if (rank !== null) scored.push({ node, rank })
  }
  scored.sort((a, b) => a.rank - b.rank || a.node.id.localeCompare(b.node.id))
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : scored.length
  return scored.slice(0, cap).map((s) => s.node)
}

/**
 * 搜索结果摘要 —— 全量命中与「先显示几条」分离（截断只发生在渲染层）。
 *
 * 为什么需要一个显式的摘要对象而不是让组件自己 slice：组件里 `slice(0,8)`
 * 与「总数是 20」这两件事一旦由两处代码各算各的，就会出现「指示器说 1/20、
 * 列表只有 8 行、回车跳到第 9 个时列表里根本没有这一行」这类自相矛盾的 UI
 * （此前 limit=8 同时扮演「显示上限」和「循环范围」，第 9~20 个既看不见也跳不到）。
 * 一次成型 ⇒ 三个数必然同源。
 *
 * 显示的是**窗口**而不是固定前缀：游标在前 cap 个之内时窗口就是前缀
 * （常见情形，看到的仍是相关度最高的几条）；游标越界时窗口**刚好滑动到
 * 容得下当前命中**，于是当前行永远在列表里可见，而排序不被打乱。
 *
 * 游标（cursor）是**单调递增的跳转计数**，不是数组下标 —— 取模由这里做，
 * 组件只管 +1，所以「删过节点导致下标超界」不会跳到 undefined。
 */
export interface SearchSummary<T> {
  /** 全部命中（**不截断**：回车要能循环到每一个）。 */
  all: T[]
  /** 当前显示的行（排名连续的窗口，含当前命中）。 */
  visible: T[]
  /** 命中总数（= all.length，冗余保留是为了让调用方不必再算一次）。 */
  total: number
  /** 被省略的行数（>0 时渲染层必须给出「省略 N 条 + 展开」）。 */
  omitted: number
  /** 取模后的真实下标（跳转目标，也用于高亮当前行）。 */
  cycleIndex: number
  /** 当前命中在 `visible` 里的位置（-1 只可能出现在空结果）。 */
  indexInVisible: number
}

export function searchSummary<T>(
  all: readonly T[],
  displayLimit: number,
  cursor: number,
): SearchSummary<T> {
  const total = all.length
  if (total === 0) {
    return { all: [], visible: [], total: 0, omitted: 0, cycleIndex: 0, indexInVisible: -1 }
  }
  // 负数（还没跳过）与超界（节点被过滤掉）都要落回合法下标。
  // NaN 必须显式兜住：`Math.floor(NaN) % total` 还是 NaN，NaN 一路传到
  // `all[cycleIndex]` 就是 undefined —— 症状是「搜索结果列表空白但计数说 24」，
  // 而组件里不会报错（下标越界只给 undefined）。
  const raw = Number.isFinite(cursor) ? Math.floor(cursor) : 0
  const cycleIndex = ((raw % total) + total) % total
  const cap = Number.isFinite(displayLimit) ? Math.max(0, Math.floor(displayLimit)) : total
  const shown = Math.min(total, cap)
  // 窗口起点：能不动就不动（保持前缀）；必须动时只动到刚好容下当前命中。
  const start = Math.min(Math.max(0, cycleIndex - shown + 1), Math.max(0, total - shown))
  const visible = all.slice(start, start + shown)
  return {
    all: [...all],
    visible,
    total,
    omitted: Math.max(0, total - visible.length),
    cycleIndex,
    indexInVisible: cycleIndex - start,
  }
}
