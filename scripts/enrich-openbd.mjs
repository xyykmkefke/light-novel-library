// 用 openBD 补日文书志：レーベル、出版社、发售日、ISBN
// 用法：node scripts/enrich-openbd.mjs
// 读取 data/light-novels-extra.js，按 ISBN 批量查询 openBD，把结果写回 extra 包。
// 结果按 ISBN 缓存在 data/build/openbd/，可重复运行增量补齐。
import { mkdir, readFile } from 'node:fs/promises';
import { writeFileAtomic } from './lib/fs-atomic.mjs';
import path from 'node:path';
import { assertKnownFlags } from './args.mjs';

// 参数白名单：拼错直接退出，不静默跑默认模式
assertKnownFlags(process.argv, []);

const ROOT = path.resolve(import.meta.dirname, '..');
const EXTRA_FILE = path.join(ROOT, 'data', 'light-novels-extra.js');
const CACHE_DIR = path.join(ROOT, 'data', 'build', 'openbd');
const BATCH = 100;
const DELAY_MS = 500;
const UA = 'yuc-light-novel-list/1.0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toIsbn13(code) {
  const raw = String(code || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (raw.length === 13) return /^\d{13}$/.test(raw) ? raw : '';
  if (raw.length !== 10) return '';
  const body = '978' + raw.slice(0, 9);
  const sum = body.split('').reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0);
  return body + ((10 - (sum % 10)) % 10);
}

function cleanSeries(value) {
  return String(value || '').split(':')[0].split('：')[0].trim();
}

// openBD 的 pubdate 可能是 201702 / 2017-02 / 2017，统一成 YYYY-MM 或 YYYY-MM-DD
function normalizeDate(value) {
  const s = String(value || '').trim();
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4)}`;
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}`;
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  if (/^\d{4}-\d{2}$/.test(s) || /^\d{4}$/.test(s)) return s;
  return '';
}

async function requestBatch(isbns) {
  const url = `https://api.openbd.jp/v1/get?isbn=${isbns.join(',')}`;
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
      console.warn(`  重试 ${attempt}/2：${err.message}`);
      await sleep(attempt * 2000);
    }
  }
}

await mkdir(CACHE_DIR, { recursive: true });
const raw = await readFile(EXTRA_FILE, 'utf8');
const match = raw.match(/window\.LN_EXTRA\s*=\s*(\{[\s\S]*\});?/);
if (!match) throw new Error('未找到 window.LN_EXTRA');
const extra = JSON.parse(match[1]);

const targets = [];
for (const [id, fields] of Object.entries(extra)) {
  const isbn = toIsbn13(fields.isbn);
  if (isbn) {
    targets.push({ id, isbn, kind: 'isbn' });
    continue;
  }
  // 只有系列首卷 ISBN 的条目：用首卷反查文库名 / 出版社 / 首发日
  const fisbn = toIsbn13(fields.fisbn);
  if (fisbn) targets.push({ id, isbn: fisbn, kind: 'fisbn' });
}
console.log(`待补条目：${targets.length}`);

const cacheFile = (isbn) => path.join(CACHE_DIR, `${isbn}.json`);
let queried = 0;
let found = 0;
let lineFilled = 0;
let pubFilled = 0;
let jdFilled = 0;
let coverCount = 0;

for (let i = 0; i < targets.length; i += BATCH) {
  const batch = targets.slice(i, i + BATCH);
  const missing = [];
  for (const t of batch) {
    try {
      const cached = JSON.parse(await readFile(cacheFile(t.isbn), 'utf8'));
      // 旧版本把 null 也写进缓存：按缺失重查，别让历史负缓存永久生效
      if (!cached || typeof cached !== 'object') throw new Error('empty cache');
      t.data = cached;
    } catch {
      missing.push(t);
    }
  }

  if (missing.length) {
    // 同一 ISBN 常被多个条目共用（系列 id 与首卷 id 同 ISBN），必须去重后再请求；
    // 返回结果也按 summary.isbn 建 Map 回填，不能按下标 —— 上游一旦去重/截断，
    // 下标对齐就会把 A 书的记录写到 B 的 id 上。
    const uniqueIsbns = [...new Set(missing.map((x) => x.isbn))];
    const data = await requestBatch(uniqueIsbns);
    queried += missing.length;
    // #openbd-map-start
    const byIsbn = new Map();
    if (Array.isArray(data)) {
      data.forEach((item) => {
        const key = toIsbn13(item && item.summary && item.summary.isbn);
        if (key) byIsbn.set(key, item);
      });
    }
    // 回退：部分响应缺 summary.isbn，仅在长度严格对齐时按下标取
    const aligned = Array.isArray(data) && data.length === uniqueIsbns.length
      ? new Map(uniqueIsbns.map((isbn, idx) => [isbn, data[idx]]))
      : null;
    // #openbd-map-end
    for (const t of missing) {
      const item = byIsbn.get(t.isbn) || (aligned ? aligned.get(t.isbn) : null);
      const summary = item?.summary || null;
      const record = summary ? {
        isbn: summary.isbn || t.isbn,
        line: cleanSeries(summary.series),
        pub: String(summary.publisher || '').trim(),
        d: normalizeDate(summary.pubdate),
        img: String(summary.cover || '').trim(),
      } : null;
      t.data = record;
      // 只有确实拿到记录才落缓存：JSON.stringify(null) 会被下次当成有效缓存，
      // 该 ISBN 永远不再重试（负缓存没有过期时间）。
      if (record) await writeFileAtomic(cacheFile(t.isbn), JSON.stringify(record), 'utf8');
    }
    await sleep(DELAY_MS);
  }

  for (const t of batch) {
    if (!t.data) continue;
    found += 1;
    const fields = extra[t.id];
    if (t.kind === 'isbn') fields.isbn = t.isbn;
    else fields.fisbn = t.isbn;
    if (!fields.line && t.data.line) {
      fields.line = t.data.line;
      lineFilled += 1;
    }
    if (!fields.pub && t.data.pub) {
      fields.pub = t.data.pub;
      pubFilled += 1;
    }
    if (t.data.d) {
      const jd = normalizeDate(t.data.d);
      // 已有日期不覆盖：NDL 可能已经补到「YYYY-MM-DD」，用这里的月精度回写是降级
      if (jd && !fields.jd) {
        fields.jd = jd;
        jdFilled += 1;
      }
    }
    if (t.data.img) coverCount += 1;
  }
  console.log(`进度 ${Math.min(i + BATCH, targets.length)}/${targets.length}，命中 ${found}`);
}

const header = '// 由 scripts/fetch-books.mjs / clean-series.mjs 生成，请勿手动修改\n';
await writeFileAtomic(EXTRA_FILE, header + `window.LN_EXTRA = ${JSON.stringify(extra)};\n`, 'utf8');
console.log(`openBD 完成：查询 ${queried} 条，命中 ${found} 条，补书系 ${lineFilled}、出版社 ${pubFilled}、日文版首发 ${jdFilled}，有封面 ${coverCount}`);
console.log(`已写回 ${path.relative(ROOT, EXTRA_FILE)}`);
