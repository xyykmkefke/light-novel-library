// 全量覆盖率审计：不重跑既有断言，而是对全库条目逐条验证「每种写法都必须能搜到」。
// 调用页面内产品代码本体（__lnAudit），审计判据由本脚本独立给出。
// 用法：node scripts/audit-search-coverage.mjs
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { launchBrowser, listenWithFallback, pickFreePort, profileDir as profileDirSafe, killBrowserTree } from './lib/browser.mjs';
import { acquireBrowserLock } from './lib/browser-lock.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE_PORT = 8821;
const BASE_CDP_PORT = 9381;
let PORT = BASE_PORT;
let CDP_PORT = BASE_CDP_PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json; charset=utf-8',
};

const BROWSERS = [
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].filter(Boolean);

function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (p === '/') p = '/index.html';
      // 不提供 sw.js：避免缓存干扰，保证走真实文件
      if (p === '/sw.js') { res.writeHead(404).end('no sw'); return; }
      const body = await readFile(path.join(ROOT, p));
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(p)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch { res.writeHead(404).end('nf'); }
  });
  return server;
}

async function getPage() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const p = l.find((t) => t.type === 'page');
      if (p) return p;
    } catch {}
    await sleep(250);
  }
  throw new Error('无法连接调试端口');
}

function cdp(ws) {
  let seq = 0; const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const id = ++seq; pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) {
      throw new Error(String(r.result.exceptionDetails.exception?.description || 'eval error'));
    }
    return r.result?.result?.value;
  };
  return { send, evaluate };
}

const sections = [];
let current = null;
function section(name) {
  current = { name, checks: [], gaps: [] };
  sections.push(current);
}
function record(name, ok, detail, gapInfo) {
  current.checks.push({ name, ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
  if (!ok && gapInfo) current.gaps.push(gapInfo);
}

// 「筛样本再统计」类断言的统一出口。
//
// 为什么单独包一层：这类断言写成 `hit === tested` 时，一旦筛选条件把用例全过滤掉，
// 0 === 0 会一路报通过 —— 而它可能从写下当天起就没执行过。v1.24.1 的长音项就是这么
// 空跑了几天的（判据 `!/-/.test(rpyFull)`，而 rpyFull 早被清洗成纯字母）。
// 所以这里强制「用例数为 0 一律 FAIL」，并且不允许调用方绕过。
//
// 参数：
//   label  断言名（不含计数，计数由本函数拼）
//   r      { tested, hit, miss } 统计对象
//   empty  用例为 0 时的说明，写清「为什么筛不出样本」，便于判断是数据变了还是判据坏了
function recordCoverage(label, r, empty) {
  const { tested, hit, miss } = r || {};
  if (!tested) {
    record(`${label}（0/0）`, false, empty || '用例为 0，断言空跑 —— 判据可能已失效', []);
    return;
  }
  record(
    `${label}（${hit}/${tested}）`,
    hit === tested,
    miss && miss.length ? `漏 ${tested - hit} 条` : '全部命中',
    miss || [],
  );
}

const browser = BROWSERS.find((p) => existsSync(p));
if (!browser) throw new Error('未找到 Edge/Chrome');

const server = startServer();
  await listenWithFallback(server, BASE_PORT, (p) => { PORT = p; });
CDP_PORT = await pickFreePort(BASE_CDP_PORT);
  const profile = profileDirSafe('ln-audit-' + Date.now());
let child, ws;

try {
await acquireBrowserLock({ label: 'ln-audit-search-coverage' });
  child = launchBrowser(browser, { cdpPort: CDP_PORT, profile, url: `http://127.0.0.1:${PORT}/` });

  const page = await getPage();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const c = cdp(ws);
  await c.send('Runtime.enable'); await c.send('Page.enable');
  await c.send('Network.setCacheDisabled', { cacheDisabled: true });

  for (let i = 0; i < 100; i += 1) {
    if (await c.evaluate('window.__LN_LITE_READY === true').catch(() => false)) break;
    await sleep(200);
  }

  // 等全库 + 三个索引包 + 繁简表全部就绪
  await c.evaluate(`(async () => {
    await window.__lnLoadRest();
    await window.__lnLoadIdx('au');
    await window.__lnLoadIdx('pyf');
    await window.__lnLoadIdx('rpy');
    return true;
  })()`);
  for (let i = 0; i < 80; i += 1) {
    if (await c.evaluate('window.__lnT2CNReady && window.__lnT2CNReady()').catch(() => false)) break;
    await sleep(150);
  }
  await sleep(500);

  const total = await c.evaluate('window.__lnAudit.count()');
  console.log(`\n全库 ${total} 条，开始逐条审计\n`);

  // 审计前提：rest 分片与三个索引包必须真的到位。
  // __lnLoadRest() 在 404/503 时也 resolve，旧实现只打印「全库 N 条」就继续：
  // 此时 N 只是首屏 2146 条，逐条审计在子集上照样全绿，与「全量」标题不符。
  section('审计前提');
  const fullState = await c.evaluate(`(() => {
    const st = window.__lnIdxState ? window.__lnIdxState() : {};
    return {
      rest: window.__LN_REST_READY === true,
      total: (window.LN_DATA || []).length,
      meta: Number((window.LN_META || {}).count) || 0,
      idx: { au: !!(st.au && st.au.ready), pyf: !!(st.pyf && st.pyf.ready), rpy: !!(st.rpy && st.rpy.ready) },
    };
  })()`);
  const idxOk = fullState.idx.au && fullState.idx.pyf && fullState.idx.rpy;
  const fullOk = fullState.rest === true && idxOk && fullState.total > 0 && fullState.total >= fullState.meta;
  record('全库与索引包已就绪（全量审计前提）', fullOk,
    `rest=${fullState.rest} au=${fullState.idx.au} pyf=${fullState.idx.pyf} rpy=${fullState.idx.rpy} ` +
    `total=${fullState.total} meta=${fullState.meta}`, []);
  if (!fullOk) throw new Error('全库或索引包未就绪：按首屏子集审计会全部通过，但结论不成立');

  // ============ 1. 繁 → 简 全量 ============
  section('繁简互通（全量逐条）');
  // id 列表：从页面 DATA 取
  const ids = await c.evaluate(`(() => {
    const out = [];
    window.LN_DATA.forEach((x) => out.push(String(x.i)));
    return out;
  })()`);

  // ============ 0. 索引包与源数据对账 ============
  // 旧断言直接拿页面里的 pyFull / rpyFull 当查询串：索引包被改坏（例如全换成 zzzz）时
  // 「拿坏串搜它自己」仍然命中，200/200 全绿。这里从拆分前的 data/light-novels.js
  // 独立读出期望值，逐条核对索引包内容，再用期望串做命中测试。
  const srcData = await readFile(path.join(ROOT, 'data', 'light-novels.js'), 'utf8');
  const srcOpen = srcData.indexOf('[', srcData.indexOf('window.LN_DATA'));
  const srcItems = JSON.parse(srcData.slice(srcOpen, srcData.lastIndexOf(']') + 1));
  const expectFull = new Map();
  const expectRpy = new Map();
  srcItems.forEach((x) => {
    const parts = String(x.py || '').split('|');
    if (parts[1]) expectFull.set(String(x.i), parts[1]);
    // 与 build-search-index 的 romajiWorthIndexing 同判据：长度 <4 本就不建索引
    if (x.rpy && String(x.rpy).length >= 4) expectRpy.set(String(x.i), String(x.rpy));
  });
  const packs = await c.evaluate(`({ pyf: window.LN_PYF || null, rpy: window.LN_RPY || null })`);
  function diffPack(name, expect, actual) {
    const missing = [];
    const mismatch = [];
    const extra = [];
    for (const [id, v] of expect) {
      if (!actual || !Object.prototype.hasOwnProperty.call(actual, id)) missing.push(id);
      else if (String(actual[id]) !== String(v)) mismatch.push({ id, want: v, got: actual[id] });
    }
    for (const id of Object.keys(actual || {})) if (!expect.has(id)) extra.push(id);
    record(`${name}索引包与源数据逐条一致`,
      missing.length === 0 && mismatch.length === 0 && extra.length === 0,
      JSON.stringify({
        expect: expect.size, actual: Object.keys(actual || {}).length,
        missing: missing.slice(0, 5), mismatch: mismatch.slice(0, 5), extra: extra.slice(0, 5),
      }), []);
  }
  diffPack('全拼', expectFull, packs.pyf);
  diffPack('罗马字', expectRpy, packs.rpy);

  // 逐条：只挑「真正的繁体」用例。判据不能用「normalize 后与原文不同」——
  // 那会把片假名折叠、全角折半也一并算进来，把三种能力混成一个数。
  // 正确判据：把 normalize 里除 t2cn 以外的步骤（NFC / 全角折半 / 小写 / 假名折叠）
  // 单独重做一遍，若结果与 normalize 完全相同，说明 t2cn 什么都没改 —— 不是繁简用例。
  const simplReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    function foldNoT2(s) {
      let v = String(s == null ? '' : s);
      if (v.normalize) v = v.normalize('NFC');
      v = v.replace(/[\\uFF01-\\uFF5E\\u3000]/g, (c) =>
        c === '\\u3000' ? ' ' : String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
      v = v.toLowerCase();
      v = v.replace(/[\\u30A1-\\u30F6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
      return v;
    }
    // 用独立 OpenCC 实例从**原文**转换，而不是复用产品 normalize：后者会先把
    // 输入归一化，查询串与索引侧等价，断言会退化成「拿归一化标题搜自己」。
    const Conv = (window.OpenCC && window.OpenCC.Converter)
      ? window.OpenCC.Converter({ from: 'tw', to: 'cn' })
      : null;
    let tested = 0, hit = 0; const miss = [];
    let firstQ = '';
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const src = String(it.cn || it.n || '');
      if (!src) continue;
      const simplified = Conv ? String(Conv(src)) : '';
      if (!simplified) continue;
      if (simplified === foldNoT2(src)) continue;   // 差异不来自繁简，跳过
      if (!firstQ) firstQ = simplified;
      tested += 1;
      const found = A.find(simplified);
      if (found.includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, src, q: simplified });
    }
    // 负向对照：把转换结果末字替换成生僻字后必须 0 命中（证明搜索不是 match-all）
    const negativeZero = firstQ ? A.find(firstQ.slice(0, -1) + '锟').length === 0 : null;
    return { tested, hit, miss, negativeZero };
  })()`);
  recordCoverage('简体写法可命中繁体书名', simplReport,
    '全库无「含繁体字且 t2cn 确实改动」的用例 —— 繁简表可能未就绪');
  // 映射正确性无法只靠正向命中证明：再加一条负向对照，避免「搜什么都命中」也全绿。
  record('繁简转换负向对照（污染字必须 0 命中）',
    simplReport.negativeZero === true,
    JSON.stringify({ negativeZero: simplReport.negativeZero }), []);

  // ============ 2. 全角 → 半角 全量 ============
  section('全角折半（全量逐条）');
  const fwReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const src = String(it.cn || it.n || '');
      if (!/[\\uFF01-\\uFF5E]/.test(src)) continue;
      // 把全角 ASCII 折成半角，作为「用户敲半角」的查询
      const half = src.replace(/[\\uFF01-\\uFF5E]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
      tested += 1;
      const found = A.find(half);
      if (found.includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, src, q: half });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('半角写法可命中全角书名', fwReport,
    '全库无含全角 ASCII 的书名 —— 该维度无样本可验');

  // 反向：全角查询必须能命中半角书名
  const fwReverse = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const src = String(it.cn || it.n || '');
      if (!/[A-Za-z0-9]/.test(src)) continue;
      const full = src.replace(/[A-Za-z0-9]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) + 0xFEE0));
      tested += 1;
      if (A.find(full).includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, src, q: full });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('全角写法可命中半角书名', fwReverse,
    '全库无含半角字母/数字的书名 —— 该维度无样本可验');

  // ============ 3. 全拼 全量 ============
  section('全拼命中（全量逐条）');
  const pyReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const cases = ${JSON.stringify([...expectFull])};
    let tested = 0, hit = 0; const miss = [];
    for (const [id, q] of cases) {
      tested += 1;
      if (A.find(q).includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, q });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('全拼查询可命中自身', pyReport,
    '全库无长度 ≥4 的全拼 —— 全拼索引包可能未加载');

  // ============ 4. 罗马字 全量 ============
  section('罗马字命中（全量逐条）');
  const rpyReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const cases = ${JSON.stringify([...expectRpy])};
    let tested = 0, hit = 0; const miss = [];
    for (const [id, q] of cases) {
      tested += 1;
      if (A.find(q).includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, q });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('罗马字查询可命中自身', rpyReport,
    '全库无长度 ≥4 的罗马字 —— 罗马字索引包可能未加载');

  // 4b) 罗马字检索价值：不能有「整串就是 no / to」这种索引。
  //
  // 背景：罗马字只转写假名、丢弃汉字，而日文书名多是「汉字+助词」结构，
  // 于是 七角錐の少女 / 8階の神話 / 刹那の夏 的罗马字全都退化成 "no"。
  // 实测曾有 127 条长度 ≤2，光 "no" 一个串就对应 110 本书——不是搜不到，
  // 而是搜什么都能搜到。构建期加了 romajiWorthIndexing（长度 <4 不建索引），
  // 这里守住该不变量，避免哪天重建又被写回去。
  section('罗马字检索价值（不建无效索引）');
  const rpyQuality = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let withRpy = 0; const junk = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const r = String(it.rpyFull || '');
      if (!r) continue;
      withRpy += 1;
      // 长度 <4 一律视为无检索价值：no / to / nono / tono 这类纯助词串
      if (r.length < 4) { if (junk.length < 10) junk.push({ id, r }); }
    }
    return { withRpy, junkCount: junk.length, junk };
  })()`);
  if (!rpyQuality.withRpy) {
    record('罗马字索引无「no/to」类无效串（0/0）', false,
      '全库无任何罗马字 —— 索引包可能未加载，此时不该判定通过', []);
  } else if (rpyQuality.junkCount) {
    record('罗马字索引无「no/to」类无效串', false,
      `${rpyQuality.junkCount} 条长度 <4：${JSON.stringify(rpyQuality.junk.slice(0, 5))}`,
      rpyQuality.junk);
  } else {
    record('罗马字索引无「no/to」类无效串', true,
      `${rpyQuality.withRpy} 条罗马字全部长度 ≥4`, []);
  }

  // ============ 5. 作者 全量 ============
  section('作者名命中（全量逐条）');
  const auReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      if (!it.au) continue;
      // 逐个作者名都要能搜到（含多作者用 / 、 , 分隔）
      const names = String(it.au).split(/[\\/、,，&]/).map((s) => s.trim()).filter(Boolean);
      for (const name of names) {
        tested += 1;
        if (A.find(name).includes(id)) hit += 1;
        else if (miss.length < 10) miss.push({ id, src: it.cn || it.n, q: name, au: it.au });
      }
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('作者名查询可命中其作品', auReport,
    '全库无作者名 —— 作者索引包可能未加载，此时不该判定通过');

  // ============ 6. 插图 全量 ============
  section('插图名命中（全量逐条）');
  const ilReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      if (!it.il) continue;
      tested += 1;
      if (A.find(it.il).includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, src: it.cn || it.n, q: it.il });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('插图名查询可命中其作品', ilReport,
    '全库无插图名 —— 作者索引包（含插图）可能未加载');

  // ============ 7. 省略标点 全量 ============
  section('省略标点/空格（全量逐条）');
  const compactReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const src = String(it.cn || it.n || '');
      const compacted = A.compactOf(A.normalize(src));
      if (!compacted || compacted.length < 4) continue;
      if (compacted === A.normalize(src)) continue; // 没有可省略的标点
      tested += 1;
      // 严格搜不到时才走兜底，这里验「兜底开启后必中」
      if (A.find(compacted, true).includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, src, q: compacted });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('省略标点后仍可命中', compactReport,
    '全库无「去掉标点后与原文不同」的书名 —— 该维度无样本可验');

  // ============ 8. 大小写 ============
  section('大小写不敏感（全量逐条）');
  const caseReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const src = String(it.cn || it.n || '');
      if (!/[a-z]/.test(src)) continue;
      tested += 1;
      if (A.find(src.toUpperCase()).includes(id)) hit += 1;
      else if (miss.length < 10) miss.push({ id, src, q: src.toUpperCase() });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('大写查询可命中原名', caseReport,
    '全库无含小写字母的书名 —— 该维度无样本可验');

  // ============ 9. 假名：片假名 ↔ 平假名 ============
  section('平假名 ↔ 片假名（全量逐条）');
  const kanaReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    const toHira = (s) => s.replace(/[\\u30A1-\\u30F6]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0x60));
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const src = String(it.cn || it.n || '');
      if (!/[\\u30A1-\\u30F6]/.test(src)) continue;
      tested += 1;
      if (A.find(toHira(src)).includes(id)) hit += 1;
      else if (miss.length < 5) miss.push({ id, src: src.slice(0, 30), q: toHira(src).slice(0, 30) });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('平假名查询可命中片假名书名', kanaReport,
    '全库无含片假名的书名 —— 该维度无样本可验');

  // ============ 10. 罗马字长音 ー ============
  // 库内把 ー 直接删掉（コーヒー→kohi、アーク→aku），按赫本式双写元音的用户会打
  // koohii / aaku。两个方向都要能命中。判据必须走兜底通道（loose），因为严格匹配下
  // 折叠式查询一本都命中不了，产品逻辑才会切到兜底。
  section('长音符号 ー 的两种写法（全量逐条）');
  const choonReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    const fold = (s) => String(s || '').replace(/ou/g, 'o').replace(/([aiueo])\\1+/g, '$1');
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const rpy = String(it.rpyFull || '');
      if (rpy.length < 4) continue;
      const folded = fold(rpy);
      if (folded === rpy) continue;   // 没有长音可折，不属于本项
      tested += 1;
      // 两个方向：用户打折叠式，以及用户打展开式，都必须命中
      const okFolded = A.find(folded, true).includes(id);
      const okRaw = A.find(rpy, true).includes(id);
      if (okFolded && okRaw) hit += 1;
      else if (miss.length < 10) miss.push({ id, rpy: rpy.slice(0, 40), q: folded.slice(0, 40), okFolded, okRaw });
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('长音折叠/展开两种写法都可命中', choonReport,
    '全库无「折叠后确有变化」的罗马字 —— 长音索引可能未加载');

  // ============ 11. 多关键词 AND ============
  section('多关键词交集（抽样）');
  const multiReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const ids = ${JSON.stringify(ids)};
    let tested = 0, hit = 0; const miss = [];
    for (const id of ids) {
      const it = A.item(id);
      if (!it) continue;
      const title = String(it.cn || it.n || '');
      // 取标题前 2 字 + 作者名首字，理论上必须同时命中
      if (title.length < 4 || !it.au) continue;
      const q1 = title.slice(0, 2);
      const q2 = String(it.au).split(/[\\/、,，&]/)[0].trim().slice(0, 2);
      if (q2.length < 2) continue;
      tested += 1;
      const a = A.find(q1);
      const both = a.filter((x) => A.find(q2).includes(x));
      if (both.includes(id)) hit += 1;
      else if (miss.length < 5) miss.push({ id, src: title, q: q1 + ' ' + q2 });
      if (tested >= 200) break;
    }
    return { tested, hit, miss };
  })()`);
  recordCoverage('多关键词交集可命中', multiReport,
    '全库无「标题≥4字且有作者」的样本 —— 作者索引可能未加载');

  // ============ 12. 无关查询必须 0 结果（防误报） ============
  section('无关查询不误报');
  const noiseReport = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const probes = ['zzzzqqqxxx', 'qwertyuiopasdf', '不存在的书名甲乙丙丁', 'ｑｚｚｚｚ'];
    return probes.map((p) => ({ q: p, n: A.find(p).length }));
  })()`);
  const noisy = noiseReport.filter((x) => x.n > 0);
  record('无关查询返回 0 条', noisy.length === 0,
    noisy.length ? JSON.stringify(noisy) : noiseReport.map((x) => x.q + '=0').join(', '),
    noisy);

  // 上一条是「单侧验证」：只要求无关查询返回 0。
  // 如果 `__lnAudit.find()` 本身坏了（DATA 空、matchesQuery 恒 false、钩子被改坏），
  // 它对任何输入都返回空数组 —— 那 4 条无关查询会全部「通过」，
  // 而整个审计的其余维度也会因为「找不到」而集体失真。
  // 所以必须补一条正向对照：同一个 find() 对一个必然存在的查询必须返回 >0。
  // 两条一起看才说明「0 是真的因为无关，而不是因为搜索坏了」。
  const positiveCtl = await c.evaluate(`(() => {
    const A = window.__lnAudit;
    const all = A.find('a');            // 单字母，几乎必然命中
    const first = (window.LN_DATA || [])[0];
    // 再拿第一条的真实标题片段做一次，避免只靠单字母偶然命中
    const frag = first ? String(first.n || '').slice(0, 4) : '';
    const byFrag = frag ? A.find(frag) : [];
    return { total: (window.LN_DATA || []).length, byA: all.length, frag: frag, byFrag: byFrag.length };
  })()`);
  record('正向对照：搜索本身能命中（防「无关查询」断言空跑）',
    positiveCtl.total > 0 && positiveCtl.byA > 0 && positiveCtl.byFrag > 0,
    `全库 ${positiveCtl.total} 条 · 搜 a → ${positiveCtl.byA} · 搜「${positiveCtl.frag}」→ ${positiveCtl.byFrag}`,
    []);

  // ---- 本地纠错改写字段后，搜索必须立刻跟上 ----
  //
  // 为什么单独一项：v1.24.3 修的 bug 就是这里——normCache 以「条目 ID + 字段名」为键，
  // 而 applyMetaOverride 原地改写 cn / au / al 却不失效缓存，于是保存纠错后
  // 搜新名字 0 条、搜旧名字还能命中。当时只靠 verify 的一条抽样断言，而抽样恰好
  // 会因「索引包加载顺带清缓存」而蒙混过关（时有时无）。这里改成全量逐条验。
  //
  // 判据必须两侧同验：新值必须能搜到，旧值必须搜不到。只验一侧会漏掉一半缺陷。
  section('本地纠错改写后立即可搜（全量逐条）');
  const overrideReport = await c.evaluate(`(async () => {
    const A = window.__lnAudit;
    if (!A.overrideProbe) return { tested: 0, hit: 0, miss: [], reason: '缺少 overrideProbe 钩子' };
    // 均匀取样而不是取前 N 条：数据按年份/热度排列，前段同质化严重。
    // 实测只取前 60 条时有中文名的仅 2 条，覆盖 2/60 等于没测。
    const all = A.allIds();
    const step = Math.max(1, Math.floor(all.length / 200));
    const sample = [];
    for (let i = 0; i < all.length && sample.length < 200; i += step) sample.push(all[i]);
    let tested = 0, hit = 0;
    const miss = [];
    const byField = {};
    for (const id of sample) {
      const r = await A.overrideProbe(id);
      if (!r || r.skip) continue;
      tested += 1;
      byField[r.field] = (byField[r.field] || 0) + 1;
      if (r.ok) hit += 1;
      else if (miss.length < 10) miss.push(r);
    }
    return { tested, hit, miss, byField };
  })()`);
  recordCoverage('本地纠错改写后立即可搜', overrideReport,
    '没有可改写的条目 —— 该维度无样本可验');
  // 字段分布单独报一下：只有 cn 一种时覆盖率会偏低，值得看得见
  if (overrideReport && overrideReport.byField) {
    const bf = overrideReport.byField;
    record('纠错探针覆盖两类字段', (bf.cn || 0) > 0 && (bf.au || 0) > 0,
      `cn=${bf.cn || 0} / au=${bf.au || 0}`, []);
  }
} catch (e) {
  console.error('审计异常：', e.message);
  process.exitCode = 1;
} finally {
  try { ws?.close(); } catch {}
  try { killBrowserTree(child, profile); } catch {}
  server.close();
}

// 汇总
console.log('\n' + '='.repeat(70));
let totalChecks = 0, totalFail = 0;
for (const s of sections) {
  const f = s.checks.filter((x) => !x.ok).length;
  totalChecks += s.checks.length;
  totalFail += f;
  console.log(`${f ? 'FAIL' : 'OK  '}  ${s.name}  (${s.checks.length - f}/${s.checks.length})`);
}
console.log('='.repeat(70));
console.log(`\n${totalChecks - totalFail}/${totalChecks} 项通过`);

const gaps = sections.flatMap((s) => s.gaps);
if (gaps.length) {
  console.log('\n漏搜样本：');
  gaps.slice(0, 20).forEach((g) => console.log('  ' + JSON.stringify(g)));
}
if (totalFail) process.exitCode = 1;
