import {
  CapabilityGraph,
  SKILL_SURFACE,
  TOOL_SURFACE,
  declaredExposedNames,
  declaredHostServices,
  exposedNamesOf,
  type CapabilityRecord,
} from './capability.ts'
import { ROUTE_SURFACE, ROUTE_PATHS, type RouteSurfaceEntry } from '../surface/routes.ts'
import type { GuardStage } from '../core/lifecycle.ts'
import { CAPABILITY_SPECS } from './capability-specs-data.ts'

// cycle-34：能力清单数据拆出后保留原公开导出面。
export { CAPABILITY_SPECS } from './capability-specs-data.ts'

/**
 * 能力清单 —— 本插件对外承诺的全部能力，及其生产/消费关系。
 *
 * 纪律（承 dsh-anic `capabilityIndex.ts`）：
 *
 * ① **投影而非第二真相源**：真相在注册处（`ctx.tools.register` 用的
 *    `TOOL_SURFACE`、路由注册用的 `ROUTE_SURFACE`、事件发射、状态写入）。
 *    本清单只声明「有哪些能力、谁生产、谁消费」，由**契约测试**做双向比对：
 *    注册了但清单里没有 → 漏登；清单里有但没注册 → 虚登。
 * ② **摘要不冒充描述**：`summary` 是能力语（能做什么），不是触发条件。
 * ③ **每个能力都有它的位置**：非暴露能力必须被消费（否则产出无人读到，
 *    是白盒可见的浪费，`analyze()` 会报 over-production）；暴露能力必须能在
 *    注册面上找到位点（工具 action / 路由），否则 `verifySurfaceAlignment`
 *    报 unregistered。
 * ④ **依赖要声明**：`hostServices` 写清楚这个能力依赖哪些宿主服务，
 *    契约测试拿它跟真实 inject 面**双向**核对 —— 声明了空气依赖、或注入了
 *    没人解释的服务，都会失败。
 *
 * ## 方向约定（字段名即方向）
 *
 * - `consumes`   —— 本能力**消费**谁（我读它的数据）。
 * - `consumedBy` —— 本能力**被谁**消费（它读我的数据）。
 *
 * 能力 id 命名：`guard.<域>.<名>`，域取 observe / decide / recover /
 * present / govern / tool，对应观察、决策、恢复、展示、治理、工具六个职责面。
 */

export function buildCapabilityGraph(specs: readonly CapabilityRecord[] = CAPABILITY_SPECS): CapabilityGraph {
  const graph = new CapabilityGraph()
  for (const spec of specs) {
    graph.upsert({
      ...spec,
      consumes: [...spec.consumes],
      consumedBy: [...spec.consumedBy],
      ...(spec.exposedAlsoAs === undefined ? {} : { exposedAlsoAs: [...spec.exposedAlsoAs] }),
      ...(spec.clientExposedAs === undefined ? {} : { clientExposedAs: [...spec.clientExposedAs] }),
      ...(spec.exposedActions === undefined ? {} : { exposedActions: [...spec.exposedActions] }),
      ...(spec.hostServices === undefined ? {} : { hostServices: [...spec.hostServices] }),
    })
  }
  // 先按 consumes 连线（connect 会补 consumedBy），再校验 consumedBy 的镜像，
  // 缺失的一侧补上 —— 清单里写错方向时，索引仍然是自洽的。
  for (const spec of specs) {
    for (const upstream of spec.consumes) {
      graph.connect(spec.id, upstream)
    }
  }
  for (const spec of specs) {
    for (const downstream of spec.consumedBy) {
      const consumer = graph.get(downstream)
      if (consumer && !consumer.consumes.includes(spec.id)) {
        graph.connect(downstream, spec.id)
      }
    }
  }
  return graph
}

/**
 * 契约校验（运行期自检用）：清单声明的对外名称 vs 实际注册出来的名称。
 *
 * @param registeredExposedAs 实际注册出来的对外名称（工具名 / 路由名）。
 */
export function verifyCapabilityContract(
  graph: CapabilityGraph,
  registeredExposedAs: Iterable<string>,
): {
  /** 清单声明暴露、但实际没注册。 */
  missing: string[]
  /** 实际注册、但清单没声明。 */
  extra: string[]
  /** 完全一致。 */
  ok: boolean
} {
  const declared = declaredExposedNames(graph)
  const actual = new Set(registeredExposedAs)
  const missing = [...declared].filter((name) => !actual.has(name))
  // 「实际注册但清单没声明」：任何声明过的名字都不算遗漏 ——
  // 多个能力可以共用一个对外名称（`recency_guard` 承载 9 个 action）。
  const extra = [...actual].filter((name) => !declared.has(name))
  return { missing, extra, ok: missing.length === 0 && extra.length === 0 }
}

/**
 * 注册面 —— 由**注册表**（`TOOL_SURFACE` / `ROUTE_SURFACE`）投影出来的形状。
 *
 * 它与清单是**两条独立的线**：注册表被注册代码直接消费，清单只描述意图。
 * 双向比对必须在两者之间做，自己核对自己永远为真。
 */
export interface RegistrationSurface {
  toolName: string
  toolActions: readonly string[]
  routes: readonly RouteSurfaceEntry[]
  /** 运行时技能注册名（cycle-35）；宿主 skills 服务缺席时该面为空。 */
  skills?: readonly string[]
}

/** 当前真实的注册面。 */
export function currentRegistrationSurface(): RegistrationSurface {
  return { toolName: TOOL_SURFACE.name, toolActions: TOOL_SURFACE.actions, routes: ROUTE_SURFACE, skills: SKILL_SURFACE.names }
}

/** 一条注册面缺口。 */
export interface SurfaceGap {
  /** 缺口种类：一眼看出该改哪边。 */
  kind:
    | 'unregistered-capability' // 清单声明暴露，但注册面上没有位点
    | 'undeclared-registration' // 注册面上有，但清单没声明
    | 'action-not-registered' // 清单声明了 action，但工具表里没有
    | 'action-not-declared' // 工具表里有 action，但清单没声明
    | 'dangling-route' // 路由指向不存在的能力
    | 'route-name-mismatch' // 路由的暴露名不在该能力的名称集合里
    | 'missing-consumer' // 非暴露能力没有消费方（产出无人读）
    | 'host-service-not-injected' // 声明的宿主服务不在 inject 面
    | 'host-service-not-declared' // inject 面上的服务没人声明
    | 'skill-not-registered' // 声明的技能名不在技能注册表/文件清单里
    | 'skill-not-declared' // 技能注册表里有名称，但清单没声明
  /** 相关的能力 id 或注册面名称。 */
  subject: string
  detail: string
}

/**
 * 双向比对：清单 ↔ 注册面（含 action 细化与宿主服务依赖）。
 *
 * @param graph 能力图（清单投影）
 * @param surface 注册面（注册表投影）
 * @param injectedServices 真实的 inject 面（服务名）
 */
export function verifySurfaceAlignment(
  graph: CapabilityGraph,
  surface: RegistrationSurface = currentRegistrationSurface(),
  injectedServices: Iterable<string> = [],
): { gaps: SurfaceGap[]; ok: boolean } {
  const gaps: SurfaceGap[] = []
  const routesByCapability = new Map<string, RouteSurfaceEntry[]>()
  for (const route of surface.routes) {
    const list = routesByCapability.get(route.capability) ?? []
    list.push(route)
    routesByCapability.set(route.capability, list)
  }

  for (const record of graph.all()) {
    const names = exposedNamesOf(record)
    const needsTool = (record.exposedActions ?? []).length > 0 || names.includes(surface.toolName)
    const routes = routesByCapability.get(record.id) ?? []
    const skillNames = surface.skills ?? []
    const needsSkill = names.some((name) => skillNames.includes(name))

    if (record.exposed) {
      // 注册 ⊃ 清单：暴露的能力必须至少有一条注册路径。
      if (names.length === 0) {
        gaps.push({
          kind: 'unregistered-capability',
          subject: record.id,
          detail: '声明暴露但没有对外名称，注册面无从承载',
        })
      }
      if (!needsTool && routes.length === 0 && !needsSkill) {
        gaps.push({
          kind: 'unregistered-capability',
          subject: record.id,
          detail: `声明的名称 ${names.join(', ') || '(无)'} 在注册面上没有位点`,
        })
      }
    } else if (names.length > 0) {
      // 非暴露能力不该有对外名称：有名称意味着它其实被暴露，却标成内部能力。
      gaps.push({
        kind: 'undeclared-registration',
        subject: record.id,
        detail: `非暴露能力声明了对外名称 ${names.join(', ')}`,
      })
    }

    // 工具 action：清单 ⊃ 注册（声明的必须存在）与 注册 ⊃ 清单（存在的必须被声明）。
    for (const action of record.exposedActions ?? []) {
      if (!surface.toolActions.includes(action)) {
        gaps.push({
          kind: 'action-not-registered',
          subject: record.id,
          detail: `声明了工具 action「${action}」，但 ${surface.toolName} 没有这个 action`,
        })
      }
      if (!names.includes(surface.toolName)) {
        gaps.push({
          kind: 'route-name-mismatch',
          subject: record.id,
          detail: `声明了工具 action 却没把工具名 ${surface.toolName} 列入对外名称`,
        })
      }
    }

    // 路由：能力 id 必须存在（反向在下面统一查），暴露名必须在该能力的名称里。
    for (const route of routes) {
      if (!names.includes(route.exposedName)) {
        gaps.push({
          kind: 'route-name-mismatch',
          subject: record.id,
          detail: `路由 ${route.path} 的暴露名 ${route.exposedName} 不在能力的名称集合里`,
        })
      }
    }

    // 技能名：若能力把某个技能名列为对外名称，该名称必须真的在技能注册面里。
    for (const name of names) {
      if (skillNames.includes(name)) continue
      if (name === surface.toolName || routes.some((route) => route.exposedName === name) || name.startsWith('recency-guard.')) continue
      // 技能能力主名称可能未带命名空间前缀：仅当能力显式依赖 skills 服务时强制按技能面核对。
      if ((record.hostServices ?? []).includes('skills')) {
        gaps.push({
          kind: 'skill-not-registered',
          subject: record.id,
          detail: `声明的技能名「${name}」不在 SKILL_SURFACE 技能注册面中`,
        })
      }
    }

    // 非暴露能力必须有消费方：产出无人读 = 白盒可见的浪费。
    if (!record.exposed && record.consumedBy.length === 0) {
      gaps.push({
        kind: 'missing-consumer',
        subject: record.id,
        detail: '非暴露能力没有任何消费方（产出无人读）',
      })
    }
  }

  // 注册面侧：路由指向的能力必须存在。
  for (const route of surface.routes) {
    if (graph.get(route.capability) === undefined) {
      gaps.push({
        kind: 'dangling-route',
        subject: route.capability,
        detail: `路由 ${route.path} 指向不存在的能力`,
      })
    }
    if (route.path !== ROUTE_PATHS[route.name]) {
      gaps.push({
        kind: 'dangling-route',
        subject: route.capability,
        detail: `路由 ${route.name} 的路径 ${route.path} 与 ROUTE_PATHS 不一致`,
      })
    }
  }

  // 注册 ⊃ 清单：工具 action 必须被某个能力声明。
  for (const action of surface.toolActions) {
    const declared = graph
      .all()
      .some((record) => (record.exposedActions ?? []).includes(action) && exposedNamesOf(record).includes(surface.toolName))
    if (!declared) {
      gaps.push({
        kind: 'action-not-declared',
        subject: `${surface.toolName}.${action}`,
        detail: '工具注册了该 action，但清单里没有任何能力声明它',
      })
    }
  }

  // 注册 ⊃ 清单：路由暴露名必须被某个能力声明。
  const declaredNames = declaredExposedNames(graph)
  for (const route of surface.routes) {
    if (!declaredNames.has(route.exposedName)) {
      gaps.push({
        kind: 'undeclared-registration',
        subject: route.exposedName,
        detail: `路由 ${route.path} 注册了该名称，但清单没声明`,
      })
    }
  }
  if (!declaredNames.has(surface.toolName)) {
    gaps.push({
      kind: 'undeclared-registration',
      subject: surface.toolName,
      detail: '工具名被注册，但清单没声明',
    })
  }

  // 注册 ⊃ 清单：技能注册名必须被某个能力声明。
  for (const name of surface.skills ?? []) {
    if (!declaredNames.has(name)) {
      gaps.push({
        kind: 'skill-not-declared',
        subject: name,
        detail: '技能注册面有该名称，但清单没声明',
      })
    }
  }

  // 依赖声明 ↔ inject 面（双向）。
  const injected = new Set(injectedServices)
  const declaredServices = declaredHostServices(graph)
  for (const service of declaredServices) {
    if (!injected.has(service)) {
      gaps.push({
        kind: 'host-service-not-injected',
        subject: service,
        detail: '清单声明依赖该宿主服务，但 inject 面上没有它',
      })
    }
  }
  for (const service of injected) {
    if (!declaredServices.has(service)) {
      gaps.push({
        kind: 'host-service-not-declared',
        subject: service,
        detail: 'inject 面上有该服务，但没有任何能力声明依赖它',
      })
    }
  }

  return { gaps, ok: gaps.length === 0 }
}

/** 能力的阶段标签（用于面板分栏）。 */
export function capabilitiesByStage(graph: CapabilityGraph): Map<GuardStage, CapabilityRecord[]> {
  const byStage = new Map<GuardStage, CapabilityRecord[]>()
  for (const record of graph.all()) {
    const list = byStage.get(record.stage as GuardStage) ?? []
    list.push(record)
    byStage.set(record.stage as GuardStage, list)
  }
  return byStage
}
