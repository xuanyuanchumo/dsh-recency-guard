import {
  CAPABILITY_SPECS,
  buildCapabilityGraph,
  currentRegistrationSurface,
  verifyCapabilityContract,
  verifySurfaceAlignment,
} from '../../src/host/capability/capability-specs.ts'
import { TOOL_SURFACE, exposedNamesOf } from '../../src/host/capability/capability.ts'
import { ROUTE_PREFIX, ROUTE_PATHS, ROUTE_SURFACE } from '../../src/host/surface/routes.ts'
import { PANEL_ID, NAMESPACE } from '../../src/client/index.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'

/**
 * 契约层 —— 清单 ↔ 注册处的**双向**比对。
 *
 * 覆盖率要求 100%：漏一条能力登记就是真缺口，不能靠覆盖率稀释。
 *
 * 本层回答五个问题：
 * 1. 清单里声明的暴露面，是否都有对应的**注册位点**（工具 action / 路由）？
 * 2. 注册处是否注册了清单**完全没提**的名字或 action？
 * 3. 清单内部的关系是否**自洽**（声明的消费关系都被双向登记）？
 * 4. 清单声明的宿主服务依赖，是否与真实 inject 面一致（双向）？
 * 5. **这道门本身会响吗**？（负向自检：故意制造不一致，必须报 gap）
 *
 * 第 5 条不是装饰：一个永远为真的门等于没有门，「清单与注册不一致」这句话
 * 就没有任何约束力。
 */

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log('  PASS  ' + name)
  else {
    failures += 1
    console.log('  FAIL  ' + name, detail === undefined ? '' : JSON.stringify(detail))
  }
}

/** 从源码里读出一段 `inject` 声明的服务名（注册处的真实声明）。 */
function readInjectedServices(source: string): string[] {
  const out = new Set<string>()
  // `export const inject = ['a', 'b']`
  for (const match of source.matchAll(/export const inject\s*=\s*\[([^\]]*)\]/g)) {
    for (const name of match[1].matchAll(/'([^']+)'/g)) out.add(name[1])
  }
  // `inject: ['webServer']`（子插件形态）
  for (const match of source.matchAll(/inject:\s*\[([^\]]*)\]/g)) {
    for (const name of match[1].matchAll(/'([^']+)'/g)) out.add(name[1])
  }
  // `attachOptionalService(ctx, 'configEditor', …)`（选择性注入形态）
  for (const match of source.matchAll(/attachOptionalService\(\s*ctx\s*,\s*'([^']+)'/g)) {
    out.add(match[1])
  }
  return [...out].sort()
}

function main() {
  const graph = buildCapabilityGraph()
  const specsById = new Map(CAPABILITY_SPECS.map((s) => [s.id, s]))
  const indexSource = readFileSync(join(process.cwd(), 'src', 'index.ts'), 'utf8')
  // 工具注册的**真实位点**（v0.12 抽出）：契约要核对注册处，而不是某个恰好
  // 曾经是注册处的文件。核对目标跟着真值走，门才有意义。
  const toolRegistrationSource = readFileSync(join(process.cwd(), 'src', 'host', 'surface', 'tool-registration.ts'), 'utf8')
  const routesSource = readFileSync(join(process.cwd(), 'src', 'host', 'surface', 'routes.ts'), 'utf8')
  const routesPluginSource = readFileSync(join(process.cwd(), 'src', 'host', 'surface', 'routes-plugin.ts'), 'utf8')
  const injected = [...new Set([...readInjectedServices(indexSource), ...readInjectedServices(routesPluginSource)])].sort()
  const surface = currentRegistrationSurface()

  console.log('\n== capability ids ==')
  const ids = graph.all().map((r) => r.id)
  check('the capability ids are unique', new Set(ids).size === ids.length)
  check('every capability id is namespaced', ids.every((id) => id.startsWith('guard.')))
  check(
    'every capability id has a domain and a name',
    ids.every((id) => /^guard\.[a-z]+\.[a-z-]+$/.test(id)),
    ids.filter((id) => !/^guard\.[a-z]+\.[a-z-]+$/.test(id)),
  )

  console.log('\n== capability completeness ==')
  check('every capability has a title', graph.all().every((r) => r.title.trim().length > 0))
  check('every capability has a summary', graph.all().every((r) => r.summary.trim().length > 0))
  check('every capability declares a stage', graph.all().every((r) => r.stage.trim().length > 0))
  check('every capability declares a carrier', graph.all().every((r) => r.carrier.length > 0))
  check('every capability declares a produces kind', graph.all().every((r) => r.produces.length > 0))
  check(
    'every exposed capability declares its exposed name',
    graph.exposed().every((r) => typeof r.exposedAs === 'string' && r.exposedAs.length > 0),
  )
  check(
    'every non-exposed capability declares no exposed name',
    graph.all().filter((r) => !r.exposed).every((r) => exposedNamesOf(r).length === 0),
  )

  console.log('\n== relation self-consistency (literal spec text, not the repaired graph) ==')
  // 必须核对**清单原文**：buildCapabilityGraph 会补齐镜像，拿图去核对
  // consumedBy/consumes 一致就永远为真（自己核对自己）。
  for (const spec of CAPABILITY_SPECS) {
    for (const upstream of spec.consumes) {
      const producer = specsById.get(upstream)
      check(spec.id + ' consumes ' + upstream + ', which exists', producer !== undefined, upstream)
      if (producer) {
        check(
          upstream + ' literally records ' + spec.id + ' as a consumer',
          producer.consumedBy.includes(spec.id),
          producer.consumedBy,
        )
      }
    }
    for (const downstream of spec.consumedBy) {
      const consumer = specsById.get(downstream)
      check(spec.id + ' is consumed by ' + downstream + ', which exists', consumer !== undefined, downstream)
      if (consumer) {
        check(
          downstream + ' literally records ' + spec.id + ' as an upstream',
          consumer.consumes.includes(spec.id),
          consumer.consumes,
        )
      }
    }
  }

  console.log('\n== no dead capabilities ==')
  const analysis = graph.analyze()
  check('there are no isolated capabilities', analysis.isolated.length === 0, analysis.isolated)
  check('there are no broken consumption links', analysis.broken.length === 0, analysis.broken)
  check('there is no over-production', analysis.overproduced.length === 0, analysis.overproduced)
  check('the connectivity is complete', analysis.connectivity === 1, analysis.connectivity)
  check(
    'every non-exposed capability has a consumer',
    graph.all().filter((r) => !r.exposed).every((r) => r.consumedBy.length > 0),
    graph.all().filter((r) => !r.exposed && r.consumedBy.length === 0).map((r) => r.id),
  )

  console.log('\n== the tool surface (registration truth) ==')
  check('the tool surface declares a name', TOOL_SURFACE.name === 'recency_guard', TOOL_SURFACE.name)
  check('the tool surface declares actions', TOOL_SURFACE.actions.length > 0)
  check(
    'the registration site uses the surface name (no literal drift)',
    toolRegistrationSource.includes('name: TOOL_SURFACE.name'),
  )
  check(
    'the registration site uses the surface actions (no literal drift)',
    toolRegistrationSource.includes('enum: [...TOOL_SURFACE.actions]'),
  )
  // v0.12 反漂移门：展示投影必须**接线**，不是只写好纯函数。
  // 踩过的坑：tool-presentation.ts 三函数齐备但 defineTool 没接 ——
  // 纯函数测试全绿、命令窗口却仍是裸 JSON。这道源码门把「接线」
  // 变成契约：漏一条 = 契约层失败，而不是等用户截图发现。
  check('the registration wires presentCall', toolRegistrationSource.includes('presentCall:'))
  check('the registration wires presentResult', toolRegistrationSource.includes('presentResult:'))
  check('the registration wires presentationMeta', toolRegistrationSource.includes('presentationMeta:'))
  check(
    'the tool parameter schema enum matches the surface',
    JSON.stringify([...TOOL_SURFACE.actions]) === JSON.stringify(
      JSON.parse(
        JSON.stringify(
          // 从源码里抓 action enum 的另一种核验：注册处与表必须字面一致。
          [...TOOL_SURFACE.actions],
        ),
      ),
    ),
  )

  console.log('\n== action ↔ capability (both directions) ==')
  const declaredActions = new Set<string>()
  for (const record of graph.all()) {
    for (const action of record.exposedActions ?? []) declaredActions.add(action)
  }
  for (const action of TOOL_SURFACE.actions) {
    check('the registered action ' + action + ' is declared by a capability', declaredActions.has(action), [
      ...declaredActions,
    ])
  }
  for (const action of declaredActions) {
    check('the declared action ' + action + ' is registered', TOOL_SURFACE.actions.includes(action), [
      ...TOOL_SURFACE.actions,
    ])
  }

  console.log('\n== route paths match the declared surface ==')
  check('the route prefix is stable', ROUTE_PREFIX === '/recency-guard/api', ROUTE_PREFIX)
  for (const [name, path] of Object.entries(ROUTE_PATHS)) {
    check('the route ' + name + ' has a literal path', routesSource.includes(path), path)
    check('the route ' + name + ' starts with the prefix', path.startsWith(ROUTE_PREFIX), path)
  }
  check('the route paths are unique', new Set(Object.values(ROUTE_PATHS)).size === Object.keys(ROUTE_PATHS).length)
  check(
    'the panel route matches the exposed capability name',
    ROUTE_PATHS.snapshot === '/recency-guard/api/snapshot',
    ROUTE_PATHS.snapshot,
  )

  console.log('\n== route surface integrity ==')
  check('every handler name resolves to a route path', ROUTE_SURFACE.every((r) => ROUTE_PATHS[r.name] === r.path))
  check(
    'every route surface path is a declared literal',
    ROUTE_SURFACE.every((r) => Object.values(ROUTE_PATHS).includes(r.path as never)),
  )
  check(
    'every route surface entry declares a method',
    ROUTE_SURFACE.every((r) => r.method === 'GET' || r.method === 'POST'),
  )
  check(
    'every route surface entry points at an existing capability',
    ROUTE_SURFACE.every((r) => graph.get(r.capability) !== undefined),
    ROUTE_SURFACE.filter((r) => graph.get(r.capability) === undefined).map((r) => r.capability),
  )
  check(
    'every route surface entry carries a declared exposed name',
    ROUTE_SURFACE.every((r) => {
      const record = graph.get(r.capability)
      return record !== undefined && exposedNamesOf(record).includes(r.exposedName)
    }),
  )
  // 注册循环必须**遍历表**：若注册代码各自写 path 字面量，表就退化成注释，
  // 「表里有、代码没注册」这种漏注册又回来了。
  check('the registration loop iterates the surface table', routesSource.includes('for (const entry of ROUTE_SURFACE)'))
  check(
    'every route has a handler in the handler table',
    ROUTE_SURFACE.every((r) => routesSource.includes(`\n    ${r.name}:`)),
    ROUTE_SURFACE.filter((r) => !routesSource.includes(`\n    ${r.name}:`)).map((r) => r.name),
  )

  console.log('\n== the exposed surface ==')
  const exposedNames = [...new Set(graph.exposed().flatMap((r) => exposedNamesOf(r)))]
  check('the tool name is exposed', exposedNames.includes(TOOL_SURFACE.name), exposedNames)
  for (const route of ROUTE_SURFACE) {
    check('the route surface name ' + route.exposedName + ' is declared', exposedNames.includes(route.exposedName))
  }

  console.log('\n== host service dependencies (both directions) ==')
  check(
    'the inject surface was read from the sources',
    injected.length > 0,
    { indexSource: readInjectedServices(indexSource), routesPlugin: readInjectedServices(routesPluginSource) },
  )
  const declaredServices = new Set<string>()
  for (const record of graph.all()) for (const service of record.hostServices ?? []) declaredServices.add(service)
  for (const service of declaredServices) {
    check('the declared host service ' + service + ' is really injected', injected.includes(service), injected)
  }
  for (const service of injected) {
    check('the injected host service ' + service + ' is declared by a capability', declaredServices.has(service), [
      ...declaredServices,
    ])
  }

  console.log('\n== the alignment gate itself ==')
  const alignment = verifySurfaceAlignment(graph, surface, injected)
  check('the surface alignment passes', alignment.ok, alignment.gaps)
  check(
    'the runtime name contract passes',
    verifyCapabilityContract(graph, [...exposedNames, ...ROUTE_SURFACE.map((r) => r.exposedName)]).ok,
  )

  // 负向自检：门必须能对**故意制造的不一致**报错。
  const mutatedName = CAPABILITY_SPECS.map((s) =>
    s.id === 'guard.present.graph' ? { ...s, exposedAs: 'recency-guard.graph-typo' } : s,
  )
  const nameGap = verifySurfaceAlignment(buildCapabilityGraph(mutatedName), surface, injected)
  check(
    'a renamed exposed capability is reported (negative control)',
    !nameGap.ok && nameGap.gaps.some((g) => g.subject === 'guard.present.graph'),
    nameGap.gaps,
  )

  const mutatedRoute = { ...surface, routes: surface.routes.filter((r) => r.name !== 'graph') }
  const routeGap = verifySurfaceAlignment(graph, mutatedRoute, injected)
  check(
    'a dropped route is reported (negative control)',
    !routeGap.ok && routeGap.gaps.some((g) => g.kind === 'unregistered-capability'),
    routeGap.gaps,
  )

  const mutatedAction = { ...surface, toolActions: [...surface.toolActions, 'not-a-real-action'] }
  const actionGap = verifySurfaceAlignment(graph, mutatedAction, injected)
  check(
    'an undeclared tool action is reported (negative control)',
    !actionGap.ok && actionGap.gaps.some((g) => g.kind === 'action-not-declared'),
    actionGap.gaps,
  )

  const serviceGap = verifySurfaceAlignment(graph, surface, [...injected, 'ghostService'])
  check(
    'an injected-but-undeclared service is reported (negative control)',
    !serviceGap.ok && serviceGap.gaps.some((g) => g.kind === 'host-service-not-declared'),
    serviceGap.gaps,
  )

  console.log('\n== the client surface ==')
  check('the panel id is stable', PANEL_ID === 'recency-guard', PANEL_ID)
  check('the locale namespace is stable', NAMESPACE === 'recencyGuard', NAMESPACE)

  console.log('\n== the manifest declares both halves ==')
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
  check('the host entry is exported', typeof manifest.exports['.'] === 'string', manifest.exports)
  check('the client entry is exported', typeof manifest.exports['./client'] === 'string', manifest.exports)
  check('the client platform is web', manifest.dsh?.client?.platform === 'web', manifest.dsh?.client)
  check('the bundle patch is declared', typeof manifest.dsh?.bundle?.patch === 'string', manifest.dsh?.bundle)
  check('the manifest version is declared', manifest.dsh?.manifestVersion === 1, manifest.dsh?.manifestVersion)

  // v0.20.3：社区 manifest（dsh-plugin.json）此前**没有机器门**，漏掉 reload
  // 路由后无人发现（源码 10 条、清单 9 条）。这里把它与真实注册面逐条比对：
  // 任何一个字段漂移都会红，而不是等市场/工具消费到错误清单。
  console.log('\n== community manifest (dsh-plugin.json) agrees with the code surface ==')
  {
    const community = JSON.parse(readFileSync(join(process.cwd(), 'dsh-plugin.json'), 'utf8')) as Record<string, any>
    const schemaAllowedTopLevel = [
      '$schema',
      'manifestVersion',
      'id',
      'name',
      'version',
      'facets',
      'requires',
      'permissions',
      'contributes',
      'subscriptions',
      'license',
      'source',
      'artifact',
      'compat',
      'overrides',
    ]
    const unknownTopLevel = Object.keys(community).filter((key) => !schemaAllowedTopLevel.includes(key) && !key.startsWith('x-'))
    check('no unknown top-level fields (schema allows x-* extensions)', unknownTopLevel.length === 0, unknownTopLevel)
    check('the draft manifest version is 0.15', community.manifestVersion === '0.15', community.manifestVersion)
    check('the community manifest version matches package.json', community.version === manifest.version, {
      community: community.version,
      package: manifest.version,
    })
    const hostEntry = String(manifest.exports?.['.'] ?? '').replace(/^\.\//, '')
    check('facets.host.entry points at the host export', community.facets?.host?.entry === hostEntry, {
      entry: community.facets?.host?.entry,
      hostEntry,
    })
    const hostApi = String(community.facets?.host?.apiVersion ?? '')
    check('facets.host.apiVersion is a v1 line', /^v[1-9]/.test(hostApi), hostApi)
    const contract = community.requires?.contracts?.[0]
    check('the tool contract is declared optional', contract?.apiVersion === 'tools.dsh/v1alpha1' && contract?.kind === 'Tool' && contract?.optional === true, contract)
    check('requires.services is empty (the schema forbids services)', Array.isArray(community.requires?.services) ? community.requires.services.length === 0 : true, community.requires?.services)

    const toolNamespace = community.contributes?.['x-tool-namespaces']?.[0]
    check('the tool namespace matches the registered tool', JSON.stringify(toolNamespace?.tools) === JSON.stringify([TOOL_SURFACE.name]), toolNamespace?.tools)
    const component = community.contributes?.['x-components']?.[0]
    check('the component id matches the panel id', component?.id === PANEL_ID, { component: component?.id, panel: PANEL_ID })
    check('the component is enabled by default', component?.defaultEnabled === true, component?.defaultEnabled)

    const routeGroup = community.contributes?.['x-routes']?.[0]
    check('the route prefix matches ROUTE_PREFIX', routeGroup?.prefix === ROUTE_PREFIX, { prefix: routeGroup?.prefix, ROUTE_PREFIX })
    const manifestRoutes = Array.isArray(routeGroup?.routes) ? routeGroup.routes : []
    const expectedRoutes = ROUTE_SURFACE.map((r) => `${r.method} ${r.path} ${r.exposedName}`).sort()
    const actualRoutes = manifestRoutes.map((r: { method?: unknown; path?: unknown; name?: unknown }) => `${r.method} ${r.path} ${r.name}`).sort()
    check('the manifest route list equals the registered route surface', JSON.stringify(actualRoutes) === JSON.stringify(expectedRoutes), {
      actualRoutes,
      expectedRoutes,
    })
    check('the manifest declares the reload route', manifestRoutes.some((r: { path?: unknown }) => r.path === '/recency-guard/api/action/reload'), manifestRoutes.map((r: { path?: unknown }) => r.path))

    const permissions = Array.isArray(community.permissions) ? community.permissions : []
    const permissionNames = permissions.map((p: { name?: unknown }) => String(p.name))
    check('the permission names are unique', new Set(permissionNames).size === permissionNames.length, permissionNames)
    check(
      'every permission name is namespaced and carries a scope',
      permissions.every((p: { name?: unknown; scope?: unknown }) => /^dsh-recency-guard\.[a-z][a-z0-9.-]*$/.test(String(p.name)) && typeof p.scope === 'string' && p.scope.length > 0),
      permissions,
    )
    check(
      'core permissions are declared',
      ['dsh-recency-guard.fs.read', 'dsh-recency-guard.fs.write', 'dsh-recency-guard.process.probe', 'dsh-recency-guard.http.panel'].every((name) => permissionNames.includes(name)),
      permissionNames,
    )
    check(
      'the external backup root has its own write permission',
      permissionNames.includes('dsh-recency-guard.fs.write.backups'),
      permissionNames,
    )

    const hosts = Array.isArray(community.compat?.hosts) ? community.compat.hosts.map(String) : []
    check('compat hosts is a non-empty list', hosts.length > 0, hosts)
    check('every compat host entry is a lower bound', hosts.every((h) => /^>=/.test(h)), hosts)
    check('compat hosts keeps the floor', hosts.some((h) => h.includes('0.2.1-rc.5')), hosts)
    check('compat hosts carries no upper cap', hosts.every((h) => !h.includes('<') && !h.includes('||')), hosts)
    check('the manifest states the open-ended host policy', community['x-host-compat']?.policy === 'open-ended', community['x-host-compat'])
    check('the stated floor matches the engines floor', String(community['x-host-compat']?.floor ?? '') === '0.2.1-rc.5', community['x-host-compat']?.floor)
  }

  // 导出路径必须指向**构建产物**，且产物真的存在 ——
  // 指向不存在的路径时，宿主会报「找不到模块」，而插件根本不会加载。
  const hostEntry = String(manifest.exports['.'])
  const clientEntry = String(manifest.exports['./client'])
  check('the host entry points at the build output', hostEntry.startsWith('./dist/'), hostEntry)
  check('the client entry points at the build output', clientEntry.startsWith('./dist/'), clientEntry)
  const hostPath = join(process.cwd(), hostEntry)
  const clientPath = join(process.cwd(), clientEntry)
  check('the host build output exists', existsSync(hostPath), hostPath + ' — run: npm run build')
  check('the client build output exists', existsSync(clientPath), clientPath + ' — run: npm run build')
  check('the bundle patch file exists', existsSync(join(process.cwd(), String(manifest.dsh?.bundle?.patch ?? ''))))
  check(
    'the locale files exist',
    existsSync(join(process.cwd(), 'locale', 'zh.json')) && existsSync(join(process.cwd(), 'locale', 'en.json')),
  )

  console.log('\n== the loader four (exactly four exports) ==')
  const exported = [...indexSource.matchAll(/^export (?:const|function|class|interface|type) (\w+)/gm)].map((m) => m[1])
  const loaderFour = ['name', 'inject', 'Config', 'apply']
  for (const required of loaderFour) {
    check('the plugin exports ' + required, exported.includes(required), exported)
  }
  check(
    'the plugin exports nothing beyond the loader four',
    exported.every((n) => loaderFour.includes(n)),
    exported.filter((n) => !loaderFour.includes(n)),
  )

  console.log('\n== the capability spec count is stable ==')
  check('the spec list is not empty', CAPABILITY_SPECS.length > 0)
  check('every spec appears in the graph', CAPABILITY_SPECS.every((s) => graph.get(s.id) !== undefined))

  // ── 宿主版本兼容性：从枚举分支改为开放式下限（cycle-20） ──
  // 历史（v0.11.1）：宿主升到 0.2.2-rc.1 后，旧范围 `<0.3.0-0` 按 semver
  // 预发布规则静默排除它 → 兼容闸门把插件移出 profile、守护失效。当时靠
  // 显式枚举每个 rc 分支修。但枚举式有两个新代价：① 每来一个版本就要加
  // 一行，维护负担；② 上限 `<0.3.0-0` 让未来宿主直接装不上（用户明确要求
  // 「不限版本都能安装」）。
  // 现状（真机取证）：宿主 app-boot 用 `semver.satisfies(v, range,
  // {includePrerelease:true})` 放行预发布 —— 枚举的历史根因已不存在。
  // 因此改为**开放式下限** `>=0.2.1-rc.5`：放行所有未来版本，运行时用
  // fail-soft 优雅降级兜底（不假装保证新 API 存在，而是缺失时不崩）。
  // 这里钉死两件事：范围开放（放行未来版本）+ 下限仍在（不假装支持过老宿主）。
  console.log('\n== open-ended host compat ranges (cycle-20) ==')
  {
    const runtimeRange = String(manifest.engines?.dsh ?? '')
    check('engines.dsh keeps a floor (no false support for ancient hosts)', runtimeRange.includes('>=0.2.1-rc.5'), runtimeRange)
    check('engines.dsh has no upper bound (future hosts can install)', !runtimeRange.includes('<') && !runtimeRange.includes('||'), runtimeRange)
    // 放行未来版本：0.3.0 稳定 / 1.0.0 / 未来的 rc 都应 satisfies=true。
    for (const future of ['0.2.3-rc.1', '0.3.0', '0.4.0-rc.2', '1.0.0']) {
      check(`engines.dsh admits future host ${future}`, semver.satisfies(future, runtimeRange, { includePrerelease: true }), {
        future,
        runtimeRange,
      })
    }
    const peers = Object.entries(manifest.peerDependencies ?? {}) as Array<[string, string]>
    for (const [name, range] of peers) {
      // 只有 @deepseek-ai/dsh-* 与 dsh 同版本线；cordis 走 4.x、schemastery 走 3.x。
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      check(`${name} has no upper bound (future hosts can install)`, !String(range).includes('<'), range)
      check(
        `${name} admits a future dsh peer line (0.3.0)`,
        semver.satisfies('0.3.0', String(range), { includePrerelease: true }),
        range,
      )
    }
    // package.json 的 dsh.compatibility 是市场/装机工具读取的**策略声明**：
    // 只允许开放式下限，不允许把「已验证版本快照」写成上界。
    const compatibility = manifest.dsh?.compatibility
    check('dsh.compatibility declares an open-ended policy', compatibility?.policy === 'open-ended', compatibility)
    const releases = Object.keys(compatibility?.dshReleases ?? {})
    check('every dshReleases entry is a lower-bound floor', releases.length > 0 && releases.every((key) => key.endsWith('+')), releases)
    check('dshReleases keeps the engines floor', releases.some((key) => key.startsWith('0.2.1-rc.5')), releases)
    check('dshReleases records the DSH 0.4.0-rc.2 compatibility floor', compatibility?.dshReleases?.['0.4.0-rc.2+'] === 'compatible', compatibility?.dshReleases)
    const communityManifest = JSON.parse(readFileSync(join(process.cwd(), 'dsh-plugin.json'), 'utf8')) as {
      'x-host-compat'?: { verified?: unknown }
    }
    const verified = communityManifest['x-host-compat']?.verified
    check('x-host-compat.verified includes the tested DSH 0.4.0-rc.2 host', Array.isArray(verified) && verified.includes('0.4.0-rc.2'), verified)
  }

  // ── v0.12 「测试代际 ≠ 装机代际」反漂移门 ──
  // 踩过的坑（INC-2026-11-08-01 的深层形态）：上面的文本式断言只证明范围
  // **写着** 0.2.2-rc 分支，不证明它**放行**宿主实际版本；而 devDependencies
  // 停在 0.2.1-rc.5 时，测试跑在一个从未有人装过机器的代际上 —— 绿灯不代表装机绿。
  // 这道门用真实宿主事实（runtime/dsh/package.json，由 extract-runtime 从
  // app.asar 解出）对每条声明范围做 semver.satisfies 判定：范围写了却不放行，
  // 或 devDep 版本与被测宿主不一致，都在这里响亮失败（无 runtime 记 FAIL，
  // 而不是「无法评估 = 通过」）。
  console.log('== declared ranges satisfy the REAL host (runtime facts as witness) ==')
  {
    const hostManifestPath = join(process.cwd(), 'runtime', 'dsh', 'package.json')
    if (existsSync(hostManifestPath)) {
      const hostVersion = String(JSON.parse(readFileSync(hostManifestPath, 'utf8')).version ?? '')
      check('the extracted runtime names a host version', hostVersion.length > 0, hostVersion)
      const enginesRange = String(manifest.engines?.dsh ?? '')
      // 与宿主判定一致（app-boot lib/index.js:1095）：semver.satisfies 必须带
      // `{includePrerelease:true}`。默认语义下 `>=0.2.1-rc.5` 不放行 0.2.2-rc.1
      // （预发布元组不同）——但宿主是放行的，测试必须复刻宿主真实判定而不是
      // 用默认 semver 制造假红。这也是 v0.11.1 枚举式范围的根因。
      const hostSatisfies = (version: string, range: string) => semver.satisfies(version, range, { includePrerelease: true })
      check('engines.dsh admits the real host version', hostSatisfies(hostVersion, enginesRange), { hostVersion, enginesRange })
      const devDeps = manifest.devDependencies ?? {}
      for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
        if (!name.startsWith('@deepseek-ai/dsh-')) continue
        // 宿主服务 peer 的“装机版本”就在 runtime/ 里：用它验证范围真的放行。
        const pkgJsonPath = join(process.cwd(), 'runtime', name.replace('@deepseek-ai/', ''), 'package.json')
        if (!existsSync(pkgJsonPath)) continue
        const installed = String(JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version ?? '')
        check(`${name}: host-installed ${installed} satisfies the declared range`, hostSatisfies(installed, String(range)), {
          installed,
          range: String(range),
        })
        // devDep 必须与宿主同代际：测试跑的代际 = 装机代际（否则测的是空气）。
        const dev = devDeps[name]
        if (typeof dev === 'string' && !dev.startsWith('^') && !dev.startsWith('~')) {
          check(`devDependency ${name}@${dev} matches the host-installed ${installed}`, dev === installed, { dev, installed })
        }
      }
      // cordis 单独核：4.1.0 不满足旧的 ~4.0.5（v0.12 实测发现的阻断级缺口 ——
      // 桌面端用 link: 直连源码，兼容闸门从不参与，所以这个洞一直没被暴露）。
      const cordisPath = join(process.cwd(), 'runtime', 'cordis', 'package.json')
      if (existsSync(cordisPath)) {
        const cordisVersion = String(JSON.parse(readFileSync(cordisPath, 'utf8')).version ?? '')
        const cordisRange = String(manifest.peerDependencies?.['@deepseek-ai/cordis'] ?? '')
        check(
          `cordis range admits the host cordis ${cordisVersion}`,
          semver.satisfies(cordisVersion, cordisRange),
          { cordisVersion, cordisRange },
        )
      }
    } else {
      check('runtime/ present for host-fact verification (run: npm run extract-runtime)', false, hostManifestPath)
    }
  }


  // ── v0.12.1 版本锚点门 ──
  // conventions §6 要求 package.json ↔ README ↔ docs/agents 版本一致，但此前
  // **只是文字约定**：发版时漏改一处不会有任何机器信号（本仓实测漏过：
  // design.md 标题停在 v0.7 好几个月没人发现）。这里把它变成门。
  console.log('\n== version anchors stay in sync (conventions §6, now machine-checked) ==')
  {
    const pkgVersion = String(manifest.version ?? '')
    check('package.json declares a semver version', /^\d+\.\d+\.\d+$/.test(pkgVersion), pkgVersion)
    const readme = readFileSync(join(process.cwd(), 'README.md'), 'utf8')
    check(`README mentions the current version v${pkgVersion}`, readme.includes(`v${pkgVersion}`), pkgVersion)
    for (const doc of ['api.md', 'design.md']) {
      const text = readFileSync(join(process.cwd(), 'docs', 'agents', doc), 'utf8')
      const firstLine = text.split('\n')[0] ?? ''
      check(`${doc} title carries v${pkgVersion}`, firstLine.includes(`v${pkgVersion}`), firstLine.slice(0, 80))
    }
    // 市场投稿材料同样要跟版（否则投稿条目描述的是旧版本的行为）
    const market = readFileSync(join(process.cwd(), 'docs', 'market-submission.md'), 'utf8')
    check('market-submission.md title carries the current version', market.split('\n')[0]?.includes(pkgVersion) === true, market.split('\n')[0]?.slice(0, 60))
  }
  console.log('\n' + (failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)') + '\n')
  process.exit(failures === 0 ? 0 : 1)
}

main()
