/**
 * HTTP 路由方法守卫（v0.11 P0；cycle-32 补齐读面并拆为独立叶子模块）。
 *
 * 为什么单独一个文件：路由方法纪律是「读面只 GET、动作面只 POST」的横切规则，
 * 放在 routes.ts 里会让路由表与业务 handler 的复杂度混在一起；这里只依赖结构
 * 化的最小请求/响应形状，不引入路由上下文，也不反向依赖 routes.ts。
 *
 * 为什么必须有守卫：动作 handler 曾不检查 `req.method`，GET 预取/爬虫/误点链接
 * 都能触发归档重置。读面同理：声明是 GET，就不能让 POST/DELETE 按 200 悄悄执行。
 * 非允许方法一律 405（Method Not Allowed）+ `allow` 响应头（RFC 7231 标准表达），
 * 且不进入业务 handler（不读请求体、不触发动作）。
 */

export type RouteMethod = 'GET' | 'POST'

export interface MethodRequest {
  method?: string
}

export interface MethodResponse {
  writeHead: (status: number, headers?: Record<string, string>) => void
  end: (body?: string) => void
}

const ROUTE_KIND_LABEL: Record<RouteMethod, string> = {
  GET: '读路由',
  POST: '动作路由',
}

/**
 * 方法不匹配时写出 405 并返回 true；匹配返回 false（调用方继续执行）。
 *
 * @param allowed 该路由在 `ROUTE_SURFACE` 声明的 HTTP 方法（默认 POST，保持旧调用语义）。
 */
export function rejectWrongMethod(req: MethodRequest, res: MethodResponse, allowed: RouteMethod = 'POST'): boolean {
  const actual = (req.method ?? 'GET').toUpperCase()
  if (actual === allowed) return false
  res.writeHead(405, { allow: allowed, 'content-type': 'application/json; charset=utf-8' })
  res.end(
    JSON.stringify({
      ok: false,
      reason: `${ROUTE_KIND_LABEL[allowed]}只接受 ${allowed}（收到 ${req.method ?? 'GET'}）`,
    }),
  )
  return true
}