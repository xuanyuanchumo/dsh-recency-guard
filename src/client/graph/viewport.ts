/**
 * 视口原语 —— 缩放 / 平移 / 适配视图，全部**纯函数**。
 *
 * 为什么必须是纯函数而不是写在组件的 useState 里
 * ----------------------------------------------
 * 图区交互的三个真实缺陷形态，在组件里一个都测不出来：
 *
 * 1. **锚点算错**：滚轮缩放若不按「指针下的图坐标保持不动」算，而是简单乘
 *    比例，用户滚一下，视线里的那个节点就飞出屏幕 —— 用户只会说"缩放很难用"，
 *    而组件测试能看到的只有 `scale` 变大了（正确）。
 * 2. **边界不钳制**：用户可以一直滚到 `scale=0.01`，整张图塌成一个点，
 *    再也点不中"放大"按钮（它自己也缩在视口外）；或 `scale=99` 只剩一个圆。
 *    钳制逻辑写成纯函数才能对**每一档边界**断言。
 * 3. **平移无界**：拖拽能把整张图拖出视口，之后**没有任何手势能把它拖回来**
 *    —— 这是地图类控件最常见的死锁。
 *
 * 本文件只认数字：`Viewport = { scale, tx, ty }` 表示「世界坐标 → 屏幕坐标」
 * 的变换 `screen = world * scale + t`。它不知道 SVG、不知道指针、也不知道滚轮，
 * 因此能在无 DOM 的环境里逐条断言。
 */

/** 缩放上下限。0.25 时仍能看出结构；4 时单个节点足够点中。 */
export const SCALE_MIN = 0.25
export const SCALE_MAX = 4

/** 缩放步长。 */
export const ZOOM_STEP = 1.15

export interface Viewport {
  scale: number
  tx: number
  ty: number
}

export interface Size {
  width: number
  height: number
}

/** 世界坐标下的矩形。 */
export interface Rect {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

/** 屏幕坐标点（指针位置）。 */
export interface Point {
  x: number
  y: number
}

/** 恒等视口。 */
export const IDENTITY: Viewport = { scale: 1, tx: 0, ty: 0 }

/** 非有限值（NaN / ±Infinity）回落到兜底 —— 一个 NaN scale 会让整张图消失。 */
function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

/** 钳制缩放比例。 */
export function clampScale(scale: number): number {
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, finite(scale, 1)))
}

/**
 * 以**屏幕坐标 anchor** 为不动点缩放：缩放前后 anchor 处的世界坐标不变。
 *
 * 推导：世界点 w 在屏幕上是 `w * s + t`。要求 `w * s0 + t0 === w * s1 + t1`，
 * 且 `w = (anchor - t0) / s0`，解得 `t1 = anchor - (anchor - t0) * s1 / s0`。
 * 按 `t1 = t0` 或按中心缩放都会让视线漂移。
 */
export function zoomAt(viewport: Viewport, anchor: Point, nextScale: number): Viewport {
  const s0 = clampScale(viewport.scale)
  const s1 = clampScale(nextScale)
  const ax = finite(anchor.x, 0)
  const ay = finite(anchor.y, 0)
  const ratio = s1 / s0
  return {
    scale: s1,
    tx: ax - (ax - viewport.tx) * ratio,
    ty: ay - (ay - viewport.ty) * ratio,
  }
}

/** 按倍数缩放，锚点同上。 */
export function zoomBy(viewport: Viewport, anchor: Point, factor: number): Viewport {
  return zoomAt(viewport, anchor, clampScale(viewport.scale) * finite(factor, 1))
}

/**
 * 双指捏合（v0.11.4 触屏交互补齐）。
 *
 * 语义：**两指中点下的世界点**在捏合前后保持不动 —— 与单指缩放同一不变式
 * （`zoomAt` 的推导），同时中点位移会带动画布平移（手指拖动画面）。
 *
 * 为什么不用 `zoomBy(中点)` 再 `panBy` 两步：两步各自把「中点」当屏幕坐标，
 * 但捏合过程中**中点在变**；先缩放再平移会以旧中点锚定，世界点会漂移。
 * 这里一次解出 `t1 = nextMid - world(prevMid) * s1` —— 缩放与跟随同时成立。
 *
 * 退化输入（两点重合 / 非有限值）返回原视口：捏合手势刚开始时两指可能
 * 几乎在同一像素，除零会得到 Infinity 并污染视口。
 */
export function pinchViewport(
  viewport: Viewport,
  prev: { a: Point; b: Point },
  next: { a: Point; b: Point },
): Viewport {
  const prevDx = finite(prev.b.x, 0) - finite(prev.a.x, 0)
  const prevDy = finite(prev.b.y, 0) - finite(prev.a.y, 0)
  const nextDx = finite(next.b.x, 0) - finite(next.a.x, 0)
  const nextDy = finite(next.b.y, 0) - finite(next.a.y, 0)
  const prevDist = Math.hypot(prevDx, prevDy)
  const nextDist = Math.hypot(nextDx, nextDy)
  if (!(prevDist > 0.01) || !Number.isFinite(nextDist)) return viewport
  const s0 = clampScale(viewport.scale)
  const s1 = clampScale((s0 * nextDist) / prevDist)
  const prevMid = { x: (finite(prev.a.x, 0) + finite(prev.b.x, 0)) / 2, y: (finite(prev.a.y, 0) + finite(prev.b.y, 0)) / 2 }
  const nextMid = { x: (finite(next.a.x, 0) + finite(next.b.x, 0)) / 2, y: (finite(next.a.y, 0) + finite(next.b.y, 0)) / 2 }
  // prevMid 下的世界点在缩放后必须落在 nextMid：w = (prevMid - t0) / s0。
  const worldX = (prevMid.x - viewport.tx) / s0
  const worldY = (prevMid.y - viewport.ty) / s0
  return { scale: s1, tx: nextMid.x - worldX * s1, ty: nextMid.y - worldY * s1 }
}

/** 视口中心（按钮缩放以视图中心为锚 —— 用户的注意力在画面中央）。 */
export function centerOf(size: Size): Point {
  return { x: finite(size.width, 0) / 2, y: finite(size.height, 0) / 2 }
}

/** 平移。 */
export function panBy(viewport: Viewport, dx: number, dy: number): Viewport {
  return {
    scale: clampScale(viewport.scale),
    tx: viewport.tx + finite(dx, 0),
    ty: viewport.ty + finite(dy, 0),
  }
}

/**
 * 平移边界钳制。
 *
 * 世界矩形缩放后若**比视口小**就居中（拖出空白没有意义，且另一侧的空白
 * 也拖不回来）；若比视口大，则允许拖动但保证**至少留 `margin` 像素的图可见**
 * —— 完全拖出屏幕后没有任何手势能把图找回来，那是死锁而不只是"不美观"。
 */
export function clampPan(viewport: Viewport, size: Size, bounds: Rect, margin = 48): Viewport {
  const scale = clampScale(viewport.scale)
  /**
   * 单轴钳制。
   *
   * `origin` 是该轴的世界原点（bounds.minX / bounds.minY）：世界矩形可能
   * 不从 0 开始（图布局有 padding）。两个边界都必须把原点算进去，
   * 否则内容会被平移半个原点的距离 —— 看起来「居中但偏了一点」。
   *
   * 两种情形：
   *   ① 内容比视口小 → **居中**（拖出空白没有意义，且另一侧的空白也拖不回来）。
   *   ② 内容比视口大 → 限制偏移，使「内容可见区」至少保留 margin 像素：
   *      左缘 = origin*scale + t ≤ viewportPx - margin  （不能整块拖到右边外）
   *      右缘 = origin*scale + t + worldPx ≥ margin     （不能整块拖到左边外）
   *      两条解出 t 的闭区间 [lo, hi]。
   */
  const clampAxis = (t: number, viewportPx: number, worldPx: number, origin: number): number => {
    if (worldPx <= viewportPx) return (viewportPx - worldPx) / 2 - origin * scale
    const hi = viewportPx - margin - origin * scale
    const lo = margin - origin * scale - worldPx
    return Math.min(hi, Math.max(lo, finite(t, hi)))
  }
  const width = finite(size.width, 0)
  const height = finite(size.height, 0)
  return {
    scale,
    tx: clampAxis(viewport.tx, width, bounds.width * scale, bounds.minX),
    ty: clampAxis(viewport.ty, height, bounds.height * scale, bounds.minY),
  }
}

/**
 * 重置视图 —— 缩放到 **1:1** 并把内容居中。
 *
 * 与 `fitToView` 的区别是「用户想看清原始尺寸，而不是塞满视口」：
 * fit 在 60 节点大图上会缩到 0.3，卡片文字不可读；reset 明确承诺 100%。
 * 与 `clampPan` 的分工：本函数只算「内容中心对准视口中心」的理想值，
 * 调用方仍要过 `clampPan`（内容比视口大时钳制生效，绝不留死锁视野）。
 */
export function resetToActualSize(bounds: Rect, size: Size): Viewport {
  const width = finite(size.width, 0)
  const height = finite(size.height, 0)
  if (!(bounds.width > 0) || !(bounds.height > 0) || width <= 0 || height <= 0) {
    return { scale: 1, tx: width / 2, ty: height / 2 }
  }
  return {
    scale: 1,
    tx: (width - bounds.width) / 2 - bounds.minX,
    ty: (height - bounds.height) / 2 - bounds.minY,
  }
}

/**
 * 适配视图 —— 把整个图放进视口。
 *
 * @param margin 四周留白（像素）
 */
export function fitToView(bounds: Rect, size: Size, margin = 16): Viewport {
  const width = finite(size.width, 0)
  const height = finite(size.height, 0)
  if (bounds.width <= 0 || bounds.height <= 0 || width <= 0 || height <= 0) return IDENTITY
  const scale = clampScale(
    Math.min((width - margin * 2) / bounds.width, (height - margin * 2) / bounds.height),
  )
  return {
    scale,
    tx: margin - bounds.minX * scale + (width - margin * 2 - bounds.width * scale) / 2,
    ty: margin - bounds.minY * scale + (height - margin * 2 - bounds.height * scale) / 2,
  }
}

/** 世界坐标 → 屏幕坐标。 */
export function worldToScreen(viewport: Viewport, point: Point): Point {
  return { x: point.x * viewport.scale + viewport.tx, y: point.y * viewport.scale + viewport.ty }
}

/** 屏幕坐标 → 世界坐标。 */
export function screenToWorld(viewport: Viewport, point: Point): Point {
  return { x: (point.x - viewport.tx) / viewport.scale, y: (point.y - viewport.ty) / viewport.scale }
}

/**
 * 世界点在当前可见区里吗（含一圈容差）。
 *
 * 为什么需要它而不是每次都居中：键盘方向键若每一步都 `centerOn`，画面
 * 会跟着每一次按键平移 —— 用户失去「我从哪走到哪」的连续参照，
 * 比不动更糟。只有目标**真的跑出可见区**时才移动视野才是对的。
 * 容差取「一个卡片尺寸」：焦点节点整张卡片可见，才看得见焦点环。
 * 非有限输入一律算「不可见」（宁可多移动一次，也不把焦点丢到看不见的地方）。
 */
export function isWorldPointVisible(
  viewport: Viewport,
  size: Size,
  world: Point,
  margin = 0,
): boolean {
  const scale = viewport.scale
  if (!Number.isFinite(scale) || !(scale > 0)) return false
  if (!Number.isFinite(world.x) || !Number.isFinite(world.y)) return false
  const x = world.x * scale + viewport.tx
  const y = world.y * scale + viewport.ty
  return (
    x >= margin && y >= margin && x <= finite(size.width, 0) - margin && y <= finite(size.height, 0) - margin
  )
}

/**
 * 把一个世界坐标点放到视口中央。
 *
 * 推导：screen = world·scale + t ⇒ t = center − world·scale。
 * 不在这里做边界钳制：钳制是视口策略（clampPan），居中是定位原语，
 * 组合责任留给调用方（组件统一走 apply()）。
 */
export function centerOn(viewport: Viewport, size: Size, world: Point, targetScale?: number): Viewport {
  const scale = clampScale(targetScale ?? viewport.scale)
  return {
    scale,
    tx: finite(size.width, 0) / 2 - world.x * scale,
    ty: finite(size.height, 0) / 2 - world.y * scale,
  }
}

// ─────────────────────────── 几何/搜索原语（cycle-36 拆出）───────────────────────────
// 实现下沉在 graph-geometry.ts；这里 re-export 保持既有 import 路径不变。
export {
  HIT_TOLERANCE,
  SpatialGrid,
  clipToRect,
  traceFrom,
  curveControl,
  curveEdgePath,
  parallelIndexes,
  midpointOfQuadratic,
  parallelCurvature,
  matchNodes,
  searchSummary,
} from './graph-geometry.ts'
export type { HitNode, SearchSummary } from './graph-geometry.ts'
