// 生成 RanobeDB 扩展书目：≥2 卷、日文原名、与现有库去重
// 用法：node scripts/build-ranobedb.mjs
// 数据来源：https://ranobedb.org（ODbL），目录缓存在 data/build/ranobedb-catalog/
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { hasValidJson, writeFileAtomic, writeFileAtomicStable } from './lib/fs-atomic.mjs';
import path from 'node:path';
import OpenCC from 'opencc-js';
import { initials } from './build-pinyin.mjs';

// RanobeDB 的中文标题多为繁体（台湾版），统一转简体，保证简体输入能搜到
const toHans = OpenCC.Converter({ from: 'tw', to: 'cn' });

// 从详情的多语言标题里挑官方中文名；没有汉字的不算（如「JK」这种音译缩写）
function pickChineseTitle(detail) {
  if (!detail || !Array.isArray(detail.titles)) return '';
  const zh = detail.titles.filter((t) => /^zh/i.test(String(t.lang || '')) && t.title);
  if (!zh.length) return '';
  const official = zh.find((t) => t.official) || zh[0];
  const raw = String(official.title).trim();
  if (!/[\u4e00-\u9fff]/.test(raw)) return '';
  return /hant|tw|hk/i.test(String(official.lang || '')) ? toHans(raw) : raw;
}

const ROOT = path.resolve(import.meta.dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'build', 'ranobedb-catalog');
const OUT_FILE = path.join(ROOT, 'data', 'light-novels-rn.js');
const BASE = 'https://ranobedb.org/api/v0/series';
const UA = 'yuc-light-novel-list/1.0';
const LIMIT = 250;
const DELAY_MS = 1100;
const MIN_VOLUMES = 2;
const ID_BASE = 800000000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function norm(value) {
  return String(value || '').normalize('NFKC').toLowerCase()
    .replace(/[\s"'“”‘’「」『』【】\[\]()（）:：\-–—~〜!?！？,，.。·、・]/g, '');
}

function fmtDate(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 19000101 || n >= 99999999) return '';
  const s = String(n);
  const month = Number(s.slice(4, 6));
  const day = Number(s.slice(6, 8));
  if (month < 1 || month > 12 || day < 1 || day > 31) return '';
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

function excludedTitle(title) {
  return /(画集|イラスト集|公式ガイド|ガイドブック|設定資料|アンソロジー|ファンブック|ふぁんぶっく)/.test(title);
}

// 与本地标题比对：完全同名，或本地标题只是在系列名后追加卷号/「シリーズ」
const VOLUME_SUFFIX_RE = /^(?:第?\d+|[上中下]|vol\.?\d*|no\.?\d*|シリーズ|series|全集)/i;

function buildDuplicateChecker(titles) {
  const exact = new Set(titles);
  const sorted = [...titles].sort((a, b) => b.length - a.length);
  return function isDuplicate(title) {
    const key = norm(title);
    if (!key) return true;
    if (exact.has(key)) return true;
    for (const local of sorted) {
      if (local.length <= key.length) continue;
      if (!local.startsWith(key)) continue;
      if (VOLUME_SUFFIX_RE.test(local.slice(key.length))) return true;
    }
    for (const local of sorted) {
      if (key.length <= local.length) continue;
      if (!key.startsWith(local)) continue;
      if (VOLUME_SUFFIX_RE.test(key.slice(local.length))) return true;
    }
    return false;
  };
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function loadCatalog() {
  await mkdir(CACHE_DIR, { recursive: true });
  let meta = null;
  try {
    meta = await readJson(path.join(CACHE_DIR, 'meta.json'));
  } catch { /* 首次抓取 */ }

  if (!meta) {
    const first = await fetchJson(`${BASE}?limit=${LIMIT}&page=1`);
    meta = { count: first.count, totalPages: first.totalPages, fetched: 1 };
    await writeFileAtomic(path.join(CACHE_DIR, 'page-0001.json'), JSON.stringify(first.series || []), 'utf8');
    await writeFileAtomic(path.join(CACHE_DIR, 'meta.json'), JSON.stringify(meta), 'utf8');
    await sleep(DELAY_MS);
    console.log(`RanobeDB 目录：${meta.count} 个系列，共 ${meta.totalPages} 页`);
  }

  // 逐页校验缓存完整性？不能只信 meta.fetched：缓存目录被清理、某页写盘失败、
// 或中断留下半截 JSON 时，缺页会被永久跳过，产物少几百个系列却仍然 exit 0。
  for (let page = 1; page <= meta.totalPages; page += 1) {
    const file = path.join(CACHE_DIR, `page-${String(page).padStart(4, '0')}.json`);
    if (await hasValidJson(file)) continue;
    const json = await fetchJson(`${BASE}?limit=${LIMIT}&page=${page}`);
    if (!json || !Array.isArray(json.series)) {
      throw new Error(`RanobeDB 第 ${page} 页响应缺少 series 数组`);
    }
    await writeFileAtomic(file, JSON.stringify(json.series), 'utf8');
    if (!Number.isFinite(Number(meta.fetched)) || page > Number(meta.fetched)) {
      meta.fetched = page;
      await writeFileAtomic(path.join(CACHE_DIR, 'meta.json'), JSON.stringify(meta), 'utf8');
    }
    if (page % 10 === 0) console.log(`RanobeDB 目录进度 ${page}/${meta.totalPages}`);
    await sleep(DELAY_MS);
  }

  const series = [];
  for (const file of (await readdir(CACHE_DIR)).filter((x) => /^page-\d+\.json$/.test(x)).sort()) {
    series.push(...await readJson(path.join(CACHE_DIR, file)));
  }
  // 去重 id 数与目录声明总数必须一致，否则是缺页/坏页，不能拿残缺目录继续生成
  const uniqueIds = new Set(series
    .map((s) => Number(s && s.id))
    .filter((n) => Number.isSafeInteger(n) && n > 0));
  if (Number(meta.count) > 0 && uniqueIds.size !== Number(meta.count)) {
    throw new Error(`RanobeDB 目录缓存不完整：去重 ${uniqueIds.size} 个系列，meta.count=${meta.count}`);
  }
  return series;
}

async function fetchJson(url) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(attempt * 2000);
    }
  }
}

const coreRaw = await readFile(path.join(ROOT, 'data', 'light-novels.js'), 'utf8');
const core = JSON.parse(coreRaw.match(/window\.LN_DATA\s*=\s*(\[[\s\S]*\]);?/)[1]);
const volumeRaw = await readFile(path.join(ROOT, 'data', 'light-novels-volumes.js'), 'utf8');
const volumes = JSON.parse(volumeRaw.match(/window\.LN_VOLUMES\s*=\s*(\[[\s\S]*\]);?/)[1]);

// 可选：Bangumi 中文名映射（scripts/link-ranobedb-cn.mjs 产出），无文件时全部留空
const CN_FILE = path.join(ROOT, 'data', 'ranobedb-cn.json');
let cnMatches = {};
try {
  const cnRaw = JSON.parse(await readFile(CN_FILE, 'utf8'));
  cnMatches = cnRaw && typeof cnRaw.matches === 'object' ? cnRaw.matches : {};
  console.log(`中文名映射：${Object.keys(cnMatches).length} 条`);
} catch {
  console.log('中文名映射：未找到 data/ranobedb-cn.json，扩展条目保持日文标题');
}

// 可选：系列详情缓存（scripts/fetch-ranobedb-detail.mjs 产出），补作者 / 出版社 / 文库
const DETAIL_DIR = path.join(ROOT, 'data', 'build', 'ranobedb-series-detail');
const details = new Map();
try {
  for (const file of (await readdir(DETAIL_DIR)).filter((f) => /^\d+\.json$/.test(f))) {
    try {
      const parsed = JSON.parse(await readFile(path.join(DETAIL_DIR, file), 'utf8'));
      const series = parsed.series || parsed;
      if (series && series.id) details.set(Number(series.id), series);
    } catch { /* 跳过损坏的缓存文件 */ }
  }
  console.log(`系列详情缓存：${details.size} 条`);
} catch {
  console.log('系列详情缓存：未找到，扩展条目不含作者与出版社');
}

const localTitles = [];
[...core, ...volumes].forEach((x) => {
  const n = norm(x.n);
  const cn = norm(x.cn);
  if (n) localTitles.push(n);
  if (cn) localTitles.push(cn);
});
const isDuplicate = buildDuplicateChecker(localTitles);

const catalog = await loadCatalog();
const seenTitles = new Set();
const picked = [];

for (const s of catalog) {
  if (!s || s.hidden) continue;
  const title = String(s.title_orig || '').trim();
  if (!title || !/[\u3040-\u30ff]/.test(title)) continue;
  if (!(Number(s.c_num_books) >= MIN_VOLUMES)) continue;
  if (excludedTitle(title)) continue;
  if (isDuplicate(title)) continue;
  const key = norm(title);
  if (!key || seenTitles.has(key)) continue;
  seenTitles.add(key);
  picked.push(s);
}

picked.sort((a, b) => (Number(b.c_start_date) || 0) - (Number(a.c_start_date) || 0) ||
  (Number(b.c_num_books) || 0) - (Number(a.c_num_books) || 0) ||
  // 同日期同册数时按 id 兜底，避免顺序取决于分页缓存的拼接次序（不可复现）。
  (Number(a.id) || 0) - (Number(b.id) || 0));

const entries = picked.map((s) => {
  const filename = s.book && s.book.image && s.book.image.filename;
  const cnHit = cnMatches[String(s.id)] || null;
  // 漫画改编的 Bangumi 中文名不等于小说译名（尤其 contain/near 类模糊匹配），
  // 不能当小说中文名发布；只用明确的非漫画映射，缺失时回退 RanobeDB 官方中文。
  const bangumiCn = cnHit && cnHit.manga !== true && String(cnHit.cn || '').trim()
    ? String(cnHit.cn).trim() : '';
  const detail = details.get(Number(s.id)) || null;
  const ranobeCn = bangumiCn ? '' : pickChineseTitle(detail);
  const cn = bangumiCn || ranobeCn;
  const staff = detail && Array.isArray(detail.staff) ? detail.staff : [];
  const role = (x) => String((x && (x.role || x.role_type)) || '');
  const authors = [...new Set(staff.filter((x) => /^author$/i.test(role(x))).map((x) => String(x.name || '').trim()))]
    .filter(Boolean);
  const pubs = detail && Array.isArray(detail.publishers) ? detail.publishers : [];
  const pubType = (x) => String((x && (x.type || x.publisher_type)) || '');
  const publisher = pubs.find((x) => pubType(x) === 'publisher' && /^ja/i.test(String(x.lang || ''))) ||
    pubs.find((x) => pubType(x) === 'publisher');
  const imprint = pubs.find((x) => pubType(x) === 'imprint');
  return {
    i: ID_BASE + Number(s.id),
    n: String(s.title_orig).trim(),
    en: String(s.title || '').trim(),
    ...(cn ? { cn } : {}),
    ...(bangumiCn && cnHit && Number(cnHit.bgm) > 0 ? { bgm: Number(cnHit.bgm) } : {}),
    ...(authors.length ? { au: authors.join(' / ') } : {}),
    ...(publisher && publisher.name ? { pub: String(publisher.name).trim() } : {}),
    ...(imprint && imprint.name ? { line: String(imprint.name).trim() } : {}),
    d: fmtDate(s.c_start_date),
    v: Number(s.c_num_books) || 0,
    sv: true,
    c: false,
    ns: false,
    img: filename ? `https://images.ranobedb.org/${filename}` : '',
    py: initials(cn || s.title_orig),
    rn: true,
    rid: Number(s.id),
  };
});

const ranobeCnCount = picked.filter((s) => {
  const hit = cnMatches[String(s.id)];
  if (hit && String(hit.cn || '').trim()) return false;
  return Boolean(pickChineseTitle(details.get(Number(s.id))));
}).length;

const dates = entries.map((x) => x.d).filter(Boolean).sort();
const meta = {
  generatedAt: new Date().toISOString(),
  count: entries.length,
  volumes: entries.reduce((n, x) => n + (Number(x.v) || 0), 0),
  cnMapped: entries.filter((x) => x.cn).length,
  cnFromRanobedb: ranobeCnCount,
  withAuthors: entries.filter((x) => x.au).length,
  withPublishers: entries.filter((x) => x.pub || x.line).length,
  minDate: dates[0] || '',
  maxDate: dates[dates.length - 1] || '',
  minVolumes: MIN_VOLUMES,
  source: 'RanobeDB',
  sourceUrl: 'https://ranobedb.org',
  license: 'ODbL',
};

const content = '// 由 scripts/build-ranobedb.mjs 生成，请勿手动修改\n' +
  '// 数据来源：RanobeDB（https://ranobedb.org），ODbL 授权\n' +
  `window.LN_RN_META = ${JSON.stringify(meta)};\n` +
  `window.LN_RN = ${JSON.stringify(entries)};\n`;
await writeFileAtomicStable(OUT_FILE, content);

console.log(`RanobeDB 扩展书目：${entries.length} 个系列 / ${meta.volumes} 卷`);
console.log(`中文名：${meta.cnMapped} 条（其中 RanobeDB 官方标题 ${meta.cnFromRanobedb} 条）；作者 ${meta.withAuthors} / 出版社与文库 ${meta.withPublishers}`);
console.log(`日期范围：${meta.minDate || '—'} ~ ${meta.maxDate || '—'} `);
console.log(`输出：${OUT_FILE}`);
