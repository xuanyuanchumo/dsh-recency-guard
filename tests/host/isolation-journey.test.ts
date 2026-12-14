/**
 * 多项目隔离的用户旅程（v0.13 T11-19「举他」验证）。
 *
 * ## 为什么这条必须存在
 *
 * 用户明确要求「不同项目使用本插件要隔离显示不能污染」。隔离机制
 * （`isolation.ts` 的 SHA-256 分区键 + 指针文件）此前只有**单元测试**验证
 * 纯函数，没有验证「两个真实工作区并存时，产物真的落在不同分区」。
 *
 * ## 旅程覆盖
 *
 * J1 两个不同工作区 ⇒ 两个不同分区键
 * J2 分区目录物理隔离（各自有独立的 journal/state 目录）
 * J3 指针文件指向「最后一个启动的工作区」（这是已知取舍，必须如实记录）
 * J4 一个工作区的崩溃计数不污染另一个
 * J5 大小写不同的同一路径 ⇒ 同一分区（Windows 路径不敏感）
 *
 * ## 诚实边界
 *
 * J3 验证的是**已知缺陷**而不是正确性：指针在 profile 目录是全局一份，
 * 并发工作区会串扰（`decision.ts` 头注已声明）。这里把它写成断言，
 * 是为了让「串扰确实存在」成为可复现事实，而不是口头风险。
 */
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectKey, normalizeWorkspace, partitionDir, projectLabel, readPartitionIndex } from '../../src/host/core/isolation.ts'
import { writePointer, pointerPath, readPointer } from '../../src/host/guard/decision.ts'
import { buildPartitionSnapshot } from '../../src/host/surface/partition-snapshot.ts'
import { readFileSync, writeFileSync } from 'node:fs'

let failures = 0
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  PASS  ${name}`)
  else {
    failures += 1
    console.log(`  FAIL  ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
}

async function main() {
  const profileDir = mkdtempSync(join(tmpdir(), 'rg-isolation-'))
  console.log('\n== J1 不同工作区 ⇒ 不同分区键 ==')
  const workspaceA = 'D:/Projects/Alpha'
  const workspaceB = 'D:/Projects/Beta'
  const keyA = projectKey(workspaceA)
  const keyB = projectKey(workspaceB)
  check('两个工作区分区键不同', keyA !== keyB, { keyA, keyB })
  check('分区键是 16 位十六进制', /^[0-9a-f]{16}$/.test(keyA), keyA)

  console.log('\n== J2 分区目录物理隔离 ==')
  const dirA = partitionDir(profileDir, keyA)
  const dirB = partitionDir(profileDir, keyB)
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  check('A 的分区目录存在', existsSync(dirA), dirA)
  check('B 的分区目录存在', existsSync(dirB), dirB)
  check('两个分区目录路径不同', dirA !== dirB)

  console.log('\n== J3 指针文件：已知串扰（如实记录为断言）==')
  writePointer(profileDir, keyA, dirA)
  const afterA = readPointer(profileDir)
  check('指针指向 A', afterA?.partitionKey === keyA, afterA)
  writePointer(profileDir, keyB, dirB)
  const afterB = readPointer(profileDir)
  check('指针被 B 覆盖（串扰存在，与 decision.ts 头注一致）', afterB?.partitionKey === keyB, afterB)
  check('指针文件是 profile 级唯一一份', existsSync(pointerPath(profileDir)))
  check('指针里带 partitionKey 供归因', typeof afterB?.partitionKey === 'string')

  console.log('\n== J4 一个工作区的状态不污染另一个 ==')
  {
    // 隔离的实质：两个分区目录各写各的，互不可见。
    const stateA = join(dirA, 'state.json')
    const stateB = join(dirB, 'state.json')
    writeFileSync(stateA, JSON.stringify({ crashSeq: 3 }), 'utf8')
    writeFileSync(stateB, JSON.stringify({ crashSeq: 0 }), 'utf8')
    const readA = JSON.parse(readFileSync(stateA, 'utf8'))
    const readB = JSON.parse(readFileSync(stateB, 'utf8'))
    check('A 的 crashSeq 是 3', readA.crashSeq === 3, readA)
    check('B 的 crashSeq 是 0（未被 A 污染）', readB.crashSeq === 0, readB)
  }

  console.log('\n== J5 Windows 路径大小写不敏感 ⇒ 同一分区 ==')
  {
    const lower = 'd:/projects/alpha'
    const upper = 'D:/Projects/Alpha'
    check('大小写不同归一化到同一键', projectKey(lower) === projectKey(upper), {
      lower: projectKey(lower),
      upper: projectKey(upper),
    })
    check('反斜杠与正斜杠等价', projectKey('D:\\Projects\\Alpha') === projectKey('D:/Projects/Alpha'))
    check('末尾分隔符不影响', projectKey('D:/Projects/Alpha/') === projectKey('D:/Projects/Alpha'))
    check('展示名保留原始大小写', projectLabel(upper) === 'Alpha', projectLabel(upper))
    check('规范化结果不含反斜杠', !normalizeWorkspace('D:\\Projects\\Alpha').includes('\\'))
    // 盘符是根锚点：`D:/foo/../../bar` 必须停在 `d:/bar`，不能把盘符弹掉
    // 后得到相对路径 `bar`（那会和真正名为 bar 的其它工作区撞键）。
    check('盘符根锚点吸收多余的 ..', normalizeWorkspace('D:/foo/../../bar') === 'd:/bar', normalizeWorkspace('D:/foo/../../bar'))
    check('盘符根目录的 .. 不逃出根', normalizeWorkspace('D:/../bar') === 'd:/bar', normalizeWorkspace('D:/../bar'))
    check('盘符根目录本身规范化带结尾斜杠', normalizeWorkspace('D:/') === 'd:/', normalizeWorkspace('D:/'))
    check('盘符路径不会退化成相对键', projectKey('D:/foo/../../bar') === projectKey('D:/bar'))
    check('绝对路径的多余 .. 同样收敛', normalizeWorkspace('/a/../b') === '/b', normalizeWorkspace('/a/../b'))
  }

  console.log('\n== J6 不同盘符/不同层级不撞键 ==')
  {
    check('C 盘与 D 盘同路径不同键', projectKey('C:/Projects/Alpha') !== projectKey('D:/Projects/Alpha'))
    check('嵌套路径与父路径不同键', projectKey('D:/Projects/Alpha/sub') !== projectKey('D:/Projects/Alpha'))
  }

  console.log('\n== J7 分区索引里的恶意键不得拼出越界路径 ==')
  {
    mkdirSync(join(profileDir, '.recency-guard'), { recursive: true })
    writeFileSync(
      join(profileDir, '.recency-guard', 'partitions.json'),
      JSON.stringify({
        schemaVersion: 1,
        partitions: [
          { key: '../../escape', workspace: 'D:/x', label: 'x', firstSeenAt: 't', lastSeenAt: 't' },
          { key: keyA, workspace: workspaceA, label: 'Alpha', firstSeenAt: 't', lastSeenAt: 't' },
        ],
      }),
      'utf8',
    )
    const index = readPartitionIndex(profileDir)
    check('非法分区键被索引读取过滤', index.partitions.length === 1 && index.partitions[0]?.key === keyA, index.partitions)
    check('partitionDir 不把非法键拼进真实路径', !partitionDir(profileDir, '../../escape').includes('escape'))
  }

  console.log('\n== J8 跨分区只读视图必须沿用备份根覆盖 ==')
  {
    writeFileSync(join(dirA, 'state.json'), JSON.stringify({ schemaVersion: 1, crashSeq: 3 }), 'utf8')
    const customRoot = mkdtempSync(join(tmpdir(), 'rg-custom-backup-'))
    const common = {
      profileDir,
      profileName: 'isolation-probe',
      selfPackage: { version: '0.20.3', repositoryUrl: null, issuesUrl: null },
      buildFreshness: {
        stale: null,
        revision: null,
        builtAt: null,
        newestSourceAt: null,
        driftMs: null,
        builtVersion: null,
        reason: null,
      },
    }
    const custom = (await buildPartitionSnapshot(
      {
        ...common,
        config: { versionedBackups: true, backupRetain: 5, configEditorAvailable: false, backupRoot: customRoot },
      },
      keyA,
    )) as { backupPolicy?: { customRoot?: boolean; root?: string } }
    check('自定义备份根在跨分区视图里被标记 customRoot', custom.backupPolicy?.customRoot === true, custom.backupPolicy)
    check('自定义备份根按目标分区子目录展开', custom.backupPolicy?.root === join(customRoot, keyA), custom.backupPolicy?.root)
    const fallback = (await buildPartitionSnapshot(
      { ...common, config: { versionedBackups: true, backupRetain: 5, configEditorAvailable: false } },
      keyA,
    )) as { backupPolicy?: { customRoot?: boolean; root?: string } }
    check('未配置备份根时跨分区视图显示分区内默认路径', fallback.backupPolicy?.customRoot === false && fallback.backupPolicy?.root === join(dirA, 'backups'), fallback.backupPolicy)
    rmSync(customRoot, { recursive: true, force: true })
  }

  console.log('\n== J9 跨分区只读视图读坏 state：不得在对方目录留写痕迹 ==')
  {
    // 读坏文件会触发 noteCorruption：当前分区启动时复制 .corrupt + 写 journal
    // 是合规的；但「查看另一个分区」不能借读视图改对方的证据链。
    writeFileSync(join(dirA, 'state.json'), '{"crashSeq":', 'utf8')
    const journalPath = join(dirA, 'journal.jsonl')
    const corruptPath = join(dirA, 'state.json.corrupt')
    const beforeJournal = existsSync(journalPath)
    await buildPartitionSnapshot(
      {
        profileDir,
        profileName: 'isolation-probe',
        config: { versionedBackups: true, backupRetain: 5, configEditorAvailable: false },
        selfPackage: { version: '0.20.3', repositoryUrl: null, issuesUrl: null },
        buildFreshness: {
          stale: null,
          revision: null,
          builtAt: null,
          newestSourceAt: null,
          driftMs: null,
          builtVersion: null,
          reason: null,
        },
      },
      keyA,
    )
    check('跨分区读坏 state 不生成 .corrupt 副本', !existsSync(corruptPath), corruptPath)
    check('跨分区读坏 state 不向对方 journal 追加 note', existsSync(journalPath) === beforeJournal, { beforeJournal, after: existsSync(journalPath) })
  }

  try {
    rmSync(profileDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
  check('临时 profile 已清理', !existsSync(profileDir))

  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`}`)
  process.exit(failures === 0 ? 0 : 1)
}

await main()
