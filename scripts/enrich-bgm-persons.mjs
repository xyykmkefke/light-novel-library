// 用 Bangumi `/v0/subjects/{id}/persons` 补缺失的插图 / 作者（以及出版社 / 书系）
// 用法：node scripts/enrich-bgm-persons.mjs [--limit=2000] [--delay=1000]
// 只读查询，结果按 ID 缓存在 data/build/bgm-persons/，可中断续跑；直接写回 data/light-novels-extra.js。
// 端点无鉴权、无分页，relation 为中文标签：插图 / 作者 / 出版社 / 书系。
import { mkdir, readFile } from 'node:fs/promises';
import { writeFileAtomic } from './lib/fs-atomic.mjs';
import path from 'node:path';
import { assertKnownFlags } from './args.mjs';

// 参数白名单：拼错直接退出，不静默跑默认模式
assertKnownFlags(process.argv, ['--limit','--delay'], ['--limit','--delay']);

const ROOT = path.resolve(import.meta.dirname, '..');
const EXTRA_FILE = path.join(ROOT, 'data', 'light-novels-extra.js');
const CORE_FILE = path.join(ROOT, 'data', 'light-novels.js');
const CACHE_DIR = path.join(ROOT, 'data', 'build', 'bgm-persons');
// 已查过的 ID 单独记账：缺插图/作者但上游没有人物数据的条目会一直满足筛选条件，
// 不记账的话每次运行都会从热度最高的同一条重新排起，永远走不到后面的条目。
const PROGRESS_FILE = path.join(CACHE_DIR, '_checked.json');
const BASE = 'https://bgmapi.anibt.net/v0/subjects';
const UA = 'yuc-light-novel-list/1.0';

const arg = (name, fallback) => {
  const hit = process.argv.find((x) => x.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const LIMIT = Math.max(1, Number(arg('limit', 2000)) || 2000);
const DELAY = Math.max(300, Number(arg('delay', 1000)) || 1000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArray(text, name) {
  const match = text.match(new RegExp(`window\\.${name}\\s*=\\s*(\\[[\\s\\S]*\\]);?`));
  if (!match) throw new Error(`未找到 window.${name}`);
  return JSON.parse(match[1]);
}
function parseObject(text, name) {
  const match = text.match(new RegExp(`window\\.${name}\\s*=\\s*(\\{[\\s\\S]*\\});?`));
  if (!match) throw new Error(`未找到 window.${name}`);
  return JSON.parse(match[1]);
}

async function fetchPersons(id) {
  const file = path.join(CACHE_DIR, `${id}.json`);
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch { /* 继续查询 */ }
  const url = `${BASE}/${id}/persons`;
  let data = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
      // 200 也可能是错误 envelope / 限流包装：非数组不能当成「没有人物数据」，
      // 否则写空缓存 + checked 入账后，这个 id 以后永远不会再查。
      if (!Array.isArray(data)) throw new Error('响应不是人物数组');
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(attempt * 1500);
    }
  }
  await writeFileAtomic(file, JSON.stringify(Array.isArray(data) ? data : []), 'utf8');
  await sleep(DELAY);
  return Array.isArray(data) ? data : [];
}

// 同一角色多个人名用「 / 」连接，与库里既有 au/il 的写法一致
function namesFor(persons, relation) {
  const seen = new Set();
  const names = [];
  for (const p of persons) {
    if (Number(p.type) === 2) continue; // 组织（出版社等）不进作者 / 插图
    if (String(p.relation || '').trim() !== relation) continue;
    const name = String(p.name || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.join(' / ');
}

await mkdir(CACHE_DIR, { recursive: true });
const raw = await readFile(EXTRA_FILE, 'utf8');
const match = raw.match(/window\.LN_EXTRA\s*=\s*(\{[\s\S]*\});?/);
if (!match) throw new Error('未找到 window.LN_EXTRA');
const extra = JSON.parse(match[1]);
const core = parseArray(await readFile(CORE_FILE, 'utf8'), 'LN_DATA');

let checked = new Set();
try {
  const prev = JSON.parse(await readFile(PROGRESS_FILE, 'utf8'));
  if (Array.isArray(prev.checked)) checked = new Set(prev.checked.map(String));
} catch { /* 首次运行 */ }
const persistChecked = () => writeFileAtomic(PROGRESS_FILE, JSON.stringify({ updatedAt: new Date().toISOString(), checked: [...checked] }), 'utf8');

const pending = core.filter((x) => {
  if (x.rn) return false; // 扩展书目另有专门的补全脚本
  if (checked.has(String(x.i))) return false;
  const fields = extra[String(x.i)] || {};
  return !String(fields.il || '').trim() || !String(fields.au || '').trim();
});
const targets = pending.sort((a, b) => (b.h || 0) - (a.h || 0)).slice(0, LIMIT);

const header = '// 由 scripts/fetch-books.mjs / clean-series.mjs 生成，请勿手动修改\n';
async function flush() {
  await writeFileAtomic(EXTRA_FILE, header + `window.LN_EXTRA = ${JSON.stringify(extra)};\n`, 'utf8');
}

console.log(`待补条目：${targets.length}（缺插图或作者）`);
let ilFilled = 0;
let auFilled = 0;
let pubFilled = 0;
let lineFilled = 0;
let empty = 0;

for (let i = 0; i < targets.length; i += 1) {
  const x = targets[i];
  let persons = null;
  try {
    persons = await fetchPersons(x.i);
  } catch (err) {
    // 失败不记账，下次运行会重新尝试
    console.log(`进度 ${i + 1}/${targets.length}：${x.cn || x.n} 查询失败 ${err.message}`);
    continue;
  }
  checked.add(String(x.i));
  if (!persons.length) {
    empty += 1;
    console.log(`进度 ${i + 1}/${targets.length}：${x.cn || x.n} 无人物数据`);
  } else {
    const fields = extra[String(x.i)] || (extra[String(x.i)] = {});
    const il = namesFor(persons, '插图');
    const au = namesFor(persons, '作者');
    if (il && !String(fields.il || '').trim()) { fields.il = il; ilFilled += 1; }
    if (au && !String(fields.au || '').trim()) { fields.au = au; auFilled += 1; }
    if (!String(fields.pub || '').trim()) {
      const pub = persons.filter((p) => String(p.relation || '').trim() === '出版社')
        .map((p) => String(p.name || '').trim()).filter(Boolean)[0] || '';
      if (pub) { fields.pub = pub; pubFilled += 1; }
    }
    if (!String(fields.line || '').trim()) {
      const line = persons.filter((p) => String(p.relation || '').trim() === '书系')
        .map((p) => String(p.name || '').trim()).filter(Boolean)[0] || '';
      if (line) { fields.line = line; lineFilled += 1; }
    }
    console.log(`进度 ${i + 1}/${targets.length}：${x.cn || x.n} ${il ? '插图+' + il : ''} ${au ? '作者+' + au : ''}`.trim());
  }
  if ((i + 1) % 25 === 0) {
    await flush();
    await persistChecked();
  }
}

await flush();
await persistChecked();
console.log(`persons 完成：本轮 ${targets.length} 条，空数据 ${empty}，补插图 ${ilFilled}、作者 ${auFilled}、出版社 ${pubFilled}、书系 ${lineFilled}；累计已查 ${checked.size}，剩余候选 ${Math.max(0, pending.length - targets.length)}`);
