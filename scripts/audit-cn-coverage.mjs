// 中文名覆盖诊断（离线，只读本地缓存）
// 用法：node scripts/audit-cn-coverage.mjs [--samples=8]
// 目的：在继续烧请求之前，先看清「缺中文名」的条目到底卡在哪一层：
//   未查询 / 搜索无结果 / 同名条目也没有中文名 / 同名有中文名但没采纳（异常）/ 近似同名有中文名（候选）
import { readFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'build', 'bgm-cn-search');
const arg = (name, fallback) => {
  const hit = process.argv.find((x) => x.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const SAMPLES = Math.max(0, Number(arg('samples', 6)) || 6);

function norm(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s"'“”‘’「」『』【】\[\]()（）:：\-–—~〜!?！？,，.。·、;；]/g, '');
}
const isJpTitle = (s) => /[\u3040-\u30ff]/.test(String(s || ''));
const stripVolume = (s) => norm(s).replace(/(\d+|上|中|下|前|后|新)$/, '');

const coreRaw = await readFile(path.join(ROOT, 'data', 'light-novels.js'), 'utf8');
const core = JSON.parse(coreRaw.match(/window\.LN_DATA\s*=\s*(\[[\s\S]*\]);?/)[1]);
const fillsRaw = await readFile(path.join(ROOT, 'data', 'cn-fills.json'), 'utf8').catch(() => '{"fills":{}}');
const fills = JSON.parse(fillsRaw).fills || {};
// 缓存目录不存在时不能在「全部未查询」里报 100% 然后 exit 0 —— 那是假诊断。
// 没有缓存就分不清「未查询 / 搜索无结果」，覆盖率结论不成立。
let cacheFiles;
try {
  cacheFiles = new Set(await readdir(CACHE_DIR));
} catch (err) {
  if (err && err.code === 'ENOENT') {
    console.error(`缓存目录不存在：${path.relative(ROOT, CACHE_DIR)}`);
    console.error('先运行 fill-bgm-cn / enrich 生成搜索缓存，再跑本诊断；本次不输出覆盖率。');
    process.exit(2);
  }
  throw err;
}

const buckets = {
  unqueried: [],
  noResults: [],
  sameNameNoCn: [],
  sameNameWithCn: [], // 理应已被 fill-cn 采纳，出现即异常
  nearWithCn: [],
  unrelated: [],
  cacheBroken: [],
};

for (const x of core) {
  if (x.cn) continue;
  if (!isJpTitle(x.n)) continue;
  const key = createHash('sha1').update(String(x.n)).digest('hex').slice(0, 16) + '.json';
  if (!cacheFiles.has(key)) {
    buckets.unqueried.push(x);
    continue;
  }
  let list = null;
  try {
    list = JSON.parse(await readFile(path.join(CACHE_DIR, key), 'utf8'));
  } catch (err) {
    // 文件不存在 = 没查过；读到但解析不了是另一个问题，不能混进「搜索无结果」
    if (err && err.code === 'ENOENT') { buckets.unqueried.push(x); continue; }
    buckets.cacheBroken.push({ id: String(x.i), file: key, error: err && err.message });
    continue;
  }
  if (!Array.isArray(list)) {
    buckets.cacheBroken.push({ id: String(x.i), file: key, error: '不是数组' });
    continue;
  }
  if (!list.length) {
    buckets.noResults.push(x);
    continue;
  }
  const want = norm(x.n);
  const others = list.filter((r) => String(r.id) !== String(x.i));
  const withCn = others.filter((r) => String(r.name_cn || '').trim());
  if (others.some((r) => norm(r.name) === want && String(r.name_cn || '').trim())) {
    buckets.sameNameWithCn.push(x);
    continue;
  }
  if (others.some((r) => norm(r.name) === want)) {
    buckets.sameNameNoCn.push(x);
    continue;
  }
  // 近似同名：忽略卷次/上下册后缀后相等，或一方是另一方前缀且长度接近
  const near = withCn.find((r) => {
    const a = stripVolume(r.name);
    const b = stripVolume(x.n);
    if (!a || !b) return false;
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return long.startsWith(short) && short.length >= Math.max(6, Math.floor(long.length * 0.7));
  });
  if (near) buckets.nearWithCn.push({ x, near });
  else buckets.unrelated.push(x);
}

const total = Object.values(buckets).reduce((n, list) => n + list.length, 0);
// 目录存在但为空（创建后写入失败、或从未真正抓过）：全部条目落「未查询」，
// 打印 100% 并 exit 0 正是文件头点名的假诊断，这里直接判不可用。
if (!cacheFiles.size && total) {
  console.error(`缓存目录为空：${path.relative(ROOT, CACHE_DIR)}（${total} 条全部未查询，覆盖率不可用）`);
  process.exit(2);
}
console.log(`缺中文名且为日文标题：${total} 条`);
const rows = [
  ['未查询（无缓存）', buckets.unqueried],
  ['搜索无结果', buckets.noResults],
  ['同名条目也无中文名', buckets.sameNameNoCn],
  ['同名且有中文名（异常，应已被采纳）', buckets.sameNameWithCn],
  ['近似同名且有中文名（候选）', buckets.nearWithCn],
  ['只有无关结果', buckets.unrelated],
  ['缓存损坏（解析失败）', buckets.cacheBroken],
];
for (const [label, list] of rows) {
  console.log(`${label}：${list.length} 条（${total ? (list.length / total * 100).toFixed(1) : 0}%）`);
}

if (buckets.cacheBroken.length) {
  console.error(`缓存损坏 ${buckets.cacheBroken.length} 条：比例不可用（示例 ${buckets.cacheBroken.slice(0, 3).map((b) => b.id).join('/')}）`);
}
if (SAMPLES && buckets.nearWithCn.length) {
  console.log('\n近似候选样例：');
  for (const { x, near } of buckets.nearWithCn.slice(0, SAMPLES)) {
    console.log(`  ${x.i} ${x.n}  ⇒  ${near.name} / ${near.name_cn}`);
  }
}
if (SAMPLES && buckets.sameNameWithCn.length) {
  console.log('\n异常样例（同名有中文名却未采纳）：');
  for (const x of buckets.sameNameWithCn.slice(0, SAMPLES)) console.log(`  ${x.i} ${x.n}`);
}
if (buckets.cacheBroken.length) process.exitCode = 2;