// 数据刷新会移除条目，但 cn/卷日期/册数/NDL 等补全缓存不会自动清理，残留 ID 会跟着发布。
// 本脚本在 build 之后、check-data 之前运行：删除补全缓存里已不存在于「主库核心 + 卷包」的 ID。
// 只删已移除条目的残留键，不动任何有效数据。
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

const coreRaw = await readFile(path.join(ROOT, 'data', 'light-novels.js'), 'utf8');
const coreMatch = coreRaw.match(/window\.LN_DATA\s*=\s*(\[[\s\S]*\]);?/);
if (!coreMatch) { console.error('未找到 window.LN_DATA'); process.exit(1); }
const ids = new Set(JSON.parse(coreMatch[1]).map((x) => String(x.i)));

const volRaw = await readFile(path.join(ROOT, 'data', 'light-novels-volumes.js'), 'utf8').catch(() => '');
const volMatch = volRaw.match(/window\.LN_VOLUMES\s*=\s*(\[[\s\S]*\]);?/);
if (volMatch) for (const v of JSON.parse(volMatch[1])) if (v && v.i != null) ids.add(String(v.i));

let total = 0;
for (const [file, key] of [
  ['data/cn-fills.json', 'fills'],
  ['data/volume-fills.json', 'fills'],
  ['data/ranobedb-counts.json', 'counts'],
  ['data/ndl-date-fills.json', 'fills'],
]) {
  let doc;
  try { doc = JSON.parse(await readFile(path.join(ROOT, file), 'utf8')); } catch { continue; }
  if (!doc || !doc[key] || typeof doc[key] !== 'object' || Array.isArray(doc[key])) continue;
  const stale = Object.keys(doc[key]).filter((id) => !ids.has(id));
  if (stale.length) {
    for (const id of stale) delete doc[key][id];
    await writeFile(path.join(ROOT, file), JSON.stringify(doc, null, 2) + '\n', 'utf8');
    console.log(`[prune] ${file} 清理 ${stale.length} 个残留 ID`);
    total += stale.length;
  }
}
console.log(`[prune] 完成，共清理 ${total} 个残留 ID`);