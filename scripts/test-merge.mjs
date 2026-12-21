// 同步合并逻辑单元测试：直接从 index.html 抽取 mergeRemoteState 与本地纠错合并，保证测的是线上代码
// 用法：node scripts/test-merge.mjs
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = await readFile(path.join(ROOT, 'index.html'), 'utf8');
const start = html.indexOf('// #merge-core-start');
const end = html.indexOf('// #merge-core-end');
if (start < 0 || end < 0) {
  console.error('未在 index.html 找到合并逻辑标记');
  process.exit(1);
}
const source = html.slice(start, end);
const STATUS = { want: '想读', doing: '在读', pause: '搁置', done: '读完', drop: '弃读' };
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const mergeRemoteState = new Function(
  'STATUS',
  'hasOwn',
  `${source}\nreturn mergeRemoteState;`,
)(STATUS, hasOwn);

const metaStart = html.indexOf('// #meta-core-start');
const metaEnd = html.indexOf('// #meta-core-end');
if (metaStart < 0 || metaEnd < 0) {
  console.error('未在 index.html 找到本地纠错逻辑标记');
  process.exit(1);
}
const metaSource = html.slice(metaStart, metaEnd);
const { mergeMetaState, sanitizeMeta } = new Function(
  `${metaSource}\nreturn { mergeMetaState, sanitizeMeta };`,
)();

// 纠错删除墓碑：远端墓碑较新要删本地记录，且重存后的新记录不能被旧墓碑删掉。
const mdStart = html.indexOf('// #meta-del-start');
const mdEnd = html.indexOf('// #meta-del-end');
if (mdStart < 0 || mdEnd < 0) {
  console.error('未在 index.html 找到纠错墓碑合并标记');
  process.exit(1);
}
const metaDelFactory = new Function(
  'metaMap', 'metaDeleted',
  `${html.slice(mdStart, mdEnd)}\nreturn mergeMetaDeleted;`,
);

// 索引重试目标：纯函数，抽出来单测「拉丁查询不能只重拉 au」。
const idxStart = html.indexOf('// #idx-retry-start');
const idxEnd = html.indexOf('// #idx-retry-end');
if (idxStart < 0 || idxEnd < 0) {
  console.error('未在 index.html 找到索引重试逻辑标记');
  process.exit(1);
}
const idxRetryTargets = new Function(
  `${html.slice(idxStart, idxEnd)}\nreturn idxRetryTargets;`,
)();

// 导入合并（已有条目）：守「写书评时同步抬 rvU」——否则自动云同步会把它判旧覆盖。
const imStart = html.indexOf('// #import-merge-start');
const imEnd = html.indexOf('// #import-merge-end');
if (imStart < 0 || imEnd < 0) {
  console.error('未在 index.html 找到导入合并逻辑标记');
  process.exit(1);
}

// 本地记录的读回归一化：格式/藏书的标记时间（mu）是同步冲突判据，
// 读回时丢掉会让标记时间每次刷新归零，必须单独守。
const entryStart = html.indexOf('// #entry-core-start');
const entryEnd = html.indexOf('// #entry-core-end');
if (entryStart < 0 || entryEnd < 0) {
  console.error('未在 index.html 找到阅读记录归一化标记');
  process.exit(1);
}
const FORMATS = { paper: '纸质', ebook: '电子', web: 'Web', audio: '有声' };
const normalizeEntry = new Function(
  'STATUS',
  'FORMATS',
  'hasOwn',
  `${html.slice(entryStart, entryEnd)}\nreturn normalizeEntry;`,
)(STATUS, FORMATS, hasOwn);

// 跨标签页对齐磁盘：已有条目要按字段时间戳合并，不能整条跳过。
const adStart = html.indexOf('// #adopt-start');
const adEnd = html.indexOf('// #adopt-end');
if (adStart < 0 || adEnd < 0) {
  console.error('未在 index.html 找到 adoptForeignState 标记');
  process.exit(1);
}
const adoptFactory = new Function(
  'myMap', 'myDeleted', 'normalizeEntry', 'STORAGE_KEY', 'DEL_KEY', 'localStorage',
  `${html.slice(adStart, adEnd)}\nreturn adoptForeignState;`,
);
const adoptForeignState = (mine, del, storage) =>
  adoptFactory(mine, del, normalizeEntry, 'K', 'D', storage)();

// 墓碑合并：多标签页各删一本时，不能整表覆盖掉对方的墓碑。
const dmStart = html.indexOf('// #del-merge-start');
const dmEnd = html.indexOf('// #del-merge-end');
if (dmStart < 0 || dmEnd < 0) {
  console.error('未在 index.html 找到墓碑合并标记');
  process.exit(1);
}
const mergeImportedEntry = new Function(
  'FORMATS',
  `${html.slice(imStart, imEnd)}\nreturn mergeImportedEntry;`,
)(FORMATS);

// 撤销恢复必须重新盖 u（否则同步会把恢复内容判旧）。
const rsStart = html.indexOf('// #restore-stamp-start');
const rsEnd = html.indexOf('// #restore-stamp-end');
if (rsStart < 0 || rsEnd < 0) {
  console.error('未在 index.html 找到撤销盖戳标记');
  process.exit(1);
}
const stampRestored = new Function(
  `${html.slice(rsStart, rsEnd)}
return stampRestored;`,
)();

// meta 存读改写：多标签页各改一本书的纠错不能互相覆盖。
const mmStart = html.indexOf('// #meta-merge-start');
const mmEnd = html.indexOf('// #meta-merge-end');
if (mmStart < 0 || mmEnd < 0) {
  console.error('未在 index.html 找到 meta 合并标记');
  process.exit(1);
}
const mergeMetaWithDisk = new Function(
  `${html.slice(mmStart, mmEnd)}
return mergeMetaWithDisk;`,
)();
const mergeDeletedStores = new Function(
  `${html.slice(dmStart, dmEnd)}
return mergeDeletedStores;`,
)();


// 导入新增条目：rvU 回退与时间戳归一；坏存储读回必须拒绝数组。
const inStart = html.indexOf('// #import-new-start');
const inEnd = html.indexOf('// #import-new-end');
const sdStart = html.indexOf('// #store-decode-start');
const sdEnd = html.indexOf('// #store-decode-end');
if (inStart < 0 || inEnd < 0 || sdStart < 0 || sdEnd < 0) {
  console.error('未在 index.html 找到导入新增/存储解码标记');
  process.exit(1);
}
const importedEntryFrom = new Function(
  'FORMATS', 'hasOwn',
  `${html.slice(inStart, inEnd)}
return importedEntryFrom;`,
)(FORMATS, hasOwn);
const parseStoreObject = new Function(
  `${html.slice(sdStart, sdEnd)}
return parseStoreObject;`,
)();

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL  ${name}  → ${err.message}`);
  }
}
function assert(ok, message) {
  if (!ok) throw new Error(message);
}
const totalOf = (id) => ({ 1: 10, 2: 0, 3: 5 })[id] || 0;

test('远端新条目会加入本地', () => {
  const map = {};
  const deleted = {};
  const n = mergeRemoteState(map, deleted, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 2, updatedAt: 100 }],
  }, totalOf);
  assert(n === 1, `changed=${n}`);
  assert(map['1'].s === 'doing' && map['1'].vol === 2, '条目内容不符');
});

test('同一条目按更新时间取新状态', () => {
  const map = { 1: { s: 'want', t: 100, vol: 1, u: 200, f: 0 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 1, updatedAt: 300 }],
  }, totalOf);
  assert(map['1'].s === 'doing', `状态=${map['1'].s}`);
});

test('本地更新时间更晚时保留本地状态', () => {
  const map = { 1: { s: 'drop', t: 100, vol: 1, u: 400, f: 0 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 3, updatedAt: 300 }],
  }, totalOf);
  assert(map['1'].s === 'drop', `状态=${map['1'].s}`);
  assert(map['1'].vol === 3, `进度=${map['1'].vol}`);
});

test('阅读进度取两者较大值', () => {
  const map = { 1: { s: 'doing', t: 100, vol: 6, u: 400, f: 0 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 3, updatedAt: 300 }],
  }, totalOf);
  assert(map['1'].vol === 6, `进度=${map['1'].vol}`);
});

test('进度达到总卷数自动标记读完', () => {
  const map = { 3: { s: 'doing', t: 100, vol: 4, u: 200, f: 0 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 3, status: 'doing', addedAt: 100, vol: 5, updatedAt: 300 }],
  }, totalOf);
  assert(map['3'].s === 'done', `状态=${map['3'].s}`);
});

test('墓碑阻止已删除条目复活', () => {
  const map = {};
  const deleted = { 1: 500 };
  const n = mergeRemoteState(map, deleted, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 1, updatedAt: 400 }],
  }, totalOf);
  assert(n === 0, `changed=${n}`);
  assert(!map['1'], '条目不应存在');
});

test('删除之后的远端更新会覆盖墓碑', () => {
  const map = {};
  const deleted = { 1: 500 };
  mergeRemoteState(map, deleted, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 1, updatedAt: 600 }],
  }, totalOf);
  assert(!!map['1'], '条目应恢复');
  assert(!deleted['1'], '墓碑应被清除');
});

test('远端墓碑删除本地旧条目', () => {
  const map = { 2: { s: 'done', t: 100, vol: 1, u: 200, f: 200 } };
  const deleted = {};
  const n = mergeRemoteState(map, deleted, { items: [], deleted: { 2: 300 } }, totalOf);
  assert(n === 1, `changed=${n}`);
  assert(!map['2'], '条目应删除');
  assert(deleted['2'] === 300, `墓碑=${deleted['2']}`);
});

test('本地在删除后更新过则不被远端墓碑删除', () => {
  const map = { 2: { s: 'doing', t: 100, vol: 1, u: 400, f: 0 } };
  const deleted = { 2: 300 };
  mergeRemoteState(map, deleted, { items: [], deleted: { 2: 300 } }, totalOf);
  assert(!!map['2'], '本地条目应保留');
});

test('非法或缺失 ID 被忽略', () => {
  const map = {};
  const n = mergeRemoteState(map, {}, {
    items: [{ id: 'abc', status: 'done' }, { status: 'done' }, null, { id: -1 }],
  }, totalOf);
  assert(n === 0, `changed=${n}`);
  assert(Object.keys(map).length === 0, '不应写入任何条目');
});

test('兼容旧版 ep 字段作为进度', () => {
  const map = {};
  mergeRemoteState(map, {}, {
    items: [{ id: 2, status: 'doing', addedAt: 100, ep: 4, updatedAt: 100 }],
  }, totalOf);
  assert(map['2'].vol === 4, `进度=${map['2'].vol}`);
});

test('重复合并相同数据不产生变化', () => {
  const map = { 1: { s: 'doing', t: 100, vol: 2, u: 300, f: 0, r: 8, rv: '不错', nt: '记一笔', rvU: 300 } };
  const remote = {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 2, updatedAt: 300, rating: 8, review: '不错', note: '记一笔', reviewUpdatedAt: 300 }],
  };
  assert(mergeRemoteState(map, {}, remote, totalOf) === 0, '首次不应变化');
  assert(mergeRemoteState(map, {}, remote, totalOf) === 0, '重复合并不应变化');
});

test('远端书评随较新记录合并', () => {
  const map = { 1: { s: 'done', t: 100, vol: 1, u: 200, f: 0, r: 6, rv: '还行', nt: '', rvU: 200 } };
  mergeRemoteState(map, {}, {
    items: [{
      id: 1, status: 'done', addedAt: 100, vol: 1, updatedAt: 300,
      rating: 9, review: '非常好', note: '第二卷期待', reviewUpdatedAt: 300,
    }],
  }, totalOf);
  assert(map['1'].r === 9, `评分=${map['1'].r}`);
  assert(map['1'].rv === '非常好', `短评=${map['1'].rv}`);
  assert(map['1'].nt === '第二卷期待', `笔记=${map['1'].nt}`);
});

test('旧客户端只更新状态不会清空书评', () => {
  const map = { 1: { s: 'done', t: 100, vol: 1, u: 200, f: 0, r: 9, rv: '神作', nt: '写了很久', rvU: 500 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'doing', addedAt: 100, vol: 1, updatedAt: 800 }],
  }, totalOf);
  assert(map['1'].rv === '神作', `短评=${map['1'].rv}`);
  assert(map['1'].nt === '写了很久', `笔记=${map['1'].nt}`);
  assert(map['1'].r === 9, `评分=${map['1'].r}`);
  assert(map['1'].s === 'doing', `状态=${map['1'].s}`);
});

test('明确清空书评会同步到另一端', () => {
  const map = { 1: { s: 'done', t: 100, vol: 1, u: 200, f: 0, r: 7, rv: '旧短评', nt: '', rvU: 200 } };
  mergeRemoteState(map, {}, {
    items: [{
      id: 1, status: 'done', addedAt: 100, vol: 1, updatedAt: 900,
      rating: 0, review: '', note: '', reviewUpdatedAt: 900,
    }],
  }, totalOf);
  assert(map['1'].rv === '', `短评=${map['1'].rv}`);
  assert(map['1'].r === 0, `评分=${map['1'].r}`);
});

test('评分越界会被限制', () => {
  const map = {};
  mergeRemoteState(map, {}, {
    items: [
      { id: 1, status: 'done', addedAt: 100, vol: 0, updatedAt: 100, rating: 99 },
      { id: 3, status: 'done', addedAt: 100, vol: 0, updatedAt: 100, rating: -5 },
    ],
  }, totalOf);
  assert(map['1'].r === 10, `上界=${map['1'].r}`);
  assert(map['3'].r === 0, `下界=${map['3'].r}`);
});

test('过长书评会被截断', () => {
  const map = {};
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'done', addedAt: 100, vol: 0, updatedAt: 100, review: 'a'.repeat(200), note: 'b'.repeat(1200) }],
  }, totalOf);
  assert(map['1'].rv.length === 140, `短评长度=${map['1'].rv.length}`);
  assert(map['1'].nt.length === 1000, `笔记长度=${map['1'].nt.length}`);
});

test('无书评时间戳的旧数据仍能合并', () => {
  const map = { 1: { s: 'want', t: 100, vol: 0, u: 200, f: 0, r: 0, rv: '', nt: '', rvU: 0 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'done', addedAt: 100, vol: 0, updatedAt: 300, rating: 8, review: '旧版书评' }],
  }, totalOf);
  assert(map['1'].s === 'done', `状态=${map['1'].s}`);
  assert(map['1'].rv === '旧版书评', `短评=${map['1'].rv}`);
});

test('书评字段缺失时保持空字符串', () => {
  const map = {};
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'done', addedAt: 100, vol: 0, updatedAt: 100 }],
  }, totalOf);
  assert(map['1'].rv === '' && map['1'].nt === '' && map['1'].r === 0, '默认值不符');
});

test('未知状态回退为读完', () => {
  const map = {};
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'unknown', addedAt: 100, vol: 0, updatedAt: 100 }],
  }, totalOf);
  assert(map['1'].s === 'done', `状态=${map['1'].s}`);
});

test('合并统计记录远端较新、本地较新、进度与墓碑', () => {
  const map = {
    1: { s: 'want', t: 100, vol: 1, u: 100, f: 0, r: 0, rv: '', nt: '', rvU: 0 },
    2: { s: 'drop', t: 100, vol: 1, u: 400, f: 0, r: 0, rv: '', nt: '', rvU: 0 },
    3: { s: 'want', t: 100, vol: 1, u: 100, f: 0, r: 0, rv: '', nt: '', rvU: 0 },
  };
  const deleted = {};
  const stats = {};
  mergeRemoteState(map, deleted, {
    items: [
      { id: 1, status: 'doing', addedAt: 100, vol: 1, updatedAt: 300 },
      { id: 2, status: 'doing', addedAt: 100, vol: 3, updatedAt: 300 },
    ],
    deleted: { 3: 500 },
  }, totalOf, stats);
  assert(stats.remoteNewer === 1, `remoteNewer=${stats.remoteNewer}`);
  assert(stats.localNewer === 1, `localNewer=${stats.localNewer}`);
  assert(stats.volMerged === 1, `volMerged=${stats.volMerged}`);
  assert(stats.tomb === 1, `tomb=${stats.tomb}`);
  assert(!map['3'], '墓碑未删除本地条目');
});

test('本地纠错按更新时间合并', () => {
  const map = { 1: { au: '本地作者', al: ['旧别名'], clr: [], u: 100 } };
  const stats = {};
  const n = mergeMetaState(map, {
    1: { au: '远端作者', al: [], clr: [], u: 300 },
    2: { pub: '远端出版社', al: ['别名B'], clr: [], u: 50 },
    3: { u: 900 },
  }, stats);
  assert(n === 2, `changed=${n}`);
  assert(map['1'].au === '远端作者', '较新的远端纠错未覆盖');
  assert(map['2'].pub === '远端出版社' && map['2'].al[0] === '别名B', '新条目纠错未加入');
  assert(!map['3'], '空纠错记录不应加入');
  assert(stats.meta === 2, `stats.meta=${stats.meta}`);
});

test('本地纠错较新时拒绝远端覆盖', () => {
  const map = { 1: { cn: '我的书名', al: [], clr: [], u: 500 } };
  const n = mergeMetaState(map, { 1: { cn: '远端书名', al: [], clr: [], u: 400 } });
  assert(n === 0, `changed=${n}`);
  assert(map['1'].cn === '我的书名', `cn=${map['1'].cn}`);
});

test('纠错记录清洗日期、别名与清空标记', () => {
  const rec = sanitizeMeta({
    d: '2019年5月3日', cn: '  书名  ', au: '', il: '',
    al: ['别名', '别名', '', '乙', '丙'],
    clr: ['au', 'nope'], u: 12.7,
  });
  assert(rec.d === '2019-05-03', `d=${rec.d}`);
  assert(rec.cn === '书名', `cn=${rec.cn}`);
  assert(rec.al.length === 3, `al=${JSON.stringify(rec.al)}`);
  assert(rec.clr.length === 1 && rec.clr[0] === 'au', `clr=${JSON.stringify(rec.clr)}`);
  assert(rec.u === 13, `u=${rec.u}`);
  assert(sanitizeMeta({ d: '2019-13-01', al: [] }) === null, '非法日期应整条丢弃');
  assert(sanitizeMeta({ clr: ['au'] }).clr[0] === 'au', '清空标记应保留');
  assert(sanitizeMeta({}) === null, '空记录应为 null');
});

test('远端格式与藏书写入本地', () => {
  const map = { 1: { s: 'want', t: 100, vol: 0, u: 100, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: '', ow: 0, mu: 0 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'want', addedAt: 100, vol: 0, updatedAt: 100,
      format: 'ebook', owned: 1, formatUpdatedAt: 40 }],
  }, totalOf);
  assert(map['1'].fm === 'ebook', `fm=${map['1'].fm}`);
  assert(map['1'].ow === 1, `ow=${map['1'].ow}`);
  assert(map['1'].mu === 40, `mu=${map['1'].mu}`);
});

test('本地较新的格式标记不被旧远端覆盖', () => {
  const map = { 2: { s: 'doing', t: 100, vol: 1, u: 400, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: 'paper', ow: 1, mu: 400 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 2, status: 'done', addedAt: 100, vol: 5, updatedAt: 300,
      format: 'audio', owned: 0, formatUpdatedAt: 300 }],
  }, totalOf);
  assert(map['2'].s === 'doing', `s=${map['2'].s}`);
  assert(map['2'].fm === 'paper' && map['2'].ow === 1, `fm=${map['2'].fm} ow=${map['2'].ow}`);
});

test('旧客户端不带格式字段时不清空本地标记', () => {
  const map = { 1: { s: 'want', t: 100, vol: 1, u: 100, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: 'web', ow: 1, mu: 700 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'done', addedAt: 100, vol: 10, updatedAt: 900 }],
  }, totalOf);
  assert(map['1'].s === 'done', `s=${map['1'].s}`);
  assert(map['1'].fm === 'web' && map['1'].ow === 1, `fm=${map['1'].fm} ow=${map['1'].ow}`);
});

test('远端显式取消藏书与格式会同步', () => {
  const map = { 1: { s: 'want', t: 100, vol: 0, u: 100, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: 'web', ow: 1, mu: 100 } };
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'want', addedAt: 100, vol: 0, updatedAt: 100,
      format: '', owned: 0, formatUpdatedAt: 600 }],
  }, totalOf);
  assert(map['1'].fm === '', `fm=${map['1'].fm}`);
  assert(map['1'].ow === 0, `ow=${map['1'].ow}`);
  assert(map['1'].mu === 600, `mu=${map['1'].mu}`);
});

test('读回本地记录保留格式/藏书标记时间', () => {
  const entry = normalizeEntry({ s: 'done', t: 100, u: 200, fm: 'ebook', ow: 1, mu: 1700000000000 });
  assert(entry.mu === 1700000000000, `mu=${entry.mu}`);
  assert(entry.fm === 'ebook' && entry.ow === 1, `fm=${entry.fm} ow=${entry.ow}`);
  // 缺字段 / 坏值回落 0，不产生 NaN
  assert(normalizeEntry({ s: 'done', mu: 'abc' }).mu === 0, '非法 mu 应为 0');
  assert(normalizeEntry({ s: 'done', mu: -5 }).mu === 0, '负数 mu 应为 0');
  assert(normalizeEntry({ s: 'done' }).mu === 0, '缺 mu 应为 0');
  // 同一条读回路径上的其它字段也要守：rvU 丢了书评会被同步判旧，f 丢了完成日期错位，
  // t/u 丢了排序与合并都会偏。
  const full = normalizeEntry({ s: 'done', t: 100, u: 200, f: 50, r: 9, rv: '短评', nt: '笔记', rvU: 300, fm: 'ebook', ow: 1, mu: 400 });
  assert(full.rvU === 300 && full.f === 50 && full.r === 9, JSON.stringify(full));
  assert(full.rv === '短评' && full.nt === '笔记', JSON.stringify(full));
  assert(full.t === 100 && full.u === 200, JSON.stringify(full));
  // 旧格式：数字即加入时间，视为读完
  const legacy = normalizeEntry(1700000000000);
  assert(legacy.s === 'done' && legacy.t === 1700000000000 && legacy.u === 1700000000000, JSON.stringify(legacy));
});

test('索引重试按查询类型重拉全部缺失索引', () => {
  // 只关心 ready 标志；其它状态字段与判据无关
  const st = (o) => ({ au: { ready: !!o.au }, pyf: { ready: !!o.pyf }, rpy: { ready: !!o.rpy } });
  // au 对所有查询生效（作者名也参与匹配），拉丁查询再额外要 pyf/rpy
  assert(idxRetryTargets('gridman', st({})).join(',') === 'au,pyf,rpy', '拉丁查询应重拉 au+pyf+rpy');
  assert(idxRetryTargets('gridman', st({ au: true, pyf: true })).join(',') === 'rpy', '已就绪的索引不应重拉');
  assert(idxRetryTargets('gridman', st({ au: true, pyf: true, rpy: true })).length === 0, '全就绪时应为空');
  assert(idxRetryTargets('文学少女', st({})).join(',') === 'au', 'CJK 查询应重拉作者索引');
  assert(idxRetryTargets('文学少女', st({ au: true })).length === 0, '作者索引就绪时应为空');
  // 现有口径：索引判定只认小写拉丁（与 pendingIdxFor / failedIdxFor 一致）
  assert(idxRetryTargets('GRIDMAN', st({})).join(',') === 'au', '大写查询按 CJK 口径处理');
});

test('导入书评时同步抬高 rvU，避免自动同步把它判旧覆盖', () => {
  const cur = { r: 0, rv: '', nt: '', rvU: 0, fm: '', ow: 0, mu: 0, u: 100 };
  mergeImportedEntry(cur, { review: '导入短评', note: '导入笔记', rating: 8, reviewUpdatedAt: 500 });
  assert(cur.rv === '导入短评' && cur.nt === '导入笔记' && cur.r === 8, JSON.stringify(cur));
  assert(cur.rvU === 500, `rvU=${cur.rvU}`);
  // 本地已有书评：不覆盖内容，也不改动时间戳
  const keep = { r: 9, rv: '本地短评', nt: '', rvU: 900 };
  mergeImportedEntry(keep, { review: '远端', reviewUpdatedAt: 100 });
  assert(keep.rv === '本地短评' && keep.rvU === 900, JSON.stringify(keep));
  // 旧备份没有 reviewUpdatedAt 时退回 updatedAt；两者都没有也不产生 NaN
  const legacy = { r: 0, rv: '', nt: '', rvU: 0 };
  mergeImportedEntry(legacy, { review: '旧备份', updatedAt: 700 });
  assert(legacy.rvU === 700, `legacy rvU=${legacy.rvU}`);
  const bare = { r: 0, rv: '', nt: '', rvU: 0 };
  mergeImportedEntry(bare, { review: '无戳' });
  assert(bare.rvU === 0, `bare rvU=${bare.rvU}`);
});

test('原型链键不当作合法枚举', () => {
  // STATUS/FORMATS 是普通对象字面量，__proto__/constructor/toString 继承键也是真值。
  assert(normalizeEntry({ s: '__proto__' }).s === 'done', 'status=__proto__ 应回退 done');
  assert(normalizeEntry({ s: 'constructor' }).s === 'done', 'status=constructor 应回退 done');
  assert(normalizeEntry({ s: 'done', fm: '__proto__' }).fm === '', 'fm=__proto__ 应回退空');
  assert(normalizeEntry({ s: 'done', fm: 'toString' }).fm === '', 'fm=toString 应回退空');
});

test('搁置状态在合并与读回时保留', () => {
  const map = {};
  mergeRemoteState(map, {}, {
    items: [{ id: 1, status: 'pause', addedAt: 100, vol: 2, updatedAt: 100 }],
  }, totalOf);
  assert(map['1'].s === 'pause', `状态=${map['1'].s}`);
  const entry = normalizeEntry({ s: 'pause', t: 100, u: 200, vol: 2 });
  assert(entry.s === 'pause', `读回状态=${entry.s}`);
});

test('墓碑合并按 id 取较新时间戳，且能定向删除', () => {
  const merged = mergeDeletedStores({ 1: 100 }, { 2: 200, 1: 300 });
  assert(merged['1'] === 300 && merged['2'] === 200, JSON.stringify(merged));
  const dropped = mergeDeletedStores({ 1: 100, 2: 200 }, { 2: 250 }, '2');
  assert(dropped['1'] === 100 && !dropped['2'], JSON.stringify(dropped));
  assert(Object.keys(mergeDeletedStores({ abc: 1, 3: 0 }, {})).length === 0, '非法/零时间戳应被忽略');
});

test('撤销恢复把 u 重新盖到当前时刻', () => {
  const old = { u: 100, s: 'done' };
  const stamped = stampRestored(old, 500);
  assert(stamped === old, '应原地修改并返回同一对象');
  assert(stamped.u === 500, 'u 应更新为 500，实际 ' + stamped.u);
  assert(stampRestored({ u: 900 }, 500).u === 900, '不得把 u 往回拨');
  assert(stampRestored(null, 500) === null, 'null 应安全返回');
});

test('本机较新的「在读」不被旧 vol 反推回读完', () => {
  // 10 卷书：本地已显式改回在读（u=500），远端是更早的读完记录
  const map = { 1: { s: 'doing', t: 100, vol: 10, u: 500, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: '', ow: 0, mu: 0 } };
  mergeRemoteState(map, {}, { items: [{ id: 1, status: 'done', addedAt: 100, vol: 10, updatedAt: 300 }] }, totalOf);
  assert(map['1'].s === 'doing', '本机较新的在读不应被改回 done，实际 ' + map['1'].s);
  // 反向：远端较新且读到满，仍应自动补成读完
  const map2 = { 1: { s: 'doing', t: 100, vol: 1, u: 200, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: '', ow: 0, mu: 0 } };
  mergeRemoteState(map2, {}, { items: [{ id: 1, status: 'doing', addedAt: 100, vol: 10, updatedAt: 300 }] }, totalOf);
  assert(map2['1'].s === 'done', '远端较新且读满应补成 done，实际 ' + map2['1'].s);
});

test('本页纠错写盘时与磁盘按 u 合并，且删除标记能挡住旧记录', () => {
  const merged = mergeMetaWithDisk({ 1: { u: 100, cn: '本地' } }, { 1: { u: 300, cn: '较新' }, 2: { u: 200 } }, {});
  assert(merged['1'].cn === '较新', '磁盘较新应胜出，实际 ' + merged['1'].cn);
  assert(merged['2'] && merged['2'].u === 200, '磁盘独有记录应并入');
  const kept = mergeMetaWithDisk({ 1: { u: 500, cn: '本地新' } }, { 1: { u: 100, cn: '磁盘旧' } }, {});
  assert(kept['1'].cn === '本地新', '本地较新应保留');
  const dropped = mergeMetaWithDisk({}, { 2: { u: 200 } }, { 2: 250 });
  assert(!dropped['2'], '删除时刻晚于记录 u 时应丢弃');
  const newerThanTomb = mergeMetaWithDisk({}, { 2: { u: 300 } }, { 2: 250 });
  assert(!!newerThanTomb['2'], '记录晚于删除时刻应保留');
  assert(Object.keys(mergeMetaWithDisk({ abc: { u: 1 } }, {})).length === 0, '非法 id 应忽略');
});

test('导入新增条目：无时间戳的书评用导入时刻，字段数字归一', () => {
  const e1 = importedEntryFrom({ review: '旧备份', addedAt: '100' }, 'done', 2, 0, 0, 5000);
  assert(e1.rvU === 5000, '无书评时间戳应回退到导入时刻，实际 ' + e1.rvU);
  assert(e1.t === 100 && e1.u === 100, '字符串时间戳应归一为数字，实际 ' + JSON.stringify({ t: e1.t, u: e1.u }));
  const e2 = importedEntryFrom({ review: 'x', reviewUpdatedAt: 300, updatedAt: 200 }, 'done', 0, 0, 0, 5000);
  assert(e2.rvU === 300, '有 reviewUpdatedAt 时应使用它，实际 ' + e2.rvU);
  const e3 = importedEntryFrom(null, 'want', 0, 0, 3, 5000);
  assert(e3.rvU === 0 && e3.t === 5003 && e3.u === 5000, JSON.stringify(e3));
});

test('坏存储读回拒绝数组与坏 JSON，合法对象照常返回', () => {
  assert(parseStoreObject('') !== null, '空串应视为空表');
  assert(parseStoreObject('[{"s":"done"}]') === null, '数组应被拒绝');
  assert(parseStoreObject('{"1":') === null, '坏 JSON 应被拒绝');
  assert(parseStoreObject('null') === null, 'null 应被拒绝');
  assert(parseStoreObject('{"1":{"s":"done"}}')['1'].s === 'done', '合法对象应返回');
});

test('跨标签页按字段合并：磁盘较新的评分/格式/进度不丢，本页较新的保留', () => {
  const storage = (mine, del) => ({
    getItem: (k) => (k === 'K' ? JSON.stringify(mine) : (k === 'D' ? JSON.stringify(del) : null)),
  });
  const base = { s: 'want', t: 1, vol: 2, u: 200, f: 0, r: 1, rv: 'B 的短评', nt: '', rvU: 100, fm: '', ow: 0, mu: 0 };
  // A 页刚打分/写书评（rvU 较新）并标了格式，B 页只改过状态（u 较新）
  const local = { 1: { ...base } };
  const disk = { 1: { s: 'doing', t: 1, vol: 2, u: 100, f: 0, r: 9, rv: 'A 新短评', nt: 'A 笔记', rvU: 300, fm: 'ebook', ow: 1, mu: 250 } };
  assert(adoptForeignState(local, {}, storage(disk, {})) === true, '应报告有合并');
  assert(local['1'].r === 9 && local['1'].rv === 'A 新短评', '磁盘较新的书评应并入，实际 ' + JSON.stringify(local['1']));
  assert(local['1'].fm === 'ebook' && local['1'].ow === 1 && local['1'].mu === 250, '磁盘较新的格式/藏书应并入');
  assert(local['1'].s === 'want' && local['1'].u === 200, '本页较新的状态不能被磁盘旧值覆盖');
  // 反向：本页书评更新，磁盘旧书评不能盖回来
  const local2 = { 1: { ...base, rvU: 500, rv: 'B 最新短评', r: 7 } };
  const disk2 = { 1: { s: 'done', t: 1, vol: 2, u: 100, f: 0, r: 3, rv: 'A 旧短评', nt: '', rvU: 50, fm: '', ow: 0, mu: 0 } };
  adoptForeignState(local2, {}, storage(disk2, {}));
  assert(local2['1'].r === 7 && local2['1'].rv === 'B 最新短评', '本页较新书评应保留');
  assert(local2['1'].s === 'want', '本页较新状态应保留');
});

test('纠错删除墓碑：远端墓碑删旧记录，重存的新记录不被旧墓碑误删', () => {
  const map = { 1: { u: 100, cn: '旧纠错' }, 2: { u: 500, cn: '较新纠错' } };
  const del = {};
  const fn = metaDelFactory(map, del);
  fn({ 1: 200, 2: 100 });
  assert(!map['1'], '墓碑晚于记录应删除');
  assert(!!map['2'], '记录晚于墓碑应保留');
  assert(del['1'] === 200 && del['2'] === 100, '墓碑应并入并取较大值');
  // 用户删除后又重新保存（u 更新）：新墓碑不能把它删掉
  map['1'] = { u: 400, cn: '重新保存' };
  fn({ 1: 300 });
  assert(map['1'] && map['1'].cn === '重新保存', '重存记录不应被旧墓碑删掉');
  assert(del['1'] === 300, '墓碑时间戳取较大值');
});

console.log(`\n${passed}/${passed + failed} 通过`);
process.exit(failed ? 1 : 0);
