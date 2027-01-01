import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 从本机 DSH 桌面端的 app.asar 解出 Host 测试需要的真实运行时夹具。
 *
 * 两个容易踩的坑：
 * 1. asar 文件数据区起点是 `8 + headerPickleSize`（Electron Pickle 对齐），
 *    不是 `16 + headerSize`；旧写法在 0.4 桌面包上整体偏移 2 字节，把每个
 *    JSON/JS 文件都截坏了（而且脚本 `catch {}` 吞掉错误、仍打印成功）。
 * 2. 脚本与调用方 cwd 无关，产物固定落在仓库根 `runtime/`；每次全量重建，
 *    避免旧宿主版本的文件残留在新夹具里。
 *
 * 用法：npm run extract-runtime（可用 DSH_ASAR_PATH 覆盖桌面端 asar 路径）。
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const asarPath = process.env.DSH_ASAR_PATH ?? 'D:/DSH/DeepSeek Harness/resources/app.asar';
const runtimeDir = join(repoRoot, 'runtime');

if (!existsSync(asarPath)) {
  console.error(`[extract-runtime] 找不到 DSH 桌面端 app.asar：${asarPath}`);
  console.error('  可用 DSH_ASAR_PATH 指向本机安装位置，或改用 node scripts/ci-runtime.mjs 从 npm 搭最小运行时。');
  process.exit(1);
}

const buf = readFileSync(asarPath);
const headerPickleSize = buf.readUInt32LE(4);
const headerSize = buf.readUInt32LE(12);
const header = JSON.parse(buf.subarray(16, 16 + headerSize).toString('utf8'));
const dataBase = 8 + headerPickleSize;

function walk(node, path, out) {
  if (!node.files) return;
  for (const [name, ent] of Object.entries(node.files)) {
    const p = path ? path + '/' + name : name;
    if (ent.files) walk(ent, p, out);
    else out.push([p, ent]);
  }
}

const all = [];
walk(header, '', all);
const prefix = 'dsh/node_modules/@deepseek-ai/';
const wanted = all.filter(([p, ent]) => p.startsWith(prefix) && !ent.link && ent.offset !== undefined);

rmSync(runtimeDir, { recursive: true, force: true });

let count = 0;
let failed = 0;
for (const [p, ent] of wanted) {
  const rel = p.slice(prefix.length);
  const out = join(runtimeDir, ...rel.split('/'));
  try {
    mkdirSync(dirname(out), { recursive: true });
    const start = dataBase + Number(ent.offset);
    const end = start + Number(ent.size);
    if (start < dataBase || end > buf.length || end < start) {
      throw new Error(`越界条目：offset=${String(ent.offset)} size=${String(ent.size)}`);
    }
    writeFileSync(out, buf.subarray(start, end));
    count += 1;
  } catch (error) {
    failed += 1;
    if (failed <= 5) {
      console.error(`[extract-runtime] 写入失败 ${rel}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const manifestPath = join(runtimeDir, 'dsh', 'package.json');
let hostVersion = '(missing)';
try {
  hostVersion = JSON.parse(readFileSync(manifestPath, 'utf8')).version ?? '(unknown)';
} catch (error) {
  console.error(`[extract-runtime] 解出的 dsh/package.json 不可解析：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

if (failed > 0) {
  console.error(`[extract-runtime] 提取 ${count} 个文件，失败 ${failed} 个`);
  process.exit(1);
}
console.log(`extracted ${count} files · @deepseek-ai/dsh@${hostVersion} → runtime/`);
