// 从 Bangumi 镜像抓取「轻小说」与「小说」标签下的书籍，分页缓存后生成 data/light-novels.js
// 用法：node scripts/fetch-books.mjs [--refresh] [--no-relations]
//
// 搜索接口单次最多只能翻到 offset=980（1000 条），因此按评分人数分区抓取；
// 单个分区仍超过 1000 时自动继续二分。两个标签合并去重，
// 只在「小说」标签出现、没有「轻小说」标签的条目标记为 gn（一般小说），默认隐藏。
// 已抓取的分页与系列关联会自动跳过，可重复运行增量补齐。

import { mkdir, readFile, access, rm, readdir } from 'node:fs/promises';
import { writeFileAtomic } from './lib/fs-atomic.mjs';
import path from 'node:path';
import { initials } from './build-pinyin.mjs';
import { genreIdsFromNames, rawTagNames } from './genres.mjs';
import { buildData, buildMissingVolumes } from './clean-series.mjs';
import { assertKnownFlags } from './args.mjs';

// 参数白名单：拼错直接退出，不静默跑默认模式
assertKnownFlags(process.argv, ['--refresh','--refresh-pages','--no-relations']);

const BASE = 'https://bgmapi.anibt.net';
const PAGE_SIZE = 20;
const DELAY_MS = 800;
const USER_AGENT = 'yuc-light-novel-list/1.0';
const REFRESH = process.argv.includes('--refresh');
// --refresh-pages：只重抓分页，保留已缓存的系列关联（用于新增字段后重算）
const REFRESH_PAGES = process.argv.includes('--refresh-pages');
const NO_RELATIONS = process.argv.includes('--no-relations');
const META_SCHEMA = 'tag-partitions-v3';
// 系列关联成功率底线：大量关联失败会让系列子卷整批丢失，必须 FAIL 而不是静默发布。
const REL_MIN_SUCCESS = 0.9;
// 相对上一轮的允许跌幅（百分点）：避免「本轮刚好踩绝对底线」却被悄悄接受。
const REL_MAX_DROP = 0.05;

// 抓取顺序很重要：先轻小说，再小说，后者的重复条目会被跳过
const TAGS = [
  { key: 'ln', name: '轻小说' },
  { key: 'novel', name: '小说' },
];

// rating_count 分区：全部满足 >=min 且 <max，最后一段为开区间
const PARTITIONS = [
  // 只收录「>=10 评分人数」的作品；0-9 评分的极冷门/误标不入库（产品口径 2026-12-17 定）。
  { key: 'rc10', label: '10-19', min: 10, max: 20 },
  { key: 'rc20', label: '20-29', min: 20, max: 30 },
  { key: 'rc30', label: '30-39', min: 30, max: 40 },
  { key: 'rc40', label: '40-49', min: 40, max: 50 },
  { key: 'rc50', label: '50-74', min: 50, max: 75 },
  { key: 'rc75', label: '75-99', min: 75, max: 100 },
  { key: 'rc100', label: '100-499', min: 100, max: 500 },
  { key: 'rc500', label: '500-999', min: 500, max: 1000 },
  { key: 'rc1000', label: '1000+', min: 1000, max: null },
];

const rootDir = path.resolve(import.meta.dirname, '..');
const buildDir = path.join(rootDir, 'data', 'build');
const metaFile = path.join(buildDir, 'meta.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 轻小说沿用旧文件名，避免已有缓存全部重抓；小说单独加前缀
const pageFile = (tagKey, partition, index) => path.join(
  buildDir,
  `page-${tagKey === 'ln' ? '' : tagKey + '-'}${partition.key}-${String(index).padStart(4, '0')}.json`,
);
const relFile = (id) => path.join(buildDir, `rel-${id}.json`);

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

let lastRequestAt = 0;
async function throttle() {
  const wait = DELAY_MS - (Date.now() - lastRequestAt);
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

function flattenValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    return value
      .map((v) => {
        if (v == null) return '';
        if (typeof v === 'string') return v.trim();
        if (typeof v === 'object') return String(v.v ?? v.k ?? '').trim();
        return String(v).trim();
      })
      .filter(Boolean)
      .join(' / ');
  }
  if (typeof value === 'object') return String(value.v ?? value.k ?? '').trim();
  return String(value).trim();
}

function infoboxValue(infobox, keys) {
  if (!Array.isArray(infobox)) return '';
  for (const key of keys) {
    const hit = infobox.find((x) => x && String(x.key).trim() === key);
    if (!hit) continue;
    const text = flattenValue(hit.value);
    if (text) return text;
  }
  return '';
}

function isbnValue(infobox) {
  if (!Array.isArray(infobox)) return '';
  for (const entry of infobox) {
    if (!entry || !/isbn/i.test(String(entry.key || ''))) continue;
    const digits = flattenValue(entry.value).replace(/[^0-9Xx]/g, '');
    if (digits.length === 13) return digits;
    if (digits.length === 10) return digits.toUpperCase();
  }
  return '';
}

// 中文版/台版的书系常嵌在「版本:xxx」对象里
function nestedVersionValue(infobox, keys) {
  if (!Array.isArray(infobox)) return '';
  for (const entry of infobox) {
    if (!entry || !/^版本/.test(String(entry.key || ''))) continue;
    const list = Array.isArray(entry.value) ? entry.value : [];
    for (const kv of list) {
      if (!kv || typeof kv !== 'object') continue;
      if (keys.includes(String(kv.k || '').trim()) && kv.v) return String(kv.v).trim();
    }
  }
  return '';
}

function detectKind(item, tags, art, rawIllust) {
  const hay = `${item.name || ''} ${item.name_cn || ''} ${tags.join(' ')}`;
  if (/(画集|画册|art\s*book|artbook|visual\s*book|イラスト集|ビジュアルブック)/i.test(hay)) {
    return 'artbook';
  }
  if (/(公式书|公式集|设定集|設定集|ガイドブック|guide\s*book|fan\s*book|ファンブック|公式ガイド)/i.test(hay)) {
    return 'guide';
  }
  // 轻小说用「插图」，漫画用「作画」；有作画基本可判定为漫画/改编
  if (art) return 'manga';
  if (!rawIllust && /漫画|コミック/.test(tags.join(' '))) return 'manga';
  return '';
}

function slim(item) {
  // 上游 id 会拼进 rel-<id>.json 的文件名与请求 URL；只接受正安全整数，
  // 否则 "x/../../tmp/pwn" 这类值会让 writeFileAtomic 落到 build 目录之外。
  const idNum = Number(item && item.id);
  if (!Number.isSafeInteger(idNum) || idNum <= 0) return null;
  // rt 只写入分页缓存，便于以后调整题材映射时离线重算；不会进入 light-novels.js
  const tags = rawTagNames(item.meta_tags, item.tags);
  const volumes = Number(item.volumes);
  const infobox = item.infobox;
  const rawAuthor = infoboxValue(infobox, ['作者', '著者', '作者名']);
  const original = infoboxValue(infobox, ['原作']);
  const rawIllust = infoboxValue(infobox, ['插图', '插画', 'イラスト', 'イラストレーター']);
  const art = infoboxValue(infobox, ['作画']);
  const line = infoboxValue(infobox, ['书系', '文库', 'レーベル', '丛书', '图书品牌', 'レーベル名'])
    || nestedVersionValue(infobox, ['书系', '文库', 'レーベル', '丛书', '图书品牌']);
  const kind = detectKind(item, tags, art, rawIllust);
  const out = {
    i: idNum,
    n: item.name || '',
    cn: item.name_cn || '',
    d: item.date || '',
    v: Number.isFinite(volumes) && volumes > 0 ? volumes : 0,
    sv: item.series === true,
    c: false,
    s: Number(item.rating?.score) || 0,
    rk: Number(item.rating?.rank) || 0,
    h: Number(item.collection?.collect) || 0,
    img: item.images?.common || item.images?.large || '',
    py: initials(item.name_cn || item.name || ''),
    tg: genreIdsFromNames(tags),
    // 作者/插图优先用标准键，缺失时退回原作/作画，避免漫画改编被记为空
    au: rawAuthor || original,
    il: rawIllust || art || infoboxValue(infobox, ['人物原案']),
    pub: infoboxValue(infobox, ['出版社', '发行', '出版商', '発行']),
    line,
    isbn: isbnValue(infobox),
    ns: item.nsfw === true,
    rt: tags,
  };
  if (kind) out.kind = kind;
  return out;
}

async function requestJson(url, options, label) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await throttle();
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (attempt === 4) throw err;
      const wait = attempt * 2000;
      console.warn(`    ${label} 重试 ${attempt}/3：${err.message}，${wait}ms 后继续`);
      await sleep(wait);
    }
  }
}

function partitionFilter(partition, tagName) {
  const ratingCount = partition.max == null
    ? [`>=${partition.min}`]
    : [`>=${partition.min}`, `<${partition.max}`];
  const filter = { type: [1], tag: [tagName], rating_count: ratingCount };
  // 评分维度拆到尽头（如「0 人评分」条目 > 单页上限）时，追加按发售日期（air_date）
  // 区间二次拆分——镜像支持 air_date 区间过滤（已验证），可把大分区再切小。
  if (partition.air) {
    filter.air_date = [`>=${partition.air[0]}-01-01`, `<${partition.air[1]}-01-01`];
  }
  return filter;
}

function requestPage(partition, offset, tagName) {
  const payload = {
    keyword: '',
    sort: 'heat',
    filter: partitionFilter(partition, tagName),
  };
  const url = `${BASE}/v0/search/subjects?limit=${PAGE_SIZE}&offset=${offset}`;
  return requestJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify(payload),
  }, `${tagName}-${partition.key}@${offset}`);
}

function requestRelations(id) {
  const url = `${BASE}/v0/subjects/${id}/subjects`;
  return requestJson(url, {
    headers: { 'User-Agent': USER_AGENT },
  }, `rel@${id}`);
}

async function readMeta() {
  if (REFRESH || REFRESH_PAGES || !await exists(metaFile)) return null;
  try {
    const meta = JSON.parse(await readFile(metaFile, 'utf8'));
    if (meta.schema !== META_SCHEMA || !meta.tags || typeof meta.tags !== 'object') return null;
    return meta;
  } catch {
    return null;
  }
}

// 分区仍超过搜索接口上限时继续二分
function splitPartition(partition) {
  // 已转入按发售日期(air_date)维度：对年份区间二分
  if (partition.air) {
    const [y0, y1] = partition.air;
    if (y1 - y0 <= 1) return null;
    const midY = (y0 + y1) >> 1;
    return [
      { ...partition, key: `${partition.key}-a`, label: `${partition.label} | ${y0}-${midY - 1}`, air: [y0, midY] },
      { ...partition, key: `${partition.key}-b`, label: `${partition.label} | ${midY}-${y1 - 1}`, air: [midY, y1] },
    ];
  }
  if (partition.max == null) {
    const nextMax = Math.max(partition.min + 1, partition.min * 2 || 1000);
    return [
      { key: `${partition.key}-a`, label: `${partition.min}-${nextMax - 1}`, min: partition.min, max: nextMax },
      { key: `${partition.key}-b`, label: `${nextMax}+`, min: nextMax, max: null },
    ];
  }
  if (partition.max - partition.min <= 1) return null;
  const mid = partition.min + Math.floor((partition.max - partition.min) / 2);
  return [
    { key: `${partition.key}-a`, label: `${partition.min}-${mid - 1}`, min: partition.min, max: mid },
    { key: `${partition.key}-b`, label: `${mid}-${partition.max - 1}`, min: mid, max: partition.max },
  ];
}

// 分区拆分后清掉父级分页，避免离线重算时把重复条目再读回来
async function clearPartitionPages(tagKey, partition) {
  const prefix = `page-${tagKey === 'ln' ? '' : tagKey + '-'}${partition.key}-`;
  const files = await readdir(buildDir).catch(() => []);
  await Promise.all(files
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .map((f) => rm(path.join(buildDir, f), { force: true })));
}

async function collectTag(tag, cachedPartitions, state) {
  const { seen, all, lnIds } = state;

  const leaves = [];
  // 有缓存时直接从上次的分区叶子开始，避免每次重查基础分区总数
  const queue = Array.isArray(cachedPartitions) && cachedPartitions.length
    ? cachedPartitions.map((p) => ({ ...p }))
    : PARTITIONS.map((p) => ({ ...p }));
  let fetched = 0;
  let badIds = 0;

  while (queue.length) {
    const partition = queue.shift();
    const cachedTotal = partition.total == null ? null : Number(partition.total);
    // 增量模式也必须请求首页：缓存里的 total 只代表上次抓取的数量，分区内新增/下架
    // 只有重新请求 offset 0 才能发现。此前缓存命中时整段跳过，meta.generatedAt 还在
    // 前进，数据却永久停留在旧快照。
    const first = await requestPage(partition, 0, tag.name);
    // HTTP 200 不代表 body 合法：代理/网关可能回 {}。以前 Number(undefined)||0 会把它
    // 记成「该分区 0 条」，续跑再也不请求，数据永久缺失且无告警。
    if (!first || !Number.isFinite(Number(first.total)) || Number(first.total) < 0 ||
        !Array.isArray(first.data)) {
      throw new Error(`[${tag.name}] 分区 ${partition.label} 返回结构异常：` +
        JSON.stringify({ total: first && first.total, data: Array.isArray(first && first.data) }));
    }
    const total = Number(first.total);
    const firstPage = first.data.map(slim).filter(Boolean);
    console.log(`[${tag.name}] 分区 ${partition.label}：${total} 条`);
    // 总数变化时清掉该分区全部页缓存：否则旧的后几页会被 index>0 直接读回，
    // 新增条目（落在后几页）永远不可见、下架条目则残留。
    if (cachedTotal != null && cachedTotal !== total) {
      console.log(`[${tag.name}] 分区 ${partition.label} 总数 ${cachedTotal} → ${total}，清理该分区页缓存重抓`);
      await clearPartitionPages(tag.key, partition);
    }

    if (total > 1000) {
      let parts = splitPartition(partition);
      if (!parts && !partition.air) {
        // 评分维度已到尽头（如「0 人评分」现有约 1778 条 > 单页上限 1000）：改按发售
        // 日期 air_date 维度二分（镜像支持该区间过滤，已实测），继续切到 <=1000。
        const Y0 = 1980, Y1 = 2034, midY = (Y0 + Y1) >> 1;
        parts = [
          { ...partition, key: `${partition.key}-d`, label: `${partition.label} | 日期 ${Y0}-${midY - 1}`, air: [Y0, midY] },
          { ...partition, key: `${partition.key}-e`, label: `${partition.label} | 日期 ${midY}-${Y1 - 1}`, air: [midY, Y1] },
        ];
        console.log(`[${tag.name}] 分区 ${partition.label} 评分无法再拆，转按发售日期拆分（${Y0}-${Y1 - 1}）`);
      }
      if (!parts) throw new Error(`[${tag.name}] 分区 ${partition.label} 有 ${total} 条且无法继续拆分`);
      await clearPartitionPages(tag.key, partition);
      console.log(`[${tag.name}] 分区 ${partition.label} 超过 1000 条，拆为 ${parts.map((p) => p.label).join(' / ')}`);
      queue.unshift(...parts);
      continue;
    }

    const pageCount = Math.ceil(total / PAGE_SIZE);
    for (let index = 0; index < pageCount; index += 1) {
      const offset = index * PAGE_SIZE;
      const cacheFile = pageFile(tag.key, partition, index);
      let page;
      if (index === 0 && firstPage) {
        page = firstPage;
        await writeFileAtomic(cacheFile, JSON.stringify(page), 'utf8');
      } else if (!REFRESH && await exists(cacheFile)) {
        page = JSON.parse(await readFile(cacheFile, 'utf8'));
      } else {
        const data = await requestPage(partition, offset, tag.name);
        if (!data || !Array.isArray(data.data)) {
          throw new Error(`[${tag.name}] 分区 ${partition.label} offset ${offset} 返回结构异常`);
        }
        page = data.data.map(slim).filter(Boolean);
        await writeFileAtomic(cacheFile, JSON.stringify(page), 'utf8');
      }
      for (const item of Array.isArray(page) ? page : []) {
        const id = String(item.i);
        // 旧缓存里可能残留非法 id；rel-<id>.json 与请求 URL 都直接用它，必须挡住
        if (!/^[1-9]\d*$/.test(id)) { badIds += 1; continue; }
        if (seen.has(id)) continue;
        seen.add(id);
        all.push(item);
        fetched += 1;
        if (tag.key === 'ln') lnIds.add(id);
      }
      if (!page.length) break;
    }
    leaves.push({ key: partition.key, label: partition.label, min: partition.min, max: partition.max, total });
    console.log(`[${tag.name}] 分区 ${partition.label} 完成，累计 ${all.length} 条`);
  }

  if (badIds) console.warn(`[${tag.name}] 忽略 ${badIds} 条非法 id（非正整数）`);
  return { leaves, fetched };
}

async function main() {
  await mkdir(buildDir, { recursive: true });
  if (REFRESH) {
    await rm(buildDir, { recursive: true, force: true });
    await mkdir(buildDir, { recursive: true });
  } else if (REFRESH_PAGES) {
    // 只清分页与 meta，保留 rel-*.json，避免重新抓 1123 个系列关系
    const files = await readdir(buildDir).catch(() => []);
    for (const file of files) {
      if (/^page-.+\.json$/.test(file) || file === 'meta.json') {
        await rm(path.join(buildDir, file), { force: true });
      }
    }
    console.log('已清理分页缓存，保留系列关联缓存');
  }

  const cachedMeta = await readMeta();
  const seen = new Set();
  const lnIds = new Set();
  const all = [];
  const tagMeta = {};

  for (const tag of TAGS) {
    const cache = cachedMeta && cachedMeta.tags ? cachedMeta.tags[tag.key] : null;
    const result = await collectTag(tag, cache && cache.partitions, { seen, all, lnIds });
    tagMeta[tag.key] = {
      name: tag.name,
      total: result.leaves.reduce((n, p) => n + p.total, 0),
      fetched: result.fetched,
      partitions: result.leaves,
    };
    console.log(`[${tag.name}] 完成：新增 ${result.fetched} 条，累计 ${all.length} 条`);
  }

  // 只在「小说」标签出现、没有「轻小说」标签的条目，标记为一般小说
  let generalCount = 0;
  all.forEach((item) => {
    if (lnIds.has(String(item.i))) return;
    item.gn = true;
    generalCount += 1;
  });

  const metaInfo = {
    schema: META_SCHEMA,
    total: all.length,
    general: generalCount,
    tags: tagMeta,
    generatedAt: new Date().toISOString(),
  };

  console.log(`合并去重：${all.length} 条（轻小说 ${tagMeta.ln.total} / 小说 ${tagMeta.novel.total} / 一般小说新增 ${generalCount}）`);

  const relations = new Map();
  if (NO_RELATIONS) {
    console.log('已跳过系列关联抓取，使用标题规则兜底');
  } else {
    const series = all.filter((x) => x.sv);
    console.log(`开始抓取 ${series.length} 个系列关联（间隔 ${DELAY_MS}ms，可中断续跑）`);
    let fetched = 0;
    let cached = 0;
    let failed = 0;

    for (let index = 0; index < series.length; index += 1) {
      const item = series[index];
      let rel = null;
      const cacheFile = relFile(item.i);
      if (!REFRESH && await exists(cacheFile)) {
        try {
          const raw = JSON.parse(await readFile(cacheFile, 'utf8'));
          rel = Array.isArray(raw) ? raw : [];
          cached += 1;
        } catch {
          rel = null;
        }
      }
      if (!rel) {
        try {
          const raw = await requestRelations(item.i);
          rel = Array.isArray(raw) ? raw : [];
          await writeFileAtomic(cacheFile, JSON.stringify(rel), 'utf8');
          fetched += 1;
        } catch (err) {
          failed += 1;
          rel = [];
          console.warn(`    关联 ${item.i} 失败：${err.message}`);
        }
      }
      relations.set(String(item.i), rel);
      if ((index + 1) % 50 === 0 || index === series.length - 1) {
        console.log(`关联 ${index + 1}/${series.length}（新抓 ${fetched} / 缓存 ${cached} / 失败 ${failed}）`);
      }
    }

    // 关联失败此前只 warn 后继续：大批发失败时产物看起来完整，实际系列子卷全丢。
    // 绝对底线 + 相对上轮跌幅双门禁，任一击穿就 FAIL，不让残缺数据继续发布。
    if (series.length) {
      const rate = (series.length - failed) / series.length;
      const prevTotal = cachedMeta && Number(cachedMeta.relationTotal);
      const prevFailures = cachedMeta && Number(cachedMeta.relationFailures);
      const floor = Number.isFinite(prevTotal) && prevTotal > 0 && Number.isFinite(prevFailures)
        ? Math.max(REL_MIN_SUCCESS, 1 - prevFailures / prevTotal - REL_MAX_DROP)
        : REL_MIN_SUCCESS;
      if (rate < floor) {
        throw new Error(`系列关联成功率 ${(rate * 100).toFixed(1)}% 低于底线 ${(floor * 100).toFixed(1)}%（失败 ${failed}/${series.length}），拒绝发布`);
      }
      console.log(`关联成功率：${(rate * 100).toFixed(1)}%（失败 ${failed}/${series.length}）`);
    }
    // 落盘到 build/meta.json，供 check-data 离线复核（前端产物不含这些字段）。
    metaInfo.relationFailures = failed;
    metaInfo.relationTotal = series.length;
  }

  // 与轻小说系列有关联的条目改按轻小说处理：统一在 clean-series 的 buildData 里做（adjustGeneralFlags），
  // 这里不再重复一遍——两处各跑一次会让同一条日志出现两次，也容易出现两处规则漂移。

  metaInfo.total = all.length;
  metaInfo.general = all.filter((x) => x.gn).length;
  await writeFileAtomic(metaFile, JSON.stringify(metaInfo), 'utf8');

  const stats = await buildData(all, relations, { volumePack: buildMissingVolumes(all, relations) });
  console.log(`完成：${stats.total} 条（系列 ${stats.series} / 单册 ${stats.singles} / 子卷 ${stats.children} / 默认可见 ${stats.visible}）`);
  console.log(`懒加载卷包：${stats.volumes} 条 → ${stats.volumeFile}`);
  console.log(`关联子卷 ${stats.relationChildren} 条，标题兜底 ${stats.fallbackAdded} 条`);
  console.log(`父系列继承：书系 ${stats.inherited.line} / 插图 ${stats.inherited.il} / 作者 ${stats.inherited.au} / 出版社 ${stats.inherited.pub} / 题材 ${stats.inherited.tg} / 类型 ${stats.inherited.kind}`);
  console.log(`输出 ${stats.outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
