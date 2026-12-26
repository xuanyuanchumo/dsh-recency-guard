/**
 * 配置备份存储 —— 最近一份（writeBackup）与版本时间线（writeVersionedBackup）。
 *
 * cycle-32 从 store.ts 按职责拆出：备份只依赖「备份根 + 写入通知」，不关心
 * journal/snapshot/state。保留路径安全、损坏备份不删、retain 至少 1 份与
 * 时间线按 savedAt 排序等既有契约；主存储只做委托。
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { candidateNames, legacyUnsafeName, pathSafeName, staysInside } from '../core/path-safe.ts'

export interface VersionedBackupRow {
  file: string
  version: string
  savedAt: string
  bundle: string
}

export interface VersionedBackupSummary {
  bundle: string
  count: number
  latestVersion?: string
  latestAt?: string
}

export interface BackupEntry {
  bundle: string
  writtenAt: string
}

export class BackupStore {
  constructor(
    readonly dir: string,
    /** 最近一份备份写完后的通知（主存储用它写 `config-backup` journal）。 */
    private readonly onLatestWritten?: (bundle: string) => Promise<void>,
  ) {}

  async writeBackup(bundle: string, config: unknown): Promise<string> {
    const file = join(this.dir, `${pathSafeName(bundle)}.json`)
    await writeFileAtomic(
      file,
      JSON.stringify({ bundle, savedAt: new Date().toISOString(), config }, null, 2),
      // 配置备份可能含插件密钥/令牌：与 sync 决策写同一权限纪律（属主读写）。
      { mode: 0o600 },
    )
    await this.onLatestWritten?.(bundle)
    return file
  }

  /**
   * 带版本的时间戳备份（v0.8.0 备份增强）。
   *
   * 与 writeBackup 的分工：writeBackup 只留最近一份，服务「重新启用时恢复配置」；
   * 本方法留时间线（`versions/<bundle>/<version>@<ts>.json`），服务「插件更新前后的
   * 状态对账」。按插件保留最近 retain 份（默认 5），失败绝不抛出（best-effort）。
   */
  async writeVersionedBackup(
    bundle: string,
    version: string,
    config: unknown,
    options: { retain?: number } = {},
  ): Promise<string | null> {
    try {
      const dir = join(this.dir, 'versions', pathSafeName(bundle))
      await mkdir(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const base = join(dir, `${pathSafeName(version) || 'unknown'}@${stamp}`)
      let file = `${base}.json`
      // 同毫秒两次写同一版本会算出同一文件名，后一份覆盖前一份 ⇒ 追加序号。
      for (let suffix = 2; existsSync(file); suffix += 1) file = `${base}-${suffix}.json`
      await writeFileAtomic(
        file,
        JSON.stringify({ bundle, version, savedAt: new Date().toISOString(), config }, null, 2),
        { mode: 0o600 },
      )
      await this.pruneVersionedBackups(bundle, options.retain ?? 5)
      return file
    } catch {
      return null
    }
  }

  /** 一个插件的时间线备份清单（按 savedAt 旧 → 新），供工具与面板对账。 */
  async listVersionedBackups(bundle: string): Promise<VersionedBackupRow[]> {
    const dir = join(this.dir, 'versions', pathSafeName(bundle))
    if (!existsSync(dir)) return []
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      return []
    }
    const rows: VersionedBackupRow[] = []
    for (const f of files.filter((x) => x.endsWith('.json'))) {
      try {
        const parsed = JSON.parse(await readFile(join(dir, f), 'utf8')) as { bundle?: string; version?: string; savedAt?: string }
        rows.push({
          file: join(dir, f),
          version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
          savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
          // 目录名是 pathSafeName(bundle)，不能反向当真实包名（@scope/pkg 会被折成 hash）。
          bundle: typeof parsed.bundle === 'string' && parsed.bundle !== '' ? parsed.bundle : bundle,
        })
      } catch {
        /* 损坏行不计入清单，但不删 —— 用户可能要手工抢救 */
      }
    }
    // 文件名以版本开头，不能当时间序（1.10.0 会字典序排在 1.9.0 前）。
    rows.sort((a, b) => compareSavedAt(a, b))
    return rows
  }

  /** 按插件清点全部时间线备份（工具 backups 用）。 */
  async listVersionedBackupBundles(): Promise<VersionedBackupSummary[]> {
    const root = join(this.dir, 'versions')
    if (!existsSync(root)) return []
    let names: string[]
    try {
      names = await readdir(root)
    } catch {
      return []
    }
    const out: VersionedBackupSummary[] = []
    for (const name of names.sort()) {
      const rows = await this.listVersionedBackups(name)
      if (rows.length === 0) continue
      const latest = rows[rows.length - 1]
      out.push({ bundle: latest?.bundle ?? name, count: rows.length, latestVersion: latest?.version, latestAt: latest?.savedAt })
    }
    return out
  }

  /** 每插件保留最近 retain 份，删最旧。best-effort：删不掉就留着。 */
  private async pruneVersionedBackups(bundle: string, retain: number): Promise<void> {
    try {
      // retain 可能绕过 config 归一化直接传 0/负数/NaN：旧实现 retain<0 会删光全部备份。
      const keep = Math.max(1, Number.isFinite(retain) ? Math.trunc(retain) : 5)
      const rows = await this.listVersionedBackups(bundle)
      if (rows.length <= keep) return
      for (const row of rows.slice(0, rows.length - keep)) {
        try {
          await unlink(row.file)
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  async readBackup(bundle: string): Promise<{ bundle: string; savedAt: string; config: unknown } | null> {
    // 三级候选（TD-7 迁移）：64 位指纹新名 → 8 位指纹旧名 → 前指纹时代的不安全投影位置。
    const candidates = candidateNames(bundle).map((n) => join(this.dir, `${n}.json`))
    // 旧版不安全投影允许 `/` 和 `..`；只在仍落在 backupsDir 内时开放，防止越界读。
    const legacy = join(this.dir, `${legacyUnsafeName(bundle)}.json`)
    if (staysInside(this.dir, legacy)) candidates.push(legacy)
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
        if (!isBackupPayload(parsed)) continue
        return parsed
      } catch {
        /* 试下一个候选：损坏的新文件不该让旧位置的可用备份被忽略 */
      }
    }
    return null
  }

  async listBackups(): Promise<string[]> {
    if (!existsSync(this.dir)) return []
    const files = await readdir(this.dir)
    return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
  }

  /**
   * 最近一份配置备份的结构化清单（工具 `backups` 的消费面）。
   *
   * `listBackups()` 返回文件名投影；这里读取文件内 bundle/savedAt 原件；
   * 形状坏的文件仍列名但不伪造时间（writtenAt 为空由渲染层显示未知）。
   */
  async listBackupEntries(): Promise<BackupEntry[]> {
    if (!existsSync(this.dir)) return []
    let files: string[]
    try {
      files = await readdir(this.dir)
    } catch {
      return []
    }
    const rows: BackupEntry[] = []
    for (const f of files.filter((x) => x.endsWith('.json')).sort()) {
      const stem = f.replace(/\.json$/, '')
      try {
        const parsed = JSON.parse(await readFile(join(this.dir, f), 'utf8')) as { bundle?: string; savedAt?: string }
        rows.push({
          bundle: typeof parsed.bundle === 'string' && parsed.bundle !== '' ? parsed.bundle : stem,
          writtenAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
        })
      } catch {
        rows.push({ bundle: stem, writtenAt: '' })
      }
    }
    return rows
  }
}

function compareSavedAt(
  a: { savedAt: string; file: string },
  b: { savedAt: string; file: string },
): number {
  const at = Date.parse(a.savedAt)
  const bt = Date.parse(b.savedAt)
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt
  return a.file.localeCompare(b.file)
}

function isBackupPayload(value: unknown): value is { bundle: string; savedAt: string; config: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { bundle?: unknown }).bundle === 'string' &&
    typeof (value as { savedAt?: unknown }).savedAt === 'string' &&
    'config' in (value as Record<string, unknown>)
  )
}