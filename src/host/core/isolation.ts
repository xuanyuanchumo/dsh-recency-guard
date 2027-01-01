import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { writeFileAtomicSync } from './atomic-sync.ts'
import { cleanStaleLocks } from '../data/lock-hygiene.ts'

/**
 * 项目隔离 —— 让同一个守护插件在多个工作区并存时互不污染。
 *
 * 污染的三条真实路径
 * ----------------
 * 1. **状态路径**：所有数据若落在固定的 `<profile>/.recency-guard/`，
 *    工作区 A 的崩溃会让工作区 B 也进入恢复流程。
 * 2. **决策串扰**：`decision.json` 里的 `disable` 列表是全局的，
 *    A 项目的嫌疑插件会挡住 B 项目的插件。
 * 3. **展示串扰**：面板把多个工作区的事件混在一个时间线上，
 *    用户看到的事实无法归因到具体项目。
 *
 * 隔离设计
 * --------
 * - **分区存储**：每个工作区一个独立的分区目录
 *   `<profile>/.recency-guard/projects/<projectKey>/`，journal / state /
 *   backups / decision 全部落在分区里。根目录保留分区索引：共享镜像
 *   `partitions.json` + 每分区引用 `partitions/<key>.json`（v0.20.3）。
 * - **稳定键**：项目键由工作区**规范化绝对路径**的 SHA-256 前 16 位派生，
 *   路径大小写与分隔符归一化，避免同一工作区因写法不同产生两个分区。
 * - **决策按项目**：决策文件带分区键，恢复时只读取本项目的决策。
 * - **归因**：每条事件都带 `projectKey`，面板按项目分组展示。
 *
 * 为什么用 SHA-256 而不是路径编码：路径可能含中文、盘符、`..`，
 * 编码后不可读且可能超长；哈希定长、无字符集问题、不泄露路径。
 * 可读性由「分区索引」里的 `label` 字段补回。
 */

/** 一个项目的分区键与展示信息。 */
export interface ProjectPartition {
  /** 稳定键（路径哈希派生）。 */
  key: string
  /** 工作区规范化绝对路径。 */
  workspace: string
  /** 展示名（默认取路径最后一段）。 */
  label: string
  /** 首次见到该项目的时间。 */
  firstSeenAt: string
  /** 最近一次见到该项目的时间。 */
  lastSeenAt: string
}

/** 分区索引（写在 profile 根目录）。 */
export interface PartitionIndex {
  schemaVersion: 1
  partitions: ProjectPartition[]
}

/**
 * 规范化工作区路径。
 *
 * - 统一分隔符为 `/`
 * - Windows 盘符转小写（`C:` 与 `c:` 是同一目录）
 * - 去掉末尾分隔符（根目录除外）
 * - 解析 `.` / `..` 片段（`path.resolve` 的语义）
 */
export function normalizeWorkspace(workspace: string): string {
  let normalized = workspace.replace(/\\/g, '/')
  // Windows 路径**大小写不敏感**：`D:/Project/Alpha` 与 `d:/project/alpha`
  // 指向同一个目录。若不折叠大小写，同一工作区会因写法不同产生两个分区 ——
  // 那正是「同一项目被拆成两份记忆」这类污染的源头。
  const isWindowsDrive = /^[A-Za-z]:/.test(normalized)
  if (isWindowsDrive) {
    normalized = normalized.toLowerCase()
  }
  // 解析 . 与 ..，但不改变根目录。盘符先从路径正文剥离，最后再拼回，
  // 这样 `D:/` 与 `D:` 都不会被拆成「盘符 + 空段」而丢掉根锚点。
  const drivePrefix = isWindowsDrive ? normalized.slice(0, 2) : null
  const pathBody = drivePrefix === null ? normalized : normalized.slice(2)
  // `D:/foo` 是盘符绝对路径；`D:foo` 是「D 盘当前目录」下的相对路径。
  // 两者都不能把盘符当普通段弹掉，但只有前者有根锚点。
  const rooted = pathBody.startsWith('/')
  const isAbsolute = rooted
  const segments: string[] = []
  for (const segment of pathBody.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      // 根锚点：`C:/../../x` 仍停在 `C:/x`，不能把还没出现的盘符弹掉，
      // 更不能把多余的 `..` 留成 `../x`（后者会与相对路径键撞车）。
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop()
      else if (!isAbsolute) segments.push('..')
      continue
    }
    segments.push(segment)
  }
  const joined = segments.join('/')
  if (drivePrefix !== null) {
    if (!rooted) return `${drivePrefix}${joined}`
    return joined === '' ? `${drivePrefix}/` : `${drivePrefix}/${joined}`
  }
  if (isAbsolute) return `/${joined}`
  return joined === '' ? '.' : joined
}

/**
 * 由规范化工作区派生稳定的项目键。
 *
 * SHA-256 前 16 个十六进制字符 = 64 位碰撞概率，对几十个项目绰绰有余，
 * 且长度固定、字符集受限、可安全做目录名。
 */
export function projectKey(workspace: string): string {
  return createHash('sha256').update(normalizeWorkspace(workspace)).digest('hex').slice(0, 16)
}

/** 由路径派生展示名。 */
export function projectLabel(workspace: string): string {
  // 展示名用**原始路径**的最后一段（保留用户写的大小写），
  // 而键用规范化路径（折叠大小写）—— 两者职责不同。
  const raw = workspace.replace(/\\/g, '/').replace(/\/+$/, '')
  const segments = raw.split('/').filter(Boolean)
  return segments.length === 0 ? raw : segments[segments.length - 1]
}

/** 分区目录的根。 */
export function partitionsRoot(profileDir: string): string {
  return join(profileDir, '.recency-guard', 'projects')
}

/** 分区键的合法形状：`projectKey()` 的 16 位小写十六进制。 */
export function isPartitionKey(key: unknown): key is string {
  return typeof key === 'string' && /^[0-9a-f]{16}$/.test(key)
}

/** 某个项目的分区目录。非法键（可能来自手改的索引）不参与路径拼接。 */
export function partitionDir(profileDir: string, key: string): string {
  return join(partitionsRoot(profileDir), isPartitionKey(key) ? key : '__invalid__')
}

/** 构造一份新的分区索引。 */
export function emptyPartitionIndex(): PartitionIndex {
  return { schemaVersion: 1, partitions: [] }
}

/**
 * 登记（并更新）一个项目分区。
 *
 * 返回该项目的键与分区目录。已存在的分区只更新 `lastSeenAt` 与 `label`，
 * **不重置**任何状态 —— 这正是「同一项目跨会话延续记忆」的要求。
 */
export function registerPartition(
  index: PartitionIndex,
  workspace: string,
  now = new Date().toISOString(),
): { partition: ProjectPartition; index: PartitionIndex } {
  const key = projectKey(workspace)
  const label = projectLabel(workspace)
  const existing = index.partitions.find((p) => p.key === key)
  if (existing) {
    const updated: ProjectPartition = {
      ...existing,
      label,
      workspace: normalizeWorkspace(workspace),
      lastSeenAt: now,
    }
    return {
      partition: updated,
      index: {
        ...index,
        partitions: index.partitions.map((p) => (p.key === key ? updated : p)),
      },
    }
  }
  const partition: ProjectPartition = {
    key,
    label,
    workspace: normalizeWorkspace(workspace),
    firstSeenAt: now,
    lastSeenAt: now,
  }
  return {
    partition,
    index: { ...index, partitions: [...index.partitions, partition] },
  }
}

/** 按键取分区。 */
export function findPartition(index: PartitionIndex, key: string): ProjectPartition | undefined {
  return index.partitions.find((p) => p.key === key)
}

/** 分区索引的文件名（写在 profile 根目录，供全局索引使用）。 */
export const PARTITION_INDEX_FILENAME = 'partitions.json'

/**
 * 每分区引用文件的目录名（v0.20.3，TD-6 结构性收口）。
 *
 * `partitions.json` 是**共享索引**：任何写者都要先读、再合并、再写回，
 * 这条 read-modify-write 在崩溃/强杀窗口里可能丢掉「刚登记的工作区」。
 * 每分区一个引用文件后，写自己的分区只碰自己的文件 —— 没有共享读改写，
 * 崩溃窗口在结构上不存在。
 *
 * 兼容策略：`partitions.json` 继续作为**派生镜像**写出（老读者、外部工具
 * 与旧版 rescue 仍能读）；本项目所有读者改为「镜像 ∪ 引用文件」合成。
 */
export const PARTITION_REFS_DIRNAME = 'partitions'

/** 分区引用目录的绝对路径。 */
function partitionRefsDir(profileDir: string): string {
  return join(profileDir, '.recency-guard', PARTITION_REFS_DIRNAME)
}

/** 一条分区记录的形状（磁盘输入，逐字段校验）。 */
function isPartitionRecord(value: unknown, expectedKey?: string): value is ProjectPartition {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<ProjectPartition>
  return (
    isPartitionKey(record.key) &&
    (expectedKey === undefined || record.key === expectedKey) &&
    typeof record.workspace === 'string' &&
    typeof record.label === 'string' &&
    typeof record.firstSeenAt === 'string' &&
    typeof record.lastSeenAt === 'string'
  )
}

/**
 * 读一个分区的引用文件（不存在/坏形状 ⇒ 跳过，不抛）。
 *
 * 文件名即键：两者不一致说明文件被改名/伪造，忽略而不是按文件名去读
 * 一个「自称别的键」的记录 —— 否则索引可以凭空指向任意分区目录。
 */
function readPartitionRefs(profileDir: string): ProjectPartition[] {
  const dir = partitionRefsDir(profileDir)
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const out: ProjectPartition[] = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue
    const key = name.slice(0, -'.json'.length)
    if (!isPartitionKey(key)) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (isPartitionRecord(parsed, key)) out.push(parsed)
    } catch {
      /* 坏引用不参与合成：宁可少显示一个分区，也不猜 */
    }
  }
  return out
}

/**
 * 原子写**单个分区**的引用文件。
 *
 * 这是 `apply()` 能安全做的最早登记：只写自己的键，不读别人的索引，
 * 因此不需要跨进程锁，也不会被别的进程的旧快照覆盖。
 *
 * @returns 是否写成功（失败只降级；调用方不得把索引当守护正确性依赖）。
 */
export function writePartitionRef(profileDir: string, partition: ProjectPartition): boolean {
  if (!isPartitionRecord(partition)) return false
  try {
    const dir = partitionRefsDir(profileDir)
    mkdirSync(dir, { recursive: true })
    writeFileAtomicSync(join(dir, `${partition.key}.json`), JSON.stringify(partition, null, 2))
    return true
  } catch {
    return false
  }
}

/** 读旧的共享索引（不存在/损坏/未知版本 ⇒ 空索引）。 */
function readLegacyPartitionIndex(profileDir: string): PartitionIndex {
  try {
    const raw = readFileSync(join(profileDir, '.recency-guard', PARTITION_INDEX_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as PartitionIndex
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.partitions)) return emptyPartitionIndex()
    // 索引是磁盘输入：非法 key 会让 `partitionDir` 拼出越界路径。只保留
    // 形状完整的条目；宁可少显示一个分区，也不按不可信 key 去读文件。
    const partitions = parsed.partitions.filter((p): p is ProjectPartition => isPartitionRecord(p))
    return { schemaVersion: 1, partitions }
  } catch {
    return emptyPartitionIndex()
  }
}

/**
 * 读分区索引：旧镜像 ∪ 每分区引用（引用覆盖同键镜像）。
 *
 * 为什么要合成而不是只读镜像：镜像由 `writePartitionIndexLocked` 在锁内写，
 * 但「apply 已写引用、锁内镜像尚未写」的窗口里镜像还没有这个分区；只读
 * 镜像会让一个真实存在的分区在面板/跨分区视图里消失。引用文件是分区
 * **自己的**事实，先于镜像存在，所以以它为准。
 */
export function readPartitionIndex(profileDir: string): PartitionIndex {
  const legacy = readLegacyPartitionIndex(profileDir)
  const refs = readPartitionRefs(profileDir)
  if (refs.length === 0) return legacy
  return mergePartitionIndexes(legacy, { schemaVersion: 1, partitions: refs })
}

/**
 * 写分区索引。
 *
 * ## 为什么不能只「序列化后 writeFileSync」（v0.15 修复）
 *
 * isolation-dev 的跨进程实测：4 个子进程并发
 * `readPartitionIndex → registerPartition → writePartitionIndex`（每条 boot 都这么做），
 * 最终索引条目数实测出现过 **4/4、3/4、2/4** —— 丢了工作区引用。
 * 根因是两件事叠加：
 * 1. `writeFileSync` 先截断再写（并发读者会看到 0 字节，索引整体读不出）；
 * 2. 无锁的 read-modify-write（后写者用自己读到的旧快照覆盖前者新增的条目）。
 *
 * ## 修法分两层（各自解决一个根因）
 *
 * 1. **原子提交**：改用 `writeFileAtomicSync`（临时文件 + rename）⇒ 读者
 *    永远看到完整的旧索引或完整的新索引，不会看到 0 字节。
 * 2. **写入前重新合并**：把调用方传入的索引与**落盘的最新索引**按 key 求并集，
 *    再提交。这把「丢失窗口」从「整个 read-modify-write 周期」压缩到
 *    「最后一次读取到 rename 之间」的极短区间。
 *
 * ## 修法（v0.20.3，TD-6 结构性收口）
 *
 * 1. **每分区引用文件**：`partitions/<key>.json` 只写自己的键，没有共享
 *    read-modify-write；`apply()` 只写这一份，强杀窗口不再丢别人的引用。
 * 2. **读取时合成**：`readPartitionIndex()` = 旧镜像 ∪ 引用文件（同键引用
 *    覆盖镜像），因此「引用已写、镜像未写」的分区仍然可见。
 * 3. **原子提交 + 写前并集**：共享镜像仍需合并，但已降级为**派生视图**；
 *    它丢一条也只影响不认识引用文件的旧读者，不影响本插件/本版 rescue。
 * 4. **常态路径加锁**：`writePartitionIndexLocked()` 在锁内把镜像同步成全集，
 *    并把历史镜像条目迁移成引用文件（幂等）。
 *
 * 因此生产路径不再依赖「同步版共享 RMW」：`apply()` 走 1，boot 走 4。
 * 同步版 `writePartitionIndex` 保留给测试/夹具与旧调用方，不再是启动路径。
 */
export function writePartitionIndex(profileDir: string, index: PartitionIndex): void {
  try {
    const dir = join(profileDir, '.recency-guard')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    // 同步降级路径同样顺手清理根目录的失效锁/takeover/临时残留，
    // 避免「锁路径失败 → 降级写」后残留文件再也无人处理。
    cleanStaleLocks(dir)
    const path = join(dir, PARTITION_INDEX_FILENAME)

    // 第 2 层：与落盘的最新索引求并集（以落盘为准的 key 集合 + 本索引的更新）。
    // 为什么以「落盘最新」为基：本进程的 index 可能是几百毫秒前读的旧快照，
    // 它缺的条目应由落盘版本补回；而本进程对已有 key 的更新（lastSeenAt/label）
    // 应当覆盖落盘版本。两者按 key 合并，语义上等价于「乐观合并」。
    // v0.20.3：readPartitionIndex 已把每分区引用合成进来，因此这里读到的是
    // 「镜像 ∪ 引用」的全集，不会再因为镜像旧而漏掉引用里的分区。
    const merged = mergePartitionIndexes(readPartitionIndex(profileDir), index)

    // v0.20.3（TD-6）：先把每个分区写成**自己的**引用文件（无共享读改写），
    // 再写共享镜像。引用写失败不影响镜像，反之亦然。
    for (const partition of merged.partitions) writePartitionRef(profileDir, partition)

    // 第 1 层：原子提交。写失败只降级（索引丢失只损失分区可读性，不影响守护）。
    writeFileAtomicSync(path, JSON.stringify(merged, null, 2))
  } catch {
    /* best effort: 索引丢失只是失去分区可读性，不影响守护本身 */
  }
}

/**
 * 分区索引的**跨进程加锁**写（T14-05，常态路径专用）。
 *
 * ## 为什么还要一份 async 实现
 *
 * `apply()` 是同步的（Cordis 对 apply 的返回不强制等待，改成 async 会
 * 波及启动时序），所以那条路径只写**自己的引用文件**（见
 * `writePartitionRef()`）—— 无共享读改写，不需要锁。
 *
 * 常态路径（`boot()` 之后、任何 `await` 可用的地方）用 `withFileLock` 把
 * 「读最新 → 合并 → 原子写镜像」整段串行化，并把全集补写成引用文件。因为
 * 合并幂等（同 key 覆盖、新 key 追加），重复提交不会放大任何事实；而并发
 * 进程的引用文件各写各的，也不会再丢条目。
 *
 * 失败只降级（不抛）：索引是**可读性**资源，不是守护的正确性资源。
 */
export async function writePartitionIndexLocked(profileDir: string, index: PartitionIndex): Promise<void> {
  try {
    const dir = join(profileDir, '.recency-guard')
    await mkdir(dir, { recursive: true })
    // 先清掉上一轮崩溃遗留的失效锁 / takeover claim / lockwrite 临时文件，
    // 再交给 withFileLock；否则一个接管中途崩溃留下的 claim 会让后续每次
    // 启动都走「3s 超时 → 降级同步写」的昂贵路径（真机实测残留已存在数周）。
    cleanStaleLocks(dir)
    const path = join(dir, PARTITION_INDEX_FILENAME)
    // 引用文件先写、且不依赖锁：它们只碰自己的键，天然并发安全。
    for (const partition of index.partitions) writePartitionRef(profileDir, partition)
    await withFileLock(
      path,
      async () => {
        const merged = mergePartitionIndexes(readPartitionIndex(profileDir), index)
        // v0.20.3：锁内也补写全集引用 —— apply 可能只写了当前分区，
        // 这里把历史镜像里的分区一次性迁移成引用文件（幂等）。
        for (const partition of merged.partitions) writePartitionRef(profileDir, partition)
        // 这里不用 `writeFileAtomic`（@deepseek-ai/dsh-atomic-write）：
        // 它在锁内还要再取一次自己的写锁，两层锁在超时路径上会互相等待。
        // 手写临时文件 + rename 与 atomic-sync 同一形态，语义等价且不重入。
        const temporary = `${path}.${process.pid}.${Date.now()}.lockwrite.tmp`
        await writeFile(temporary, JSON.stringify(merged, null, 2), 'utf8')
        await rename(temporary, path)
      },
      { waitMs: 3000 },
    )
  } catch {
    /* best effort：锁超时/权限问题都不该让启动失败 */
  }
}

/**
 * 按 key 合并两份索引：`base` 提供键集，`incoming` 覆盖同名键。
 *
 * 顺序保持 base 在前、incoming 的新键追加在后 —— 索引是给人看的列表，
 * 顺序稳定比「按时间重排」更重要（面板不应因为一次并发写而跳动）。
 */
function mergePartitionIndexes(base: PartitionIndex, incoming: PartitionIndex): PartitionIndex {
  const byKey = new Map<string, ProjectPartition>()
  for (const entry of base.partitions) byKey.set(entry.key, entry)
  for (const entry of incoming.partitions) byKey.set(entry.key, entry)
  const ordered: ProjectPartition[] = []
  const seen = new Set<string>()
  for (const entry of [...base.partitions, ...incoming.partitions]) {
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    const merged = byKey.get(entry.key)
    if (merged !== undefined) ordered.push(merged)
  }
  return { schemaVersion: 1, partitions: ordered }
}

/**
 * 隔离视图 —— 「不同工作区互不污染」的可判定形态。
 *
 * 判据只有一条：**一个规范化工作区必须恰好映射到一个分区键**。
 * 一个工作区对应两个键 ⇒ 它有两份记忆（同一项目自我分裂）；
 * 两个工作区共用一个键 ⇒ 它们互相污染。两者都会让 `isolated` 为 false，
 * 因此这条视图不是展示用的装饰，而是可以直接断言的判据。
 */
export interface IsolationView {
  /** 当前工作区的分区（未登记时为 null —— 不猜）。 */
  current: ProjectPartition | null
  /** 本 profile 下的全部分区（其它工作区只出现为引用，不含它们的状态）。 */
  partitions: ProjectPartition[]
  /** 除当前工作区外的分区 —— 「互不可见」的对照面。 */
  others: ProjectPartition[]
  /** 当前工作区是唯一分区（单项目 profile 的常见形态）。 */
  exclusive: boolean
  /** 一个工作区一个键（隔离成立）。 */
  isolated: boolean
}

/** 构造隔离视图（只读：不登记、不写索引）。 */
export function isolationView(profileDir: string, workspace: string): IsolationView {
  const index = readPartitionIndex(profileDir)
  const normalized = normalizeWorkspace(workspace)
  const current = index.partitions.find((p) => p.workspace === normalized) ?? null
  const others = index.partitions.filter((p) => p.workspace !== normalized)

  // 键与工作区必须是双射：一个工作区一个键（右侧），一个键一个工作区（左侧）。
  const keysByWorkspace = new Map<string, Set<string>>()
  const workspacesByKey = new Map<string, Set<string>>()
  for (const partition of index.partitions) {
    const keys = keysByWorkspace.get(partition.workspace) ?? new Set<string>()
    keys.add(partition.key)
    keysByWorkspace.set(partition.workspace, keys)
    const workspaces = workspacesByKey.get(partition.key) ?? new Set<string>()
    workspaces.add(partition.workspace)
    workspacesByKey.set(partition.key, workspaces)
  }
  const isolated =
    current !== null &&
    [...keysByWorkspace.values()].every((keys) => keys.size === 1) &&
    [...workspacesByKey.values()].every((workspaces) => workspaces.size === 1)

  return {
    current,
    partitions: index.partitions.map((p) => ({ ...p })),
    others: others.map((p) => ({ ...p })),
    exclusive: index.partitions.length <= 1,
    isolated,
  }
}

/**
 * 面板用的隔离视图（v0.12.1 从 index.ts 的 Guard 方法抽出）。
 *
 * 为什么抽出来：它是**纯投影**（读分区索引 + 拼路径），却因为写在
 * `Guard` 类里而被计入 index.ts 的复杂度热点（实测 14 个分支）。
 * 复杂度按**文件**计分，把方法从一个类移到另一个类没有意义 ——
 * 必须把代码移出该文件。抽到这里之后，这段只要给定 profileDir/workspace
 * 就能被单测直接驱动，不必构造整个 Guard。
 *
 * `others` 只给出键/标签/工作区路径：面板据此回答「还有谁在用这个 profile」，
 * 但绝不把对方的状态读进来 —— 隔离在数据结构上就成立，不靠调用方自觉。
 * 同时给出对方分区的产物路径清单，作为「互不可见」可断言的对照面。
 */
export interface GuardIsolationView {
  profile: string
  workspace: string
  projectKey: string
  current: ProjectPartition | null
  others: Array<{ key: string; label: string; workspace: string; lastSeenAt: string }>
  isolated: boolean
  exclusive: boolean
  artifacts: string[]
  foreignArtifacts: Array<{ key: string; label: string; paths: string[] }>
}

export function buildGuardIsolationView(input: {
  profileDir: string
  profileName: string
  workspace: string
  projectKey: string
}): GuardIsolationView {
  const view = isolationView(input.profileDir, input.workspace)
  return {
    profile: input.profileName,
    workspace: input.workspace,
    projectKey: input.projectKey,
    current: view.current,
    others: view.others.map((p) => ({
      key: p.key,
      label: p.label,
      workspace: p.workspace,
      lastSeenAt: p.lastSeenAt,
    })),
    isolated: view.isolated,
    exclusive: view.exclusive,
    artifacts: partitionArtifacts(input.profileDir, input.projectKey),
    foreignArtifacts: view.others.map((p) => ({
      key: p.key,
      label: p.label,
      paths: partitionArtifacts(input.profileDir, p.key),
    })),
  }
}

/**
 * 一个分区产物的绝对路径集合 —— 隔离的**否定性证据**。
 *
 * 「互不可见」很难直接证明，但它的反面很容易：列出对方分区的全部产物路径，
 * 再断言本分区读到的每个事实都**不在**其中。测试用它对两个工作区做交叉验证。
 */
export function partitionArtifacts(profileDir: string, key: string): string[] {
  const dir = partitionDir(profileDir, key)
  return ['journal.jsonl', 'snapshot.json', 'state.json', 'decision.json', 'backups'].map((name) =>
    join(dir, name),
  )
}
