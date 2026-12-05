// 为卷包补齐发售日与缺失封面：逐卷查 Bangumi 详情，候选写入 data/volume-fills.json
// 用法：node scripts/enrich-volume-dates.mjs [--limit=8000] [--delay=900] [--concurrency=3] [--refresh]
// 只读查询；详情缓存复用 data/build/bgm-subject/，可中断续跑（已查过的 ID 记在 checked 里）。
import { mkdir, readFile } from 'node:fs/promises';
import { readJsonLedger, writeFileAtomic } from './lib/fs-atomic.mjs';
import path from 'node:path';
import { assertKnownFlags } from './args.mjs';

// 参数白名单：拼错直接退出，不静默跑默认模式
assertKnownFlags(process.argv, ['--limit','--delay','--concurrency','--refresh'], ['--limit','--delay','--concurrency']);

const ROOT = path.resolve(import.meta.dirname, '..');
const VOLUME_FILE = path.join(ROOT, 'data', 'light-novels-volumes.js');
const CACHE_DIR = path.join(ROOT, 'data', 'build', 'bgm-subject');
const OUT_FILE = path.join(ROOT, 'data', 'volume-fills.json');
const BASE = 'https://bgmapi.anibt.net/v0/subjects';
const UA = 'yuc-light-novel-list/1.0';

const arg = (name, fallback) => {
  const hit = process.argv.find((x) => x.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
};
const LIMIT = Math.max(1, Number(arg('limit', 8000)) || 8000);
const DELAY = Math.max(200, Number(arg('delay', 900)) || 900);
const CONC = Math.max(1, Math.min(6, Number(arg('concurrency', 3)) || 3));
// 新书发售日往往条目建立后才公布，需要能绕过详情缓存重查一次
const REFRESH = process.argv.includes('--refresh');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArray(text, name) {
  const match = text.match(new RegExp(`window\\.${name}\\s*=\\s*(\\[[\\s\\S]*\\]);?`));
  if (!match) throw new Error(`未找到 window.${name}`);
  return JSON.parse(match[1]);
}

function normalizeDate(raw) {
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const m = s.match(/^(\d{4})(?:[-年/.](\d{1,2}))?(?:[-月/.](\d{1,2}))?日?/);
  if (!m) return '';
  const y = Number(m[1]);
  const mo = m[2] ? Number(m[2]) : 0;
  const d = m[3] ? Number(m[3]) : 0;
  if (y < 1700 || y > 2100) return '';
  if (mo && (mo < 1 || mo > 12)) return '';
  if (d) {
    if (!mo || d < 1 || d > 31) return '';
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return '';
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return mo ? `${y}-${String(mo).padStart(2, '0')}` : String(y);
}

function pickInfo(info, keys) {
  for (const key of keys) {
    const hit = (info || []).find((it) => String(it?.key || '').trim() === key);
    if (hit && String(hit.value || '').trim()) return String(hit.value).trim();
  }
  return '';
}

function coverPath(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  // 统一抽成 pic/cover/...：/r/400/、/r/800/、协议相对或异域名都落到同一相对路径；
  // 否则前端会对非 http 前缀再拼一次 /r/400/，变成 /r/400/r/800/... 直接 404。
  const hit = s.match(/(?:^|\/)(pic\/cover\/[^?#]+)/);
  return hit ? hit[1] : '';
}

async function fetchSubject(id) {
  const file = path.join(CACHE_DIR, `${id}.json`);
  if (!REFRESH) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch { /* 继续查询 */ }
  }
  const url = `${BASE}/${id}`;
  let data = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await res.json();
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(attempt * 1500);
    }
  }
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFileAtomic(file, JSON.stringify(data), 'utf8');
  await sleep(DELAY);
  return data;
}

await mkdir(CACHE_DIR, { recursive: true });
const volumes = parseArray(await readFile(VOLUME_FILE, 'utf8'), 'LN_VOLUMES');

// 续跑：载入已有候选与已查询 ID
// 账本损坏不能静默当首次：否则下一轮落盘会把历史候选整体清零。
// 文件不存在才算首次；解析失败会把坏文件另存并告警。
const prev = (await readJsonLedger(OUT_FILE, { fills: {}, checked: [] })) || { fills: {}, checked: [] };
const fills = prev.fills && typeof prev.fills === 'object' ? prev.fills : {};
const checked = new Set(Array.isArray(prev.checked) ? prev.checked : Object.keys(fills).map(String));
// 卷包换版后 checked 会残留已删除的 ID（实测 8048 > 7983），每轮都带着长大
const volumeIds = new Set(volumes.map((v) => String(v.i)));
for (const id of [...checked]) if (!volumeIds.has(String(id))) checked.delete(id);

const targets = volumes
  .filter((v) => !v.d)
  .filter((v) => !checked.has(String(v.i)))
  .slice(0, LIMIT);

console.log(`卷包 ${volumes.length} 条，缺日期 ${volumes.filter((v) => !v.d).length} 条，本轮待查 ${targets.length} 条`);

const stats = { queried: 0, hitDate: 0, hitImg: 0, empty: 0 };
let flushChain = Promise.resolve();
function flush() {
  // 串行写盘，避免多个 worker 同时写同一文件
  flushChain = flushChain.then(() => writeFileAtomic(OUT_FILE, `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    stats,
    checked: [...checked],
    fills,
  })}\n`, 'utf8')).catch((err) => {
    // 写失败不能静默：进度会丢，用户却看到脚本「正常结束」。
    console.error(`[ledger] 写入 ${OUT_FILE} 失败：${err && err.message}`);
    process.exitCode = 1;
  });
  return flushChain;
}

let cursor = 0;
let done = 0;
async function worker() {
  while (true) {
    const index = cursor;
    cursor += 1;
    if (index >= targets.length) return;
    const v = targets[index];
    let subject = null;
    try {
      subject = await fetchSubject(v.i);
    } catch (err) {
      console.log(`${v.n} 查询失败 ${err.message}`);
      continue;
    }
    stats.queried += 1;
    done += 1;
    if (!subject || typeof subject !== 'object') {
      stats.empty += 1;
    } else {
      const info = Array.isArray(subject.infobox) ? subject.infobox : [];
      const date = normalizeDate(subject.date || pickInfo(info, ['发售日', '发行日期', '出版日期']));
      const img = coverPath(subject.images && subject.images.common);
      const hit = {};
      if (date) {
        hit.d = date;
        stats.hitDate += 1;
      }
      if (img && !v.img) {
        hit.img = img;
        stats.hitImg += 1;
      }
      if (Object.keys(hit).length) {
        fills[String(v.i)] = hit;
        // 只有拿到结果才记为已查：发售日往往条目建立后才公布，空结果若永久
        // checked 就再也补不上；代价是每轮重查这一小批无数据条目。
        checked.add(String(v.i));
      } else {
        stats.empty += 1;
      }
    }
    // 每 500 条落一次账：账本里 checked(8k)+fills(8k) 每次都全量序列化，
    // 100 条一写会在长任务里放大成几十次 MB 级写盘；中断损失最多 500 条进度。
    if (done % 500 === 0) {
      await flush();
      console.log(`进度 ${done}/${targets.length}：日期 ${stats.hitDate} / 封面 ${stats.hitImg}`);
    }
  }
}

await Promise.all(Array.from({ length: CONC }, () => worker()));

await flush();
console.log(`卷日期补全：查询 ${stats.queried} 条，补日期 ${stats.hitDate}，补封面 ${stats.hitImg}，无数据 ${stats.empty}`);
